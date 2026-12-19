package com.entropyplayer.desktop

import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.drawable.Icon
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Base64
import android.util.Log
import android.webkit.WebView
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin

/** JS 快照：锁屏 / 通知栏展示所需的媒体信息。 */
@InvokeArg
class MediaSessionArgs {
  var title: String = ""
  var artist: String = ""
  var album: String = ""
  var durationMs: Long = 0
  var positionMs: Long = 0
  var playing: Boolean = false
  /** 当前曲目封面（data:image/...;base64），用于锁屏 / 通知栏大图。 */
  var coverDataUrl: String = ""
}

/**
 * 宿主 WebView 不在时挂起的媒体动作。
 *
 * 任务被划掉后活动会被销毁，但前台服务与音频仍在跑；
 * 此时锁屏上的按钮必须先把应用拉回前台，等页面加载完再补执行动作，
 * 否则按钮看起来「全都失效」。
 */
object PendingMediaAction {
  @Volatile var action: Pair<String, Long>? = null

  /** 取出并清空挂起动作：多处补执行时避免同一个动作被触发两次。 */
  @Synchronized fun take(): Pair<String, Long>? {
    val pending = action
    action = null
    return pending
  }
}

/**
 * 通过 JNI 反向调用 Rust 内核。
 *
 * 用户从最近任务划掉应用时，页面与 WebView 可能已经销毁，
 * 转发 JS 的通道不可用；这里直接暂停内核并关闭输出流，
 * 避免进程保活后音乐在无界面状态下继续播放。
 */
object MediaBridge {
  init {
    // 正常情况下 Tauri 已加载该库；重复加载是无操作，避免极端时序下 UnsatisfiedLinkError。
    runCatching { System.loadLibrary("entropy_player_lib") }
  }

  external fun nativeStopPlayback()
}

/**
 * 前台媒体服务：持有 MediaSession 与 MediaStyle 通知，
 * 锁屏 / 通知栏的播放卡片由系统读取该会话渲染。
 */
class EntropyMediaService : Service() {
  companion object {
    private const val CHANNEL_ID = "entropy_playback"
    private const val NOTIFICATION_ID = 4311

    /** 通知按钮与锁屏控制的回调，由 MediaSessionPlugin 注入（转发到 WebView JS）。 */
    var actionForward: ((String, Long) -> Unit)? = null

    /** 封面 data URL：体积可能接近 1 MB，经静态字段交给同进程服务，避免 Binder 事务超限。 */
    @Volatile var pendingCoverDataUrl: String = ""

    @Volatile private var alive = false

    fun push(context: Context, args: MediaSessionArgs) {
      pendingCoverDataUrl = args.coverDataUrl
      val intent = Intent(context, EntropyMediaService::class.java).apply {
        putExtra("title", args.title)
        putExtra("artist", args.artist)
        putExtra("album", args.album)
        putExtra("durationMs", args.durationMs)
        putExtra("positionMs", args.positionMs)
        putExtra("playing", args.playing)
      }
      if (alive) {
        runCatching { context.startService(intent) }
          .onFailure { Log.w("EntropyMedia", "startService failed", it) }
      } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        // 从媒体岛恢复 Activity 的瞬间可能仍被判定为后台，直接抛异常会让整个应用闪退。
        runCatching { context.startForegroundService(intent) }
          .onFailure { Log.w("EntropyMedia", "startForegroundService failed", it) }
      } else {
        runCatching { context.startService(intent) }
          .onFailure { Log.w("EntropyMedia", "startService failed", it) }
      }
    }

