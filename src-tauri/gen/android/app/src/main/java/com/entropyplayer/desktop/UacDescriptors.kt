package com.entropyplayer.desktop

/**
 * 自研 USB Audio Class 描述符解析（UAC1 / UAC2）。
 *
 * 只解析播放链路需要的信息：AC 头、输入 / 输出终端、时钟源 / 选择器 / 倍频器、
 * Feature Unit、AS 备用设置（格式、端点、反馈端点、端点采样率控制）。
 */
object UacDescriptors {
    private const val DESC_CONFIG = 0x02
    private const val DESC_INTERFACE = 0x04
    private const val DESC_ENDPOINT = 0x05
    private const val CS_INTERFACE = 0x24
    private const val CS_ENDPOINT = 0x25

    private const val CLASS_AUDIO = 0x01
    private const val SUBCLASS_CONTROL = 0x01
    private const val SUBCLASS_STREAMING = 0x02

    private const val USB_STREAMING_TERMINAL = 0x0101

    data class Endpoint(
        val address: Int,
        val attributes: Int,
        val maxPacketBytes: Int,
        val interval: Int,
        val refresh: Int,
        val synchAddress: Int,
        /** 高速等时端点每个间隔的额外事务数（wMaxPacketSize bit 12:11）。 */
        val additionalTransactions: Int = 0,
    ) {
        val isOut: Boolean get() = address and 0x80 == 0
        val isIsochronous: Boolean get() = attributes and 0x03 == 0x01
        /** 0 = 数据，1 = 反馈，2 = 隐式反馈。 */
        val usage: Int get() = (attributes shr 4) and 0x03
        /** 0 = 无，1 = 异步，2 = 自适应，3 = 同步。 */
        val syncType: Int get() = (attributes shr 2) and 0x03
        val number: Int get() = address and 0x0F
        /** 每个服务间隔可承载的最大字节数。 */
        val maxBytesPerInterval: Int get() = maxPacketBytes * (1 + additionalTransactions)
    }

    data class AltSetting(
        val interfaceNumber: Int,
        val altSetting: Int,
        val terminalLink: Int?,
        val formatType: Int?,
        val linearPcm: Boolean,
        /** UAC2 RAW_DATA（bmFormats bit31）：原生 DSD 等非 PCM 位流。 */
        val rawData: Boolean,
        val channels: Int,
        val subslotBytes: Int,
        val bitResolution: Int,
        /** UAC1 离散采样率；连续范围用 rateRange；UAC2 为 null（由时钟在运行时给出）。 */
        val sampleRates: List<Int>?,
        val rateRange: IntRange?,
        val dataEndpoint: Endpoint?,
        val feedbackEndpoint: Endpoint?,
        val endpointSetsSampleRate: Boolean,
    ) {
        val isPlayback: Boolean get() = dataEndpoint?.isOut == true

        /** 该备用设置能否承载给定采样率（UAC2 需要时钟运行时确认，这里先放行）。 */
        fun carriesRate(rateHz: Int): Boolean {
            sampleRates?.let { return rateHz in it }
            rateRange?.let { return rateHz in it }
            return true
        }
    }

    data class Terminal(val id: Int, val type: Int, val clockId: Int?, val sourceId: Int? = null) {
        val isUsbStreaming: Boolean get() = type == USB_STREAMING_TERMINAL
    }

    data class FeatureUnit(
        val id: Int,
        val sourceId: Int,
        val masterMute: Boolean,
        val masterVolume: Boolean,
    )

    data class ClockSource(
        val id: Int,
        val attributes: Int,
        val frequencyReadable: Boolean,
        val frequencyWritable: Boolean,
        val validityReadable: Boolean,
    )

    data class ClockSelector(val id: Int, val inputs: List<Int>, val selectionReadable: Boolean)

    data class ClockMultiplier(val id: Int, val sourceId: Int)

    data class StreamingInterface(val interfaceNumber: Int, val altSettings: List<AltSetting>)

