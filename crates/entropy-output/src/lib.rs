//! 真实音频输出：FFmpeg 解码 → f32le 管道 → WASAPI（cpal）。
//!
//! 设计约束：
//! - 音频回调只读共享缓冲，不做分配、不解析命令
//! - 解码进程与输出流由独立音频线程持有（cpal Stream 不跨线程移动）
//! - 暂停只停止消费，不关闭设备；跳转通过重建解码进程实现
//! - 无设备 / 无 FFmpeg 时返回可读错误，调用方可回退到模拟时钟

use std::collections::VecDeque;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, Sample};
use entropy_core::{DsdTransport, ErrorCode};
use entropy_dsp::EQ_FREQS;

const MAX_BUFFER_SECONDS: usize = 2;

mod direct;
mod dsd;
mod exclusive;
pub use direct::DirectHandle;
use exclusive::ExclusiveCommand;

/// 当前实际输出流的参数（独占路径由 WASAPI 独占线程上报）。
#[derive(Debug, Clone, Copy)]
pub struct StreamInfo {
    pub sample_rate: u32,
    pub bit_depth: u16,
    pub exclusive: bool,
    /// 当前流承载 DSD 位流时的真实传输方式。
    pub dsd: Option<DsdTransport>,
    /// DSD 位率（如 2_822_400）；非 DSD 流为 0。
    pub dsd_rate: u32,
}

/// DSD 开流结果：实际传输方式、载波参数与可读回退原因。
#[derive(Debug, Clone)]
pub struct DsdLoadResult {
    pub transport: DsdTransport,
    pub dsd_rate: u32,
    pub sample_rate: u32,
    pub bit_depth: u16,
    pub channels: u16,
    pub duration_ms: u64,
    /// Native 不可用而回退 DoP 时的原因（成功走 Native 时为 None）。
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Copy, Default)]
struct BiquadCoeffs {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
}

impl BiquadCoeffs {
    /// RBJ peaking EQ。
    fn peaking(freq: f64, q: f64, gain_db: f64, sample_rate: f64) -> Self {
        let a = 10f64.powf(gain_db / 40.0);
        let w0 = 2.0 * std::f64::consts::PI * freq / sample_rate;
        let cos = w0.cos();
        let alpha = w0.sin() / (2.0 * q);
        let a0 = 1.0 + alpha / a;
        Self {
            b0: (1.0 + alpha * a) / a0,
            b1: (-2.0 * cos) / a0,
            b2: (1.0 - alpha * a) / a0,
            a1: (-2.0 * cos) / a0,
            a2: (1.0 - alpha / a) / a0,
        }
    }

    fn process(&self, state: &mut [f64; 2], x: f64) -> f64 {
        let y = self.b0 * x + state[0];
        state[0] = self.b1 * x - self.a1 * y + state[1];
        state[1] = self.b2 * x - self.a2 * y;
        y
    }
}

#[derive(Debug, Clone, Default)]
struct EqConfig {
    enabled: bool,
    version: u64,
    bands: Vec<(usize, BiquadCoeffs)>,
    /// EQ 预衰减：按最大正增益反向补偿，避免提升频段把峰顶推过 0 dBFS。
    preamp: f32,
}

#[derive(Debug, Clone)]
pub struct AudioError {
    pub code: ErrorCode,
    pub message: String,
}

impl AudioError {
    /// 用错误码与说明构造音频错误。
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    /// 音频错误码字符串。
    pub fn code_str(&self) -> &'static str {
        self.code.code()
    }
}

struct Shared {
    position_frames: AtomicU64,
    sample_rate: AtomicU32,
    playing: AtomicBool,
    active: AtomicBool,
    eof: AtomicBool,
    ended: AtomicBool,
    underrun: AtomicU64,
    gain_bits: AtomicU32,
    generation: AtomicU64,
    eq: Mutex<Arc<EqConfig>>,
    eq_reset: AtomicBool,
    fade_reset: AtomicBool,
    /// 切歌 / 停止前的快速淡出：为 true 时按 8 ms 速率降低输出，避免硬切产生爆音。
    switch_fade: AtomicBool,
    loaded_path: Mutex<Option<String>>,
    /// 实际开流参数：共享后端启动时写入，独占线程打开成功后覆盖。
    shared_rate: AtomicU32,
    shared_bits: AtomicU32,
    stream_bits: AtomicU32,
    exclusive: AtomicBool,
    /// 0 = 非 DSD，1 = Native，2 = DoP。
    dsd_transport: AtomicU32,
    dsd_rate: AtomicU32,
    /// 播放 / 暂停 / 起播淡入淡出时长（毫秒）；0 仅保留 3 ms 防爆音。
    fade_ms: AtomicU32,
    /// 实时频谱：24 段 0..1 能量，由输出回调写入。
    spectrum: Mutex<Vec<f32>>,
    /// 每段峰值跟踪（AGC），避免高频长时间被低频压制呈斜坡。
    spectrum_peak: Mutex<Vec<f32>>,
    /// 最近一次开流 / 解码失败的可读原因；成功开流后清空。
    last_error: Mutex<String>,
    /// 音频线程实际选中的输出设备名（诊断用）。
    device_name: Mutex<String>,
}

impl Shared {
    fn new() -> Self {
        Self {
            position_frames: AtomicU64::new(0),
            sample_rate: AtomicU32::new(48_000),
            playing: AtomicBool::new(false),
            active: AtomicBool::new(false),
            eof: AtomicBool::new(false),
            ended: AtomicBool::new(false),
            underrun: AtomicU64::new(0),
            gain_bits: AtomicU32::new(1.0f32.to_bits()),
            generation: AtomicU64::new(0),
            eq: Mutex::new(Arc::new(EqConfig::default())),
            eq_reset: AtomicBool::new(false),
            fade_reset: AtomicBool::new(false),
            switch_fade: AtomicBool::new(false),
            loaded_path: Mutex::new(None),
            shared_rate: AtomicU32::new(48_000),
            shared_bits: AtomicU32::new(16),
            stream_bits: AtomicU32::new(16),
            exclusive: AtomicBool::new(false),
            dsd_transport: AtomicU32::new(0),
            dsd_rate: AtomicU32::new(0),
            fade_ms: AtomicU32::new(300),
            spectrum: Mutex::new(vec![0.0; SPECTRUM_BARS]),
            spectrum_peak: Mutex::new(vec![0.08; SPECTRUM_BARS]),
            last_error: Mutex::new(String::new()),
            device_name: Mutex::new(String::new()),
        }
    }
}

fn set_last_error(shared: &Shared, message: &str) {
    *shared
        .last_error
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = message.to_string();
}

