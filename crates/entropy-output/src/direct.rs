//! USB 直驱 PCM 源：按协商好的线格式把 FFmpeg 解码出的整数 PCM 放进环形缓冲，
//! 供 Kotlin 写线程经 JNI 读取（不经系统混音、不做增益 / EQ / 淡变 / 重采样）。
//!
//! 线格式由控制面协商结果决定：16 bit → s16le，24 bit 打包 → s24le，
//! 32 bit 容器（含 24-in-32）→ s32le（FFmpeg 输出左对齐，不手动移位）。

use std::collections::VecDeque;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command as ProcessCommand, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

use entropy_core::{DsdTransport, ErrorCode};

use crate::AudioError;

/// 环形缓冲最多缓存的秒数（USB 抖动时留出更充足的重传余量）。
const MAX_RING_SECONDS: u32 = 3;

enum DirectCommand {
    Load {
        path: PathBuf,
        start_ms: u64,
        rate: u32,
        wire_bits: u32,
        channels: u16,
        latency_ms: u64,
        ack: mpsc::SyncSender<Result<(), AudioError>>,
    },
    /// DSD 直驱：读 DSF 原始位流，封装成 DoP 帧或直接送 Native 原始位流。
    LoadDsd {
        path: PathBuf,
        start_ms: u64,
        /// 位置时钟速率：DoP = 载波采样率；Native = UAC2 容器采样率（DSD 位率 / 32）。
        rate: u32,
        wire_bits: u32,
        channels: u16,
        /// true = UAC2 RAW_DATA 原始位流；false = DoP 封装。
        native: bool,
        latency_ms: u64,
        ack: mpsc::SyncSender<Result<(), AudioError>>,
    },
    Stop,
    Prepare {
        ack: mpsc::SyncSender<()>,
    },
}

struct Ring {
    data: VecDeque<u8>,
    eof: bool,
    closed: bool,
    generation: u64,
    eof_since: Option<Instant>,
}

struct Shared {
    ring: Mutex<Ring>,
    cv: Condvar,
    active: AtomicBool,
    rate: AtomicU32,
    bytes_per_frame: AtomicU32,
    latency_ms: AtomicU64,
    /// 本次解码的起始位置（毫秒）：pos = start_ms + 已消费帧对应时长。
    start_ms: AtomicU64,
    consumed_frames: AtomicU64,
    ended: AtomicBool,
    /// FFmpeg 的 stderr（解码失败原因），便于诊断。
    decoder_error: Mutex<String>,
}

impl Shared {
    fn new() -> Self {
        Self {
            ring: Mutex::new(Ring {
                data: VecDeque::new(),
                eof: false,
                closed: false,
                generation: 0,
                eof_since: None,
            }),
            cv: Condvar::new(),
            active: AtomicBool::new(false),
            rate: AtomicU32::new(48_000),
            bytes_per_frame: AtomicU32::new(4),
            latency_ms: AtomicU64::new(0),
            start_ms: AtomicU64::new(0),
            consumed_frames: AtomicU64::new(0),
            ended: AtomicBool::new(false),
            decoder_error: Mutex::new(String::new()),
        }
    }

