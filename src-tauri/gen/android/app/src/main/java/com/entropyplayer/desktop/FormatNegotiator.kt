package com.entropyplayer.desktop

import kotlin.math.max

/**
 * 端点格式协商：按源采样率 / 位深 / 声道请求 DAC 支持的 PCM 输出格式。
 *
 * 优先级：（速率精确 + 位深精确）>（速率精确 + 更大的容器位深）。
 * 异步端点必须带可用反馈端点；隐式反馈、多声道、非线性 PCM 一律拒绝并说明原因。
 *
 * 总线速率优先用 USBDEVFS_GET_SPEED；拿不到时按设备描述符的 bcdUSB 推断，
 * 并同时尝试高速与全速两种解释（取第一个能承载目标采样率的方案）。
 */
object FormatNegotiator {
    data class Plan(
        val function: UacDescriptors.Function,
        val interfaceNumber: Int,
        val altSetting: Int,
        val terminalLink: Int,
        val endpoint: UacDescriptors.Endpoint,
        val feedbackEndpoint: UacDescriptors.Endpoint?,
        val rateHz: Int,
        val channels: Int,
        val subslotBytes: Int,
        val bitResolution: Int,
        val frameBytes: Int,
        val maxPacketBytes: Int,
        val serviceIntervalUs: Int,
        val packetsPerUrb: Int,
        val urbCount: Int,
        val ringFrames: Int,
        val endpointSetsSampleRate: Boolean,
        val feedbackPacketBytes: Int,
        val feedbackIntervalUs: Int,
        val baseIntervalUs: Int,
        /** true = UAC2 RAW_DATA 原生 DSD（32-bit 槽）；false = 线性 PCM / DoP。 */
        val native: Boolean,
    )

    data class Result(val plan: Plan?, val reason: String?)

    private const val TARGET_URB_US = 8_000
    private const val TARGET_IN_FLIGHT_US = 96_000
    private const val MAX_PACKETS_PER_URB = 64
    /** PCM 环形缓冲时长：设备调度抖动时靠它兜底，避免等时包欠载（听感是断断续续）。 */
    private const val RING_MS_PCM = 700
    /** DoP / 原生 DSD 保持 300 ms，避免高码率 DSD 占用过多内存。 */
    private const val RING_MS_DSD = 300

    /**
     * 单个 URB 的缓冲字节上限。
     *
     * DSD 的单包数据量是 PCM 的几十倍：DSD256 DoP 约 529 字节/包，8 ms 一个 URB 就是 34 KB，
     * 而内核每次提交都要为整块缓冲分配并拷贝内存——实测这正是 DSD 大量 URB 提交失败
     * （errno 14 EFAULT）的诱因；同时一次失败就丢掉整块 8 ms 音频，听感上就是「滋」一声。
     * 因此高码率流按字节预算把 URB 切小（失败代价同步降到约 2 ms），PCM 单包只有几十字节，行为不变。
     */
    private const val MAX_URB_BYTES = 16 * 1024

    /** 在途 URB 上限：URB 切小后数量会上升，太多了内核等时调度反而吃紧（48 个时实测起播失败）。 */
    private const val MAX_URBS_IN_FLIGHT = 24

    /** DSD 流的单个 URB 时间预算：DSD64 每包只有 138 字节，字节预算不生效，
     *  仍按 8 ms 一个 URB 提交——实测这是 DSD64 卡顿而 DSD256（已切到 3.75 ms）流畅的原因。 */
    private const val TARGET_URB_US_DSD = 4_000

    /** 同时按「时间」和「字节数」预算决定每个 URB 装多少个等时包。 */
    private fun urbPackets(
        serviceIntervalUs: Int,
        frameBytes: Int,
        framesPerInterval: Long,
        dsd: Boolean = false,
    ): Int {
        val packetBytes = max(1L, framesPerInterval * frameBytes)
        val byBytes = max(1L, MAX_URB_BYTES.toLong() / packetBytes)
        val targetUs = if (dsd) TARGET_URB_US_DSD else TARGET_URB_US
        val byTime = max(1, targetUs / serviceIntervalUs)
        return minOf(byTime.toLong(), byBytes).coerceIn(1L, MAX_PACKETS_PER_URB.toLong()).toInt()
    }

    private const val SYNC_ASYNC = 1