/// 采用新开流的实际参数，并同步到共享状态（供进度换算与界面展示）。
fn adopt_stream_config(
    shared: &Shared,
    config: &cpal::StreamConfig,
    format: cpal::SampleFormat,
    sample_format: &mut cpal::SampleFormat,
    channels: &mut usize,
    sample_rate: &mut u32,
    stream_bits: &mut u16,
) {
    *sample_format = format;
    *channels = config.channels as usize;
    *sample_rate = config.sample_rate.0;
    *stream_bits = sample_format_bits(format).max(16);
    shared.shared_rate.store(*sample_rate, Ordering::SeqCst);
    shared
        .shared_bits
        .store(u32::from(*stream_bits), Ordering::SeqCst);
    shared
        .stream_bits
        .store(u32::from(*stream_bits), Ordering::SeqCst);
    shared.sample_rate.store(*sample_rate, Ordering::SeqCst);
}

/// 开流失败时短暂重试（系统音频 HAL 刚切换路由时常见）。
fn open_with_retry(
    device: &cpal::Device,
    config: &cpal::StreamConfig,
    sample_format: cpal::SampleFormat,
    buffer: Arc<Mutex<VecDeque<f32>>>,
    shared: Arc<Shared>,
) -> Result<cpal::Stream, AudioError> {
    let mut last = AudioError::new(ErrorCode::StreamOpenFailed, "共享输出流打开失败");
    for _ in 0..3 {
        match open_shared_stream(device, config, sample_format, buffer.clone(), shared.clone()) {
            Ok(stream) => return Ok(stream),
            Err(error) => {
                last = error;
                thread::sleep(Duration::from_millis(60));
            }
        }
    }
    Err(last)
}

fn dsd_transport_code(transport: Option<DsdTransport>) -> u32 {
    match transport {
        None => 0,
        Some(DsdTransport::Native) => 1,
        Some(DsdTransport::Dop) => 2,
    }
}

/* ---------------- 实时频谱：24 段对数频带 ---------------- */

const SPECTRUM_BARS: usize = 24;
const SPECTRUM_WINDOW: usize = 1024;

/// 24 段对数间隔中心频率（60 Hz 起，受 Nyquist 限制）。
fn spectrum_centers(sample_rate: f32) -> [f32; SPECTRUM_BARS] {
    let low = 60.0f32;
    let high = 14_000.0f32.min(sample_rate * 0.45);
    let mut centers = [0.0f32; SPECTRUM_BARS];
    let ratio = (high / low).powf(1.0 / (SPECTRUM_BARS as f32 - 1.0));
    for (index, slot) in centers.iter_mut().enumerate() {
        *slot = low * ratio.powi(index as i32);
    }
    centers
}

/// Goertzel 单频功率估计。
fn goertzel_power(samples: &[f32], freq: f32, sample_rate: f32) -> f32 {
    let omega = 2.0 * std::f32::consts::PI * freq / sample_rate;
    let coeff = 2.0 * omega.cos();
    let mut s1 = 0.0f32;
    let mut s2 = 0.0f32;
    for &sample in samples {
        let s0 = sample + coeff * s1 - s2;
        s2 = s1;
        s1 = s0;
    }
    (s1 * s1 + s2 * s2 - coeff * s1 * s2).max(0.0)
}

/// 把一段单声道样本转换为 24 段 0..1 能量。
fn compute_spectrum_bars(samples: &[f32], sample_rate: f32) -> [f32; SPECTRUM_BARS] {
    let mut bars = [0.0f32; SPECTRUM_BARS];
    if samples.len() < 64 {
        return bars;
    }
    let centers = spectrum_centers(sample_rate);
    let scale = 2.0 / samples.len() as f32;
    for (index, (bar, freq)) in bars.iter_mut().zip(centers.iter()).enumerate() {
        let amplitude = (goertzel_power(samples, *freq, sample_rate).sqrt() * scale).max(1e-7);
        let db = 20.0 * amplitude.log10();
        // 高频能量天然偏低，按频段做倾斜补偿，让右侧柱也有可见活动。
        let tilt = index as f32 * 0.9;
        *bar = ((db + 40.0 + tilt) / 40.0).clamp(0.0, 1.0).powf(1.25);
    }
    bars
}

fn dsd_transport_from_code(code: u32) -> Option<DsdTransport> {
    match code {
        1 => Some(DsdTransport::Native),
        2 => Some(DsdTransport::Dop),
        _ => None,
    }
}

enum AudioCommand {
    Load {
        path: PathBuf,
        start_ms: u64,
        /// Android 上按曲目源码率重开共享流，避免输出设备固定采样率。
        preferred_rate: Option<u32>,
        ack: SyncSender<Result<(), AudioError>>,
    },
    Stop,
    Seek(u64),
    /// 关闭 cpal 共享流，为 WASAPI 独占让出设备。
    CloseStream(SyncSender<()>),
}

/// 可克隆的音频控制句柄；真正的 Stream 留在音频线程。
#[derive(Clone)]
pub struct AudioHandle {
    tx: mpsc::Sender<AudioCommand>,
    exclusive_tx: Option<mpsc::Sender<ExclusiveCommand>>,
    shared: Arc<Shared>,
}

/// 列出 cpal 可枚举的输出设备名称（同一名称只保留一次）。
#[derive(Debug, Clone)]
pub struct DeviceCapabilityRange {
    pub min_rate: u32,
    pub max_rate: u32,
    pub channels: u16,
    pub format: String,
    pub bits: u16,
}

#[derive(Debug, Clone)]
pub struct DeviceCapabilities {
    pub name: String,
    pub default_rate: u32,
    pub default_bits: u16,
    pub default_channels: u16,
    pub default_format: String,
    pub ranges: Vec<DeviceCapabilityRange>,
}

fn sample_format_bits(format: cpal::SampleFormat) -> u16 {
    match format {
        cpal::SampleFormat::I8 | cpal::SampleFormat::U8 => 8,
        cpal::SampleFormat::I16 | cpal::SampleFormat::U16 => 16,
        cpal::SampleFormat::I32 | cpal::SampleFormat::U32 | cpal::SampleFormat::F32 => 32,
        cpal::SampleFormat::I64 | cpal::SampleFormat::U64 | cpal::SampleFormat::F64 => 64,
        _ => 0,
    }
}

/// 读取真实输出设备支持的开流格式矩阵（cpal supported_output_configs）。
pub fn probe_device_capabilities(name: Option<&str>) -> Result<DeviceCapabilities, AudioError> {
    let host = cpal::default_host();
    let found = name.and_then(|wanted| {
        host.output_devices().ok().and_then(|devices| {
            devices
                .into_iter()
                .find(|device| device.name().map(|value| value == wanted).unwrap_or(false))
        })
    });
    let device = found.or_else(|| host.default_output_device()).ok_or_else(|| {
        AudioError::new(ErrorCode::DeviceNotFound, "没有可用的输出设备")
    })?;
    let name = device.name().unwrap_or_else(|_| "默认输出设备".into());
    let default = device.default_output_config().ok();
    let mut ranges: Vec<DeviceCapabilityRange> = Vec::new();
    if let Ok(configs) = device.supported_output_configs() {
        for config in configs {
            let format = format!("{:?}", config.sample_format());
            let bits = sample_format_bits(config.sample_format());
            let range = DeviceCapabilityRange {
                min_rate: config.min_sample_rate().0,
                max_rate: config.max_sample_rate().0,
                channels: config.channels(),
                format,
                bits,
            };
            if !ranges.iter().any(|item| {
                item.min_rate == range.min_rate
                    && item.max_rate == range.max_rate
                    && item.channels == range.channels
                    && item.bits == range.bits
                    && item.format == range.format
            }) {
                ranges.push(range);
            }
            if ranges.len() >= 96 {
                break;
            }
        }
    }
    if ranges.is_empty() && default.is_none() {
        return Err(AudioError::new(
            ErrorCode::StreamOpenFailed,
            "设备未暴露可用的输出格式",
        ));
    }
    ranges.sort_by_key(|item| (item.min_rate, item.max_rate, item.bits, item.channels));
    let (default_rate, default_bits, default_channels, default_format) = match &default {
        Some(config) => (
            config.sample_rate().0,
            sample_format_bits(config.sample_format()),
            config.channels(),
            format!("{:?}", config.sample_format()),
        ),
        None => (48_000, 32, 2, "F32".into()),
    };
    Ok(DeviceCapabilities {
        name,
        default_rate,
        default_bits,
        default_channels,
        default_format,
        ranges,
    })
}

