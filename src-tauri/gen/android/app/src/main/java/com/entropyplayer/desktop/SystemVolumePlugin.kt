package com.entropyplayer.desktop

import android.app.Activity
import android.content.Context
import android.media.AudioManager
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class SetVolumeArgs {
  var level: Int = 0
}

/**
 * 系统媒体音量桥：安卓端音量完全跟随系统，播放器不再做数字增益。
 * 硬件音量键、通知栏音量都会实时反映到播放页旋钮。
 */
@TauriPlugin
class SystemVolumePlugin(private val activity: Activity) : Plugin(activity) {
  private fun audioManager(): AudioManager =
    activity.getSystemService(Context.AUDIO_SERVICE) as AudioManager

  @Command
  fun getVolume(invoke: Invoke) {
    val manager = audioManager()
    val result = JSObject()
    result.put("level", manager.getStreamVolume(AudioManager.STREAM_MUSIC))
    result.put("max", manager.getStreamMaxVolume(AudioManager.STREAM_MUSIC).coerceAtLeast(1))
    result.put("available", true)
    invoke.resolve(result)
  }

  @Command
  fun setVolume(invoke: Invoke) {
    val args = invoke.parseArgs(SetVolumeArgs::class.java)
    val manager = audioManager()
    val max = manager.getStreamMaxVolume(AudioManager.STREAM_MUSIC).coerceAtLeast(1)
    manager.setStreamVolume(
      AudioManager.STREAM_MUSIC,
      args.level.coerceIn(0, max),
      0
    )
    val result = JSObject()
    result.put("level", manager.getStreamVolume(AudioManager.STREAM_MUSIC))
    result.put("max", max)
    result.put("available", true)
    invoke.resolve(result)
  }
}