    fun stop(context: Context) {
      context.stopService(Intent(context, EntropyMediaService::class.java))
    }
  }

  private var session: MediaSession? = null
  private var playing = false
  private var title = ""
  private var artist = ""
  private var album = ""
  private var durationMs = 0L
  private var positionMs = 0L
  private var coverDataUrl = ""
  private var coverBitmap: Bitmap? = null
  /** 播放期间持有 CPU 唤醒锁：锁屏后避免解码线程 / USB 写线程被系统挂起。 */
  private var wakeLock: PowerManager.WakeLock? = null

  @Suppress("DEPRECATION")
  override fun onCreate() {
    super.onCreate()
    alive = true
    createChannel()
    session = MediaSession(this, "EntropyPlayer").apply {
      // 部分 OEM（含澎湃 OS）仍按旧标志判断会话是否能处理媒体按钮。
      setFlags(
        MediaSession.FLAG_HANDLES_MEDIA_BUTTONS or
          MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS
      )
      setCallback(
        object : MediaSession.Callback() {
          override fun onPlay() = forward("play", 0)
          override fun onPause() = forward("pause", 0)
          override fun onSkipToNext() = forward("next", 0)
          override fun onSkipToPrevious() = forward("prev", 0)
          override fun onStop() = forward("stop", 0)
          override fun onSeekTo(pos: Long) = forward("seek", pos)
        }
      )
      isActive = true
      // 媒体岛 / 锁屏点击回到应用必须有一个有效的 SessionActivity，
      // 否则澎湃 OS 等系统可能用空 PendingIntent 启动宿主而闪退。
      setSessionActivity(contentIntent())
    }
    // startForegroundService 要求 5 秒内进入前台，先用占位通知。
    runCatching { startForeground(NOTIFICATION_ID, buildNotification()) }
      .onFailure { Log.w("EntropyMedia", "startForeground failed", it) }
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    // 通知栏 / 锁屏上的按钮通过 PendingIntent 直接拉起本服务，必须在这里转给宿主页面，
    // 否则按钮能点但没有任何反应（澎湃 OS 的媒体卡会走这条路径）。
    val mediaAction = intent?.getStringExtra("media_action")
    if (!mediaAction.isNullOrEmpty()) forward(mediaAction, 0)
    if (intent == null || intent.getStringExtra("title") != null) {
      title = intent?.getStringExtra("title") ?: title
      artist = intent?.getStringExtra("artist") ?: artist
      album = intent?.getStringExtra("album") ?: album
      durationMs = intent?.getLongExtra("durationMs", durationMs) ?: durationMs
      positionMs = intent?.getLongExtra("positionMs", positionMs) ?: positionMs
      playing = intent?.getBooleanExtra("playing", playing) ?: playing
      val incomingCover = pendingCoverDataUrl
      if (incomingCover != coverDataUrl) {
        coverDataUrl = incomingCover
        coverBitmap = decodeCover(incomingCover)
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        runCatching { startForeground(NOTIFICATION_ID, buildNotification()) }
          .onFailure { Log.w("EntropyMedia", "startForeground failed", it) }
      } else {
        runCatching {
          (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
            .notify(NOTIFICATION_ID, buildNotification())
        }.onFailure { Log.w("EntropyMedia", "notify failed", it) }
      }
      updateSessionState()
      updateWakeLock(playing)
    }
    // 进程被杀后不再自动拉起：音频随进程结束，留着会话只会变成按不动的「僵尸媒体卡」。
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    alive = false
    updateWakeLock(false)
    session?.isActive = false
    session?.release()
    session = null
    super.onDestroy()
  }

  /** 播放中持有 PARTIAL_WAKE_LOCK，暂停 / 停止 / 服务销毁时释放。 */
  private fun updateWakeLock(playing: Boolean) {
    val manager = getSystemService(Context.POWER_SERVICE) as PowerManager
    if (playing) {
      val lock = wakeLock ?: manager
        .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "EntropyPlayer:playback")
        .also { it.setReferenceCounted(false); wakeLock = it }
      if (!lock.isHeld) {
        runCatching { lock.acquire(12 * 60 * 60 * 1000L) }
          .onFailure { Log.w("EntropyMedia", "wakeLock acquire failed", it) }
      }
    } else {
      val lock = wakeLock ?: return
      runCatching { if (lock.isHeld) lock.release() }
        .onFailure { Log.w("EntropyMedia", "wakeLock release failed", it) }
    }
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onTaskRemoved(rootIntent: Intent?) {
    // 用户从最近任务划掉应用 = 关闭播放器：交由 Rust 暂停内核并关闭输出流，
    // 然后结束前台服务，避免「关闭后音乐仍在后台播放 / 重新打开直接就是播放状态」。
    if (playing) {
      runCatching { MediaBridge.nativeStopPlayback() }
        .onFailure { Log.w("EntropyMedia", "nativeStopPlayback failed", it) }
      playing = false
      updateWakeLock(false)
      session?.isActive = false
    }
    stopSelf()
    super.onTaskRemoved(rootIntent)
  }

  private fun forward(action: String, position: Long) {
    val handler = actionForward
    if (handler != null) {
      handler(action, position)
      return
    }
    // 活动已被划掉 / WebView 已销毁：记录动作并把应用拉回前台，页面重建后补执行。
    PendingMediaAction.action = action to position
    runCatching {
      startActivity(
        Intent(this, MainActivity::class.java).apply {
          setAction(Intent.ACTION_MAIN)
          addCategory(Intent.CATEGORY_LAUNCHER)
          flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
        }
      )
    }.onFailure { Log.w("EntropyMedia", "bring app to front failed", it) }
  }

  private fun updateSessionState() {
    val session = session ?: return
    session.setMetadata(
      MediaMetadata.Builder()
        .putString(MediaMetadata.METADATA_KEY_TITLE, title.ifEmpty { "Entropy Player" })
        .putString(MediaMetadata.METADATA_KEY_ARTIST, artist)
        .putString(MediaMetadata.METADATA_KEY_ALBUM, album)
        .putLong(MediaMetadata.METADATA_KEY_DURATION, durationMs)
        .apply {
          coverBitmap?.let {
            putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, it)
            putBitmap(MediaMetadata.METADATA_KEY_ART, it)
          }
        }
        .build()
    )
    val actions =
      PlaybackState.ACTION_PLAY or
        PlaybackState.ACTION_PAUSE or
        PlaybackState.ACTION_PLAY_PAUSE or
        PlaybackState.ACTION_SKIP_TO_NEXT or
        PlaybackState.ACTION_SKIP_TO_PREVIOUS or
        PlaybackState.ACTION_SEEK_TO or
        PlaybackState.ACTION_STOP
    session.setPlaybackState(
      PlaybackState.Builder()
        .setActions(actions)
        .setState(
          if (playing) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED,
          positionMs,
          1f
        )
        .build()
    )
  }

  /**
   * 解码封面 data URL。
   *
   * 高解析度内嵌封面（常见 3–6 MB）经 base64 后可达 8 MB，
   * 旧的 1.2 MB 上限会把这类封面直接丢弃，导致锁屏 / 通知栏没有封面。
   * 这里放宽到 12 MB，并先按 inSampleSize 采样再精确缩放到 512px，
   * 避免大图一次性解成数千万像素的位图造成内存峰值。
   */
  private fun decodeCover(value: String): Bitmap? {
    if (value.isBlank() || value.length > 12_000_000) return null
    return try {
      val raw = if (value.startsWith("data:")) value.substringAfter(',', "") else value
      if (raw.isEmpty()) return null
      val bytes = Base64.decode(raw, Base64.DEFAULT)
      // 第一遍只读尺寸，按目标 512px 计算采样率，避免大图全尺寸解码。
      val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
      BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
      if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
      var sample = 1
      while (bounds.outWidth / (sample * 2) >= 512 && bounds.outHeight / (sample * 2) >= 512) {
        sample *= 2
      }
      val options = BitmapFactory.Options().apply { inSampleSize = sample }
      val bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options) ?: return null
      val scale = minOf(512f / bitmap.width, 512f / bitmap.height, 1f)
      if (scale >= 1f) {
        bitmap
      } else {
        val scaled = Bitmap.createScaledBitmap(
          bitmap,
          (bitmap.width * scale).toInt().coerceAtLeast(1),
          (bitmap.height * scale).toInt().coerceAtLeast(1),
          true
        )
        if (scaled !== bitmap) bitmap.recycle()
        scaled
      }
    } catch (_: Throwable) {
      null
    }
  }

  private fun createChannel() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    val existing = manager.getNotificationChannel(CHANNEL_ID)
    if (existing != null) {
      // 旧版本建过的通道补上锁屏可见性：澎湃 OS 会按它决定是否渲染媒体窗口。
      if (existing.lockscreenVisibility != Notification.VISIBILITY_PUBLIC) {
        existing.lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        runCatching { manager.createNotificationChannel(existing) }
      }
      return
    }
    val channel = NotificationChannel(CHANNEL_ID, "播放控制", NotificationManager.IMPORTANCE_LOW).apply {
      description = "锁屏与通知栏的播放控制"
      setShowBadge(false)
      lockscreenVisibility = Notification.VISIBILITY_PUBLIC
    }
    manager.createNotificationChannel(channel)
  }

  /** 通知内容与 MediaSession 共用的返回应用 PendingIntent。 */
  private fun contentIntent(): PendingIntent {
    return PendingIntent.getActivity(
      this,
      0,
      Intent(this, MainActivity::class.java).apply {
        action = Intent.ACTION_MAIN
        addCategory(Intent.CATEGORY_LAUNCHER)
        flags = Intent.FLAG_ACTIVITY_SINGLE_TOP
      },
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
  }

  private fun buildNotification(): Notification {
    val contentIntent = contentIntent()
    val previous = notificationAction(android.R.drawable.ic_media_previous, "上一曲", "prev")
    val center = if (playing) {
      notificationAction(android.R.drawable.ic_media_pause, "暂停", "pause")
    } else {
      notificationAction(android.R.drawable.ic_media_play, "播放", "play")
    }
    val next = notificationAction(android.R.drawable.ic_media_next, "下一曲", "next")
    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Notification.Builder(this, CHANNEL_ID)
    } else {
      Notification.Builder(this)
    }
    builder
      .setContentTitle(title.ifEmpty { "Entropy Player" })
      .setContentText(artist.ifEmpty { "本地 HiFi 播放器" })
      .setSmallIcon(android.R.drawable.ic_media_play)
      .setLargeIcon(coverBitmap ?: BitmapFactory.decodeResource(resources, R.mipmap.ic_launcher))
      .setContentIntent(contentIntent)
      .setVisibility(Notification.VISIBILITY_PUBLIC)
      .setCategory(Notification.CATEGORY_TRANSPORT)
      .setShowWhen(false)
      .setOnlyAlertOnce(true)
      // 媒体通知保持常驻：暂停时被划掉会让锁屏 / 媒体岛整块消失。
      .setOngoing(true)
      .addAction(previous)
      .addAction(center)
      .addAction(next)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      // 前台服务立即显示通知，避免澎湃 OS 在锁屏上晚一步拿到媒体卡片。
      builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
    }
    if (album.isNotEmpty()) builder.setSubText(album)
    val style = Notification.MediaStyle().setShowActionsInCompactView(0, 1, 2)
    session?.sessionToken?.let(style::setMediaSession)
    builder.setStyle(style)
    return builder.build()
  }

  private fun notificationAction(iconRes: Int, label: String, command: String): Notification.Action {    val intent = Intent(this, EntropyMediaService::class.java).apply {
      putExtra("media_action", command)
    }
    val pending = PendingIntent.getService(
      this,
      command.hashCode(),
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
    return Notification.Action.Builder(Icon.createWithResource(this, iconRes), label, pending).build()
  }
}