    data class Function(
        val version: Int,
        val controlInterface: Int,
        val inputTerminals: List<Terminal>,
        val outputTerminals: List<Terminal>,
        val clockSources: List<ClockSource>,
        val clockSelectors: List<ClockSelector>,
        val clockMultipliers: List<ClockMultiplier>,
        val featureUnits: List<FeatureUnit>,
        val streamingInterfaces: List<StreamingInterface>,
    ) {
        /** 该终端可用的时钟源（沿时钟选择器的全部输入展开）。 */
        fun clockSourcesFor(terminalLink: Int): List<ClockSource> {
            val first = inputTerminals.firstOrNull { it.id == terminalLink }?.clockId
                ?: outputTerminals.firstOrNull { it.id == terminalLink }?.clockId
                ?: return emptyList()
            val found = linkedSetOf<ClockSource>()
            val seen = mutableSetOf<Int>()
            fun visit(id: Int) {
                if (!seen.add(id)) return
                val source = clockSources.firstOrNull { it.id == id }
                if (source != null) {
                    found += source
                    return
                }
                clockSelectors.firstOrNull { it.id == id }?.inputs?.forEach(::visit)
                clockMultipliers.firstOrNull { it.id == id }?.let { visit(it.sourceId) }
            }
            visit(first)
            return found.toList()
        }

        /** 播放链路上位于 USB 输入终端之后的 Feature Unit。 */
        fun featureUnitsAfter(terminalLink: Int): List<FeatureUnit> {
            val sources = buildMap<Int, List<Int>> {
                outputTerminals.forEach { terminal -> terminal.sourceId?.let { put(terminal.id, listOf(it)) } }
                featureUnits.forEach { put(it.id, listOf(it.sourceId)) }
            }
            val reaches = mutableMapOf<Int, Boolean>()
            fun reachesLink(id: Int): Boolean {
                if (id == terminalLink) return true
                reaches[id]?.let { return it }
                reaches[id] = false
                return sources[id].orEmpty().any(::reachesLink).also { reaches[id] = it }
            }
            outputTerminals.filterNot { it.isUsbStreaming }.forEach { reachesLink(it.id) }
            return featureUnits.filter { reaches[it.id] == true }
        }
    }

    private class AltBuilder(val interfaceNumber: Int, val altSetting: Int) {
        var terminalLink: Int? = null
        var formatType: Int? = null
        var linearPcm = false
        var rawData = false
        var channels = 0
        var subslotBytes = 0
        var bitResolution = 0
        var sampleRates: List<Int>? = null
        var rateRange: IntRange? = null
        val endpoints = mutableListOf<Endpoint>()
        var dataEndpoint: Endpoint? = null
        var feedbackEndpoint: Endpoint? = null
        var endpointSetsSampleRate = false

        fun build(): AltSetting {
            // UAC1：数据端点用 bSynchAddress 指向反馈端点（按端点号匹配，方向相反）。
            val data = dataEndpoint
            if (feedbackEndpoint == null && data != null && data.synchAddress != 0) {
                val wanted = data.synchAddress and 0x0F
                feedbackEndpoint = endpoints.firstOrNull {
                    it.number == wanted && it.isOut != data.isOut && it.isIsochronous
                }
            }
            return AltSetting(
                interfaceNumber = interfaceNumber,
                altSetting = altSetting,
                terminalLink = terminalLink,
                formatType = formatType,
                linearPcm = linearPcm,
                rawData = rawData,
                channels = channels,
                subslotBytes = subslotBytes,
                bitResolution = bitResolution,
                sampleRates = sampleRates,
                rateRange = rateRange,
                dataEndpoint = dataEndpoint,
                feedbackEndpoint = feedbackEndpoint,
                endpointSetsSampleRate = endpointSetsSampleRate,
            )
        }
    }

    private class FunctionBuilder(val controlInterface: Int) {
        var version = 1
        val inputTerminals = mutableListOf<Terminal>()
        val outputTerminals = mutableListOf<Terminal>()
        val clockSources = mutableListOf<ClockSource>()
        val clockSelectors = mutableListOf<ClockSelector>()
        val clockMultipliers = mutableListOf<ClockMultiplier>()
        val featureUnits = mutableListOf<FeatureUnit>()
        val streaming = linkedMapOf<Int, MutableList<AltBuilder>>()

        fun build(): Function = Function(
            version = version,
            controlInterface = controlInterface,
            inputTerminals = inputTerminals,
            outputTerminals = outputTerminals,
            clockSources = clockSources,
            clockSelectors = clockSelectors,
            clockMultipliers = clockMultipliers,
            featureUnits = featureUnits,
            streamingInterfaces = streaming.map { (number, alts) ->
                StreamingInterface(number, alts.map { it.build() })
            },
        )
    }

    private fun u8(raw: ByteArray, index: Int): Int = raw[index].toInt() and 0xFF

    private fun u16(raw: ByteArray, index: Int): Int = u8(raw, index) or (u8(raw, index + 1) shl 8)

    private fun u24(raw: ByteArray, index: Int): Int =
        u8(raw, index) or (u8(raw, index + 1) shl 8) or (u8(raw, index + 2) shl 16)

    private fun u32(raw: ByteArray, index: Int): Int =
        u8(raw, index) or (u8(raw, index + 1) shl 8) or (u8(raw, index + 2) shl 16) or (u8(raw, index + 3) shl 24)

