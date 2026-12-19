//! 自研 UAC 直驱的 Rust 侧：插件注册、状态机、PCM 桥（JNI）、Watchdog 与回退契约。
//!
//! 链路：Rust 解码（FFmpeg → 整数 PCM 环形缓冲）→ JNI → Kotlin 写线程 →
//! 自研 C++ 等时数据面 → USB DAC。完全绕开 AudioFlinger 与厂商 HAL。

#[cfg(target_os = "android")]
mod imp {
    use std::path::Path;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, Instant};

    use tauri::plugin::PluginHandle;
    use tauri::{plugin::Builder as PluginBuilder, Emitter, Runtime};

    use entropy_output::DirectHandle;

    type Runner = Box<
        dyn Fn(&str, serde_json::Value) -> Result<serde_json::Value, String> + Send + Sync + 'static,
    >;

    static PLUGIN: OnceLock<Runner> = OnceLock::new();
    static DECODER: OnceLock<DirectHandle> = OnceLock::new();
    /// 向前端广播直驱失效事件（运行时无关，避免把 AppHandle<R> 存进全局）。
    static EMIT: OnceLock<Box<dyn Fn(&str) + Send + Sync>> = OnceLock::new();
    static ENABLED: AtomicBool = AtomicBool::new(false);
    /// 连续失败次数：达到 2 次后不再自动重试（避免每次起播先静音再回退）。
    static FAILURES: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    /// 上一次 status 探测确认「设备已连接且已授权」；只有就绪时才尝试直驱。
    static READY: AtomicBool = AtomicBool::new(false);
    /// 最近一次失败对应的曲目 key；换曲后允许重新尝试直驱（DSD/MQA 互不影响）。
    static FAILED_KEY: OnceLock<Mutex<Option<String>>> = OnceLock::new();
    static ACTIVE: AtomicBool = AtomicBool::new(false);
    static LAST_ERROR: OnceLock<Mutex<String>> = OnceLock::new();
    static LOST: OnceLock<Mutex<Option<String>>> = OnceLock::new();
    static CURRENT: OnceLock<Mutex<Option<Loaded>>> = OnceLock::new();
    /// 串行化 open / close：Watchdog 重启与播放线程的强制重开不能同时操作同一个 DAC。
    static START_LOCK: Mutex<()> = Mutex::new(());
    /// 最近一次能力探测结果（诊断页在没有会话时也要能看到为什么没尝试直驱）。
    static LAST_STATUS: OnceLock<Mutex<Option<serde_json::Value>>> = OnceLock::new();

    #[derive(Clone, Debug)]
    pub struct Started {
        pub rate: u32,
        pub display_bits: u32,
        pub wire_bits: u32,
        /// DAC 名称（信号路径 / 诊断页展示真实端口）。
        pub device_name: String,
    }

    #[derive(Clone)]
    struct Loaded {
        key: String,
        path: std::path::PathBuf,
        /// 请求的采样率（与上层传入值比较，避免回退后每次同步都重开会话）。
        requested_rate: u32,
        /// DAC 实际接受的采样率（可能因回退而低于请求值）。
        rate: u32,
        source_bits: u32,
        display_bits: u32,
        wire_bits: u32,
        channels: u32,
        #[allow(dead_code)]
        device_name: String,
        latency_ms: u64,
        /// true = DSD DoP 封装的 24-bit 载波；false = 普通 PCM。
        dop: bool,
        /// true = UAC2 RAW_DATA 原生 DSD 位流（false 且 dop = false 时为 PCM）。
        native: bool,
        /// DAC 不支持请求采样率时是否允许改用设备支持的最高挡位。
        allow_rate_fallback: bool,
    }

    /// 注册 USB 直驱 Tauri 插件。
    pub fn init<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
        PluginBuilder::new("usb-direct")
            .setup(|app, api| {
                let handle: PluginHandle<R> =
                    api.register_android_plugin("com.entropyplayer.desktop", "UsbDirectPlugin")?;
                let _ = PLUGIN.set(Box::new(move |method, payload| {
                    handle
                        .run_mobile_plugin::<serde_json::Value>(method, payload)
                        .map_err(|error| error.to_string())
                }));
                let _ = DECODER.set(DirectHandle::spawn());
                let _ = LAST_ERROR.set(Mutex::new(String::new()));
                let _ = LOST.set(Mutex::new(None));
                let _ = CURRENT.set(Mutex::new(None));
                let _ = FAILED_KEY.set(Mutex::new(None));
                let _ = LAST_STATUS.set(Mutex::new(None));
                let emitter = app.clone();
                let _ = EMIT.set(Box::new(move |reason: &str| {
                    let _ = emitter.emit("usb_direct_lost", reason.to_string());
                }));
                std::thread::Builder::new()
                    .name("usb-direct-watchdog".into())
                    .spawn(watchdog)?;
                Ok(())
            })
            .build()
    }

    fn call(method: &str, payload: serde_json::Value) -> Result<serde_json::Value, String> {
        let runner = PLUGIN.get().ok_or_else(|| "USB 直驱桥未初始化".to_string())?;
        runner(method, payload)
    }

    fn set_error(message: impl Into<String>) {
        if let Some(slot) = LAST_ERROR.get() {
            *slot
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = message.into();
        }
    }

    fn error_text() -> String {
        LAST_ERROR
            .get()
            .map(|slot| {
                slot.lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .clone()
            })
            .unwrap_or_default()
    }

    /// 是否已开启 USB 直驱。
    pub fn enabled() -> bool {
        ENABLED.load(Ordering::SeqCst)
    }

    /// DAC 是否已授权并初始化完成。
    pub fn ready() -> bool {
        READY.load(Ordering::SeqCst)
    }

    /// 直驱是否正在输出音频。
    pub fn active() -> bool {
        ACTIVE.load(Ordering::SeqCst)
            && DECODER
                .get()
                .map(DirectHandle::is_active)
                .unwrap_or(false)
    }

    /// 直驱当前播放位置（毫秒）。
    pub fn position_ms() -> u64 {
        DECODER.get().map(DirectHandle::position_ms).unwrap_or(0)
    }

    /// 取走一次播放结束事件。
    pub fn take_ended() -> bool {
        DECODER.get().map(DirectHandle::take_ended).unwrap_or(false)
    }

    /// 解码器一帧都没产出（FFmpeg 起不来 / 参数不被支持）：必须回退共享输出。
    pub fn decoder_stalled() -> bool {
        DECODER.get().map(DirectHandle::stalled).unwrap_or(false)
    }

    /// 返回直驱解码器的错误信息。
    pub fn decoder_error() -> String {
        DECODER.get().map(DirectHandle::decoder_error).unwrap_or_default()
    }

    /// 开启或关闭 USB 直驱。
    pub fn set_enabled(enabled: bool) {
        ENABLED.store(enabled, Ordering::SeqCst);
        if enabled {
            set_error("");
            FAILURES.store(0, Ordering::SeqCst);
            READY.store(false, Ordering::SeqCst);
        } else {
            shutdown();
        }
    }

    /// 取走一次「直驱已失效，需要回退共享输出」的事件。
    pub fn take_lost() -> Option<String> {
        LOST.get().and_then(|slot| {
            slot.lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .take()
        })
    }

    fn mark_lost(reason: &str) {
        if let Some(slot) = LOST.get() {
            *slot
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(reason.to_string());
        }
        if let Some(emit) = EMIT.get() {
            emit(reason);
        }
    }

    /// 启动 USB 直驱会话。
    #[allow(clippy::too_many_arguments)]
    pub fn start(
        path: &Path,
        start_ms: u64,
        rate: u32,
        bits: u32,
        channels: u32,
        key: &str,
        force: bool,
        dop: bool,
        native: bool,
        allow_rate_fallback: bool,
    ) -> Result<Started, String> {
        let _guard = START_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        start_locked(
            path,
            start_ms,
            rate,
            bits,
            channels,
            key,
            force,
            dop,
            native,
            allow_rate_fallback,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn start_locked(
        path: &Path,
        start_ms: u64,
        rate: u32,
        bits: u32,
        channels: u32,
        key: &str,
        force: bool,
        dop: bool,
        native: bool,
        allow_rate_fallback: bool,
    ) -> Result<Started, String> {
        {
            let current = CURRENT
                .get()
                .ok_or_else(|| "USB 直驱状态未初始化".to_string())?
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(loaded) = current.as_ref() {
                let decoder_running = DECODER
                    .get()
                    .map(|decoder| decoder.is_active() && !decoder.is_finished())
                    .unwrap_or(false);
                if !force
                    && loaded.key == key
                    && loaded.requested_rate == rate
                    && loaded.source_bits == bits
                    && loaded.dop == dop
                    && loaded.native == native
                    && decoder_running
                {
                    return Ok(Started {
                        rate: loaded.rate,
                        display_bits: loaded.display_bits,
                        wire_bits: loaded.wire_bits,
                        device_name: loaded.device_name.clone(),
                    });
                }
            }
        }
        shutdown_locked();
        // 关键：先把环形缓冲重新置为「打开但无数据」，Kotlin 写线程才能等待数据。
        if let Some(decoder) = DECODER.get() {
            decoder.prepare();
        }
        let opened = match call(
            "open",
            serde_json::json!({
                "rate": rate,
                "bits": bits,
                "channels": channels,
                "dop": dop,
                "native": native,
                "allowFallback": allow_rate_fallback,
            }),
        ) {
            Ok(value) => value,
            Err(error) => {
                let _ = call("close", serde_json::json!({}));
                set_error(error.clone());
                FAILURES.fetch_add(1, Ordering::SeqCst);
                set_failed_key(key);
                READY.store(false, Ordering::SeqCst);
                return Err(error);
            }
        };
        if opened.get("opened").and_then(|value| value.as_bool()) != Some(true) {
            let reason = opened
                .get("reason")
                .and_then(|value| value.as_str())
                .unwrap_or("USB 直驱未打开")
                .to_string();
            let _ = call("close", serde_json::json!({}));
            set_error(reason.clone());
            FAILURES.fetch_add(1, Ordering::SeqCst);
            set_failed_key(key);
            READY.store(false, Ordering::SeqCst);
            return Err(reason);
        }
        let actual_rate = opened
            .get("rate")
            .and_then(|value| value.as_u64())
            .unwrap_or(rate as u64) as u32;
        let display_bits = opened
            .get("bits")
            .and_then(|value| value.as_u64())
            .unwrap_or(bits as u64) as u32;
        let wire_bits = opened
            .get("wireBits")
            .and_then(|value| value.as_u64())
            .unwrap_or(display_bits as u64) as u32;
        let latency_ms = opened
            .get("latencyMs")
            .and_then(|value| value.as_u64())
            .unwrap_or(300);
        let device_name = opened
            .get("deviceName")
            .and_then(|value| value.as_str())
            .unwrap_or("USB DAC")
            .to_string();
        let decoder = DECODER
            .get()
            .ok_or_else(|| "USB 直驱解码器未初始化".to_string())?;
        let loaded = if dop || native {
            decoder.load_dsd(
                path,
                start_ms,
                actual_rate,
                wire_bits,
                latency_ms,
                channels.clamp(1, 2) as u16,
                native,
            )
        } else {
            decoder.load(
                path,
                start_ms,
                actual_rate,
                wire_bits,
                latency_ms,
                channels.clamp(1, 2) as u16,
            )
        };
        if let Err(error) = loaded {
            let _ = call("close", serde_json::json!({}));
            decoder.stop();
            set_error(error.message.clone());
            FAILURES.fetch_add(1, Ordering::SeqCst);
            set_failed_key(key);
            READY.store(false, Ordering::SeqCst);
            return Err(error.message);
        }
        if let Some(slot) = CURRENT.get() {
            *slot
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(Loaded {
                key: key.to_string(),
                path: path.to_path_buf(),
                requested_rate: rate,
                rate: actual_rate,
                source_bits: bits,
                display_bits,
                wire_bits,
                device_name: device_name.clone(),
                latency_ms,
                dop,
                native,
                channels,
                allow_rate_fallback,
            });
        }
        ACTIVE.store(true, Ordering::SeqCst);
        FAILURES.store(0, Ordering::SeqCst);
        if let Some(slot) = FAILED_KEY.get() {
            *slot
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
        }
        set_error("");
        Ok(Started {
            rate: actual_rate,
            display_bits,
            wire_bits,
            device_name,
        })
    }

    /// 归还设备：先让 Kotlin 停掉写线程并回收 URB，再关闭 Rust 环形缓冲。
    pub fn shutdown() {
        let _guard = START_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        shutdown_locked();
    }

    fn shutdown_locked() {
        if ACTIVE.swap(false, Ordering::SeqCst) {
            let _ = call("close", serde_json::json!({}));
        }
        if let Some(decoder) = DECODER.get() {
            decoder.stop();
        }
        if let Some(slot) = CURRENT.get() {
            *slot
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
        }
    }

    /// 向系统申请 USB 设备授权。
    pub fn request_permission() -> Result<serde_json::Value, String> {
        call("requestPermission", serde_json::json!({}))
    }

    /// 直驱播放中跳转：只重启 FFmpeg 解码到目标位置，USB 会话与时钟保持不变。
    pub fn seek(position_ms: u64) -> Result<(), String> {
        if !ACTIVE.load(Ordering::SeqCst) {
            return Err("USB 直驱未在运行".to_string());
        }
        let loaded = CURRENT
            .get()
            .and_then(|slot| {
                slot.lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .clone()
            })
            .ok_or_else(|| "USB 直驱尚未载入曲目".to_string())?;
        let decoder = DECODER
            .get()
            .ok_or_else(|| "USB 直驱解码器未初始化".to_string())?;
        let result = if loaded.dop || loaded.native {
            decoder.load_dsd(
                &loaded.path,
                position_ms,
                loaded.rate,
                loaded.wire_bits,
                loaded.latency_ms,
                loaded.channels.clamp(1, 2) as u16,
                loaded.native,
            )
        } else {
            decoder.load(
                &loaded.path,
                position_ms,
                loaded.rate,
                loaded.wire_bits,
                loaded.latency_ms,
                loaded.channels.clamp(1, 2) as u16,
            )
        };
        result.map_err(|error| error.message)
    }

    /// 设置 DAC 音量模式与数值。
    pub fn set_volume(mode: &str, db: f64) -> Result<serde_json::Value, String> {
        call("setVolume", serde_json::json!({ "mode": mode, "db": db }))
    }

    /// 起播前实测一次能力：不能依赖缓存的就绪态，否则「已插上并授权却仍走共享」。
    pub fn probe() -> bool {
        status().map(|value| {
            value
                .get("ready")
                .and_then(|item| item.as_bool())
                .unwrap_or(false)
        })
        .unwrap_or(false)
    }

    fn set_failed_key(key: &str) {
        if let Some(slot) = FAILED_KEY.get() {
            *slot
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(key.to_string());
        }
    }

    /// 起播预检：设备/授权正常且不是「同一首曲连续失败 2 次」就允许再试。
    /// 不同于 status() 的全局熔断：DSD 尝试失败不会拖累后续 MQA / PCM 曲目。
    pub fn preflight(key: &str) -> bool {
        let Ok(status) = call("status", serde_json::json!({})) else {
            return false;
        };
        let available = status
            .get("available")
            .and_then(|value| value.as_bool())
            .unwrap_or(false);
        let permission = status
            .get("permission")
            .and_then(|value| value.as_bool())
            .unwrap_or(false);
        if !available {
            set_error("");
            FAILURES.store(0, Ordering::SeqCst);
            if let Some(slot) = FAILED_KEY.get() {
                *slot
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
            }
            READY.store(false, Ordering::SeqCst);
            return false;
        }
        if !permission {
            READY.store(false, Ordering::SeqCst);
            return false;
        }
        let same_failed = FAILED_KEY
            .get()
            .map(|slot| {
                slot.lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .as_deref()
                    == Some(key)
            })
            .unwrap_or(false);
        if same_failed && FAILURES.load(Ordering::SeqCst) >= 2 {
            READY.store(false, Ordering::SeqCst);
            return false;
        }
        if !same_failed {
            FAILURES.store(0, Ordering::SeqCst);
        }
        set_error("");
        READY.store(true, Ordering::SeqCst);
        true
    }

    /// 返回直驱设备与授权状态。
    pub fn status() -> Result<serde_json::Value, String> {
        let mut status = call("status", serde_json::json!({}))?;
        if let Some(slot) = LAST_STATUS.get() {
            *slot
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(status.clone());
        }
        let available = status
            .get("available")
            .and_then(|value| value.as_bool())
            .unwrap_or(false);
        let permission = status
            .get("permission")
            .and_then(|value| value.as_bool())
            .unwrap_or(false);
        // 设备不在了：清掉上次失败记录，重新插回后可以再次尝试。
        if !available {
            set_error("");
            FAILURES.store(0, Ordering::SeqCst);
        }
        // 设备与授权都正常时允许再试；连续失败 2 次后停止自动重试，
        // 避免每次起播都先关掉共享输出再回退（用户重新开关即可重试）。
        if available && permission && FAILURES.load(Ordering::SeqCst) < 2 {
            set_error("");
        }
        READY.store(available && permission && error_text().is_empty(), Ordering::SeqCst);
        if let Some(object) = status.as_object_mut() {
            object.insert("enabled".into(), serde_json::Value::Bool(enabled()));
            object.insert("active".into(), serde_json::Value::Bool(active()));
            object.insert("ready".into(), serde_json::Value::Bool(ready()));
            object.insert(
                "lastError".into(),
                serde_json::Value::String(error_text()),
            );
        }
        Ok(status)
    }

    /// 清除连续失败熔断并重新探测设备，供界面「重新尝试直驱」使用。
    pub fn retry() -> Result<serde_json::Value, String> {
        FAILURES.store(0, Ordering::SeqCst);
        if let Some(slot) = FAILED_KEY.get() {
            *slot
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
        }
        READY.store(false, Ordering::SeqCst);
        set_error("");
        status()
    }

    /// 返回直驱链路诊断信息。
    pub fn diagnostics() -> Result<serde_json::Value, String> {
        let mut value = call("diagnostics", serde_json::json!({}))?;
        if let Some(object) = value.as_object_mut() {
            object.insert("enabled".into(), serde_json::Value::Bool(enabled()));
            object.insert("active".into(), serde_json::Value::Bool(active()));
            object.insert("ready".into(), serde_json::Value::Bool(ready()));
            object.insert(
                "decoderConsumedFrames".into(),
                serde_json::Value::from(
                    DECODER.get().map(DirectHandle::consumed_frames).unwrap_or(0),
                ),
            );
            object.insert(
                "decoderStalled".into(),
                serde_json::Value::Bool(decoder_stalled()),
            );
            let decoder_detail = decoder_error();
            if !decoder_detail.is_empty() {
                object.insert(
                    "decoderError".into(),
                    serde_json::Value::String(decoder_detail),
                );
            }
            if !error_text().is_empty() {
                object.insert("reason".into(), serde_json::Value::String(error_text()));
            }
            // 没有会话时补上最近一次能力探测，界面才能说明「为什么没有尝试直驱」。
            if object.get("state").and_then(|item| item.as_str()) == Some("idle") {
                if let Some(slot) = LAST_STATUS.get() {
                    let cached = slot
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .clone();
                    if let Some(cached) = cached.and_then(|item| item.as_object().cloned()) {
                        for (key, item) in cached {
                            // 直驱真实失败原因优先；否则用能力探测给出的原因。
                            if key == "reason" {
                                if error_text().is_empty() {
                                    object.insert(key, item);
                                }
                                continue;
                            }
                            object.insert(key, item);
                        }
                    }
                }
            }
        }
        Ok(value)
    }

    /// Watchdog：直驱生效期间每 200 ms 检查一次链路。
    ///
    /// 瞬时的等时传输错误只累计到诊断计数，不打断播放；
    /// 只有「传输层失败 / 长时间没有新帧送达 DAC / 反馈端点长期失效」
    /// 才尝试原地重启一次（8 秒冷却），重启仍失败才回退共享输出。
    fn watchdog() {
        let mut last_delivered = -1i64;
        let mut last_progress = Instant::now();
        let mut last_errors = 0i64;
        let mut last_written = -1i64;
        let mut last_written_at = Instant::now();
        let mut last_restart: Option<Instant> = None;
        loop {
            std::thread::sleep(Duration::from_millis(200));
            if !ACTIVE.load(Ordering::SeqCst) {
                last_delivered = -1;
                last_progress = Instant::now();
                last_errors = 0;
                last_written = -1;
                last_written_at = Instant::now();
                continue;
            }
            let Ok(value) = call("diagnostics", serde_json::json!({})) else {
                continue;
            };
            let number = |key: &str| -> i64 {
                value
                    .get(key)
                    .and_then(|item| item.as_i64())
                    .unwrap_or(0)
            };
            let state = value.get("state").and_then(|item| item.as_str()).unwrap_or("");
            let delivered = number("framesDelivered");
            let written = number("framesWritten");
            let errors = number("urbErrors") + number("transportErrors");
            let stale = number("feedbackStaleMs");
            let kotlin_reason = value
                .get("reason")
                .and_then(|item| item.as_str())
                .unwrap_or("")
                .to_string();
            let has_feedback = value
                .get("feedbackEndpoint")
                .and_then(|item| item.as_str())
                .map(|text| !text.is_empty())
                .unwrap_or(false);
            // 先记进度：包级错误只要还在出声就不该判死（见下面的错误暴涨分支）。
            let delivered_advanced = delivered > last_delivered;
            if delivered_advanced {
                last_delivered = delivered;
                last_progress = Instant::now();
            }
            let reason = if decoder_stalled() || (written == 0 && last_written_at.elapsed() > Duration::from_secs(4)) {
                let detail = decoder_error();
                Some(if detail.is_empty() {
                    "DECODER_STALLED：解码器没有产出任何 PCM".to_string()
                } else {
                    format!("DECODER_STALLED：解码器没有产出任何 PCM（{detail}）")
                })
            } else if state == "failed" {
                Some(format!("URB_ERROR：传输层失败 errno={}", number("lastErrno")))
            } else if !kotlin_reason.is_empty() {
                // Kotlin 写线程已判定失败（解码器停摆 / 写入失败 / 长时间无送达）。
                // 此时数据面仍在补静音，framesDelivered 继续增长，不接管就会一直无声，
                // 只能等用户手动暂停恢复——这正是「放着放着没声音」的成因。
                Some(kotlin_reason)
            } else if errors > last_errors + 256 && !delivered_advanced {
                // 包级错误只有在「同时没有新帧送达」时才判链路失控：
                // 一个坏 URB 就能贡献 64 个包错误，偶发两三个坏 URB 不该重启整条链路。
                Some(format!("URB_ERROR：等时传输错误短时间内累计 {errors} 次"))
            } else if has_feedback && stale > 5000 {
                Some(format!("FEEDBACK_STALE：反馈端点 {stale} ms 没有有效值"))
            } else if written > 0 && last_progress.elapsed() > Duration::from_millis(2500) {
                Some(format!(
                    "NO_FRAMES_DELIVERED：已写入 {written} 帧但 2.5 秒没有新帧送达 DAC"
                ))
            } else {
                None
            };
            last_errors = errors;
            if written > last_written {
                last_written = written;
                last_written_at = Instant::now();
            }
            if let Some(reason) = reason {
                // 先尝试原地重启一次：保持当前曲目与进度，避免瞬时抖动变成整段静音。
                let restart_ready = last_restart
                    .map(|at| at.elapsed() > Duration::from_secs(8))
                    .unwrap_or(true);
                if restart_ready && !reason.starts_with("DECODER_STALLED") {
                    let loaded = CURRENT.get().and_then(|slot| {
                        slot.lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner())
                            .clone()
                    });
                    let position = position_ms();
                    shutdown();
                    if let Some(loaded) = loaded.clone() {
                        let restarted = start(
                            &loaded.path,
                            position,
                            loaded.requested_rate,
                            loaded.source_bits,
                            loaded.channels,
                            &loaded.key,
                            true,
                            loaded.dop,
                            loaded.native,
                            loaded.allow_rate_fallback,
                        );
                        if restarted.is_ok() {
                            set_error("");
                            last_restart = Some(Instant::now());
                            last_delivered = -1;
                            last_progress = Instant::now();
                            last_errors = 0;
                            last_written = -1;
                            last_written_at = Instant::now();
                            continue;
                        }
                    }
                    // 重启失败：本曲目计入连续失败，回退共享输出后不要立刻再次尝试直驱。
                    if let Some(loaded) = &loaded {
                        set_failed_key(&loaded.key);
                    }
                }
                FAILURES.store(2, Ordering::SeqCst);
                set_error(reason.clone());
                shutdown();
                mark_lost(&reason);
                last_delivered = -1;
                last_progress = Instant::now();
                last_errors = 0;
                last_written = -1;
                last_written_at = Instant::now();
            }
        }
    }

    /// Kotlin 写线程通过 JNI 读取 PCM。
    /// 供 Kotlin 写线程读取 PCM 数据。
    pub fn read_pcm(buf: &mut [u8], timeout_ms: u64) -> isize {
        DECODER
            .get()
            .map(|decoder| decoder.read(buf, timeout_ms))
            .unwrap_or(-1)
    }
}