/**
 * 媒体会话桥：JS 把当前曲目与播放状态同步到原生，
 * 原生再把锁屏 / 通知栏按钮动作回传给 WebView。
 */
@TauriPlugin
class MediaSessionPlugin(private val activity: Activity) : Plugin(activity) {
  private var webView: WebView? = null
  private val audioManager =
    activity.getSystemService(Context.AUDIO_SERVICE) as AudioManager
  private var hasFocus = false
  /**
   * 本实例注册到前台服务的转发入口。
   *
   * 活动重建时新实例的 load 可能先于旧实例 onDestroy 执行，
   * 若旧实例无条件清空静态入口，小窗按钮会永久失效；
   * 因此保存引用并在销毁 / 同步时校验归属。
   */
  private var forwarder: ((String, Long) -> Unit)? = null

  /**
   * 音频焦点：本机播放时申请 MUSIC 焦点；其它应用（抖音 / 视频 / 微信语音）
   * 申请焦点时系统会把焦点抢走，这里立即通知前端暂停。
   */
  private val focusListener = AudioManager.OnAudioFocusChangeListener { change ->
    when (change) {
      AudioManager.AUDIOFOCUS_LOSS,
      AudioManager.AUDIOFOCUS_LOSS_TRANSIENT,
      AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> {
        hasFocus = false
        evaluateFocusLost()
      }
      AudioManager.AUDIOFOCUS_GAIN -> hasFocus = true
    }
  }