    /**
     * 解析指定配置里的所有音频功能。
     *
     * 配置描述符布局：bLength(0) bDescriptorType(1) wTotalLength(2-3) bNumInterfaces(4)
     * bConfigurationValue(5) …。wTotalLength 从配置描述符自身算起。
     */
    fun parse(raw: ByteArray, configurationValue: Int): List<Function> {
        var start = -1
        var end = 0
        var index = 0
        while (index + 1 < raw.size) {
            val length = u8(raw, index)
            val type = u8(raw, index + 1)
            if (length == 0) break
            if (type == DESC_CONFIG && index + 5 < raw.size && u8(raw, index + 5) == configurationValue) {
                start = index + length
                end = minOf(raw.size, index + u16(raw, index + 2))
                break
            }
            index += length
        }
        if (start < 0) {
            // 部分 ROM 的 rawDescriptors 只包含当前配置的接口 / 端点描述符（没有配置描述符本身）：
            // 此时直接解析整段缓冲。
            return parseRange(raw, 0, raw.size)
        }
        if (end <= start) return emptyList()
        return parseRange(raw, start, end)
    }

    private fun parseRange(raw: ByteArray, start: Int, end: Int): List<Function> {
        val functions = mutableListOf<FunctionBuilder>()
        var current: FunctionBuilder? = null
        var inControl = false
        var inStreaming = false
        var alt: AltBuilder? = null
        var lastEndpoint: Endpoint? = null
        var cursor = start
        while (cursor + 1 < end) {
            val length = u8(raw, cursor)
            val type = u8(raw, cursor + 1)
            if (length < 2 || cursor + length > raw.size) break
            when (type) {
                DESC_INTERFACE -> {
                    val number = u8(raw, cursor + 2)
                    val alternate = u8(raw, cursor + 3)
                    val cls = u8(raw, cursor + 5)
                    val subclass = u8(raw, cursor + 6)
                    inControl = cls == CLASS_AUDIO && subclass == SUBCLASS_CONTROL
                    inStreaming = cls == CLASS_AUDIO && subclass == SUBCLASS_STREAMING
                    alt = null
                    lastEndpoint = null
                    if (inControl) {
                        current = FunctionBuilder(number)
                        functions += current
                    } else if (inStreaming) {
                        val builder = current ?: FunctionBuilder(number).also {
                            current = it
                            functions += it
                        }
                        alt = AltBuilder(number, alternate)
                        builder.streaming.getOrPut(number) { mutableListOf() }.add(alt!!)
                    }
                }
                CS_INTERFACE -> {
                    val subtype = u8(raw, cursor + 2)
                    if (inControl) {
                        current?.let { readControl(it, subtype, raw, cursor, length) }
                    } else if (inStreaming) {
                        alt?.let { readStreaming(it, current?.version ?: 1, subtype, raw, cursor, length) }
                    }
                }
                DESC_ENDPOINT -> {
                    val rawMaxPacket = u16(raw, cursor + 4)
                    val endpoint = Endpoint(
                        address = u8(raw, cursor + 2),
                        attributes = u8(raw, cursor + 3),
                        maxPacketBytes = rawMaxPacket and 0x07FF,
                        interval = u8(raw, cursor + 6),
                        refresh = if (length > 7) u8(raw, cursor + 7) else 0,
                        synchAddress = if (length > 8) u8(raw, cursor + 8) else 0,
                        additionalTransactions = (rawMaxPacket shr 11) and 0x03,
                    )
                    lastEndpoint = endpoint
                    val builder = alt
                    if (builder != null) {
                        builder.endpoints += endpoint
                        if (endpoint.isOut) {
                            builder.dataEndpoint = endpoint
                        } else if (endpoint.isIsochronous && endpoint.usage == 1) {
                            builder.feedbackEndpoint = endpoint
                        }
                    }
                }
                CS_ENDPOINT -> {
                    // UAC1：端点是否接受采样率请求（EP_GENERAL 的 bmAttributes bit0）。
                    if (u8(raw, cursor + 2) == 0x01 && length > 3) {
                        val builder = alt
                        val endpoint = lastEndpoint
                        if (builder != null && endpoint != null && endpoint.isOut) {
                            builder.endpointSetsSampleRate = u8(raw, cursor + 3) and 0x01 == 1
                        }
                    }
                }
            }
            cursor += length
        }
        return functions.map { it.build() }
    }