#[cfg(target_os = "android")]
pub use imp::*;

/// 非 Android 平台的占位实现：接口保持一致，全部不可用。
#[cfg(not(target_os = "android"))]
mod imp {
    use std::path::Path;

    #[derive(Clone, Debug)]
    pub struct Started {
        pub rate: u32,
        pub display_bits: u32,
        pub wire_bits: u32,
        pub device_name: String,
    }

    pub fn init<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
        tauri::plugin::Builder::new("usb-direct").build()
    }
    pub fn enabled() -> bool {
        false
    }
    pub fn ready() -> bool {
        false
    }
    pub fn active() -> bool {
        false
    }
    pub fn position_ms() -> u64 {
        0
    }
    pub fn take_ended() -> bool {
        false
    }
    pub fn decoder_stalled() -> bool {
        false
    }
    pub fn decoder_error() -> String {
        String::new()
    }
    pub fn set_enabled(_enabled: bool) {}
    pub fn take_lost() -> Option<String> {
        None
    }
    pub fn probe() -> bool {
        false
    }
    pub fn preflight(_key: &str) -> bool {
        false
    }
    #[allow(clippy::too_many_arguments)]
    pub fn start(
        _path: &Path,
        _start_ms: u64,
        _rate: u32,
        _bits: u32,
        _channels: u32,
        _key: &str,
        _force: bool,
        _dop: bool,
        _native: bool,
        _allow_rate_fallback: bool,
    ) -> Result<Started, String> {
        Err("仅 Android 支持 USB 直驱输出".into())
    }
    pub fn shutdown() {}
    pub fn request_permission() -> Result<serde_json::Value, String> {
        Ok(serde_json::json!({ "granted": false }))
    }
    pub fn set_volume(_mode: &str, _db: f64) -> Result<serde_json::Value, String> {
        Ok(serde_json::json!({ "applied": false, "reason": "仅 Android 支持" }))
    }
    pub fn status() -> Result<serde_json::Value, String> {
        Ok(serde_json::json!({ "available": false, "reason": "仅 Android 支持" }))
    }
    pub fn diagnostics() -> Result<serde_json::Value, String> {
        Ok(serde_json::json!({ "state": "disabled", "reason": "仅 Android 支持" }))
    }
    pub fn retry() -> Result<serde_json::Value, String> {
        Ok(serde_json::json!({ "available": false, "reason": "仅 Android 支持" }))
    }
    pub fn read_pcm(_buf: &mut [u8], _timeout_ms: u64) -> isize {
        -1
    }
}

#[cfg(not(target_os = "android"))]
pub use imp::*;

/* ============================================================
JNI：Kotlin NativePcm.readDirect(ByteBuffer, timeoutMs)
============================================================ */

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_com_entropyplayer_desktop_NativePcm_readDirect(
    env: jni::JNIEnv,
    _this: jni::objects::JObject,
    buffer: jni::objects::JByteBuffer,
    timeout_ms: jni::sys::jint,
) -> jni::sys::jint {
    let capacity = match env.get_direct_buffer_capacity(&buffer) {
        Ok(value) if value > 0 => value,
        _ => return -1,
    };
    let address = match env.get_direct_buffer_address(&buffer) {
        Ok(value) if !value.is_null() => value,
        _ => return -1,
    };
    let slice = unsafe { std::slice::from_raw_parts_mut(address, capacity) };
    read_pcm(slice, timeout_ms.max(5) as u64) as jni::sys::jint
}