    fn lock_ring(&self) -> MutexGuard<'_, Ring> {
        self.ring
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

fn kill_child(child: &mut Option<Child>) {
    if let Some(mut process) = child.take() {
        let _ = process.kill();
        let _ = process.wait();
    }
}

/// 每个采样在 USB 线格式里占的字节数（16 bit=2，24 bit 打包=3，32 bit 容器=4）。
fn wire_sample_bytes(wire_bits: u32) -> u32 {
    match wire_bits {
        16 => 2,
        24 => 3,
        _ => 4,
    }
}

/// FFmpeg 统一输出 f32le（部分 Android 构建没有 s16le / s24le / s32le 封装）。
/// 这里按 2 的整数次幂缩放回整数，保证与源文件逐位一致（MQA 直通依赖 bit-perfect）：
/// 16 bit → i16；24 bit → 3 字节打包；32 bit 容器 → i32（左对齐，兼容 24-in-32）。
fn convert_f32_to_wire(input: &[u8], output: &mut Vec<u8>, wire_bits: u32) {
    for chunk in input.chunks_exact(4) {
        let value = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        let sample = if value.is_nan() { 0.0 } else { value.clamp(-1.0, 1.0) };
        match wire_bits {
            16 => {
                // 2^15：-1.0 → -32768，+1.0 由饱和转换钳到 32767，往返无损。
                let quantized = (sample * 32_768.0).round() as i16;
                output.extend_from_slice(&quantized.to_le_bytes());
            }
            24 => {
                // 2^23：打包 3 字节时上限是 8388607，正满幅先钳制。
                let quantized = (sample * 8_388_608.0)
                    .round()
                    .clamp(-8_388_608.0, 8_388_607.0) as i32;
                output.extend_from_slice(&quantized.to_le_bytes()[..3]);
            }
            _ => {
                // 2^31：+1.0 由 Rust 饱和转换钳到 i32::MAX；24-in-32 左对齐保持不变。
                let quantized = (sample * 2_147_483_648.0).round() as i32;
                output.extend_from_slice(&quantized.to_le_bytes());
            }
        }
    }
}

fn spawn_decoder(
    path: &Path,
    start_ms: u64,
    rate: u32,
    channels: u16,
    shared: Arc<Shared>,
) -> Result<(Child, std::process::ChildStdout), AudioError> {
    let tools =
        entropy_decoder::locate().map_err(|error| AudioError::new(error.code, error.message))?;
    let mut command = ProcessCommand::new(&tools.ffmpeg);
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
        .arg(rate.to_string())
        // 高质量重采样：USB 直驱仅在源率与协商率不同时才实际转换。
        .args(["-af"])
        .arg(format!(
            "aresample={rate}:resampler=swr:filter_size=64:phase_shift=12"
        ))
        // 统一输出 f32le，再由读取线程转成协商好的整数线格式：
        // 很多 Android 上的 FFmpeg 构建不带 s16le / s24le / s32le 封装。
        .args(["-acodec", "pcm_f32le", "-f", "f32le", "-"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command.spawn().map_err(|error| {
        AudioError::new(ErrorCode::DecodeFailed, format!("无法启动 ffmpeg：{error}"))
    })?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| AudioError::new(ErrorCode::DecodeFailed, "无法读取 ffmpeg 解码输出"))?;
    // 收集 stderr：解码失败原因必须能直接看到。
    if let Some(stderr) = child.stderr.take() {
        let sink = shared.clone();
        let _ = thread::Builder::new()
            .name("entropy-direct-stderr".into())
            .spawn(move || {
                let mut reader = std::io::BufReader::new(stderr);
                let mut text = String::new();
                let _ = std::io::Read::read_to_string(&mut reader, &mut text);
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    let mut slot = sink
                        .decoder_error
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    *slot = trimmed.chars().take(400).collect();
                }
            });
    }
    Ok((child, stdout))
}

fn spawn_reader(
    mut stdout: std::process::ChildStdout,
    shared: Arc<Shared>,
    generation: u64,
    capacity_bytes: usize,
    wire_bits: u32,
) {
    let _ = thread::Builder::new()
        .name("entropy-direct-decode".into())
        .spawn(move || {
            let mut bytes = vec![0u8; 32 * 1024];
            let mut converted: Vec<u8> = Vec::with_capacity(48 * 1024);
            // 跨次 read 的残留字节：管道的 read 可能截断在一个 f32 中间（环形缓冲满、
            // 解码器被反压时尤其常见），直接丢弃会让后续采样整体错位成白噪声 /
            // 声道错乱；必须先与上次残留拼接再按 4 字节切分。
            let mut pending: Vec<u8> = Vec::with_capacity(4);
            let mut frame_bytes: Vec<u8> = Vec::with_capacity(32 * 1024 + 4);
            loop {
                if shared.lock_ring().generation != generation {
                    break;
                }
                match stdout.read(&mut bytes) {
                    Ok(0) => {
                        let mut ring = shared.lock_ring();
                        if ring.generation == generation {
                            ring.eof = true;
                            ring.eof_since = Some(Instant::now());
                        }
                        shared.cv.notify_all();
                        break;
                    }
                    Ok(size) => {
                        frame_bytes.clear();
                        frame_bytes.extend_from_slice(&pending);
                        frame_bytes.extend_from_slice(&bytes[..size]);
                        let usable = frame_bytes.len() / 4 * 4;
                        pending.clear();
                        if usable < frame_bytes.len() {
                            pending.extend_from_slice(&frame_bytes[usable..]);
                        }
                        if usable == 0 {
                            continue;
                        }
                        // FFmpeg 给的是 f32le；转成协商好的整数线格式再入队。
                        converted.clear();
                        convert_f32_to_wire(&frame_bytes[..usable], &mut converted, wire_bits);
                        if converted.is_empty() {
                            continue;
                        }
                        let mut ring = shared.lock_ring();
                        loop {
                            if ring.generation != generation {
                                break;
                            }
                            if ring.data.len() + converted.len() <= capacity_bytes {
                                ring.data.extend(converted.iter().copied());
                                break;
                            }
                            // 环形缓冲已满：等写线程取走数据。
                            let (next, _) = shared
                                .cv
                                .wait_timeout(ring, Duration::from_millis(20))
                                .unwrap_or_else(|poisoned| poisoned.into_inner());
                            ring = next;
                        }
                        drop(ring);
                        shared.cv.notify_all();
                    }
                    Err(_) => {
                        let mut ring = shared.lock_ring();
                        if ring.generation == generation {
                            ring.eof = true;
                            ring.eof_since = Some(Instant::now());
                        }
                        shared.cv.notify_all();
                        break;
                    }
                }
            }
        });
}

/// DSF 位流 → DoP / Native 帧的读取线程（与 PCM 解码线程相同的环形缓冲协议）。
fn spawn_dsd_reader(
    mut source: crate::dsd::DsfSource,
    shared: Arc<Shared>,
    generation: u64,
    capacity_bytes: usize,
    transport: DsdTransport,
    store_bytes: usize,
) {
    let _ = thread::Builder::new()
        .name("entropy-direct-dsd".into())
        .spawn(move || {
            let mut out: Vec<u8> = Vec::with_capacity(96 * 1024);
            let mut marker_phase = false;
            loop {
                if shared.lock_ring().generation != generation {
                    break;
                }
                out.clear();
                match source.next_packed(transport, store_bytes, &mut marker_phase, &mut out) {
                    Ok(true) => {
                        if out.is_empty() {
                            continue;
                        }
                        let mut ring = shared.lock_ring();
                        loop {
                            if ring.generation != generation {
                                break;
                            }
                            if ring.data.len() + out.len() <= capacity_bytes {
                                ring.data.extend(out.iter().copied());
                                break;
                            }
                            let (next, _) = shared
                                .cv
                                .wait_timeout(ring, Duration::from_millis(20))
                                .unwrap_or_else(|poisoned| poisoned.into_inner());
                            ring = next;
                        }
                        drop(ring);
                        shared.cv.notify_all();
                    }
                    Ok(false) => {
                        let mut ring = shared.lock_ring();
                        if ring.generation == generation {
                            ring.eof = true;
                            ring.eof_since = Some(Instant::now());
                        }
                        shared.cv.notify_all();
                        break;
                    }
                    Err(error) => {
                        let mut slot = shared
                            .decoder_error
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        *slot = error.message;
                        drop(slot);
                        let mut ring = shared.lock_ring();
                        if ring.generation == generation {
                            ring.eof = true;
                            ring.eof_since = Some(Instant::now());
                        }
                        shared.cv.notify_all();
                        break;
                    }
                }
            }
        });
}

fn worker(rx: mpsc::Receiver<DirectCommand>, shared: Arc<Shared>) {
    let mut child: Option<Child> = None;
    while let Ok(command) = rx.recv() {
        match command {
            DirectCommand::Load {
                path,
                start_ms,
                rate,
                wire_bits,
                channels,
                latency_ms,
                ack,
            } => {
                kill_child(&mut child);
                // 直驱只支持单 / 双声道；按实际声道数构造帧，避免与 USB 会话的帧大小不一致。
                let channels = channels.clamp(1, 2);
                let sample_bytes = wire_sample_bytes(wire_bits);
                let bytes_per_frame = sample_bytes * u32::from(channels);
                let mut ring = shared.lock_ring();
                ring.generation = ring.generation.wrapping_add(1);
                ring.data.clear();
                ring.eof = false;
                ring.closed = false;
                ring.eof_since = None;
                let generation = ring.generation;
                drop(ring);
                shared.rate.store(rate.max(1), Ordering::SeqCst);
                shared
                    .bytes_per_frame
                    .store(bytes_per_frame.max(1), Ordering::SeqCst);
                shared.latency_ms.store(latency_ms, Ordering::SeqCst);
                shared.start_ms.store(start_ms, Ordering::SeqCst);
                shared.consumed_frames.store(0, Ordering::SeqCst);
                shared.ended.store(false, Ordering::SeqCst);
                shared.active.store(false, Ordering::SeqCst);
                *shared
                    .decoder_error
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner()) = String::new();
                shared.cv.notify_all();
                match spawn_decoder(&path, start_ms, rate, channels, shared.clone()) {
                    Ok((new_child, stdout)) => {
                        child = Some(new_child);
                        let capacity = (rate as usize) * (bytes_per_frame as usize) * MAX_RING_SECONDS as usize;
                        spawn_reader(
                            stdout,
                            shared.clone(),
                            generation,
                            capacity.max(64 * 1024),
                            wire_bits,
                        );
                        shared.active.store(true, Ordering::SeqCst);
                        let _ = ack.send(Ok(()));
                    }
                    Err(error) => {
                        let mut ring = shared.lock_ring();
                        ring.closed = true;
                        drop(ring);
                        shared.cv.notify_all();
                        let _ = ack.send(Err(error));
                    }
                }
            }
            DirectCommand::LoadDsd {
                path,
                start_ms,
                rate,
                wire_bits,
                channels,
                native,
                latency_ms,
                ack,
            } => {
                kill_child(&mut child);
                let channels = channels.clamp(1, 2);
                // Native：每声道槽通常 4 字节（32 个 DSD 位）；DoP：3 或 4 字节容器。
                let sample_bytes = wire_sample_bytes(wire_bits);
                let bytes_per_frame = sample_bytes * u32::from(channels);
                let mut ring = shared.lock_ring();
                ring.generation = ring.generation.wrapping_add(1);
                ring.data.clear();
                ring.eof = false;
                ring.closed = false;
                ring.eof_since = None;
                let generation = ring.generation;
                drop(ring);
                shared.rate.store(rate.max(1), Ordering::SeqCst);
                shared
                    .bytes_per_frame
                    .store(bytes_per_frame.max(1), Ordering::SeqCst);
                shared.latency_ms.store(latency_ms, Ordering::SeqCst);
                shared.start_ms.store(start_ms, Ordering::SeqCst);
                shared.consumed_frames.store(0, Ordering::SeqCst);
                shared.ended.store(false, Ordering::SeqCst);
                shared.active.store(false, Ordering::SeqCst);
                *shared
                    .decoder_error
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner()) = String::new();
                shared.cv.notify_all();
                // Native 的 32-bit 槽必须 4 字节对齐，DoP 保持 2 字节（16-bit 负载）对齐。
                // 局域网曲目只有本机 HTTP 代理地址：用 Range 随机读取，不先下载整首。
                let url = path.to_string_lossy();
                let remote = url.starts_with("http://");
                let opened = if remote {
                    if native {
                        crate::dsd::DsfSource::open_url_aligned(
                            &url,
                            start_ms,
                            sample_bytes as usize,
                        )
                    } else {
                        crate::dsd::DsfSource::open_url(&url, start_ms)
                    }
                } else if native {
                    crate::dsd::DsfSource::open_aligned(
                        &path,
                        start_ms,
                        sample_bytes as usize,
                    )
                } else {
                    crate::dsd::DsfSource::open(&path, start_ms)
                };
                match opened {
                    Ok(source) => {
                        let capacity = (rate as usize)
                            * (bytes_per_frame as usize)
                            * MAX_RING_SECONDS as usize;
                        spawn_dsd_reader(
                            source,
                            shared.clone(),
                            generation,
                            capacity.max(64 * 1024),
                            if native {
                                DsdTransport::Native
                            } else {
                                DsdTransport::Dop
                            },
                            sample_bytes as usize,
                        );
                        shared.active.store(true, Ordering::SeqCst);
                        let _ = ack.send(Ok(()));
                    }
                    Err(error) => {
                        let mut ring = shared.lock_ring();
                        ring.closed = true;
                        drop(ring);
                        shared.cv.notify_all();
                        let _ = ack.send(Err(error));
                    }
                }
            }
            DirectCommand::Stop => {
                kill_child(&mut child);
                let mut ring = shared.lock_ring();
                ring.generation = ring.generation.wrapping_add(1);
                ring.data.clear();
                ring.eof = false;
                ring.closed = true;
                ring.eof_since = None;
                drop(ring);
                shared.active.store(false, Ordering::SeqCst);
                shared.cv.notify_all();
            }
            DirectCommand::Prepare { ack } => {
                kill_child(&mut child);
                let mut ring = shared.lock_ring();
                ring.generation = ring.generation.wrapping_add(1);
                ring.data.clear();
                ring.eof = false;
                // 关键：open 之前必须把环形缓冲置为「打开但无数据」，
                // 否则写线程会读到上一轮 Stop 留下的 closed 而立即退出。
                ring.closed = false;
                ring.eof_since = None;
                drop(ring);
                shared.active.store(false, Ordering::SeqCst);
                shared.consumed_frames.store(0, Ordering::SeqCst);
                shared.start_ms.store(0, Ordering::SeqCst);
                shared.ended.store(false, Ordering::SeqCst);
                shared.cv.notify_all();
                let _ = ack.send(());
            }
        }
    }
    kill_child(&mut child);
}

