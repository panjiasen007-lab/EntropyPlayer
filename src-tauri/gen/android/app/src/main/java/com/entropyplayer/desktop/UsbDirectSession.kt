package com.entropyplayer.desktop

import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbDeviceConnection
import android.hardware.usb.UsbInterface
import android.os.Process
import java.nio.ByteBuffer
import java.nio.ByteOrder

/** 等待 DAC 时钟锁定（CLOCK_VALID）的最长毫秒数；慢设备需要几秒。 */
private const val CLOCK_VALID_TIMEOUT_MS = 5_000

/** 单次交给数据面的最大字节数：限制写线程持环锁的时间，避免 GC 停顿时把等时线程卡住。 */
private const val WRITE_CHUNK_BYTES = 8 * 1024

/** 起播预热目标：环形缓冲至少攒够这么多毫秒的数据再放开数据面读环。 */
private const val WARMUP_MS = 120L

/** 预热最长等待时间；超时也照常开流，避免解码器慢时迟迟不出声。 */
private const val WARMUP_TIMEOUT_MS = 2_000L

/** 占用接口 / 启用备用设置的退避重试间隔（毫秒）：上一路直驱刚归还时内核可能还没彻底释放。 */
private val CLAIM_RETRY_DELAYS_MS = longArrayOf(150, 300, 600)

/**
 * 一台 DAC 从占用接口到归还的直驱会话。
 *
 * 顺序：占用接口 → 解除静音 / 调高音量 → 启用备用设置 → 时钟设置并回读 →
 * UAC1 端点采样率 → 创建并启动等时数据面 → 写线程送 PCM / DSD 位流。
 * 任何一步失败都返回可读原因并把设备原样归还，绝不「假装成功」。
 */
