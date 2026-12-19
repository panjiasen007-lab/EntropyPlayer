package com.entropyplayer.desktop

import android.app.Activity
import android.content.pm.ActivityInfo
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class SetOrientationArgs {
  var mode: String = "system"
}

/**
 * 屏幕方向桥：按界面设置锁定竖屏 / 横屏 / 跟随系统。
 *
 * 跟随系统使用 SCREEN_ORIENTATION_UNSPECIFIED，交给系统自动旋转开关决定；
 * 竖版 / 横版直接锁定，避免横竖屏切换时页面反复重建。
 */
@TauriPlugin
class ScreenOrientationPlugin(private val activity: Activity) : Plugin(activity) {

  @Command
  fun setOrientation(invoke: Invoke) {
    val args = invoke.parseArgs(SetOrientationArgs::class.java)
    val mode = when (args.mode) {
      "portrait", "landscape" -> args.mode
      else -> "system"
    }
    // 记住方向：下次冷启动时 MainActivity 会在 WebView 创建前直接按该方向启动，
    // 避免启动过程中旋转重建 Surface 触发原生渲染崩溃。
    activity.getSharedPreferences(PREFS, Activity.MODE_PRIVATE)
      .edit()
      .putString(KEY_ORIENTATION, mode)
      .apply()
    val target = when (mode) {
      "portrait" -> ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
      "landscape" -> ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE
      else -> ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
    }
    activity.runOnUiThread {
      runCatching { activity.requestedOrientation = target }
      val result = JSObject()
      result.put("mode", mode)
      result.put("locked", mode != "system")
      invoke.resolve(result)
    }
  }

  companion object {
    const val PREFS = "entropy_player"
    const val KEY_ORIENTATION = "screen_orientation"
  }
}
