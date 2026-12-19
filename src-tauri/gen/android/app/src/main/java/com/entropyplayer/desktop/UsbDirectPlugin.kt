package com.entropyplayer.desktop

import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.hardware.usb.UsbConstants
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbDeviceConnection
import android.hardware.usb.UsbManager
import android.net.Uri
import android.os.Build
import android.webkit.WebView
import androidx.core.content.ContextCompat
import androidx.core.content.IntentCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.util.UUID
import java.util.concurrent.Executors

@InvokeArg
class UsbDirectOpenArgs {
    var rate: Int = 0
    var bits: Int = 0
    var channels: Int = 2
    /** true = 线上是 DoP 封装的 DSD 位流。 */
    var dop: Boolean = false
    /** true = UAC2 RAW_DATA 原生 DSD 位流（32-bit 槽）。 */
    var native: Boolean = false
    /** DAC 不支持请求采样率时是否允许改用设备支持的最高挡位（DSD 转 PCM / 普通 PCM）。 */
    var allowFallback: Boolean = false
}

@InvokeArg
class UsbDirectVolumeArgs {
    /** hardware = DAC 硬件音量；fixed = 固定 0 dB；digital = 应用侧数字音量（由 Rust 处理）。 */
    var mode: String = "hardware"
    var db: Double = 0.0
}

/**
 * 自研 UAC 直驱插件：绕过 Android 系统混音，直接向外接 USB DAC 建立专用输出链路。
 *
 * 命令：status / requestPermission / open / setVolume / close / diagnostics。
 * 任何失败都带可读原因返回；运行中失败经 window.__epUsbDirectLost 通知前端。
 */