/// 直驱 PCM 源句柄：可克隆，克隆共享同一条解码管线。
#[derive(Clone)]
pub struct DirectHandle {
    tx: mpsc::Sender<DirectCommand>,
    shared: Arc<Shared>,
}

impl DirectHandle {
    /// 启动 USB 直驱工作线程。
    pub fn spawn() -> Self {
        let (tx, rx) = mpsc::channel();
        let shared = Arc::new(Shared::new());
        let worker_shared = shared.clone();
        thread::Builder::new()
            .name("entropy-direct".into())
            .spawn(move || worker(rx, worker_shared))
            .expect("无法启动直驱解码线程");
        Self { tx, shared }
    }

    /// 重新打开环形缓冲（closed=false），供下一次 USB open 的写线程等待数据。
    pub fn prepare(&self) {
        let (ack_tx, ack_rx) = mpsc::sync_channel(1);
        if self.tx.send(DirectCommand::Prepare { ack: ack_tx }).is_ok() {
            let _ = ack_rx.recv_timeout(Duration::from_millis(800));
        }
    }

    /// 载入音频文件并开始直驱播放。
    pub fn load(
        &self,
        path: &Path,
        start_ms: u64,
        rate: u32,
        wire_bits: u32,
        latency_ms: u64,
        channels: u16,
    ) -> Result<(), AudioError> {
        let (ack_tx, ack_rx) = mpsc::sync_channel(1);
        self.tx
            .send(DirectCommand::Load {
                path: path.to_path_buf(),
                start_ms,
                rate,
                wire_bits,
                channels,
                latency_ms,
                ack: ack_tx,
            })
            .map_err(|_| AudioError::new(ErrorCode::StreamOpenFailed, "直驱解码线程已退出"))?;
        match ack_rx.recv_timeout(Duration::from_secs(8)) {
            Ok(result) => result,
            Err(_) => Err(AudioError::new(
                ErrorCode::StreamOpenFailed,
                "直驱解码启动超时",
            )),
        }
    }