    /** linkSpeed：USBDEVFS_GET_SPEED 的返回值（0 = 未知）；bcdUsb：设备描述符 bcdUSB。 */
    fun plan(
        functions: List<UacDescriptors.Function>,
        linkSpeed: Int,
        bcdUsb: Int,
        sourceRate: Int,
        sourceBits: Int,
        sourceChannels: Int,
        forceBaseIntervalUs: Int = 0,
        native: Boolean = false,
        dop: Boolean = false,
    ): Result {
        if (sourceRate <= 0 || sourceBits <= 0) return Result(null, "源格式无效")
        val baseIntervals = when {
            forceBaseIntervalUs > 0 -> listOf(forceBaseIntervalUs)
            linkSpeed == 2 -> listOf(1000)
            linkSpeed == 3 || linkSpeed == 5 || linkSpeed == 6 -> listOf(125)
            bcdUsb >= 0x0200 -> listOf(125, 1000)
            else -> listOf(1000, 125)
        }
        val channels = if (sourceChannels > 0) sourceChannels else 2
        if (native) {
            return planNative(functions, baseIntervals, sourceRate, channels)
        }
        val depths = listOf(sourceBits, 24, 32, 16).distinct().filter { it in 16..32 && it >= sourceBits }
        if (depths.isEmpty()) return Result(null, "源位深 $sourceBits bit 不在 16–32 bit 范围内")

        var lastReason = "DAC 没有可用的播放接口"
        for (baseIntervalUs in baseIntervals) {
            val payloadLimit = if (baseIntervalUs == 1000) 1023 else 1024
            for (function in functions) {
                if (function.version != 1 && function.version != 2) continue
                for (depth in depths) {
                    for (streaming in function.streamingInterfaces) {
                        for (alt in streaming.altSettings) {
                            val endpoint = alt.dataEndpoint ?: continue
                            if (!alt.isPlayback) continue
                            if (alt.formatType != 1 || !alt.linearPcm) {
                                lastReason = "DAC 备用设置不是线性 PCM Type I"
                                continue
                            }
                            if (alt.channels != channels) {
                                lastReason = "DAC 备用设置声道数 ${alt.channels} 与源 $channels 不一致"
                                continue
                            }
                            if (alt.bitResolution != depth || alt.subslotBytes !in 2..4) continue
                            if (!alt.carriesRate(sourceRate)) {
                                lastReason = "DAC 不支持 $sourceRate Hz"
                                continue
                            }
                            if (!endpoint.isIsochronous) {
                                lastReason = "DAC 播放端点不是等时端点"
                                continue
                            }
                            if (endpoint.usage == 2) {
                                lastReason = "DAC 使用隐式反馈，暂不支持"
                                continue
                            }
                            if (endpoint.syncType == SYNC_ASYNC && alt.feedbackEndpoint == null) {
                                lastReason = "DAC 异步端点没有可用反馈端点"
                                continue
                            }
                            val terminalLink = alt.terminalLink
                            if (terminalLink == null) {
                                lastReason = "DAC 未声明 USB 流的输出端点"
                                continue
                            }
                            val serviceIntervalUs = serviceInterval(baseIntervalUs, endpoint.interval)
                            val maxPacketBytes = minOf(
                                endpoint.maxBytesPerInterval,
                                payloadLimit * (1 + endpoint.additionalTransactions),
                            )
                            val frameBytes = alt.channels * alt.subslotBytes
                            val framesPerInterval = ceilDiv(sourceRate.toLong() * serviceIntervalUs, 1_000_000L)
                            if (framesPerInterval <= 0 || framesPerInterval * frameBytes > maxPacketBytes) {
                                lastReason = "DAC 端点包长不足以承载 $sourceRate Hz（每间隔 $framesPerInterval 帧 × $frameBytes 字节 > $maxPacketBytes 字节）"
                                continue
                            }
                            val packetsPerUrb = urbPackets(serviceIntervalUs, frameBytes, framesPerInterval, dop)
                            val urbUs = packetsPerUrb * serviceIntervalUs
                            val feedback = alt.feedbackEndpoint
                            return Result(
                                Plan(
                                    function = function,
                                    interfaceNumber = streaming.interfaceNumber,
                                    altSetting = alt.altSetting,
                                    terminalLink = terminalLink,
                                    endpoint = endpoint,
                                    feedbackEndpoint = feedback,
                                    rateHz = sourceRate,
                                    channels = alt.channels,
                                    subslotBytes = alt.subslotBytes,
                                    bitResolution = alt.bitResolution,
                                    frameBytes = frameBytes,
                                    maxPacketBytes = maxPacketBytes,
                                    serviceIntervalUs = serviceIntervalUs,
                                    packetsPerUrb = packetsPerUrb,
                                    urbCount = ceilDiv(TARGET_IN_FLIGHT_US.toLong(), urbUs.toLong()).toInt()
                                        .coerceIn(2, MAX_URBS_IN_FLIGHT),
                                    ringFrames = max(1, sourceRate * (if (dop) RING_MS_DSD else RING_MS_PCM) / 1000),
                                    endpointSetsSampleRate = alt.endpointSetsSampleRate,
                                    feedbackPacketBytes = feedback?.let { minOf(it.maxPacketBytes, 4).coerceAtLeast(3) } ?: 0,
                                    feedbackIntervalUs = feedback?.let { serviceInterval(baseIntervalUs, it.interval) } ?: 0,
                                    baseIntervalUs = baseIntervalUs,
                                    native = false,
                                ),
                                null,
                            )
                        }
                    }
                }
            }
        }
        return Result(null, lastReason)
    }