  private fun requestFocus() {
    if (hasFocus) return
    val result = audioManager.requestAudioFocus(
      focusListener,
      AudioManager.STREAM_MUSIC,
      AudioManager.AUDIOFOCUS_GAIN,
    )
    hasFocus = result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
  }

  private fun abandonFocus() {
    if (!hasFocus) return
    hasFocus = false
    runCatching { audioManager.abandonAudioFocus(focusListener) }
  }

  private fun evaluateFocusLost() {
    activity.runOnUiThread {
      if (activity.isFinishing || activity.isDestroyed) return@runOnUiThread
      val target = webView ?: return@runOnUiThread
      runCatching {
        target.evaluateJavascript(
          "window.__epAudioFocusLost && window.__epAudioFocusLost()",
          null,
        )
      }
    }
  }

  /** 建立（或复用）本实例的转发入口，并注册给前台服务。 */
  private fun ensureForwarder(): (String, Long) -> Unit {
    forwarder?.let { return it }
    val created: (String, Long) -> Unit = { action, position ->
      activity.runOnUiThread {
        if (!forwardToWebView(action, position)) {
          // 活动已销毁 / WebView 不可用：记下动作并拉回前台，页面重建后再补执行。
          PendingMediaAction.action = action to position
          bringToFront()
        }
      }
    }
    forwarder = created
    return created
  }