    /// 打开 DSD 直驱。`rate` 为位置时钟速率：DoP 传载波采样率，
    /// Native 传 UAC2 容器采样率（DSD 位率 / 32）。
    #[allow(clippy::too_many_arguments)]
    pub fn load_dsd(
        &self,
        path: &Path,
        start_ms: u64,
        rate: u32,
        wire_bits: u32,
        latency_ms: u64,
        channels: u16,
        native: bool,
    ) -> Result<(), AudioError> {
        let (ack_tx, ack_rx) = mpsc::sync_channel(1);
        self.tx
            .send(DirectCommand::LoadDsd {
                path: path.to_path_buf(),
                start_ms,
                rate,
                wire_bits,
                channels,
                native,
                latency_ms,
                ack: ack_tx,
            })
            .map_err(|_| AudioError::new(ErrorCode::StreamOpenFailed, "直驱解码线程已退出"))?;
        match ack_rx.recv_timeout(Duration::from_secs(8)) {
            Ok(result) => result,
            Err(_) => Err(AudioError::new(
                ErrorCode::StreamOpenFailed,
                "DSD 直驱启动超时",
            )),
        }
    }

    /// 停止直驱播放。
    pub fn stop(&self) {
        let _ = self.tx.send(DirectCommand::Stop);
    }