/// 枚举系统输出设备名称。
pub fn list_output_devices() -> Vec<String> {
    let host = cpal::default_host();
    let mut names = Vec::new();
    if let Ok(devices) = host.output_devices() {
        for device in devices {
            if let Ok(name) = device.name() {
                if !names.contains(&name) {
                    names.push(name);
                }
            }
        }
    }
    names
}

impl AudioHandle {
    /// 打开默认输出设备并启动音频线程。
    pub fn spawn() -> Result<Self, AudioError> {
        Self::spawn_with_device(None)
    }

    /// 打开指定输出设备（名称来自枚举）；找不到时回退默认设备。
    pub fn spawn_with_device(device_name: Option<&str>) -> Result<Self, AudioError> {
        let (tx, rx) = mpsc::channel();
        let shared = Arc::new(Shared::new());
        let (init_tx, init_rx) = mpsc::sync_channel(1);
        let thread_shared = shared.clone();
        let selected = device_name.map(|name| name.to_string());
        let exclusive_name = selected.clone();
        thread::Builder::new()
            .name("entropy-audio".into())
            .spawn(move || audio_thread(rx, thread_shared, init_tx, selected))
            .map_err(|error| {
                AudioError::new(
                    ErrorCode::StreamOpenFailed,
                    format!("无法启动音频线程：{error}"),
                )
            })?;
        match init_rx.recv_timeout(Duration::from_secs(5)) {
            Ok(Ok(())) => {
                let exclusive_tx = exclusive::spawn(exclusive_name, shared.clone());
                Ok(Self {
                    tx,
                    exclusive_tx,
                    shared,
                })
            }
            Ok(Err(error)) => Err(error),
            Err(_) => Err(AudioError::new(
                ErrorCode::DeviceNotFound,
                "音频设备初始化超时",
            )),
        }
    }

    /// 载入文件并解码前 `start_ms` 毫秒之后的内容；成功后自动进入播放态。
    pub fn load(&self, path: impl AsRef<Path>, start_ms: u64) -> Result<(), AudioError> {
        self.load_with(path, start_ms, None)
    }

    /// 载入文件并按 `preferred_rate` 请求系统输出采样率（设备不支持时由系统决定）。
    pub fn load_with(
        &self,
        path: impl AsRef<Path>,
        start_ms: u64,
        preferred_rate: Option<u32>,
    ) -> Result<(), AudioError> {
        if let Some(tx) = &self.exclusive_tx {
            let (ack_tx, ack_rx) = mpsc::sync_channel(1);
            if tx.send(ExclusiveCommand::StopAndWait(ack_tx)).is_ok() {
                let _ = ack_rx.recv_timeout(Duration::from_millis(800));
            }
        }
        self.shared.exclusive.store(false, Ordering::SeqCst);
        self.shared.dsd_transport.store(0, Ordering::SeqCst);
        self.shared.dsd_rate.store(0, Ordering::SeqCst);
        self.shared
            .sample_rate
            .store(self.shared.shared_rate.load(Ordering::SeqCst), Ordering::SeqCst);
        self.shared
            .stream_bits
            .store(self.shared.shared_bits.load(Ordering::SeqCst), Ordering::SeqCst);
        let (ack_tx, ack_rx) = mpsc::sync_channel(1);
        self.tx
            .send(AudioCommand::Load {
                path: path.as_ref().to_path_buf(),
                start_ms,
                preferred_rate,
                ack: ack_tx,
            })
            .map_err(|_| AudioError::new(ErrorCode::StreamOpenFailed, "音频线程已退出"))?;
        ack_rx
            .recv_timeout(Duration::from_secs(5))
            .map_err(|_| AudioError::new(ErrorCode::StreamOpenFailed, "解码启动超时"))?
    }

    /// 以 WASAPI 独占方式播放：原生采样率 + 整数 PCM，不经系统重采样。
    pub fn load_exclusive(
        &self,
        path: impl AsRef<Path>,
        start_ms: u64,
        sample_rate: u32,
        channels: u16,
    ) -> Result<StreamInfo, AudioError> {
        let Some(tx) = &self.exclusive_tx else {
            return Err(AudioError::new(
                ErrorCode::FormatUnsupported,
                "当前平台没有独占输出后端",
            ));
        };
        let (close_tx, close_rx) = mpsc::sync_channel(1);
        let _ = self.tx.send(AudioCommand::CloseStream(close_tx));
        let _ = close_rx.recv_timeout(Duration::from_millis(800));
        let (ack_tx, ack_rx) = mpsc::sync_channel(1);
        tx.send(ExclusiveCommand::Load {
            path: path.as_ref().to_path_buf(),
            start_ms,
            sample_rate,
            channels,
            ack: ack_tx,
        })
        .map_err(|_| AudioError::new(ErrorCode::StreamOpenFailed, "独占音频线程已退出"))?;
        ack_rx
            .recv_timeout(Duration::from_secs(10))
            .map_err(|_| AudioError::new(ErrorCode::StreamOpenFailed, "独占开流超时"))?
    }

    /// 以 WASAPI 独占播放 DSD 位流：Native 优先（按配置），失败自动回退 DoP。
    pub fn load_dsd(
        &self,
        path: impl AsRef<Path>,
        start_ms: u64,
        prefer_native: bool,
    ) -> Result<DsdLoadResult, AudioError> {
        let Some(tx) = &self.exclusive_tx else {
            return Err(AudioError::new(
                ErrorCode::FormatUnsupported,
                "当前平台没有 DSD 独占输出后端",
            ));
        };
        let (close_tx, close_rx) = mpsc::sync_channel(1);
        let _ = self.tx.send(AudioCommand::CloseStream(close_tx));
        let _ = close_rx.recv_timeout(Duration::from_millis(800));
        self.shared.dsd_transport.store(0, Ordering::SeqCst);
        self.shared.dsd_rate.store(0, Ordering::SeqCst);
        let (ack_tx, ack_rx) = mpsc::sync_channel(1);
        tx.send(ExclusiveCommand::LoadDsd {
            path: path.as_ref().to_path_buf(),
            start_ms,
            prefer_native,
            ack: ack_tx,
        })
        .map_err(|_| AudioError::new(ErrorCode::StreamOpenFailed, "独占音频线程已退出"))?;
        ack_rx
            .recv_timeout(Duration::from_secs(10))
            .map_err(|_| AudioError::new(ErrorCode::StreamOpenFailed, "DSD 开流超时"))?
    }

