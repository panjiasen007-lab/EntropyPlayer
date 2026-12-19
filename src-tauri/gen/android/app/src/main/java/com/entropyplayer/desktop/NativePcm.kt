package com.entropyplayer.desktop

import java.nio.ByteBuffer

/**
 * Rust 解码环形缓冲的读取桥（符号在 libentropy_player_lib.so 中）。
 *
 * 返回值：>0 = 实际写入的字节数（整帧）；0 = 暂时没有数据；-1 = 缓冲已关闭。
 */
object NativePcm {
    val libraryError: String? = try {
        System.loadLibrary("entropy_player_lib")
        null
    } catch (error: UnsatisfiedLinkError) {
        error.message ?: error.toString()
    }

    @JvmStatic
    external fun readDirect(buffer: ByteBuffer, timeoutMs: Int): Int
}