    /// 写线程调用：阻塞读取整帧 PCM。>0 = 字节数；0 = 暂无数据 / 曲末；-1 = 已关闭。
    pub fn read(&self, buf: &mut [u8], timeout_ms: u64) -> isize {
        let bpf = self.shared.bytes_per_frame.load(Ordering::SeqCst).max(1) as usize;
        let cap = (buf.len() / bpf) * bpf;
        if cap == 0 {
            return 0;
        }
        let started = Instant::now();
        let budget = Duration::from_millis(timeout_ms.max(5));
        let mut ring = self.shared.lock_ring();
        loop {
            if ring.closed {
                return -1;
            }
            if !ring.data.is_empty() {
                let take = (ring.data.len().min(cap) / bpf) * bpf;
                let (first, second) = ring.data.as_slices();
                let take_first = first.len().min(take);
                buf[..take_first].copy_from_slice(&first[..take_first]);
                if take_first < take {
                    let rest = take - take_first;
                    buf[take_first..take].copy_from_slice(&second[..rest]);
                }
                ring.data.drain(..take);
                self.shared
                    .consumed_frames
                    .fetch_add((take / bpf) as u64, Ordering::Relaxed);
                self.shared.cv.notify_all();
                return take as isize;
            }
            if ring.eof {
                return 0;
            }
            if started.elapsed() >= budget {
                return 0;
            }
            let (next, _) = self
                .shared
                .cv
                .wait_timeout(ring, budget.saturating_sub(started.elapsed()))
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            ring = next;
        }
    }