    /// 当前实际输出流参数（共享 / 独占）。
    pub fn stream_info(&self) -> StreamInfo {
        StreamInfo {
            sample_rate: self.shared.sample_rate.load(Ordering::Relaxed),
            bit_depth: self.shared.stream_bits.load(Ordering::Relaxed) as u16,
            exclusive: self.shared.exclusive.load(Ordering::SeqCst),
            dsd: dsd_transport_from_code(self.shared.dsd_transport.load(Ordering::Relaxed)),
            dsd_rate: self.shared.dsd_rate.load(Ordering::Relaxed),
        }
    }

    /// 实时频谱：24 段 0..1 能量（输出回调每缓冲刷新）。
    pub fn spectrum(&self) -> Vec<f32> {
        self.shared
            .spectrum
            .lock()
            .map(|bars| bars.clone())
            .unwrap_or_default()
    }

    /// 恢复音频输出。
    pub fn play(&self) {
        self.shared.playing.store(true, Ordering::SeqCst);
        if let Some(tx) = &self.exclusive_tx {
            let _ = tx.send(ExclusiveCommand::Play);
        }
    }

    /// 暂停音频输出并保留缓冲。
    pub fn pause(&self) {
        self.shared.playing.store(false, Ordering::SeqCst);
        if let Some(tx) = &self.exclusive_tx {
            let _ = tx.send(ExclusiveCommand::Pause);
        }
    }

    /// 停止播放并清空缓冲。
    pub fn stop(&self) {
        self.shared.playing.store(false, Ordering::SeqCst);
        self.shared.active.store(false, Ordering::SeqCst);
        self.shared.exclusive.store(false, Ordering::SeqCst);
        self.shared.dsd_transport.store(0, Ordering::SeqCst);
        self.shared.dsd_rate.store(0, Ordering::SeqCst);
        // 停止后回到系统共享参数，避免界面继续显示上一次的 384 kHz 等开流状态。
        self.shared.sample_rate.store(
            self.shared.shared_rate.load(Ordering::SeqCst),
            Ordering::SeqCst,
        );
        self.shared.stream_bits.store(
            self.shared.shared_bits.load(Ordering::SeqCst),
            Ordering::SeqCst,
        );
        *self
            .shared
            .loaded_path
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
        if let Some(tx) = &self.exclusive_tx {
            let _ = tx.send(ExclusiveCommand::Stop);
        }
        let _ = self.tx.send(AudioCommand::Stop);
    }

    /// 同步关闭当前输出流（蓝牙 / USB 路由切换前必须先释放旧路由）。
    pub fn close_stream(&self) {
        let (ack_tx, ack_rx) = mpsc::sync_channel(1);
        if self.tx.send(AudioCommand::CloseStream(ack_tx)).is_ok() {
            let _ = ack_rx.recv_timeout(Duration::from_secs(2));
        }
    }

    /// 跳转到指定播放位置。
    pub fn seek(&self, position_ms: u64) {
        if self.is_active() {
            if let Some(tx) = &self.exclusive_tx {
                let _ = tx.send(ExclusiveCommand::Seek(position_ms));
            }
            let _ = self.tx.send(AudioCommand::Seek(position_ms));
        }
    }

    /// 设置淡入淡出时长；音频回调按该值实时计算步进，不需要重开流。
    pub fn set_fade_ms(&self, ms: u32) {
        self.shared
            .fade_ms
            .store(ms.min(3000), Ordering::Relaxed);
    }

    /// 设置输出增益（分贝）。
    pub fn set_gain_db(&self, db: f32) {
        let db = if db.is_finite() {
            db.clamp(-60.0, 0.0)
        } else {
            0.0
        };
        let gain = 10f32.powf(db / 20.0);
        self.shared
            .gain_bits
            .store(gain.to_bits(), Ordering::Relaxed);
    }

    /// 在调用线程预计算 31 段 RBJ 系数，音频回调只读。
    pub fn set_eq(&self, enabled: bool, gains: &[f32]) {
        let sample_rate = self.shared.sample_rate.load(Ordering::Relaxed) as f64;
        let mut bands = Vec::new();
        let mut max_boost = 0.0f32;
        if enabled && sample_rate > 0.0 {
            for (index, freq) in EQ_FREQS.iter().enumerate() {
                let gain = gains.get(index).copied().unwrap_or(0.0) as f64;
                if !gain.is_finite() || gain.abs() < 0.01 {
                    continue;
                }
                let freq = *freq as f64;
                if freq >= sample_rate * 0.49 {
                    continue;
                }
                max_boost = max_boost.max(gain.max(0.0) as f32);
                bands.push((
                    index,
                    BiquadCoeffs::peaking(freq, 1.0, gain.clamp(-12.0, 12.0), sample_rate),
                ));
            }
        }
        // 预衰减只做整数 dB 粗略补偿，保留提升后的整体响度又不产生削波。
        let preamp = if max_boost > 0.01 {
            10f32.powf(-max_boost / 20.0)
        } else {
            1.0
        };
        let mut guard = self
            .shared
            .eq
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let version = guard.version.wrapping_add(1);
        *guard = Arc::new(EqConfig {
            enabled,
            version,
            bands,
            preamp,
        });
        self.shared.eq_reset.store(true, Ordering::SeqCst);
    }

    /// 当前已播放位置（毫秒）。
    pub fn position_ms(&self) -> u64 {
        let rate = self.shared.sample_rate.load(Ordering::Relaxed).max(1) as u64;
        self.shared
            .position_frames
            .load(Ordering::Relaxed)
            .saturating_mul(1000)
            / rate
    }

    /// 输出流是否处于活跃状态。
    pub fn is_active(&self) -> bool {
        self.shared.active.load(Ordering::Relaxed)
    }

    /// 累计欠载次数。
    pub fn underruns(&self) -> u64 {
        self.shared.underrun.load(Ordering::Relaxed)
    }

    /// 解码到结尾且缓冲已播完时返回一次 true。
    pub fn take_ended(&self) -> bool {
        self.shared.ended.swap(false, Ordering::SeqCst)
    }

