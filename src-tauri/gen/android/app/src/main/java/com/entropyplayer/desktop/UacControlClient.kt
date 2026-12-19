package com.entropyplayer.desktop

import android.hardware.usb.UsbDeviceConnection

/**
 * UAC 控制请求（UAC1 / UAC2）：时钟源、时钟选择器、Feature Unit 音量与静音。
 *
 * 所有请求都要求目标接口已被占用；失败一律如实返回，不吞异常。
 */
class UacControlClient(
    private val connection: UsbDeviceConnection,
    private val function: UacDescriptors.Function,
) {
    private val controlInterface = function.controlInterface

    data class ClockResolution(val source: UacDescriptors.ClockSource?, val reason: String?)

    data class VolumeRange(val minimum: Int, val maximum: Int, val resolution: Int) {
        fun settingAtOrBelow(target: Int): Int {
            val limited = target.coerceIn(minimum, maximum)
            if (resolution <= 0) return limited
            return minimum + (limited - minimum) / resolution * resolution
        }
    }

    /* ---------------- 基础请求 ---------------- */

    private fun read(request: Int, control: Int, entityId: Int, length: Int): ByteArray? {
        val buffer = ByteArray(length)
        val read = connection.controlTransfer(
            TO_HOST, request, control shl 8, entityId shl 8 or controlInterface, buffer, length, TIMEOUT_MS,
        )
        return if (read == length) buffer else null
    }

    private fun write(control: Int, entityId: Int, value: Int, length: Int): Boolean {
        val body = ByteArray(length) { (value shr (8 * it)).toByte() }
        return connection.controlTransfer(
            TO_DEVICE, SET_CUR, control shl 8, entityId shl 8 or controlInterface, body, length, TIMEOUT_MS,
        ) == length
    }

    private fun readCur(control: Int, entityId: Int, length: Int): Long? {
        val answer = read(CUR, control, entityId, length) ?: return null
        var value = 0L
        for (index in 0 until length) value = value or ((answer[index].toLong() and 0xFF) shl (8 * index))
        return value
    }

    private fun readRange(control: Int, entityId: Int, size: Int): List<List<Long>>? {
        val count = read(RANGE, control, entityId, 2)?.let {
            (it[0].toInt() and 0xFF) or ((it[1].toInt() and 0xFF) shl 8)
        } ?: return null
        if (count !in 1..MAX_SUBRANGES) return null
        val length = 2 + count * 3 * size
        val answer = read(RANGE, control, entityId, length) ?: return null
        val reported = (answer[0].toInt() and 0xFF) or ((answer[1].toInt() and 0xFF) shl 8)
        if (reported != count) return null
        return List(count) { index ->
            List(3) { part ->
                var value = 0L
                val offset = 2 + (index * 3 + part) * size
                for (byte in 0 until size) {
                    value = value or ((answer[offset + byte].toLong() and 0xFF) shl (8 * byte))
                }
                value
            }
        }
    }

    /* ---------------- UAC2 时钟 ---------------- */

    /** 沿「时钟选择器 → 当前输入 → 时钟源」找到真正生效的时钟源。 */
    fun resolveClock(terminalLink: Int): ClockResolution {
        val first = function.inputTerminals.firstOrNull { it.id == terminalLink }?.clockId
            ?: function.outputTerminals.firstOrNull { it.id == terminalLink }?.clockId
            ?: return ClockResolution(null, "DAC 未声明流端点使用的时钟")
        return resolveClockEntity(first, mutableSetOf())
    }

    private fun resolveClockEntity(id: Int, seen: MutableSet<Int>): ClockResolution {
        if (!seen.add(id)) return ClockResolution(null, "DAC 时钟实体存在环路")
        function.clockSources.firstOrNull { it.id == id }?.let { return ClockResolution(it, null) }
        val selector = function.clockSelectors.firstOrNull { it.id == id }
        if (selector != null) {
            val pin = when {
                selector.selectionReadable -> selectorInput(selector.id)
                selector.inputs.size == 1 -> 1
                else -> null
            } ?: return ClockResolution(null, "DAC 时钟选择器 ${selector.id} 无法读取当前输入")
            val input = selector.inputs.getOrNull(pin - 1)
                ?: return ClockResolution(null, "DAC 时钟选择器 ${selector.id} 返回了无效输入 $pin")
            return resolveClockEntity(input, seen)
        }
        val multiplier = function.clockMultipliers.firstOrNull { it.id == id }
        if (multiplier != null) return ClockResolution(null, "DAC 使用了不支持的时钟倍频器")
        return ClockResolution(null, "DAC 未声明时钟实体 $id")
    }

    fun selectorInput(selectorId: Int): Int? =
        readCur(CLOCK_SELECTOR_CONTROL, selectorId, 1)?.toInt()?.takeIf { it >= 1 }

    /** 时钟源支持的采样率范围（Hz）；设备不回应 RANGE 时返回 null。 */
    fun clockRates(sourceId: Int): List<IntRange>? =
        readRange(SAM_FREQ_CONTROL, sourceId, 4)?.mapNotNull { (minimum, maximum, resolution) ->
            val min = minimum.toInt()
            val max = maximum.toInt()
            val step = resolution.toInt()
            if (min <= 0 || max < min || step < 0) null else min..max
        }

    fun clockRate(sourceId: Int): Int? =
        readCur(SAM_FREQ_CONTROL, sourceId, 4)?.takeIf { it in 1..Int.MAX_VALUE.toLong() }?.toInt()

    fun setClockRate(sourceId: Int, rateHz: Int): Boolean = write(SAM_FREQ_CONTROL, sourceId, rateHz, 4)

    fun clockValid(sourceId: Int): Boolean? = readCur(CLOCK_VALID_CONTROL, sourceId, 1)?.let { it != 0L }

    /* ---------------- UAC1 端点采样率 ---------------- */

    fun endpointSampleRate(endpointAddress: Int): Int? {
        val answer = ByteArray(3)
        val read = connection.controlTransfer(
            TO_HOST_ENDPOINT, if (function.version == 2) CUR else GET_CUR, SAM_FREQ_VALUE, endpointAddress,
            answer, 3, TIMEOUT_MS,
        )
        if (read != 3) return null
        return (answer[0].toInt() and 0xFF) or ((answer[1].toInt() and 0xFF) shl 8) or
            ((answer[2].toInt() and 0xFF) shl 16)
    }

    fun setEndpointSampleRate(endpointAddress: Int, rateHz: Int): Boolean {
        val body = byteArrayOf(rateHz.toByte(), (rateHz shr 8).toByte(), (rateHz shr 16).toByte())
        return connection.controlTransfer(
            TO_DEVICE_ENDPOINT, if (function.version == 2) SET_CUR else SET_CUR_ENDPOINT, SAM_FREQ_VALUE,
            endpointAddress, body, 3, TIMEOUT_MS,
        ) == 3
    }

    /* ---------------- Feature Unit 音量 / 静音 ---------------- */

    fun mute(unitId: Int): Boolean? = readCur(MUTE_CONTROL, unitId, 1)?.let { it != 0L }

    fun setMute(unitId: Int, muted: Boolean): Boolean = write(MUTE_CONTROL, unitId, if (muted) 1 else 0, 1)

    fun volume(unitId: Int): Int? = readCur(VOLUME_CONTROL, unitId, 2)?.let {
        // 16 位有符号，单位 1/256 dB。
        val raw = (it and 0xFFFF).toInt()
        if (raw >= 0x8000) raw - 0x10000 else raw
    }

    fun setVolume(unitId: Int, value: Int): Boolean = write(VOLUME_CONTROL, unitId, value and 0xFFFF, 2)

    fun volumeRange(unitId: Int): VolumeRange? {
        if (function.version == 2) {
            val ranges = readRange(VOLUME_CONTROL, unitId, 2) ?: return null
            val (minimum, maximum, resolution) = ranges.first()
            val min = minimum.toInt().let { if (it >= 0x8000) it - 0x10000 else it }
            val max = maximum.toInt().let { if (it >= 0x8000) it - 0x10000 else it }
            val step = resolution.toInt()
            if (min >= max || step <= 0) return null
            return VolumeRange(min, max, step)
        }
        val minimum = readFeature(GET_MIN, VOLUME_CONTROL, unitId)?.toInt() ?: return null
        val maximum = readFeature(GET_MAX, VOLUME_CONTROL, unitId)?.toInt() ?: return null
        val resolution = readFeature(GET_RES, VOLUME_CONTROL, unitId)?.toInt() ?: return null
        if (minimum >= maximum || resolution <= 0) return null
        return VolumeRange(minimum, maximum, resolution)
    }

    private fun readFeature(request: Int, control: Int, unitId: Int): Short? {
        val answer = read(request, control, unitId, 2) ?: return null
        val raw = (answer[0].toInt() and 0xFF) or ((answer[1].toInt() and 0xFF) shl 8)
        return (if (raw >= 0x8000) raw - 0x10000 else raw).toShort()
    }

    private companion object {
        const val TIMEOUT_MS = 500
        const val MAX_SUBRANGES = 64

        const val TO_DEVICE = 0x21
        const val TO_HOST = 0xA1
        const val TO_DEVICE_ENDPOINT = 0x22
        const val TO_HOST_ENDPOINT = 0xA2

        const val SET_CUR = 0x01
        const val SET_CUR_ENDPOINT = 0x01
        const val CUR = 0x01
        const val GET_CUR = 0x81
        const val RANGE = 0x02
        const val GET_MIN = 0x82
        const val GET_MAX = 0x83
        const val GET_RES = 0x84

        const val SAM_FREQ_CONTROL = 0x01
        const val CLOCK_VALID_CONTROL = 0x02
        const val CLOCK_SELECTOR_CONTROL = 0x01
        const val MUTE_CONTROL = 0x01
        const val VOLUME_CONTROL = 0x02
        const val SAM_FREQ_VALUE = 0x0100
    }
}