    /// 直驱是否正在输出。
    pub fn is_active(&self) -> bool {
        self.shared.active.load(Ordering::Relaxed)
    }

    /// 解码已到文件末尾且缓冲被读空。
    pub fn is_finished(&self) -> bool {
        let ring = self.shared.lock_ring();
        ring.eof && ring.data.is_empty()
    }

    /// 解码器已经 EOF 但一帧都没产出：需要回退，不能当成曲终。
    pub fn stalled(&self) -> bool {
        self.shared.consumed_frames.load(Ordering::SeqCst) == 0 && self.is_finished()
    }

    /// FFmpeg 的错误输出（解码失败原因）。
    pub fn decoder_error(&self) -> String {
        self.shared
            .decoder_error
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// 已从环形缓冲取走的帧数。
    pub fn consumed_frames(&self) -> u64 {
        self.shared.consumed_frames.load(Ordering::Relaxed)
    }

    /// 直驱当前播放位置（毫秒）。
    pub fn position_ms(&self) -> u64 {
        let rate = self.shared.rate.load(Ordering::Relaxed).max(1) as u64;
        let consumed = self.shared.consumed_frames.load(Ordering::Relaxed);
        // 解码从 start_ms 开始（续播 / seek），进度必须带上起点，否则会跳回 0。
        self.shared
            .start_ms
            .load(Ordering::Relaxed)
            .saturating_add(consumed.saturating_mul(1000) / rate)
    }

    /// 曲末判定：解码结束、缓冲排空且已过输出延迟；只返回一次 true。
    ///
    /// 一帧都没播出来时绝不能算曲终（那会把「解码器起不来」误判成歌曲结束，
    /// 表现为「一播放就停止」），改由 stalled() 上报。
    pub fn take_ended(&self) -> bool {
        if self.shared.ended.load(Ordering::SeqCst) {
            return false;
        }
        if self.shared.consumed_frames.load(Ordering::SeqCst) == 0 {
            return false;
        }
        let latency = self.shared.latency_ms.load(Ordering::Relaxed).clamp(150, 1500);
        let ring = self.shared.lock_ring();
        if !(ring.eof && ring.data.is_empty()) {
            return false;
        }
        let since = match ring.eof_since {
            Some(value) => value,
            None => return false,
        };
        if since.elapsed() < Duration::from_millis(latency + 100) {
            return false;
        }
        drop(ring);
        self.shared.ended.store(true, Ordering::SeqCst);
        true
    }
}