    /// 当前已载入文件的路径。
    pub fn loaded_path(&self) -> Option<String> {
        self.shared
            .loaded_path
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// 最近一次开流 / 解码失败的可读原因；空串表示当前没有错误。
    pub fn last_error(&self) -> String {
        self.shared
            .last_error
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// 音频线程实际选中的输出设备名（诊断用；未知时为空串）。
    pub fn device_name(&self) -> String {
        self.shared
            .device_name
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }
}

/* ============================================================
音频线程
============================================================ */

/// 音频输出线程主循环。
fn audio_thread(
    rx: Receiver<AudioCommand>,
    shared: Arc<Shared>,
    init_tx: SyncSender<Result<(), AudioError>>,
    device_name: Option<String>,
) {
    let host = cpal::default_host();
    let preferred = device_name.as_deref().and_then(|name| {
        host.output_devices()
            .ok()
            .and_then(|mut devices| devices.find(|device| device.name().ok().as_deref() == Some(name)))
    });
    let Some(device) = preferred.or_else(|| host.default_output_device()) else {
        let _ = init_tx.send(Err(AudioError::new(
            ErrorCode::DeviceNotFound,
            "没有可用的默认输出设备",
        )));
        return;
    };
    *shared
        .device_name
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) =
        device.name().unwrap_or_else(|_| "默认输出设备".into());
    let supported = match device.default_output_config() {
        Ok(config) => config,
        Err(error) => {
            let _ = init_tx.send(Err(AudioError::new(
                ErrorCode::StreamOpenFailed,
                format!("读取默认输出配置失败：{error}"),
            )));
            return;
        }
    };
    let mut sample_format = supported.sample_format();
    let mut config: cpal::StreamConfig = supported.into();
    let mut channels = config.channels as usize;
    let mut sample_rate = config.sample_rate.0;
    shared.sample_rate.store(sample_rate, Ordering::SeqCst);
    let mut stream_bits = sample_format_bits(sample_format).max(16);
    shared.shared_rate.store(sample_rate, Ordering::SeqCst);
    shared.shared_bits.store(u32::from(stream_bits), Ordering::SeqCst);
    shared.stream_bits.store(u32::from(stream_bits), Ordering::SeqCst);

    let buffer: Arc<Mutex<VecDeque<f32>>> = Arc::new(Mutex::new(VecDeque::new()));
    // Android：启动时不建立 AAudio 流，避免 App 一打开就让 DAC 亮起 384 kHz。
    // 第一次 Load 时再按曲目采样率开流；暂停 / 待机则彻底关闭。
    #[cfg(target_os = "android")]
    let mut stream: Option<cpal::Stream> = None;
    #[cfg(not(target_os = "android"))]
    let mut stream: Option<cpal::Stream> = match open_shared_stream(
        &device,
        &config,
        sample_format,
        buffer.clone(),
        shared.clone(),
    ) {
        Ok(stream) => Some(stream),
        Err(error) => {
            let _ = init_tx.send(Err(error));
            return;
        }
    };
    let _ = init_tx.send(Ok(()));

    let mut generation = 0u64;
    let mut child: Option<Child> = None;

    loop {
        match rx.recv_timeout(Duration::from_millis(40)) {
            Ok(AudioCommand::Load {
                path,
                start_ms,
                preferred_rate,
                ack,
            }) => {
                // 切歌前先快速淡出：旧流不硬切，避免尾部爆音。
                fade_out_before_switch(&shared);
                // 逐级尝试开流：源采样率 → 设备默认配置 → 48 kHz / 44.1 kHz。
                // 每一级失败都记录原因；全部失败时把原因串一起返回，绝不静默。
                let mut attempts: Vec<String> = Vec::new();
                let mut opened = false;

                // 1) 目标采样率（跟随源 / DSD 手动挡位）：设备不支持时按同家族
                //    逐级减半（352.8 → 176.4 → 88.2 → 44.1），避免直接掉到设备默认。
                if let Some(rate) = preferred_rate.filter(|rate| *rate != sample_rate) {
                    let family = if rate % 44_100 == 0 {
                        Some(44_100u32)
                    } else if rate % 48_000 == 0 {
                        Some(48_000u32)
                    } else {
                        None
                    };
                    let mut candidates = vec![rate];
                    if let Some(base) = family {
                        let mut next = rate / 2;
                        while next >= base {
                            candidates.push(next);
                            next /= 2;
                        }
                    }
                    for candidate in candidates {
                        let Some((format, new_config)) =
                            pick_output_config(&device, candidate, channels)
                        else {
                            attempts.push(format!("{candidate} Hz：设备不支持该采样率"));
                            continue;
                        };
                        drop(stream.take());
                        match open_shared_stream(
                            &device,
                            &new_config,
                            format,
                            buffer.clone(),
                            shared.clone(),
                        ) {
                            Ok(active) => {
                                adopt_stream_config(
                                    &shared,
                                    &new_config,
                                    format,
                                    &mut sample_format,
                                    &mut channels,
                                    &mut sample_rate,
                                    &mut stream_bits,
                                );
                                config = new_config;
                                stream = Some(active);
                                opened = true;
                                break;
                            }
                            Err(error) => {
                                attempts.push(format!("{candidate} Hz：{}", error.message));
                            }
                        }
                    }
                }

                // 2) 设备默认配置（进程启动时选定）
                if !opened {
                    drop(stream.take());
                    match open_with_retry(
                        &device,
                        &config,
                        sample_format,
                        buffer.clone(),
                        shared.clone(),
                    ) {
                        Ok(active) => {
                            stream = Some(active);
                            opened = true;
                        }
                        Err(error) => {
                            attempts.push(format!("设备默认 {} Hz：{}", sample_rate, error.message));
                        }
                    }
                }

                // 3) 兜底采样率
                if !opened {
                    for rate in [48_000u32, 44_100] {
                        if rate == sample_rate {
                            continue;
                        }
                        let Some((format, new_config)) =
                            pick_output_config(&device, rate, channels)
                        else {
                            attempts.push(format!("{rate} Hz：设备不支持该采样率"));
                            continue;
                        };
                        match open_shared_stream(
                            &device,
                            &new_config,
                            format,
                            buffer.clone(),
                            shared.clone(),
                        ) {
                            Ok(active) => {
                                adopt_stream_config(
                                    &shared,
                                    &new_config,
                                    format,
                                    &mut sample_format,
                                    &mut channels,
                                    &mut sample_rate,
                                    &mut stream_bits,
                                );
                                config = new_config;
                                stream = Some(active);
                                opened = true;
                                break;
                            }
                            Err(error) => attempts.push(format!("{rate} Hz：{}", error.message)),
                        }
                    }
                }

                if !opened {
                    let message = if attempts.is_empty() {
                        "共享输出流打开失败".to_string()
                    } else {
                        format!("共享输出流打开失败（{}）", attempts.join("；"))
                    };
                    set_last_error(&shared, &message);
                    shared.active.store(false, Ordering::SeqCst);
                    shared.playing.store(false, Ordering::SeqCst);
                    *shared
                        .loaded_path
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
                    let _ = ack.send(Err(AudioError::new(
                        ErrorCode::StreamOpenFailed,
                        message,
                    )));
                    continue;
                }
                set_last_error(&shared, "");
                generation += 1;
                shared.generation.store(generation, Ordering::SeqCst);
                kill_child(&mut child);
                clear_buffer(&buffer);
                shared
                    .position_frames
                    .store(ms_to_frames(start_ms, sample_rate), Ordering::SeqCst);
                shared.eof.store(false, Ordering::SeqCst);
                shared.ended.store(false, Ordering::SeqCst);
                shared.active.store(true, Ordering::SeqCst);
                shared.underrun.store(0, Ordering::SeqCst);
                shared.playing.store(false, Ordering::SeqCst);
                shared.eq_reset.store(true, Ordering::SeqCst);
                shared.fade_reset.store(true, Ordering::SeqCst);
                *shared
                    .loaded_path
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner()) =
                    Some(path.display().to_string());

                match spawn_decoder(&path, start_ms, sample_rate, config.channels) {
                    Ok((new_child, stdout)) => {
                        child = Some(new_child);
                        spawn_reader(
                            stdout,
                            buffer.clone(),
                            shared.clone(),
                            generation,
                            sample_rate,
                            channels,
                        );
                        prebuffer(&buffer, sample_rate, channels);
                        shared.playing.store(true, Ordering::SeqCst);
                        let _ = ack.send(Ok(()));
                    }
                    Err(error) => {
                        set_last_error(&shared, &format!("解码启动失败：{}", error.message));
                        shared.active.store(false, Ordering::SeqCst);
                        shared.playing.store(false, Ordering::SeqCst);
                        *shared
                            .loaded_path
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
                        let _ = ack.send(Err(error));
                    }
                }
            }
            Ok(AudioCommand::Stop) => {
                fade_out_before_switch(&shared);
                generation += 1;
                shared.generation.store(generation, Ordering::SeqCst);
                kill_child(&mut child);
                clear_buffer(&buffer);
                shared.active.store(false, Ordering::SeqCst);
                shared.playing.store(false, Ordering::SeqCst);
                shared.eof.store(false, Ordering::SeqCst);
                shared.ended.store(false, Ordering::SeqCst);
                shared.position_frames.store(0, Ordering::SeqCst);
                shared.eq_reset.store(true, Ordering::SeqCst);
                shared.fade_reset.store(true, Ordering::SeqCst);
                *shared
                    .loaded_path
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
            }
            Ok(AudioCommand::Seek(position_ms)) => {
                if !shared.active.load(Ordering::SeqCst)
                    || shared.exclusive.load(Ordering::SeqCst)
                {
                    continue;
                }
                let path = shared
                    .loaded_path
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .clone();
                let Some(path) = path else { continue };
                generation += 1;
                shared.generation.store(generation, Ordering::SeqCst);
                kill_child(&mut child);
                clear_buffer(&buffer);
                shared
                    .position_frames
                    .store(ms_to_frames(position_ms, sample_rate), Ordering::SeqCst);
                shared.eof.store(false, Ordering::SeqCst);
                shared.ended.store(false, Ordering::SeqCst);
                shared.eq_reset.store(true, Ordering::SeqCst);
                shared.fade_reset.store(true, Ordering::SeqCst);

                match spawn_decoder(Path::new(&path), position_ms, sample_rate, config.channels) {
                    Ok((new_child, stdout)) => {
                        child = Some(new_child);
                        spawn_reader(
                            stdout,
                            buffer.clone(),
                            shared.clone(),
                            generation,
                            sample_rate,
                            channels,
                        );
                    }
                    Err(_) => {
                        shared.eof.store(true, Ordering::SeqCst);
                    }
                }
            }
            Ok(AudioCommand::CloseStream(ack)) => {
                fade_out_before_switch(&shared);
                generation += 1;
                shared.generation.store(generation, Ordering::SeqCst);
                kill_child(&mut child);
                clear_buffer(&buffer);
                drop(stream.take());
                shared.active.store(false, Ordering::SeqCst);
                shared.playing.store(false, Ordering::SeqCst);
                shared.eof.store(false, Ordering::SeqCst);
                shared.ended.store(false, Ordering::SeqCst);
                shared.position_frames.store(0, Ordering::SeqCst);
                *shared
                    .loaded_path
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
                let _ = ack.send(());
            }
            Err(RecvTimeoutError::Disconnected) => break,
            Err(RecvTimeoutError::Timeout) => {}
        }
    }

