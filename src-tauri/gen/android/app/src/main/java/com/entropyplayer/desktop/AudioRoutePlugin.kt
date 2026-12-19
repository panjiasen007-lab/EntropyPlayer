package com.entropyplayer.desktop

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.webkit.WebView
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

/**
 * 音频路由桥：监听蓝牙 A2DP / USB / 有线耳机的接入与断开。
 *
 * Oboe 打开后不会总是自动跟随系统默认设备，因此这里把「当前真实出声设备」
 * 主动通知 WebView，由 Rust 重建输出流并更新信号路径显示。
 */
@TauriPlugin
class AudioRoutePlugin(private val activity: Activity) : Plugin(activity) {
  private var webView: WebView? = null
  private val handler = Handler(Looper.getMainLooper())
  private var callback: AudioDeviceCallback? = null
  private var lastKey: String? = null
  private var started = false

  private val routeCheck = Runnable { dispatchRoute() }

  /** 等待 BLUETOOTH_CONNECT 授权结果的 invoke（同一时刻只允许一个）。 */
  private var bluetoothInvoke: Invoke? = null
  private var bluetoothDeadline = 0L

  private val bluetoothPoll = object : Runnable {
    override fun run() {
      if (bluetoothInvoke == null) return
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || bluetoothGranted()) {
        resolveBluetooth(true)
        return
      }
      if (System.currentTimeMillis() > bluetoothDeadline) {
        resolveBluetooth(false)
        return
      }
      handler.postDelayed(this, 300)
    }
  }

  override fun load(webView: WebView) {
    this.webView = webView
    startListening()
    // 页面脚本注入有先后：前几秒强制重发，确保前端拿到首帧真实路由。
    handler.postDelayed({ dispatchRoute(true) }, 500)
    handler.postDelayed({ dispatchRoute(true) }, 1500)
    handler.postDelayed({ dispatchRoute(true) }, 3000)
  }

  private fun audioManager(): AudioManager =
    activity.getSystemService(Context.AUDIO_SERVICE) as AudioManager

  private fun startListening() {
    if (started || Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return
    started = true
    val manager = audioManager()
    val deviceCallback = object : AudioDeviceCallback() {
      override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>) {
        // 蓝牙 A2DP 建立编解码需要时间，稍等再读路由。
        handler.removeCallbacks(routeCheck)
        handler.postDelayed(routeCheck, 700)
      }

      override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>) {
        handler.removeCallbacks(routeCheck)
        handler.postDelayed(routeCheck, 300)
      }
    }
    callback = deviceCallback
    manager.registerAudioDeviceCallback(deviceCallback, handler)
  }

  private fun outputDevices(): List<AudioDeviceInfo> {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return emptyList()
    return runCatching {
      audioManager().getDevices(AudioManager.GET_DEVICES_OUTPUTS).toList()
    }.getOrDefault(emptyList())
  }

  private fun currentRoute(): JSObject {
    val outputs = outputDevices()
    fun isBluetooth(device: AudioDeviceInfo): Boolean =
      device.type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP ||
        device.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO

    fun isUsb(device: AudioDeviceInfo): Boolean =
      device.type == AudioDeviceInfo.TYPE_USB_DEVICE ||
        device.type == AudioDeviceInfo.TYPE_USB_ACCESSORY ||
        device.type == AudioDeviceInfo.TYPE_USB_HEADSET

    fun isWired(device: AudioDeviceInfo): Boolean =
      device.type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES ||
        device.type == AudioDeviceInfo.TYPE_WIRED_HEADSET

    val bluetooth = outputs.firstOrNull { isBluetooth(it) }
    val usb = outputs.firstOrNull { isUsb(it) }
    val wired = outputs.firstOrNull { isWired(it) }
    val external = bluetooth ?: usb ?: wired
    // 外接设备优先用系统读到的真实产品名；无外接时固定显示「本机扬声器」，
    // 避免把手机型号当成输出设备名，也避免沿用 USB DAC 之类的旧占位名。
    val name = if (external != null) {
      external.productName?.toString()?.takeIf { it.isNotBlank() } ?: "外接音频设备"
    } else {
      "本机扬声器"
    }

    val route = JSObject()
    route.put("external", external != null)
    route.put("bluetooth", bluetooth != null)
    route.put("usb", usb != null)
    route.put("wired", wired != null)
    route.put("deviceName", name)
    return route
  }

  private fun dispatchRoute(force: Boolean = false) {
    val route = currentRoute()
    // 路由签名包含类型与设备名：蓝牙 <-> USB 之间切换也能触发重建。
    val key = "${route.getBoolean("external", false)}|${route.getBoolean("bluetooth", false)}|${route.getBoolean("usb", false)}|${route.getString("deviceName")}"
    if (!force && key == lastKey) return
    lastKey = key
    val json = route.toString().replace("'", "\\'")
    activity.runOnUiThread {
      if (activity.isFinishing || activity.isDestroyed) return@runOnUiThread
      val target = webView ?: return@runOnUiThread
      // 路由回调可能在 Activity 重建期间到达，旧 WebView 已销毁时不能再求值。
      runCatching {
        target.evaluateJavascript(
          "window.__epAudioRoute && window.__epAudioRoute($json)",
          null
        )
      }
    }
  }

  @Command
  fun getRoute(invoke: Invoke) {
    invoke.resolve(currentRoute())
  }

  @Command
  fun refresh(invoke: Invoke) {
    handler.removeCallbacks(routeCheck)
    handler.postDelayed(routeCheck, 120)
    invoke.resolve(currentRoute())
  }

  /** HWA / 蓝牙高清编码需要 BLUETOOTH_CONNECT 运行时权限：请求并等待用户授权。 */
  @Command
  fun requestBluetoothPermission(invoke: Invoke) {
    val result = JSObject()
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
      // Android 11 及以下使用安装期 BLUETOOTH 权限，无需运行时申请。
      result.put("granted", true)
      result.put("available", false)
      invoke.resolve(result)
      return
    }
    if (bluetoothGranted()) {
      result.put("granted", true)
      result.put("available", true)
      invoke.resolve(result)
      return
    }
    bluetoothInvoke?.let { pending ->
      // 已有请求在等待：直接返回当前状态，避免覆盖前一个 invoke。
      val previous = JSObject()
      previous.put("granted", false)
      previous.put("available", true)
      pending.resolve(previous)
    }
    bluetoothInvoke = invoke
    bluetoothDeadline = System.currentTimeMillis() + 20_000
    handler.removeCallbacks(bluetoothPoll)
    activity.runOnUiThread {
      activity.requestPermissions(
        arrayOf(Manifest.permission.BLUETOOTH_CONNECT),
        REQUEST_BLUETOOTH_CONNECT,
      )
    }
    // 系统权限弹窗是异步的：轮询 checkSelfPermission 直到授权或超时。
    handler.postDelayed(bluetoothPoll, 300)
  }

  private fun bluetoothGranted(): Boolean =
    Build.VERSION.SDK_INT < Build.VERSION_CODES.S ||
      activity.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) ==
      PackageManager.PERMISSION_GRANTED

  private fun resolveBluetooth(granted: Boolean) {
    val invoke = bluetoothInvoke ?: return
    bluetoothInvoke = null
    handler.removeCallbacks(bluetoothPoll)
    val result = JSObject()
    result.put("granted", granted)
    result.put("available", true)
    invoke.resolve(result)
  }

  /* ---------------- 省电策略 ---------------- */

  private fun ignoringBatteryOptimizations(): Boolean = runCatching {
    val power = activity.getSystemService(Context.POWER_SERVICE) as PowerManager
    power.isIgnoringBatteryOptimizations(activity.packageName)
  }.getOrDefault(false)

  /** 查询当前是否已忽略电池优化（无限制）。 */
  @Command
  fun batteryStatus(invoke: Invoke) {
    val result = JSObject()
    result.put("ignoring", ignoringBatteryOptimizations())
    result.put("available", true)
    invoke.resolve(result)
  }

  /** 申请「无限制」省电策略：拉起系统忽略电池优化授权页。 */
  @Command
  fun requestBatteryUnrestricted(invoke: Invoke) {
    val result = JSObject()
    result.put("ignoring", ignoringBatteryOptimizations())
    if (ignoringBatteryOptimizations()) {
      result.put("requested", false)
      invoke.resolve(result)
      return
    }
    activity.runOnUiThread {
      val direct = Intent(
        Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
        Uri.parse("package:${activity.packageName}"),
      )
      val launched = runCatching { activity.startActivity(direct) }.isSuccess ||
        runCatching {
          activity.startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
        }.isSuccess
      result.put("requested", launched)
      invoke.resolve(result)
    }
  }

  private companion object {
    const val REQUEST_BLUETOOTH_CONNECT = 0x5B1
  }
}