    /**
     * 原生 DSD（UAC2 RAW_DATA）协商。
     *
     * 只接受明确声明 bmFormats bit31 的 Type I 备用设置，且必须是 32-bit 槽
     * （XMOS 的通行做法：每帧每声道 32 个 DSD 位，容器率 = DSD 位率 / 32）。
     * 这条路径位精确，不做任何采样率回退。
     */
    private fun planNative(
        functions: List<UacDescriptors.Function>,
        baseIntervals: List<Int>,
        containerRate: Int,
        channels: Int,
    ): Result {
        var lastReason = "DAC 未声明原生 DSD（UAC2 RAW_DATA）备用设置"
        for (baseIntervalUs in baseIntervals) {
            val payloadLimit = if (baseIntervalUs == 1000) 1023 else 1024
            for (function in functions) {
                if (function.version != 2) {
                    lastReason = "UAC1 不支持原生 DSD（${function.version}）"
                    continue
                }
                for (streaming in function.streamingInterfaces) {
                    for (alt in streaming.altSettings) {
                        val endpoint = alt.dataEndpoint ?: continue
                        if (!alt.isPlayback) continue
                        if (alt.formatType != 1 || !alt.rawData) {
                            lastReason = "DAC 备用设置未声明 RAW_DATA（原生 DSD）"
                            continue
                        }
                        if (alt.channels != channels) {
                            lastReason = "DAC 原生 DSD 声道数 ${alt.channels} 与源 $channels 不一致"
                            continue
                        }
                        if (alt.subslotBytes != 4 || alt.bitResolution != 32) {
                            lastReason =
                                "DAC 原生 DSD 槽为 ${alt.subslotBytes * 8}/${alt.bitResolution} bit，暂只支持 32/32"
                            continue
                        }
                        if (!alt.carriesRate(containerRate)) {
                            lastReason = "DAC 不支持原生 DSD 容器率 $containerRate Hz"
                            continue
                        }
                        if (!endpoint.isIsochronous) {
                            lastReason = "DAC 播放端点不是等时端点"
                            continue
                        }
                        if (endpoint.usage == 2) {
                            lastReason = "DAC 使用隐式反馈，暂不支持"
                            continue
                        }
                        if (endpoint.syncType == SYNC_ASYNC && alt.feedbackEndpoint == null) {
                            lastReason = "DAC 异步端点没有可用反馈端点"
                            continue
                        }
                        val terminalLink = alt.terminalLink
                        if (terminalLink == null) {
                            lastReason = "DAC 未声明 USB 流的输出端点"
                            continue
                        }
                        val serviceIntervalUs = serviceInterval(baseIntervalUs, endpoint.interval)
                        val maxPacketBytes = minOf(
                            endpoint.maxBytesPerInterval,
                            payloadLimit * (1 + endpoint.additionalTransactions),
                        )
                        val frameBytes = alt.channels * alt.subslotBytes
                        val framesPerInterval = ceilDiv(containerRate.toLong() * serviceIntervalUs, 1_000_000L)
                        if (framesPerInterval <= 0 || framesPerInterval * frameBytes > maxPacketBytes) {
                            lastReason =
                                "DAC 端点包长不足以承载 $containerRate Hz 原生 DSD（每间隔 $framesPerInterval 帧 × $frameBytes 字节 > $maxPacketBytes 字节）"
                            continue
                        }
                        val packetsPerUrb = urbPackets(serviceIntervalUs, frameBytes, framesPerInterval, true)
                        val urbUs = packetsPerUrb * serviceIntervalUs
                        val feedback = alt.feedbackEndpoint
                        return Result(
                            Plan(
                                function = function,
                                interfaceNumber = streaming.interfaceNumber,
                                altSetting = alt.altSetting,
                                terminalLink = terminalLink,
                                endpoint = endpoint,
                                feedbackEndpoint = feedback,
                                rateHz = containerRate,
                                channels = alt.channels,
                                subslotBytes = alt.subslotBytes,
                                bitResolution = alt.bitResolution,
                                frameBytes = frameBytes,
                                maxPacketBytes = maxPacketBytes,
                                serviceIntervalUs = serviceIntervalUs,
                                packetsPerUrb = packetsPerUrb,
                                urbCount = ceilDiv(TARGET_IN_FLIGHT_US.toLong(), urbUs.toLong()).toInt()
                                    .coerceIn(2, MAX_URBS_IN_FLIGHT),
                                ringFrames = max(1, containerRate * RING_MS_DSD / 1000),
                                endpointSetsSampleRate = alt.endpointSetsSampleRate,
                                feedbackPacketBytes = feedback?.let { minOf(it.maxPacketBytes, 4).coerceAtLeast(3) } ?: 0,
                                feedbackIntervalUs = feedback?.let { serviceInterval(baseIntervalUs, it.interval) } ?: 0,
                                baseIntervalUs = baseIntervalUs,
                                native = true,
                            ),
                            null,
                        )
                    }
                }
            }
        }
        return Result(null, lastReason)
    }

    private fun serviceInterval(baseIntervalUs: Int, interval: Int): Int {
        if (interval <= 0) return baseIntervalUs
        // 全速：bInterval 以毫秒计；高速 / 超速：bInterval 是 2^(n-1) 个微帧。
        return if (baseIntervalUs == 1000) interval * 1000 else baseIntervalUs shl (interval - 1).coerceIn(0, 8)
    }

    private fun ceilDiv(value: Long, divisor: Long): Long = (value + divisor - 1) / divisor
}