    kill_child(&mut child);
    drop(stream);
}

/// 在设备支持的格式里挑选最接近目标采样率的一组（优先立体声 / F32）。
fn pick_output_config(
    device: &cpal::Device,
    rate: u32,
    preferred_channels: usize,
) -> Option<(cpal::SampleFormat, cpal::StreamConfig)> {
    let configs = device.supported_output_configs().ok()?;
    let mut best: Option<(cpal::SampleFormat, cpal::StreamConfig, i32)> = None;
    for range in configs {
        if rate < range.min_sample_rate().0 || rate > range.max_sample_rate().0 {
            continue;
        }
        let format = range.sample_format();
        if !matches!(
            format,
            cpal::SampleFormat::F32 | cpal::SampleFormat::I16 | cpal::SampleFormat::I32
        ) {
            continue;
        }
        let channels = range.channels();
        let mut score = 0;
        if channels as usize == preferred_channels {
            score += 4;
        } else if channels == 2 {
            score += 2;
        }
        if matches!(format, cpal::SampleFormat::F32) {
            score += 1;
        }
        if best.as_ref().map(|(_, _, value)| score > *value).unwrap_or(true) {
            best = Some((
                format,
                cpal::StreamConfig {
                    channels,
                    sample_rate: cpal::SampleRate(rate),
                    buffer_size: cpal::BufferSize::Default,
                },
                score,
            ));
        }
    }
    best.map(|(format, config, _)| (format, config))
}

fn open_shared_stream(
    device: &cpal::Device,
    config: &cpal::StreamConfig,
    sample_format: cpal::SampleFormat,
    buffer: Arc<Mutex<VecDeque<f32>>>,
    shared: Arc<Shared>,
) -> Result<cpal::Stream, AudioError> {
    let stream = match sample_format {
        cpal::SampleFormat::F32 => build_stream::<f32>(device, config, buffer, shared),
        cpal::SampleFormat::I16 => build_stream::<i16>(device, config, buffer, shared),
        cpal::SampleFormat::U16 => build_stream::<u16>(device, config, buffer, shared),
        cpal::SampleFormat::I32 => build_stream::<i32>(device, config, buffer, shared),
        other => Err(AudioError::new(
            ErrorCode::FormatUnsupported,
            format!("输出设备采样格式不受支持：{other:?}"),
        )),
    }?;
    stream.play().map_err(|error| {
        AudioError::new(
            ErrorCode::StreamOpenFailed,
            format!("启动输出流失败：{error}"),
        )
    })?;
    Ok(stream)
}