    private fun readControl(builder: FunctionBuilder, subtype: Int, raw: ByteArray, at: Int, length: Int) {
        when (subtype) {
            0x01 -> if (length >= 5) {
                // AC 头：bcdADC 决定 UAC 版本。
                builder.version = if (u16(raw, at + 3) >= 0x0200) 2 else 1
            }
            0x02 -> if (length >= 8) {
                val id = u8(raw, at + 3)
                val type = u16(raw, at + 4)
                val clockId = if (builder.version == 2 && length >= 9) u8(raw, at + 7) else null
                builder.inputTerminals += Terminal(id, type, clockId)
            }
            0x03 -> if (length >= 8) {
                val id = u8(raw, at + 3)
                val type = u16(raw, at + 4)
                val sourceId = u8(raw, at + 7)
                val clockId = if (builder.version == 2 && length >= 9) u8(raw, at + 8) else null
                builder.outputTerminals += Terminal(id, type, clockId, sourceId)
            }
            0x06 -> if (length >= 7) {
                val id = u8(raw, at + 3)
                val source = u8(raw, at + 4)
                if (builder.version == 2) {
                    val master = u32(raw, at + 5)
                    builder.featureUnits += FeatureUnit(id, source, master and 0x01 != 0, master and 0x02 != 0)
                } else {
                    val master = u8(raw, at + 6)
                    builder.featureUnits += FeatureUnit(id, source, master and 0x01 != 0, master and 0x02 != 0)
                }
            }
            0x0A -> if (length >= 6) {
                val id = u8(raw, at + 3)
                val attributes = u8(raw, at + 4)
                val controls = u8(raw, at + 5)
                val frequency = controls and 0x03
                builder.clockSources += ClockSource(
                    id = id,
                    attributes = attributes,
                    // UAC2：00 = 不支持，01 = 只读，10 = 只写，11 = 读写。
                    frequencyReadable = frequency == 1 || frequency == 3,
                    frequencyWritable = frequency == 2 || frequency == 3,
                    validityReadable = (controls shr 2) and 0x03 != 0,
                )
            }
            0x0B -> if (length >= 6) {
                val id = u8(raw, at + 3)
                val pins = u8(raw, at + 4)
                val inputs = (0 until pins).mapNotNull { offset ->
                    val position = at + 5 + offset
                    if (position < raw.size) u8(raw, position) else null
                }
                val controlsAt = at + 5 + pins
                val selection = if (controlsAt < raw.size) u8(raw, controlsAt) and 0x03 else 0
                builder.clockSelectors += ClockSelector(id, inputs, selection == 1 || selection == 3)
            }
            0x0C -> if (length >= 5) {
                builder.clockMultipliers += ClockMultiplier(u8(raw, at + 3), u8(raw, at + 4))
            }
        }
    }

    private fun readStreaming(
        builder: AltBuilder,
        version: Int,
        subtype: Int,
        raw: ByteArray,
        at: Int,
        length: Int,
    ) {
        when (subtype) {
            0x01 -> if (version == 2) {
                // UAC2 AS General：bTerminalLink / bFormatType / bmFormats / bNrChannels。
                if (length >= 11) {
                    builder.terminalLink = u8(raw, at + 3)
                    builder.formatType = u8(raw, at + 5)
                    val formats = u32(raw, at + 6)
                    builder.linearPcm = formats and 0x01 != 0
                    // bit31 = RAW_DATA：原生 DSD（XMOS 等桥片用它声明非 PCM 位流）。
                    builder.rawData = (formats ushr 31) and 0x01 == 1
                    builder.channels = u8(raw, at + 10)
                }
            } else if (length >= 6) {
                // UAC1 AS General：bTerminalLink / wFormatTag。
                builder.terminalLink = u8(raw, at + 3)
                builder.linearPcm = u16(raw, at + 5) == 0x0001
            }
            0x02 -> if (version == 2) {
                // UAC2 Format Type I：bFormatType / bSubframeSize / bBitResolution。
                if (length >= 6) {
                    builder.formatType = u8(raw, at + 3)
                    builder.subslotBytes = u8(raw, at + 4)
                    builder.bitResolution = u8(raw, at + 5)
                }
            } else if (length >= 8) {
                // UAC1 Format Type I：声道数 / 子帧大小 / 位深 / 采样率表。
                builder.formatType = u8(raw, at + 3)
                builder.channels = u8(raw, at + 4)
                builder.subslotBytes = u8(raw, at + 5)
                builder.bitResolution = u8(raw, at + 6)
                val freqType = u8(raw, at + 7)
                if (freqType == 0) {
                    if (length >= 14) {
                        val min = u24(raw, at + 8)
                        val max = u24(raw, at + 11)
                        if (min > 0 && max >= min) builder.rateRange = min..max
                    }
                } else {
                    val rates = mutableListOf<Int>()
                    for (index in 0 until freqType) {
                        val position = at + 8 + index * 3
                        if (position + 2 >= raw.size) break
                        val rate = u24(raw, position)
                        if (rate > 0) rates += rate
                    }
                    if (rates.isNotEmpty()) builder.sampleRates = rates
                }
            }
        }
    }
}