class UsbDirectSession(
    private val device: UsbDevice,
    private val connection: UsbDeviceConnection,
    private val plan: FormatNegotiator.Plan,
    /** true = 线上是 DoP 封装的 DSD 位流（欠载时数据面必须补带标记的静音）。 */
    private val dop: Boolean,
    /** true = UAC2 RAW_DATA 原生 DSD 位流（欠载补 0x69 静音，不补 DoP 标记）。 */
    private val native: Boolean,
    private val onLost: (String) -> Unit,
) {
    data class Opened(
        val rate: Int,
        val bits: Int,
        val wireBits: Int,
        val latencyMs: Long,
        val clockId: Int,
        val readbackRate: Int,
        val clockValid: Boolean?,
        val clockNote: String?,
    )

    private val client = UacControlClient(connection, plan.function)
    private val claimed = mutableListOf<Int>()
    private var handle = 0L
    private var streamingInterface: Int? = null
    private var writer: Thread? = null
    @Volatile private var running = false
    @Volatile private var failureReason: String? = null
    @Volatile private var closed = false

    private var clockId = -1
    private var readbackRate = -1
    private var clockValid: Boolean? = null
    /** 时钟回读与请求不一致时的可读备注（不阻断播放）。 */
    private var clockNote: String? = null
    private var volumeMode = "unknown"
    private var volumeDb: Int? = null
    private var volumeRange: UacControlClient.VolumeRange? = null
    private var muted: Boolean? = null

    /** 启动直驱；返回 null 表示成功，否则是可读原因。 */
    fun start(): String? {
        UsbDirect.libraryError?.let { return "USB 直驱原生库不可用：$it" }
        NativePcm.libraryError?.let { return "PCM 桥不可用：$it" }
        val interfaces = (listOf(plan.function.controlInterface) +
            plan.function.streamingInterfaces.map { it.interfaceNumber }).distinct()
        for (number in interfaces) {
            val target = interfaceWith(number, 0)
                ?: return "无法找到 USB 音频接口 $number"
            if (!withRetry { connection.claimInterface(target, true) }) {
                return "CLAIM_FAILED：无法占用 USB 音频接口 $number"
            }
            claimed += number
        }
        ensureAudible()?.let { return it }
        val streaming = interfaceWith(plan.interfaceNumber, plan.altSetting)
            ?: return "无法找到 USB 备用设置 ${plan.altSetting}"
        if (!withRetry { connection.setInterface(streaming) }) {
            return "CLAIM_FAILED：无法启用 USB 音频备用设置 ${plan.altSetting}"
        }
        streamingInterface = plan.interfaceNumber
        // 顺序很关键：部分 DAC 必须先切到目标备用设置，再设时钟（XMOS / AKM 方案常见）。
        if (plan.function.version == 2) {
            prepareClock()?.let { return it }
        }
        if (plan.endpointSetsSampleRate) {
            if (!client.setEndpointSampleRate(plan.endpoint.address, plan.rateHz)) {
                return "CLOCK_SET_FAILED：无法设置 UAC1 采样率 ${plan.rateHz} Hz"
            }
            val readBack = client.endpointSampleRate(plan.endpoint.address)
            if (readBack != null && readBack != plan.rateHz) {
                // 回读不一致只记录不失败：部分 UAC1 设备的回读值不可信，强行失败会白白丢掉直驱。
                clockNote = "UAC1 采样率回读 $readBack Hz（请求 ${plan.rateHz} Hz）"
            }
            readbackRate = readBack ?: plan.rateHz
        }
        handle = UsbDirect.nativeCreate(
            connection.fileDescriptor,
            plan.endpoint.address,
            plan.feedbackEndpoint?.address ?: 0,
            plan.rateHz,
            plan.frameBytes,
            plan.channels,
            plan.subslotBytes,
            // 0 = PCM，1 = DoP，2 = 原生 DSD（数据面据此选择欠载静音图案）。
            when {
                native -> 2
                dop -> 1
                else -> 0
            },
            plan.maxPacketBytes,
            plan.packetsPerUrb,
            plan.urbCount,
            plan.ringFrames,
            plan.feedbackPacketBytes,
            plan.feedbackIntervalUs,
            plan.serviceIntervalUs,
            plan.interfaceNumber,
            plan.altSetting,
        )
        if (handle == 0L) return "URB_ERROR：等时数据面拒绝了流参数"
        if (!UsbDirect.nativeStart(handle)) {
            UsbDirect.nativeDestroy(handle)
            handle = 0L
            return "URB_ERROR：等时数据线程启动失败"
        }
        // 数据面先保持「未运行」：由写线程等环形缓冲攒够数据后再放开，
        // 否则数据面会在解码器产出第一帧之前就把补的静音计成丢帧。
        startWriter()
        return null
    }

    /** 占用 / 切换接口的退避重试：刚归还上一路直驱时内核常常还没彻底释放接口。 */
    private fun withRetry(action: () -> Boolean): Boolean {
        var attempt = 0
        while (true) {
            if (action()) return true
            if (attempt >= CLAIM_RETRY_DELAYS_MS.size) return false
            Thread.sleep(CLAIM_RETRY_DELAYS_MS[attempt])
            attempt++
        }
    }

    fun opened(): Opened {
        val inFlightUs = plan.urbCount.toLong() * plan.packetsPerUrb * plan.serviceIntervalUs
        val latencyMs = plan.ringFrames * 1000L / plan.rateHz + inFlightUs / 1000L
        return Opened(
            rate = plan.rateHz,
            bits = plan.bitResolution,
            wireBits = plan.subslotBytes * 8,
            latencyMs = latencyMs,
            clockId = clockId,
            readbackRate = if (readbackRate > 0) readbackRate else plan.rateHz,
            clockValid = clockValid,
            clockNote = clockNote,
        )
    }

    fun stats(): LongArray? {
        // 关闭过程中句柄随时可能被销毁：先看 closed，绝不碰已释放的原生引擎。
        if (closed || handle == 0L) return null
        val values = LongArray(UsbDirect.STAT_COUNT)
        UsbDirect.nativeReadStats(handle, values)
        return values
    }

    fun failure(): String? = failureReason

    fun isActive(): Boolean = handle != 0L && running

    /** 写线程：把 Rust 环形缓冲里的整帧 PCM 送进等时数据面。 */
    private fun startWriter() {
        running = true
        val worker = Thread(Runnable {
            Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
            val buffer = ByteBuffer.allocateDirect(64 * 1024).order(ByteOrder.nativeOrder())
            var lastCheck = System.nanoTime()
            var lastDelivered = -1L
            var lastProgressNs = lastCheck
            var lastErrors = 0L
            // 起播预热：等环形缓冲攒够 WARMUP_MS 毫秒再放开数据面读环。
            val warmTarget = plan.rateHz.toLong() * WARMUP_MS / 1000L
            val warmDeadline = System.nanoTime() + WARMUP_TIMEOUT_MS * 1_000_000L
            var primed = false
            var streamEnded = false
            while (running && !closed) {
                buffer.clear()
                val read = try {
                    NativePcm.readDirect(buffer, 200)
                } catch (error: Throwable) {
                    // 桥已关闭时同样属于正常收尾；真正的故障由下面的每秒健康检查判定。
                    -1
                }
                if (!running || closed) break
                if (read < 0) {
                    // 切歌 / 停止时 Rust 侧会先关闭 PCM 桥，这是正常的流结束。
                    // 此前在这里上报失败，导致每次切歌都弹「链路异常，正在自动恢复」。
                    break
                }
                if (read > 0) {
                    buffer.position(0)
                    buffer.limit(read)
                    var offset = 0
                    while (offset < read && running && !closed) {
                        // 每次只交一小片给数据面：写线程持环锁的时间被压到最短，
                        // 即使这一线程被 ART 的 GC 停顿打断，也不会让等时线程等太久
                        // （实测锁内长时间拷贝会造成每秒约 0.75 个等时包丢失，DSD 上就是卡顿/滋滋声）。
                        val chunk = minOf(WRITE_CHUNK_BYTES, read - offset)
                        val written = UsbDirect.nativeWrite(handle, buffer, offset, chunk)
                        if (written < 0) {
                            // 数据面已停止（会话正在关闭）：属于正常收尾，不算链路故障。
                            streamEnded = true
                            break
                        }
                        if (written == 0) {
                            Thread.sleep(2)
                            continue
                        }
                        offset += written
                    }
                } else {
                    Thread.sleep(2)
                }
                if (!running || closed || streamEnded) break
                if (!primed) {
                    val level = stats()?.get(UsbDirect.STAT_RING_LEVEL_FRAMES) ?: 0L
                    if (level >= warmTarget || System.nanoTime() >= warmDeadline) {
                        primed = true
                        UsbDirect.nativeSetRunning(handle, true)
                    }
                }
                val now = System.nanoTime()
                if (now - lastCheck <= 1_000_000_000L) continue
                lastCheck = now
                // 每秒一次链路健康检查。偶发的等时 URB 错误由数据面自愈（清 halt / 丢弃重提），
                // 只有持续错误 + 无新帧送达才判定链路失效，避免抖一下就整段静音。
                if (closed) break
                val values = stats()
                if (values == null) {
                    // 句柄已销毁 = 会话正在关闭，不是链路故障。
                    break
                }
                if (values[UsbDirect.STAT_STATE] == UsbDirect.STATE_FAILED.toLong()) {
                    fail("URB_ERROR：传输层失败 errno=${values[UsbDirect.STAT_LAST_ERRNO]}")
                    break
                }
                val delivered = values[UsbDirect.STAT_FRAMES_DELIVERED]
                val written = values[UsbDirect.STAT_FRAMES_WRITTEN]
                val deliveredAdvanced = delivered > lastDelivered
                if (deliveredAdvanced) {
                    lastDelivered = delivered
                    lastProgressNs = now
                }
                val errors = values[UsbDirect.STAT_URB_ERRORS] + values[UsbDirect.STAT_TRANSPORT_ERRORS]
                val burst = errors > lastErrors + 64
                lastErrors = errors
                if (burst && !deliveredAdvanced) {
                    fail("URB_ERROR：等时传输错误短时间内累计 $errors 次")
                    break
                }
                if (plan.feedbackEndpoint != null && values[UsbDirect.STAT_FEEDBACK_STALE_MS] > 5000) {
                    fail("FEEDBACK_STALE：反馈端点 ${values[UsbDirect.STAT_FEEDBACK_STALE_MS]} ms 没有有效值")
                    break
                }
                if (!deliveredAdvanced && written > 0 && now - lastProgressNs > 2_500_000_000L) {
                    fail("NO_FRAMES_DELIVERED：已写入 $written 帧但 2.5 秒没有新帧送达 DAC")
                    break
                }
            }
            // 流正常结束（切歌 / 停止）后把会话标记为非活动，交给上层收尾；
            // 真正的故障已经在上面的健康检查里上报过了。
            if (!closed) running = false
        }, "usb-direct-writer")
        writer = worker
        worker.start()
    }

    private fun fail(reason: String) {
        if (failureReason != null) return
        failureReason = reason
        running = false
        onLost(reason)
    }

    /** DAC 硬件静音 / 最低音量：读回确认，失败即失败。 */
    private fun ensureAudible(): String? {
        val unit = plan.function.featureUnitsAfter(plan.terminalLink)
            .firstOrNull { it.masterVolume || it.masterMute }
            ?: return null
        if (unit.masterMute) {
            val current = client.mute(unit.id)
            if (current == true) {
                if (!client.setMute(unit.id, false) || client.mute(unit.id) == true) {
                    return "VOLUME_SET_FAILED：DAC 处于静音状态且无法解除"
                }
            }
            muted = client.mute(unit.id)
        }
        if (unit.masterVolume) {
            val range = client.volumeRange(unit.id)
            volumeRange = range
            if (range != null) {
                val current = client.volume(unit.id)
                if (current != null && current <= range.minimum + range.resolution * 2) {
                    val safe = range.settingAtOrBelow(-6 * 256).coerceAtLeast(range.minimum)
                    if (!client.setVolume(unit.id, safe)) {
                        return "VOLUME_SET_FAILED：DAC 硬件音量无法调高"
                    }
                    val back = client.volume(unit.id)
                    if (back == null || back <= range.minimum + range.resolution * 2) {
                        return "VOLUME_SET_FAILED：DAC 硬件音量仍为静音"
                    }
                }
                volumeDb = client.volume(unit.id)
                volumeMode = "hardware"
            }
        }
        return null
    }

    /** 设置 DAC 硬件音量（1/256 dB）；固定 0 dB 模式同样走这里。 */
    fun setHardwareVolume(target: Int): String? {
        val unit = plan.function.featureUnitsAfter(plan.terminalLink)
            .firstOrNull { it.masterVolume }
            ?: return "DAC 没有可用的硬件音量控制"
        val range = client.volumeRange(unit.id) ?: return "DAC 未返回音量范围"
        val value = range.settingAtOrBelow(target)
        if (!client.setVolume(unit.id, value)) return "VOLUME_SET_FAILED：设置硬件音量失败"
        val back = client.volume(unit.id) ?: return "VOLUME_SET_FAILED：硬件音量回读失败"
        if (back > value + range.resolution) return "VOLUME_SET_FAILED：硬件音量回读不一致"
        volumeDb = back
        volumeMode = "hardware"
        return null
    }

    /** UAC2 时钟：解析 → 校验范围 → 设置 → 回读 → 有效性。 */
    private fun prepareClock(): String? {
        val resolution = client.resolveClock(plan.terminalLink)
        val source = resolution.source ?: return resolution.reason ?: "DAC 未声明时钟源"
        clockId = source.id
        val ranges = client.clockRates(source.id)
        if (ranges != null && ranges.none { plan.rateHz in it }) {
            return "FORMAT_UNSUPPORTED：DAC 时钟不支持 ${plan.rateHz} Hz"
        }
        // 只写时钟（bmControls = 10）无法回读；只读时钟只能沿用当前采样率。
        val current = if (source.frequencyReadable) client.clockRate(source.id) else null
        if (current != plan.rateHz) {
            if (!source.frequencyWritable) {
                return "CLOCK_SET_FAILED：DAC 时钟固定为 ${current ?: "未知"} Hz，无法切换到 ${plan.rateHz} Hz"
            }
            if (!client.setClockRate(source.id, plan.rateHz)) {
                return "CLOCK_SET_FAILED：无法把 DAC 时钟设置为 ${plan.rateHz} Hz"
            }
        }
        if (source.frequencyReadable) {
            val readBack = client.clockRate(source.id)
            if (readBack == null || readBack != plan.rateHz) {
                // 回读不符只记录不失败（Linux 同样只告警）：继续按请求值发包，避免整条直驱不可用。
                clockNote = "时钟回读 ${readBack ?: "无"} Hz（请求 ${plan.rateHz} Hz）"
            }
            readbackRate = readBack ?: plan.rateHz
        } else {
            // 只写时钟：没有回读可校验，按请求值记录（部分 XMOS / Cirrus 方案如此）。
            readbackRate = plan.rateHz
        }
        if (source.validityReadable) {
            // 慢设备需要时间锁定：轮询到有效为止，最多 5 秒。
            var valid: Boolean? = client.clockValid(source.id)
            var waited = 0
            while (valid == false && waited < CLOCK_VALID_TIMEOUT_MS) {
                Thread.sleep(50)
                waited += 50
                valid = client.clockValid(source.id)
            }
            clockValid = valid
            if (valid == false) return "CLOCK_NOT_VALID：DAC 时钟在 ${plan.rateHz} Hz 下未锁定"
        }
        return null
    }

    private fun interfaceWith(number: Int, alternate: Int): UsbInterface? {
        for (index in 0 until device.interfaceCount) {
            val candidate = runCatching { device.getInterface(index) }.getOrNull() ?: continue
            if (candidate.id == number && candidate.alternateSetting == alternate) return candidate
        }
        return null
    }

    /** 归还设备；返回 null 表示已完全归还，否则是仍需处理的原因。 */
    fun close(): String? {
        if (closed) return null
        closed = true
        running = false
        writer?.let { if (it !== Thread.currentThread()) runCatching { it.join(400) } }
        writer = null
        var problem: String? = null
        if (handle != 0L) {
            UsbDirect.nativeSetRunning(handle, false)
            UsbDirect.nativeMarkEndOfStream(handle)
            val stopped = UsbDirect.nativeStop(handle, 2000)
            // 即使 URB 回收超时也必须销毁句柄并关闭连接：内核会随 fd 关闭回收残留 URB，
            // 不让一次超时把 DAC 永久占住（否则下一次打开会报「设备被占用」）。
            UsbDirect.nativeDestroy(handle)
            handle = 0L
            if (!stopped) problem = "URB_TIMEOUT：等时 URB 未及时回收，已强制归还设备"
        }
        streamingInterface?.let { number ->
            runCatching { interfaceWith(number, 0)?.let(connection::setInterface) }
        }
        streamingInterface = null
        claimed.asReversed().forEach { number ->
            runCatching { interfaceWith(number, 0)?.let(connection::releaseInterface) }
        }
        claimed.clear()
        runCatching { connection.close() }
        return problem
    }

    /** 诊断信息：实际端点、协商格式、时钟、缓冲水位与传输状态。 */
    fun diagnostics(): Map<String, Any?> {
        val values = stats()
        return linkedMapOf<String, Any?>(
            // 写线程已判定失败时必须上报 failed：数据面还在补静音，framesDelivered 仍在增长，
            // 上层看门狗只有拿到这个状态才会原地重建会话，否则会一直无声到用户手动恢复。
            "state" to when {
                failureReason != null -> "failed"
                values?.get(UsbDirect.STAT_STATE)?.toInt() == UsbDirect.STATE_RUNNING -> "streaming"
                values?.get(UsbDirect.STAT_STATE)?.toInt() == UsbDirect.STATE_FAILED -> "failed"
                values?.get(UsbDirect.STAT_STATE)?.toInt() == UsbDirect.STATE_STOPPING ||
                    values?.get(UsbDirect.STAT_STATE)?.toInt() == UsbDirect.STATE_STOPPED -> "stopped"
                else -> "idle"
            },
            "reason" to (failureReason ?: ""),
            "protocol" to if (plan.function.version == 2) "uac2" else "uac1",
            "transport" to when {
                native -> "native"
                dop -> "dop"
                else -> "pcm"
            },
            "interfaceNumber" to plan.interfaceNumber,
            "altSetting" to plan.altSetting,
            "endpoint" to "0x%02x".format(plan.endpoint.address),
            "feedbackEndpoint" to (plan.feedbackEndpoint?.let { "0x%02x".format(it.address) } ?: ""),
            "syncType" to when (plan.endpoint.syncType) {
                1 -> "async"
                2 -> "adaptive"
                3 -> "sync"
                else -> "none"
            },
            "rate" to plan.rateHz,
            "bits" to plan.bitResolution,
            "wireBits" to plan.subslotBytes * 8,
            "channels" to plan.channels,
            "frameBytes" to plan.frameBytes,
            "maxPacketBytes" to plan.maxPacketBytes,
            "baseIntervalUs" to plan.baseIntervalUs,
            "packetsPerUrb" to plan.packetsPerUrb,
            "urbCount" to plan.urbCount,
            "clockId" to clockId,
            "requestedRate" to plan.rateHz,
            "readbackRate" to readbackRate,
            "clockValid" to (clockValid ?: true),
            "volumeMode" to volumeMode,
            "volumeDb" to (volumeDb ?: 0),
            "volumeRangeDb" to (volumeRange?.let { "${it.minimum / 256.0}..${it.maximum / 256.0}" } ?: ""),
            "muted" to (muted ?: false),
            "framesWritten" to (values?.get(UsbDirect.STAT_FRAMES_WRITTEN) ?: 0L),
            "framesDelivered" to (values?.get(UsbDirect.STAT_FRAMES_DELIVERED) ?: 0L),
            "framesLost" to (values?.get(UsbDirect.STAT_FRAMES_LOST) ?: 0L),
            "underrunFrames" to (values?.get(UsbDirect.STAT_UNDERRUN_FRAMES) ?: 0L),
            "packetErrorFrames" to (values?.get(UsbDirect.STAT_PACKET_ERROR_FRAMES) ?: 0L),
            "haltRecoveries" to (values?.get(UsbDirect.STAT_HALT_RECOVERIES) ?: 0L),
            "stuckRecoveries" to (values?.get(UsbDirect.STAT_STUCK_RECOVERIES) ?: 0L),
            "foreignUrbs" to (values?.get(UsbDirect.STAT_FOREIGN_URBS) ?: 0L),
            "relocks" to (values?.get(UsbDirect.STAT_RELOCKS) ?: 0L),
            "submitFailures" to (values?.get(UsbDirect.STAT_SUBMIT_FAILURES) ?: 0L),
            "urbsSubmitted" to (values?.get(UsbDirect.STAT_URBS_SUBMITTED) ?: 0L),
            "urbsCompleted" to (values?.get(UsbDirect.STAT_URBS_COMPLETED) ?: 0L),
            "urbErrors" to (values?.get(UsbDirect.STAT_URB_ERRORS) ?: 0L),
            "urbTimeouts" to (values?.get(UsbDirect.STAT_URB_TIMEOUTS) ?: 0L),
            "transportErrors" to (values?.get(UsbDirect.STAT_TRANSPORT_ERRORS) ?: 0L),
            "ringLevelFrames" to (values?.get(UsbDirect.STAT_RING_LEVEL_FRAMES) ?: 0L),
            "ringCapacityFrames" to (values?.get(UsbDirect.STAT_RING_CAPACITY_FRAMES) ?: 0L),
            "feedbackPackets" to (values?.get(UsbDirect.STAT_FEEDBACK_PACKETS) ?: 0L),
            "feedbackValid" to (values?.get(UsbDirect.STAT_FEEDBACK_VALID) ?: 0L),
            "feedbackRate" to ((values?.get(UsbDirect.STAT_FEEDBACK_RATE_Q16) ?: 0L) shr 16),
            "feedbackStaleMs" to (values?.get(UsbDirect.STAT_FEEDBACK_STALE_MS) ?: -1L),
            "lastErrno" to (values?.get(UsbDirect.STAT_LAST_ERRNO) ?: 0L),
        )
    }
}