fn build_stream<T>(
    device: &cpal::Device,
    config: &cpal::StreamConfig,
    buffer: Arc<Mutex<VecDeque<f32>>>,
    shared: Arc<Shared>,
) -> Result<cpal::Stream, AudioError>
where
    T: Sample + FromSample<f32> + cpal::SizedSample,
{
    let channels = config.channels as usize;
    let spectrum_rate = config.sample_rate.0 as f32;
    let stream_rate = config.sample_rate.0 as f64;
    let mut fade = 0.0f64;
    let mut eq_state: Vec<Vec<[f64; 2]>> =
        vec![vec![[0.0, 0.0]; EQ_FREQS.len()]; channels.max(1)];
    let mut eq_version = u64::MAX;
    device
        .build_output_stream(
            config,
            move |data: &mut [T], _| {
                let playing = shared.playing.load(Ordering::Relaxed);
                let eq_config = shared
                    .eq
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .clone();
                if eq_config.version != eq_version {
                    eq_version = eq_config.version;
                    for states in &mut eq_state {
                        for state in states.iter_mut() {
                            *state = [0.0, 0.0];
                        }
                    }
                }
                if shared.eq_reset.swap(false, Ordering::Relaxed) {
                    for states in &mut eq_state {
                        for state in states.iter_mut() {
                            *state = [0.0, 0.0];
                        }
                    }
                }
                if shared.fade_reset.swap(false, Ordering::Relaxed) {
                    fade = 0.0;
                }
                let gain = f32::from_bits(shared.gain_bits.load(Ordering::Relaxed));
                // 切歌 / 停止前用 8 ms 快速淡出；正常播放 / 暂停沿用用户淡入淡出时长。
                // 用户可配置的淡入淡出：0 时仍保留 3 ms 防爆音。
                let switching = shared.switch_fade.load(Ordering::Relaxed);
                let fade_ms = if switching {
                    8
                } else {
                    shared.fade_ms.load(Ordering::Relaxed).min(3000).max(3)
                };
                let fade_step = 1.0 / ((fade_ms as f64 / 1000.0) * stream_rate).max(1.0);
                let mut queue = buffer
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let mut consumed = 0u64;
                let mut underrun_hit = false;
                let mut mono: Vec<f32> = Vec::with_capacity(SPECTRUM_WINDOW);
                for frame in data.chunks_mut(channels) {
                    let has_data = queue.len() >= channels;
                    let audible = if has_data && playing && !switching {
                        fade = (fade + fade_step).min(1.0);
                        true
                    } else if has_data && fade > 0.0 {
                        // 暂停或切歌淡出：继续消费缓冲，把音量平滑收到底再停。
                        fade = (fade - fade_step).max(0.0);
                        true
                    } else {
                        false
                    };
                    if audible {
                        let level = fade as f32;
                        for (channel, sample) in frame.iter_mut().enumerate() {
                            let raw = queue.pop_front().unwrap_or(0.0);
                            let mut value = raw as f64;
                            if eq_config.enabled {
                                if !eq_config.bands.is_empty() {
                                    if let Some(states) = eq_state.get_mut(channel) {
                                        for (band, coeffs) in &eq_config.bands {
                                            if let Some(state) = states.get_mut(*band) {
                                                value = coeffs.process(state, value);
                                            }
                                        }
                                    }
                                }
                                // 预衰减：为提升频段留出峰值余量，避免硬削波。
                                value *= eq_config.preamp as f64;
                            }
                            let mixed = ((value as f32) * gain * level).clamp(-1.0, 1.0);
                            if channel == 0 && mono.len() < SPECTRUM_WINDOW {
                                mono.push(mixed);
                            }
                            *sample = T::from_sample(mixed);
                        }
                        consumed += 1;
                    } else {
                        for sample in frame.iter_mut() {
                            *sample = T::EQUILIBRIUM;
                        }
                        if playing {
                            underrun_hit = true;
                        }
                    }
                }
                {
                    let mut spectrum = shared
                        .spectrum
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    let mut peaks = shared
                        .spectrum_peak
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if mono.len() >= 64 {
                        let fresh = compute_spectrum_bars(&mono, spectrum_rate);
                        for (index, (slot, value)) in
                            spectrum.iter_mut().zip(fresh.iter()).enumerate()
                        {
                            let level = value.clamp(0.0, 1.0);
                            if let Some(peak) = peaks.get_mut(index) {
                                // 峰值缓慢衰减；每段按自身峰值归一化，让高中低频都有可见动态。
                                *peak = (*peak * 0.995).max(level * 1.08).max(0.07);
                                let relative = (level / *peak).clamp(0.0, 1.0);
                                let mixed = (relative * 0.68 + level * 0.32).clamp(0.02, 1.0);
                                *slot = *slot * 0.45 + mixed * 0.55;
                            } else {
                                *slot = level;
                            }
                        }
                    } else if !playing {
                        for slot in spectrum.iter_mut() {
                            *slot *= 0.8;
                        }
                    }
                }
                if underrun_hit {
                    shared.underrun.fetch_add(1, Ordering::Relaxed);
                }
                if consumed > 0 {
                    shared
                        .position_frames
                        .fetch_add(consumed, Ordering::Relaxed);
                }
                if shared.eof.load(Ordering::Relaxed) && queue.is_empty() {
                    shared.ended.store(true, Ordering::Relaxed);
                }
            },
            |error| eprintln!("音频输出错误：{error}"),
            None,
        )
        .map_err(|error| {
            AudioError::new(
                ErrorCode::StreamOpenFailed,
                format!("打开输出流失败：{error}"),
            )
        })
}