@TauriPlugin
class UsbDirectPlugin(private val activity: Activity) : Plugin(activity) {
    private val usbManager = activity.getSystemService(UsbManager::class.java)
    private val lock = Any()
    private val control = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "usb-direct-control").apply { isDaemon = true }
    }
    private var webView: WebView? = null
    @Volatile private var session: UsbDirectSession? = null
    @Volatile private var lastReason: String = ""
    @Volatile private var lastDeviceName: String = ""
    private var currentDeviceId = -1

    private var permissionCallback: ((Boolean) -> Unit)? = null
    private var permissionDeviceId = -1

    private val permissionReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            val callback = permissionCallback ?: return
            val device = IntentCompat.getParcelableExtra(intent, UsbManager.EXTRA_DEVICE, UsbDevice::class.java)
            if (device == null || device.deviceId != permissionDeviceId) return
            permissionCallback = null
            permissionDeviceId = -1
            callback(intent.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false))
        }
    }

    private val detachReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            val device = IntentCompat.getParcelableExtra(intent, UsbManager.EXTRA_DEVICE, UsbDevice::class.java)
                ?: return
            if (device.deviceId != currentDeviceId) return
            val closing = synchronized(lock) {
                val current = session
                session = null
                currentDeviceId = -1
                current
            }
            if (closing != null) {
                val reason = closing.close() ?: "USB 声卡已断开"
                lastReason = reason
                notifyLost(reason)
            }
        }
    }

    private val attachReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            val device = IntentCompat.getParcelableExtra(intent, UsbManager.EXTRA_DEVICE, UsbDevice::class.java)
                ?: return
            if (!isAudioDevice(device)) return
            notifyAttached(displayName(device))
        }
    }

    /** 由「打开本应用来处理 USB 设备」启动时携带的设备名。 */
    private var pendingAttach: String? = null

    override fun load(webView: WebView) {
        this.webView = webView
        ContextCompat.registerReceiver(
            activity,
            permissionReceiver,
            IntentFilter(ACTION_PERMISSION).apply { addDataScheme(PERMISSION_SCHEME) },
            ContextCompat.RECEIVER_NOT_EXPORTED,
        )
        ContextCompat.registerReceiver(
            activity,
            detachReceiver,
            IntentFilter(UsbManager.ACTION_USB_DEVICE_DETACHED),
            ContextCompat.RECEIVER_NOT_EXPORTED,
        )
        ContextCompat.registerReceiver(
            activity,
            attachReceiver,
            IntentFilter(UsbManager.ACTION_USB_DEVICE_ATTACHED),
            ContextCompat.RECEIVER_NOT_EXPORTED,
        )
        // 由系统「用本应用处理该 USB 设备」启动：等页面就绪后提示已接管。
        val launch = activity.intent
        if (launch?.action == UsbManager.ACTION_USB_DEVICE_ATTACHED) {
            val device = IntentCompat.getParcelableExtra(launch, UsbManager.EXTRA_DEVICE, UsbDevice::class.java)
            if (device != null && isAudioDevice(device)) pendingAttach = displayName(device)
        }
        if (pendingAttach != null) {
            val name = pendingAttach
            pendingAttach = null
            webView.postDelayed({ name?.let(::notifyAttached) }, 1500)
        }
    }

    override fun onDestroy() {
        runCatching { activity.unregisterReceiver(permissionReceiver) }
        runCatching { activity.unregisterReceiver(detachReceiver) }
        runCatching { activity.unregisterReceiver(attachReceiver) }
        session?.close()
        session = null
        control.shutdownNow()
        webView = null
        super.onDestroy()
    }

    /* ---------------- 设备发现 ---------------- */

    private fun findDevice(): UsbDevice? {
        val devices = usbManager.deviceList.values.filter(::isAudioDevice)
        // 优先沿用上一次成功打开的 DAC，避免多设备 / 刚重插时抓到旧设备而报「被占用」。
        return devices.firstOrNull { it.deviceId == currentDeviceId }
            ?: devices.firstOrNull()
    }

    private fun isAudioDevice(device: UsbDevice): Boolean =
        device.deviceClass == UsbConstants.USB_CLASS_AUDIO ||
            (0 until device.interfaceCount).any { index ->
                runCatching { device.getInterface(index).interfaceClass }.getOrNull() ==
                    UsbConstants.USB_CLASS_AUDIO
            }

    private fun displayName(device: UsbDevice): String =
        device.productName?.takeIf { it.isNotBlank() }
            ?: device.manufacturerName?.takeIf { it.isNotBlank() }
            ?: "USB DAC"

    private fun activeConfiguration(device: UsbDevice, connection: android.hardware.usb.UsbDeviceConnection): Int {
        if (device.configurationCount <= 1) return device.getConfiguration(0).id
        val buffer = ByteArray(1)
        val read = connection.controlTransfer(0x80, 0x08, 0, 0, buffer, 1, 500)
        return if (read == 1 && buffer[0].toInt() != 0) buffer[0].toInt() and 0xFF else device.getConfiguration(0).id
    }

    /** 设备描述符的 bcdUSB（原始描述符以设备描述符开头：bLength(0) bDescriptorType(1) bcdUSB(2-3)）。 */
    private fun bcdUsb(raw: ByteArray?): Int {
        if (raw == null || raw.size < 4) return 0
        return (raw[2].toInt() and 0xFF) or ((raw[3].toInt() and 0xFF) shl 8)
    }

    /** 解析失败时把看到的内容说清楚，便于定位（长度 / 配置数 / 音频接口数 / 使用的配置值）。 */
    private fun describeRaw(raw: ByteArray?, configurationValue: Int): String {
        if (raw == null || raw.isEmpty()) return "rawDescriptors 为空"
        var configs = 0
        var audioInterfaces = 0
        var index = 0
        while (index + 1 < raw.size) {
            val length = raw[index].toInt() and 0xFF
            val type = raw[index + 1].toInt() and 0xFF
            if (length == 0) break
            if (type == 0x02) configs++
            if (type == 0x04 && index + 6 < raw.size && (raw[index + 5].toInt() and 0xFF) == 0x01) audioInterfaces++
            index += length
        }
        return "描述符 ${raw.size} 字节，配置 $configs 个，音频接口 $audioInterfaces 个，使用配置值 $configurationValue"
    }

    /* ---------------- 命令 ---------------- */

    @Command
    fun status(invoke: Invoke) {
        control.execute {
            val result = JSObject()
            val device = findDevice()
            if (device == null) {
                result.put("available", false)
                result.put("permission", false)
                result.put("reason", "NO_USB_DAC：未连接 USB 声卡")
                invoke.resolve(result)
                return@execute
            }
            result.put("deviceName", displayName(device))
            result.put("vid", device.vendorId)
            result.put("pid", device.productId)
            val permission = usbManager.hasPermission(device)
            result.put("permission", permission)
            result.put("available", permission)
            if (!permission) {
                result.put("reason", "USB_PERMISSION_REQUIRED：需要授予 USB 设备权限")
                invoke.resolve(result)
                return@execute
            }
            UsbDirect.libraryError?.let { error ->
                result.put("available", false)
                result.put("reason", "USB 直驱原生库不可用：$error")
                invoke.resolve(result)
                return@execute
            }
            val connection = runCatching { usbManager.openDevice(device) }.getOrNull()
            if (connection == null) {
                result.put("available", false)
                result.put("reason", "无法打开 USB 设备")
                invoke.resolve(result)
                return@execute
            }
            try {
                val raw = connection.rawDescriptors
                val configuration = activeConfiguration(device, connection)
                val functions = if (raw != null) {
                    UacDescriptors.parse(raw, configuration)
                } else {
                    emptyList()
                }
                if (functions.isEmpty()) {
                    result.put("available", false)
                    result.put("reason", "NOT_UAC：无法解析 USB 音频描述符（${describeRaw(raw, configuration)}）")
                } else {
                    val function = functions.first()
                    result.put("protocol", if (function.version == 2) "uac2" else "uac1")
                    result.put("bcdUsb", "0x%04x".format(bcdUsb(raw)))
                    result.put("busSpeed", UsbDirect.nativeBusSpeed(connection.fileDescriptor))
                    val rates = JSArray()
                    val bits = JSArray()
                    function.streamingInterfaces.flatMap { it.altSettings }
                        .filter { it.isPlayback }
                        .forEach { alt ->
                            alt.sampleRates?.forEach { rates.put(it) }
                            alt.rateRange?.let { range ->
                                rates.put(range.first)
                                rates.put(range.last)
                            }
                            if (alt.bitResolution > 0) bits.put(alt.bitResolution)
                        }
                    result.put("rates", rates)
                    result.put("bits", bits)
                    result.put("reason", "")
                }
            } finally {
                runCatching { connection.close() }
            }
            invoke.resolve(result)
        }
    }

    @Command
    fun requestPermission(invoke: Invoke) {
        val device = findDevice()
        if (device == null) {
            val result = JSObject()
            result.put("granted", false)
            result.put("reason", "NO_USB_DAC：未连接 USB 声卡")
            invoke.resolve(result)
            return
        }
        if (usbManager.hasPermission(device)) {
            val result = JSObject()
            result.put("granted", true)
            invoke.resolve(result)
            return
        }
        permissionCallback = { granted ->
            val result = JSObject()
            result.put("granted", granted)
            invoke.resolve(result)
        }
        permissionDeviceId = device.deviceId
        val uri = Uri.fromParts(PERMISSION_SCHEME, UUID.randomUUID().toString(), null)
        val mutable = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0
        val pending = PendingIntent.getBroadcast(
            activity,
            0,
            Intent(ACTION_PERMISSION, uri).setPackage(activity.packageName),
            mutable or PendingIntent.FLAG_ONE_SHOT,
        )
        try {
            usbManager.requestPermission(device, pending)
        } catch (error: Throwable) {
            permissionCallback = null
            permissionDeviceId = -1
            val result = JSObject()
            result.put("granted", false)
            result.put("reason", "USB 授权请求失败：${error.message}")
            invoke.resolve(result)
        }
    }

    @Command
    fun open(invoke: Invoke) {
        val args = invoke.parseArgs(UsbDirectOpenArgs::class.java)
        control.execute {
            synchronized(lock) {
                val reason = openLocked(args)
                val current = session
                if (reason != null || current == null) {
                    lastReason = reason ?: "USB 直驱启动失败"
                    invoke.reject(lastReason)
                } else {
                    lastReason = ""
                    val opened = current.opened()
                    val result = JSObject()
                    result.put("opened", true)
                    result.put("rate", opened.rate)
                    result.put("bits", opened.bits)
                    result.put("wireBits", opened.wireBits)
                    result.put("latencyMs", opened.latencyMs)
                    result.put("clockId", opened.clockId)
                    result.put("readbackRate", opened.readbackRate)
                    result.put("clockValid", opened.clockValid ?: true)
                    result.put("clockNote", opened.clockNote ?: "")
                    result.put("deviceName", lastDeviceName)
                    invoke.resolve(result)
                }
            }
        }
    }

    private fun openLocked(args: UsbDirectOpenArgs): String? {
        session?.close()
        session = null
        val device = findDevice() ?: return "NO_USB_DAC：未连接 USB 声卡"
        lastDeviceName = displayName(device)
        if (!usbManager.hasPermission(device)) return "USB_PERMISSION_REQUIRED：需要授予 USB 设备权限"
        UsbDirect.libraryError?.let { return "USB 直驱原生库不可用：$it" }
        var connection = openWithRetry(device) ?: return "无法打开 USB 设备"
        var owned = false
        try {
            val raw = connection.rawDescriptors ?: return "NOT_UAC：无法读取 USB 描述符"
            val configuration = activeConfiguration(device, connection)
            val functions = UacDescriptors.parse(raw, configuration)
            if (functions.isEmpty()) {
                connection.close()
                return "NOT_UAC：无法解析 USB 音频描述符（${describeRaw(raw, configuration)}）"
            }
            // 原生 DSD 不再按桥片白名单一票否决：只要描述符真的声明了 UAC2 RAW_DATA 备用设置，
            // 就允许尝试（实测节奏坦克 M3 不在旧白名单里，但 1bit 原生直出完全正常）。
            // 是否真的可用由后续协商与播放结果决定，失败仍会自动回退 DoP / PCM。
            val nativeTrusted = device.vendorId in NATIVE_DSD_VIDS
            val speed = UsbDirect.nativeBusSpeed(connection.fileDescriptor)
            val bcdUsb = bcdUsb(raw)
            // 总线速率拿不到时按 bcdUSB 猜一种解释，失败再试另一种（高速 / 全速）。
            val attempts = if (speed != 0) {
                listOf(0)
            } else if (bcdUsb >= 0x0200) {
                listOf(125, 1000)
            } else {
                listOf(1000, 125)
            }
            // 精确采样率优先；允许回退时再由高到低（必要时向上兜底）挑设备支持的挡位，
            // 避免「DAC 只支持 384k 而源是 352.8k」这类情况直接退回系统混音。
            val rates = rateCandidates(args.rate, args.allowFallback, functions)
            var lastFailure: String? = null
            for (rate in rates) {
                for (baseIntervalUs in attempts) {
                    val planned = FormatNegotiator.plan(
                        functions,
                        speed,
                        bcdUsb,
                        rate,
                        args.bits,
                        if (args.channels > 0) args.channels else 2,
                        baseIntervalUs,
                        args.native,
                        args.dop,
                    )
                    val plan = planned.plan
                    if (plan == null) {
                        lastFailure = if (args.native && !nativeTrusted) {
                            "${planned.reason}（桥片 VID 0x%04x 不在已验证名单内）".format(device.vendorId)
                        } else {
                            planned.reason
                        }
                        continue
                    }
                    val next = UsbDirectSession(device, connection, plan, args.dop, args.native) { reason ->
                        notifyLost(reason)
                    }
                    owned = true
                    val failure = next.start()
                    if (failure == null) {
                        session = next
                        currentDeviceId = device.deviceId
                        return null
                    }
                    next.close()
                    lastFailure = failure
                    owned = false
                    // 会话失败后连接已被关闭：换下一个挡位前必须重新打开设备。
                    connection = openWithRetry(device) ?: return "无法重新打开 USB 设备"
                }
            }
            runCatching { connection.close() }
            return lastFailure ?: "FORMAT_UNSUPPORTED：DAC 不支持该格式"
        } catch (error: Throwable) {
            if (!owned) runCatching { connection.close() }
            return error.message ?: error.javaClass.simpleName
        }
    }

    /**
     * 打开设备：上一路直驱刚归还时内核可能还没释放，退避重试几次再判失败，
     * 避免「刚切换输出就报设备被占用」。
     */
    private fun openWithRetry(device: UsbDevice): UsbDeviceConnection? {
        val delays = longArrayOf(150, 300, 600)
        var attempt = 0
        while (true) {
            val connection = usbManager.openDevice(device)
            if (connection != null) return connection
            if (attempt >= delays.size) return null
            Thread.sleep(delays[attempt])
            attempt++
        }
    }

    /**
     * 采样率候选列表：精确值优先；允许回退时先试同家族最近的高一档（保住全部带宽），
     * 再由高到低逐档下调。
     *
     * 只保留「至少有一个播放备用设置声明可承载」的挡位（UAC1 靠离散采样率表精确过滤；
     * UAC2 的时钟范围在会话里校验），最多尝试 [MAX_RATE_ATTEMPTS] 个，避免反复占用 DAC。
     */
    private fun rateCandidates(
        requested: Int,
        allowFallback: Boolean,
        functions: List<UacDescriptors.Function>,
    ): List<Int> {
        if (!allowFallback || requested <= 0) return listOf(requested)
        val ladder = RATE_LADDER.filter { rate ->
            functions.any { function ->
                function.streamingInterfaces.any { streaming ->
                    streaming.altSettings.any { alt ->
                        alt.isPlayback && alt.formatType == 1 && alt.linearPcm && alt.carriesRate(rate)
                    }
                }
            }
        }
        val higher = ladder.filter { it > requested }.sorted().take(1)
        val lower = ladder.filter { it < requested }.sortedDescending()
        return (listOf(requested) + higher + lower).distinct().take(MAX_RATE_ATTEMPTS)
    }

    @Command
    fun setVolume(invoke: Invoke) {
        val args = invoke.parseArgs(UsbDirectVolumeArgs::class.java)
        control.execute {
            val current = session
            val result = JSObject()
            if (current == null) {
                result.put("applied", false)
                result.put("reason", "USB 直驱未在运行")
                invoke.resolve(result)
                return@execute
            }
            when (args.mode) {
                "digital" -> {
                    result.put("applied", false)
                    result.put("reason", "数字音量由应用侧处理")
                }
                "fixed" -> {
                    val reason = current.setHardwareVolume(0)
                    result.put("applied", reason == null)
                    result.put("reason", reason ?: "")
                }
                else -> {
                    val reason = current.setHardwareVolume((args.db * 256).toInt())
                    result.put("applied", reason == null)
                    result.put("reason", reason ?: "")
                }
            }
            invoke.resolve(result)
        }
    }

    @Command
    fun close(invoke: Invoke) {
        control.execute {
            synchronized(lock) {
                val current = session
                session = null
                currentDeviceId = -1
                val reason = current?.close()
                val result = JSObject()
                result.put("closed", true)
                result.put("reason", reason ?: "")
                if (reason != null) lastReason = reason
                invoke.resolve(result)
            }
        }
    }

    @Command
    fun diagnostics(invoke: Invoke) {
        control.execute {
            val result = JSObject()
            // 与 open / close / 拔出回调共用同一把锁：避免读到正在销毁的会话。
            val snapshot = synchronized(lock) { session?.diagnostics() }
            if (snapshot == null) {
                result.put("state", "idle")
                result.put("reason", lastReason)
                invoke.resolve(result)
                return@execute
            }
            snapshot.forEach { (key, value) ->
                when (value) {
                    is Boolean -> result.put(key, value)
                    is Int -> result.put(key, value)
                    is Long -> result.put(key, value)
                    is Double -> result.put(key, value)
                    null -> result.put(key, "")
                    else -> result.put(key, value.toString())
                }
            }
            invoke.resolve(result)
        }
    }

    /* ---------------- 失败通知 ---------------- */

    private fun notifyLost(reason: String) {
        evaluate("window.__epUsbDirectLost && window.__epUsbDirectLost('${escape(reason)}')")
    }

    /** 插入 USB DAC：提示前端「已检测到设备」，便于立即探测能力并接管输出。 */
    private fun notifyAttached(deviceName: String) {
        evaluate("window.__epUsbAttached && window.__epUsbAttached('${escape(deviceName)}')")
    }

    private fun escape(text: String): String = text.replace("\\", "\\\\").replace("'", "\\'")

    private fun evaluate(script: String) {
        val target = webView ?: return
        activity.runOnUiThread {
            if (activity.isFinishing || activity.isDestroyed) return@runOnUiThread
            runCatching { target.evaluateJavascript(script, null) }
        }
    }

    private companion object {
        const val ACTION_PERMISSION = "com.entropyplayer.desktop.USB_DIRECT_PERMISSION"
        const val PERMISSION_SCHEME = "entropy-usb-direct-permission"
        /** 采样率回退梯：44.1k / 48k 两个家族的全部常见挡位。 */
        val RATE_LADDER = listOf(
            1_536_000, 1_411_200, 768_000, 705_600, 384_000, 352_800,
            192_000, 176_400, 96_000, 88_200, 48_000, 44_100,
        )
        const val MAX_RATE_ATTEMPTS = 7
        /**
         * 已知支持 UAC2 RAW_DATA 原生 DSD 的 USB 桥片厂商 ID：
         * XMOS / Thesycon / Amanero / Comtrue / Gustard(ESS) / HiBy / OPPO / Cayin 等。
         */
        val NATIVE_DSD_VIDS = setOf(
            0x20b1, // XMOS
            0x152a, // Thesycon（Topping / SMSL 等常见方案）
            0x16d0, // Amanero / MCS
            0x2fc6, // Comtrue
            0x292b, // Gustard / ESS 方案
            0xc502, // HiBy
            0x22d9, // OPPO
            0x25ce, // Cayin
            0x2ab6, // 常见 XMOS 定制
            0x23ba, // 常见音频桥片
        )
    }
}