  override fun load(webView: WebView) {
    this.webView = webView
    EntropyMediaService.actionForward = ensureForwarder()
    // 任务被划掉期间按下的媒体键在这里补执行（页面可能还没跑完脚本，按次数重试）。
    replayPending(0)
  }

  /** 把媒体动作转发给页面；活动已销毁时返回 false。 */
  private fun forwardToWebView(action: String, position: Long): Boolean {
    if (activity.isFinishing || activity.isDestroyed) return false
    val target = webView ?: return false
    val safeAction = action.replace("'", "")
    return runCatching {
      target.evaluateJavascript(
        "(window.__epMediaAction ? (window.__epMediaAction('$safeAction', $position), 'ok') : 'wait')"
      ) { result ->
        // 页面脚本还没跑起来：先挂起，等脚本就绪后补执行，避免「按了没反应」。
        if (result?.contains("ok") != true) {
          PendingMediaAction.action = action to position
          replayPending(0)
        }
      }
      true
    }.onFailure {
      Log.w("EntropyMedia", "media action forward failed", it)
    }.getOrDefault(false)
  }

  /** 页面上的动作入口就绪后执行挂起动作，最多重试数次。 */
  private fun replayPending(attempt: Int) {
    val pending = PendingMediaAction.action ?: return
    val target = webView ?: return
    if (activity.isFinishing || activity.isDestroyed) return
    val action = pending.first.replace("'", "")
    runCatching {
      target.evaluateJavascript(
        "(window.__epMediaAction ? (window.__epMediaAction('$action', ${pending.second}), 'ok') : 'wait')"
      ) { result ->
        when {
          result?.contains("ok") == true -> {
            if (PendingMediaAction.action == pending) PendingMediaAction.action = null
          }
          attempt < 8 -> target.postDelayed({ replayPending(attempt + 1) }, 700)
        }
      }
    }.onFailure { Log.w("EntropyMedia", "replay media action failed", it) }
  }

  /** 从服务 / 已销毁活动里把主界面拉回前台。 */
  private fun bringToFront() {
    runCatching {
      val context = activity.applicationContext
      context.startActivity(
        Intent(context, MainActivity::class.java).apply {
          action = Intent.ACTION_MAIN
          addCategory(Intent.CATEGORY_LAUNCHER)
          flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
        }
      )
    }.onFailure { Log.w("EntropyMedia", "bring app to front failed", it) }
  }

  @Command
  fun update(invoke: Invoke) {
    val args = invoke.parseArgs(MediaSessionArgs::class.java)
    // 页面每次同步播放状态时重新绑定入口：活动重建后即使之前被清空，也会立即自愈。
    EntropyMediaService.actionForward = ensureForwarder()
    EntropyMediaService.push(activity, args)
    if (args.playing) requestFocus() else abandonFocus()
    invoke.resolve()
  }

  @Command
  fun clear(invoke: Invoke) {
    abandonFocus()
    EntropyMediaService.stop(activity)
    invoke.resolve()
  }

  override fun onDestroy() {
    abandonFocus()
    // 只清空属于本实例的入口：新旧活动交替时旧实例的 onDestroy 可能晚于新实例的 load，
    // 无条件清空会让小窗按钮永久失效（按了没反应）。
    val current = forwarder
    if (current != null && EntropyMediaService.actionForward === current) {
      EntropyMediaService.actionForward = null
    }
    forwarder = null
    webView = null
    super.onDestroy()
  }
}