fn spawn_decoder(
    path: &Path,
    start_ms: u64,
    sample_rate: u32,
    channels: u16,
) -> Result<(Child, std::process::ChildStdout), AudioError> {
    let tools =
        entropy_decoder::locate().map_err(|error| AudioError::new(error.code, error.message))?;
    let mut command = Command::new(&tools.ffmpeg);
    command.args(["-v", "error", "-nostdin"]);
    if start_ms > 0 {
        command.args(["-ss", &format!("{:.3}", start_ms as f64 / 1000.0)]);
    }
    command
        .arg("-i")
        .arg(path)
        .args(["-map", "0:a:0", "-ac"])
        .arg(channels.to_string())
        .args(["-ar"])
        .arg(sample_rate.to_string())
        // 高质量重采样：加大 swr 滤波窗口与相位精度，降低 DSD / 高码率转
        // 设备采样率时的混叠与高频滚降；同采样率时几乎零开销。
        .args(["-af"])
        .arg(format!(
            "aresample={sample_rate}:resampler=swr:filter_size=64:phase_shift=12"
        ))
        .args(["-f", "f32le", "-"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    let mut child = command.spawn().map_err(|error| {
        AudioError::new(ErrorCode::DecodeFailed, format!("无法启动 ffmpeg：{error}"))
    })?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| AudioError::new(ErrorCode::DecodeFailed, "无法读取 ffmpeg 解码输出"))?;
    Ok((child, stdout))
}

fn spawn_reader(
    mut stdout: std::process::ChildStdout,
    buffer: Arc<Mutex<VecDeque<f32>>>,
    shared: Arc<Shared>,
    generation: u64,
    sample_rate: u32,
    channels: usize,
) {
    let max_samples = sample_rate as usize * channels * MAX_BUFFER_SECONDS;
    let _ = thread::Builder::new()
        .name("entropy-decode".into())
        .spawn(move || {
            let mut bytes = vec![0u8; 16 * 1024];
            // 跨次 read 的残留字节：read 可能截断在一个 f32 中间，直接丢弃会让后续
            // 采样整体错位（左右声道交换 / 白噪声），必须先拼上再按 4 字节切分。
            let mut carry: Vec<u8> = Vec::with_capacity(4);
            loop {
                if shared.generation.load(Ordering::Acquire) != generation {
                    break;
                }
                match stdout.read(&mut bytes) {
                    Ok(0) => {
                        shared.eof.store(true, Ordering::SeqCst);
                        break;
                    }
                    Ok(size) => {
                        let mut data = Vec::with_capacity(carry.len() + size);
                        data.extend_from_slice(&carry);
                        data.extend_from_slice(&bytes[..size]);
                        let usable = data.len() / 4 * 4;
                        carry.clear();
                        carry.extend_from_slice(&data[usable..]);
                        let mut samples = Vec::with_capacity(usable / 4);
                        for chunk in data[..usable].chunks_exact(4) {
                            samples
                                .push(f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
                        }
                        if samples.is_empty() {
                            continue;
                        }
                        while shared.generation.load(Ordering::Acquire) == generation {
                            let length = buffer
                                .lock()
                                .unwrap_or_else(|poisoned| poisoned.into_inner())
                                .len();
                            if length + samples.len() <= max_samples {
                                break;
                            }
                            thread::sleep(Duration::from_millis(10));
                        }
                        // 在缓冲锁内复核 generation：避免切歌 clear 之后又写入上一首的残留采样。
                        let mut queue = buffer
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        if shared.generation.load(Ordering::Acquire) != generation {
                            break;
                        }
                        queue.extend(samples);
                    }
                    Err(_) => {
                        shared.eof.store(true, Ordering::SeqCst);
                        break;
                    }
                }
            }
        });
}

fn kill_child(child: &mut Option<Child>) {
    if let Some(mut process) = child.take() {
        let _ = process.kill();
        let _ = process.wait();
    }
}

fn clear_buffer(buffer: &Arc<Mutex<VecDeque<f32>>>) {
    buffer
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clear();
}

/// 切歌 / 停止 / 关流前快速淡出（8 ms），避免硬切造成爆音或 DAC 失锁杂音。
fn fade_out_before_switch(shared: &Shared) {
    if !shared.active.load(Ordering::SeqCst) || !shared.playing.load(Ordering::SeqCst) {
        return;
    }
    shared.switch_fade.store(true, Ordering::SeqCst);
    // 淡出步进按实时采样推进，14 ms 足够收到底并留出调度余量。
    std::thread::sleep(Duration::from_millis(14));
    shared.switch_fade.store(false, Ordering::SeqCst);
    shared.playing.store(false, Ordering::SeqCst);
}

/// 启动前预缓冲约 100 ms，避免第一声就 underrun。
fn prebuffer(buffer: &Arc<Mutex<VecDeque<f32>>>, sample_rate: u32, channels: usize) {
    let target = (sample_rate as usize / 20).max(1024) * channels;
    let deadline = std::time::Instant::now() + Duration::from_millis(800);
    while std::time::Instant::now() < deadline {
        let length = buffer
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .len();
        if length >= target {
            break;
        }
        thread::sleep(Duration::from_millis(5));
    }
}

fn ms_to_frames(position_ms: u64, sample_rate: u32) -> u64 {
    position_ms.saturating_mul(sample_rate as u64) / 1000
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_sine_wav(path: &Path, sample_rate: u32, seconds: f32) {
        let frames = (sample_rate as f32 * seconds) as u32;
        let data_len = frames * 2 * 2;
        let mut bytes = Vec::with_capacity(44 + data_len as usize);
        bytes.extend_from_slice(b"RIFF");
        bytes.extend_from_slice(&(36 + data_len).to_le_bytes());
        bytes.extend_from_slice(b"WAVEfmt ");
        bytes.extend_from_slice(&16u32.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&2u16.to_le_bytes());
        bytes.extend_from_slice(&sample_rate.to_le_bytes());
        bytes.extend_from_slice(&(sample_rate * 4).to_le_bytes());
        bytes.extend_from_slice(&4u16.to_le_bytes());
        bytes.extend_from_slice(&16u16.to_le_bytes());
        bytes.extend_from_slice(b"data");
        bytes.extend_from_slice(&data_len.to_le_bytes());
        for i in 0..frames {
            let phase = (i as f32 / sample_rate as f32) * 440.0 * std::f32::consts::TAU;
            let sample = (phase.sin() * 0.2 * 32767.0) as i16;
            bytes.extend_from_slice(&sample.to_le_bytes());
            bytes.extend_from_slice(&sample.to_le_bytes());
        }
        std::fs::write(path, bytes).expect("写入测试 WAV");
    }

    #[test]
    fn plays_generated_wav_when_device_available() {
        let Ok(audio) = AudioHandle::spawn() else {
            eprintln!("跳过：没有可用输出设备");
            return;
        };
        let dir = std::env::temp_dir().join(format!(
            "entropy-output-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|value| value.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).expect("创建临时目录");
        let wav = dir.join("tone.wav");
        write_sine_wav(&wav, 48_000, 1.0);

        match audio.load(&wav, 0) {
            Ok(()) => {
                audio.set_gain_db(-60.0);
                audio.play();
                thread::sleep(Duration::from_millis(700));
                let position = audio.position_ms();
                let underruns = audio.underruns();
                audio.stop();
                assert!(
                    position > 200,
                    "播放位置未推进：{position} ms，underruns={underruns}"
                );
            }
            Err(error) => eprintln!("跳过：{} {}", error.code_str(), error.message),
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn peaking_filter_matches_target_gain() {
        let sample_rate = 48_000.0f64;
        let mut state = [0.0f64, 0.0];
        let mut input_energy = 0.0f64;
        let mut output_energy = 0.0f64;
        let coeffs = BiquadCoeffs::peaking(1_000.0, 1.0, 12.0, sample_rate);
        let frames = 48_000;
        for index in 0..frames {
            let x = (index as f64 / sample_rate * 1_000.0 * std::f64::consts::TAU).sin() * 0.1;
            let y = coeffs.process(&mut state, x);
            if index > frames / 2 {
                input_energy += x * x;
                output_energy += y * y;
            }
        }
        let gain = (output_energy / input_energy).sqrt();
        assert!((gain - 3.981).abs() < 0.15, "+12 dB 实测增益 {gain:.3}");

        let mut state = [0.0f64, 0.0];
        input_energy = 0.0;
        output_energy = 0.0;
        let coeffs = BiquadCoeffs::peaking(1_000.0, 1.0, -12.0, sample_rate);
        for index in 0..frames {
            let x = (index as f64 / sample_rate * 1_000.0 * std::f64::consts::TAU).sin() * 0.1;
            let y = coeffs.process(&mut state, x);
            if index > frames / 2 {
                input_energy += x * x;
                output_energy += y * y;
            }
        }
        let gain = (output_energy / input_energy).sqrt();
        assert!((gain - 0.251).abs() < 0.02, "-12 dB 实测增益 {gain:.3}");
    }

    #[test]
    fn frame_conversion_matches_sample_rate() {
        assert_eq!(ms_to_frames(1_000, 48_000), 48_000);
        assert_eq!(ms_to_frames(250, 44_100), 11_025);
    }
}
