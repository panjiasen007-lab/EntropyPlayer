package com.entropyplayer.desktop

import java.nio.ByteBuffer

/**
 * 自研 usbdevfs 等时传输数据面的 JNI 桥（libusbdirect.so）。
 *
 * 数据面只负责把整帧 PCM 送上 OUT 等时端点、按反馈调度包长、统计送达与丢帧；
 * 设备枚举、授权、描述符解析、格式协商、时钟与音量都由 Kotlin 控制面负责。
 */
object UsbDirect {
    // 统计槽位顺序必须与 cpp/stats.h 的 StatSlot 一致。
    const val STAT_FRAMES_WRITTEN = 0
    const val STAT_FRAMES_DELIVERED = 1
    const val STAT_FRAMES_LOST = 2
    const val STAT_URBS_SUBMITTED = 3
    const val STAT_URBS_COMPLETED = 4
    const val STAT_URB_ERRORS = 5
    const val STAT_URB_TIMEOUTS = 6
    const val STAT_TRANSPORT_ERRORS = 7
    const val STAT_RING_LEVEL_FRAMES = 8
    const val STAT_RING_CAPACITY_FRAMES = 9
    const val STAT_FEEDBACK_PACKETS = 10
    const val STAT_FEEDBACK_VALID = 11
    const val STAT_FEEDBACK_RATE_Q16 = 12
    const val STAT_FEEDBACK_STALE_MS = 13
    const val STAT_LAST_ERRNO = 14
    const val STAT_STATE = 15
    const val STAT_UNDERRUN_FRAMES = 16
    const val STAT_PACKET_ERROR_FRAMES = 17
    const val STAT_HALT_RECOVERIES = 18
    const val STAT_STUCK_RECOVERIES = 19
    const val STAT_FOREIGN_URBS = 20
    const val STAT_RELOCKS = 21
    const val STAT_SUBMIT_FAILURES = 22
    const val STAT_COUNT = 23

    const val STATE_IDLE = 0
    const val STATE_RUNNING = 1
    const val STATE_STOPPING = 2
    const val STATE_STOPPED = 3
    const val STATE_FAILED = 4

    /** 加载失败时的原因；加载成功为 null。 */
    val libraryError: String? = try {
        System.loadLibrary("usbdirect")
        null
    } catch (error: UnsatisfiedLinkError) {
        error.message ?: error.toString()
    }

    @JvmStatic
    external fun nativeBusSpeed(fd: Int): Int

    @JvmStatic
    external fun nativeCreate(
        fd: Int,
        outEndpoint: Int,
        feedbackEndpoint: Int,
        rateHz: Int,
        frameBytes: Int,
        channels: Int,
        sampleBytes: Int,
        /** 0 = PCM，1 = DoP，2 = 原生 DSD（UAC2 RAW_DATA）。 */
        dsdMode: Int,
        maxPacketBytes: Int,
        packetsPerUrb: Int,
        urbCount: Int,
        ringFrames: Int,
        feedbackPacketBytes: Int,
        feedbackIntervalUs: Int,
        serviceIntervalUs: Int,
        interfaceNumber: Int,
        altSetting: Int,
    ): Long

    @JvmStatic
    external fun nativeStart(handle: Long): Boolean

    @JvmStatic
    external fun nativeWrite(handle: Long, buffer: ByteBuffer, offset: Int, size: Int): Int

    @JvmStatic
    external fun nativeSetRunning(handle: Long, running: Boolean)

    @JvmStatic
    external fun nativeMarkEndOfStream(handle: Long)

    /** 返回 true 表示所有 URB 已回收，此时才允许关闭 fd。 */
    @JvmStatic
    external fun nativeStop(handle: Long, timeoutMs: Int): Boolean

    @JvmStatic
    external fun nativeDestroy(handle: Long)

    @JvmStatic
    external fun nativeReadStats(handle: Long, out: LongArray)
}
