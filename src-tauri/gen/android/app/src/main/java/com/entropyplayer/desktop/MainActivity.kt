package com.entropyplayer.desktop

import android.Manifest
import android.app.AlertDialog
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbManager
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.PowerManager
import android.provider.Settings
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import androidx.core.content.IntentCompat
import androidx.core.view.WindowCompat
import org.json.JSONObject

class MainActivity : TauriActivity() {
  /** Android 13+ 预测性返回手势回调（侧滑 / 返回手势走这里，不再经过 onBackPressed）。 */
  private var backCallback: OnBackInvokedCallback? = null
  /** 组播锁：DLNA / SSDP 需要持续接收组播通知，否则部分机型会过滤。 */
  private var multicastLock: WifiManager.MulticastLock? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    // 必须在 super.onCreate 之前恢复屏幕方向：TauriActivity 会在 super 里创建 WebView，
    // 若启动后再旋转，Surface 重建与 wry 的初始化通道竞争，容易导致冷启动闪退。
    applySavedScreenOrientation()
    super.onCreate(savedInstanceState)
    // 使用系统自带的状态栏与导航栏：页面内不再绘制模拟状态栏，
    // 也避免沉浸式布局让内容与真实状态栏重叠。
    WindowCompat.setDecorFitsSystemWindows(window, true)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      val callback = OnBackInvokedCallback { handleWebBack() }
      backCallback = callback
      runCatching {
        onBackInvokedDispatcher.registerOnBackInvokedCallback(
          OnBackInvokedDispatcher.PRIORITY_DEFAULT,
          callback
        )
      }
    }
    requestAllFilesAccessIfNeeded()
    requestNotificationPermissionIfNeeded()
    requestLanPermissionsIfNeeded()
    acquireMulticastLock()
    requestBatteryExemptionOnce()
  }

  /**
   * singleTask 下由系统「用本应用处理该 USB 设备」重新拉起时不会重建 Activity，
   * 这里把新 intent 交回页面并通知 JS 重新探测 / 自动接管直驱。
   */
  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    if (intent.action != UsbManager.ACTION_USB_DEVICE_ATTACHED) return
    val device = IntentCompat.getParcelableExtra(intent, UsbManager.EXTRA_DEVICE, UsbDevice::class.java)
      ?: return
    val name = device.productName?.takeIf { it.isNotBlank() }
      ?: device.manufacturerName?.takeIf { it.isNotBlank() }
      ?: "USB DAC"
    window.decorView.postDelayed({
      if (isFinishing || isDestroyed) return@postDelayed
      val webView = findWebView(window.decorView) ?: return@postDelayed
      runCatching {
        webView.evaluateJavascript(
          "window.__epUsbAttached && window.__epUsbAttached(${JSONObject.quote(name)})",
          null
        )
      }
    }, 900)
  }

  override fun onDestroy() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      backCallback?.let {
        runCatching { onBackInvokedDispatcher.unregisterOnBackInvokedCallback(it) }
      }
      backCallback = null
    }
    runCatching { multicastLock?.release() }
    multicastLock = null
    super.onDestroy()
  }

  /**
   * 回到前台时补执行挂起的媒体动作。
   *
   * 活动重建后，小窗按钮可能在页面脚本就绪前被按下（转发入口尚未重新绑定），
   * 这里统一消费挂起动作，避免按钮看起来「全部失效」。
   */
  override fun onResume() {
    super.onResume()
    window.decorView.postDelayed({
      if (isFinishing || isDestroyed) return@postDelayed
      val pending = PendingMediaAction.take() ?: return@postDelayed
      val webView = findWebView(window.decorView) ?: return@postDelayed
      val action = pending.first.replace("'", "")
      runCatching {
        webView.evaluateJavascript(
          "(window.__epMediaAction ? (window.__epMediaAction('$action', ${pending.second}), 'ok') : 'wait')"
        ) { result ->
          // 页面还没跑完脚本：放回队列，交给 MediaSessionPlugin.load 的重试链。
          if (result?.contains("ok") != true) PendingMediaAction.action = pending
        }
      }.onFailure {
        PendingMediaAction.action = pending
      }
    }, 600)
  }

  /**
   * 返回键：先让页面处理（关弹层 / 回上一级 / 页面栈出栈），
   * 页面判定已到根页面时把应用收进后台（回到桌面但保持播放），不再退出进程。
   * 物理返回键与侧滑手势共用此逻辑。
   */
  @Deprecated("Deprecated in Java")
  override fun onBackPressed() {
    handleWebBack()
  }

  private fun handleWebBack() {
    val webView = findWebView(window.decorView)
    if (webView == null) {
      moveTaskToBack(true)
      return
    }
    runCatching {
      webView.evaluateJavascript(
        "(window.__epHandleBack && window.__epHandleBack()) || 'exit'"
      ) { result ->
        // JS 返回 "handled" 表示已在页面内消耗（弹层 / 上一级），否则回桌面并保持后台播放。
        if (result?.contains("handled") != true) {
          runOnUiThread { moveTaskToBack(true) }
        }
      }
    }.onFailure {
      runOnUiThread { moveTaskToBack(true) }
    }
  }

  /**
   * 在 WebView 创建前恢复上次的屏幕方向。
   *
   * 设置页切换方向时会写入 SharedPreferences；冷启动（含从桌面图标重新打开）
   * 直接以该方向创建 Activity，避免启动过程中发生配置变化导致渲染线程崩溃。
   */
  private fun applySavedScreenOrientation() {
    val mode = getSharedPreferences(ScreenOrientationPlugin.PREFS, MODE_PRIVATE)
      .getString(ScreenOrientationPlugin.KEY_ORIENTATION, "system")
    requestedOrientation = when (mode) {
      "portrait" -> ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
      "landscape" -> ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE
      else -> ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
    }
  }

  private fun findWebView(view: View?): WebView? {
    if (view == null) return null
    if (view is WebView) return view
    if (view is ViewGroup) {
      for (index in 0 until view.childCount) {
        val found = findWebView(view.getChildAt(index))
        if (found != null) return found
      }
    }
    return null
  }

  /**
   * 局域网扫描 / DLNA 发现需要的运行时权限：
   * - Android 13+「附近的设备（Wi-Fi）」：扫描并发现局域网设备；
   * - Android 16+「本地网络」：targetSdk 36/37 默认开启本地网络保护，
   *   没有该授权时所有局域网 socket 都会被拦截（扫描 0 台、添加服务器超时）。
   */
  private fun requestLanPermissionsIfNeeded() {
    val wanted = mutableListOf<String>()
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      val wifi = Manifest.permission.NEARBY_WIFI_DEVICES
      if (checkSelfPermission(wifi) != PackageManager.PERMISSION_GRANTED) wanted += wifi
    }
    if (Build.VERSION.SDK_INT >= 36) {
      val local = Manifest.permission.ACCESS_LOCAL_NETWORK
      if (checkSelfPermission(local) != PackageManager.PERMISSION_GRANTED) wanted += local
    }
    if (wanted.isEmpty()) return
    // 与「所有文件访问」对话框错开，避免同一帧弹两个系统窗口。
    window.decorView.postDelayed({
      if (isFinishing || isDestroyed) return@postDelayed
      runCatching { requestPermissions(wanted.toTypedArray()) { } }
    }, 1600)
  }

  /** 持有 Wi-Fi 组播锁：SSDP / DLNA 发现依赖组播，部分机型默认过滤。 */
  private fun acquireMulticastLock() {
    runCatching {
      val wifi = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
      val lock = wifi.createMulticastLock("entropy-lan")
      lock.setReferenceCounted(false)
      lock.acquire()
      multicastLock = lock
    }
  }

  /**
   * Android 13+ 通知权限：没有它，前台媒体服务虽然还在跑，
   * 但锁屏与通知栏拿不到媒体通知，澎湃 OS 的锁屏媒体窗口会整块不显示。
   */
  private fun requestNotificationPermissionIfNeeded() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
    if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) {
      return
    }
    window.decorView.post {
      if (isFinishing || isDestroyed) return@post
      runCatching {
        requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS)) { }
      }
    }
  }

  /**
   * 首次启动提示关闭电池优化。
   *
   * 澎湃 OS / HyperOS 在长时间后台后会冻结甚至清理未加白的应用进程，
   * 音频随进程结束，表现就是「从桌面点回来播放已经中断」。
   * 把应用加入「无限制」是系统侧唯一可靠的办法，这里只提示一次。
   */
  private fun requestBatteryExemptionOnce() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return
    val prefs = getSharedPreferences("ep_battery", MODE_PRIVATE)
    val power = getSystemService(Context.POWER_SERVICE) as PowerManager
    if (prefs.getBoolean("asked", false) || power.isIgnoringBatteryOptimizations(packageName)) {
      prefs.edit().putBoolean("asked", true).apply()
      return
    }
    window.decorView.postDelayed({
      if (isFinishing || isDestroyed) return@postDelayed
      runCatching {
        AlertDialog.Builder(this)
          .setTitle("保持长时间后台播放")
          .setMessage("系统可能会在长时间后台后冻结或清理播放器。请把 Entropy Player 的电池策略设为「无限制」，避免锁屏或回到桌面后播放被中断。")
          .setPositiveButton("去设置") { _, _ ->
            prefs.edit().putBoolean("asked", true).apply()
            runCatching {
              startActivity(
                Intent(
                  Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                  Uri.parse("package:$packageName")
                )
              )
            }.onFailure {
              runCatching { startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)) }
            }
          }
          .setNegativeButton("以后再说") { _, _ -> prefs.edit().putBoolean("asked", true).apply() }
          .show()
      }
    }, 2600)
  }

  /** 本地曲库扫描需要遍历音乐文件夹（Android 11+ 的所有文件访问权限）。 */
  private fun requestAllFilesAccessIfNeeded() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return
    if (Environment.isExternalStorageManager()) return
    // 从媒体岛 / 通知恢复时 Activity 可能仍在后台创建，直接 show() 会抛 BadTokenException。
    window.decorView.post {
      if (isFinishing || isDestroyed) return@post
      runCatching {
        AlertDialog.Builder(this)
          .setTitle("需要文件访问权限")
          .setMessage("Entropy Player 需要读取音乐文件夹以扫描本地曲库。请在接下来的设置中允许「所有文件访问权限」。")
          .setPositiveButton("去授权") { _, _ ->
            val intent = Intent(
              Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
              Uri.parse("package:$packageName")
            )
            runCatching { startActivity(intent) }.onFailure {
              runCatching { startActivity(Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION)) }
            }
          }
          .setNegativeButton("稍后") { _, _ -> }
          .show()
      }
    }
  }
}
