//! WASAPI 独占输出（MQA 折叠位流直通 / DSD Native / DoP）。
//!
//! 仅在 Windows 可用；由 `AudioHandle::load_exclusive` 与 `load_dsd` 调用。
//! 设计约束：
//! - 解码输出为整数 PCM（s24le / s32le / s16le），直接写设备缓冲，不做浮点音量 / EQ / 淡变；
//! - 采样率固定为曲目原生速率，由设备独占开流保证不经过系统重采样；
//! - DSD 走 Native（驱动声明非 PCM 子格式时）或 DoP 1.1（24-bit PCM 载波）；
//! - 设备不支持时返回可读错误，调用方回退共享输出 / PCM 并如实显示原因。

use std::collections::VecDeque;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use entropy_core::{DsdTransport, ErrorCode};

use crate::dsd::{fill_dop_silence, fill_native_silence, read_dsf_info, DsfSource};
use crate::{dsd_transport_code, ms_to_frames, AudioError, DsdLoadResult, Shared, StreamInfo};

const MAX_BUFFER_SECONDS: usize = 2;

pub enum ExclusiveCommand {
    Load {
        path: PathBuf,
        start_ms: u64,
        sample_rate: u32,
        channels: u16,
        ack: SyncSender<Result<StreamInfo, AudioError>>,
    },
    /// DSD 位流：Native 优先（可选），失败自动回退 DoP。
    LoadDsd {
        path: PathBuf,
        start_ms: u64,
        prefer_native: bool,
        ack: SyncSender<Result<DsdLoadResult, AudioError>>,
    },
    Play,
    Pause,
    Stop,
    /// 停止并等待独占会话释放，供切回共享输出前同步。
    StopAndWait(SyncSender<()>),
    Seek(u64),
}

/// 启动独占输出线程；非 Windows 返回 None。
pub fn spawn(
    device_name: Option<String>,
    shared: Arc<Shared>,
) -> Option<mpsc::Sender<ExclusiveCommand>> {
    #[cfg(not(windows))]
    {
        let _ = (device_name, shared);
        None
    }
    #[cfg(windows)]
    {
        let (tx, rx) = mpsc::channel();
        thread::Builder::new()
            .name("entropy-exclusive".into())
            .spawn(move || run(rx, shared, device_name))
            .ok()?;
        Some(tx)
    }
}

#[cfg(windows)]
fn run(
    rx: Receiver<ExclusiveCommand>,
    shared: Arc<Shared>,
    device_name: Option<String>,
) {
    #[cfg(windows)]
    {
        let _ = wasapi::initialize_mta();
    }
    let mut session: Option<Session> = None;
    loop {
        let timeout = if session.is_some() {
            Duration::from_millis(5)
        } else {
            Duration::from_millis(200)
        };
        match rx.recv_timeout(timeout) {
            Ok(ExclusiveCommand::Load {
                path,
                start_ms,
                sample_rate,
                channels,
                ack,
            }) => {
                if let Some(mut old) = session.take() {
                    old.stop(&shared);
                }
                #[cfg(windows)]
                {
                    match Session::open(
                        device_name.as_deref(),
                        &path,
                        start_ms,
                        sample_rate,
                        channels,
                        shared.clone(),
                    ) {
                        Ok(active) => {
                            let info = active.info;
                            shared.exclusive.store(true, Ordering::SeqCst);
                            shared.dsd_transport.store(0, Ordering::SeqCst);
                            shared.dsd_rate.store(0, Ordering::SeqCst);
                            session = Some(active);
                            let _ = ack.send(Ok(info));
                        }
                        Err(error) => {
                            shared.exclusive.store(false, Ordering::SeqCst);
                            let _ = ack.send(Err(error));
                        }
                    }
                }
                #[cfg(not(windows))]
                {
                    let _ = ack.send(Err(AudioError::new(
                        ErrorCode::FormatUnsupported,
                        "独占输出仅支持 Windows",
                    )));
                }
            }
            Ok(ExclusiveCommand::LoadDsd {
                path,
                start_ms,
                prefer_native,
                ack,
            }) => {
                if let Some(mut old) = session.take() {
                    old.stop(&shared);
                }
                #[cfg(windows)]
                {
                    match Session::open_dsd(
                        device_name.as_deref(),
                        &path,
                        start_ms,
                        prefer_native,
                        shared.clone(),
                    ) {
                        Ok(active) => {
                            let result = active.dsd_result.clone().expect("DSD 会话结果");
                            shared.exclusive.store(true, Ordering::SeqCst);
                            shared
                                .dsd_transport
                                .store(dsd_transport_code(Some(result.transport)), Ordering::SeqCst);
                            shared.dsd_rate.store(result.dsd_rate, Ordering::SeqCst);
                            session = Some(active);
                            let _ = ack.send(Ok(result));
                        }
                        Err(error) => {
                            shared.exclusive.store(false, Ordering::SeqCst);
                            shared.dsd_transport.store(0, Ordering::SeqCst);
                            shared.dsd_rate.store(0, Ordering::SeqCst);
                            let _ = ack.send(Err(error));
                        }
                    }
                }
                #[cfg(not(windows))]
                {
                    let _ = ack.send(Err(AudioError::new(
                        ErrorCode::FormatUnsupported,
                        "DSD 独占输出仅支持 Windows",
                    )));
                }
            }
            Ok(ExclusiveCommand::Play) => {
                shared.playing.store(true, Ordering::SeqCst);
            }
            Ok(ExclusiveCommand::Pause) => {
                shared.playing.store(false, Ordering::SeqCst);
            }
            Ok(ExclusiveCommand::Stop) => {
                if let Some(mut active) = session.take() {
                    active.stop(&shared);
                }
            }
            Ok(ExclusiveCommand::StopAndWait(ack)) => {
                if let Some(mut active) = session.take() {
                    active.stop(&shared);
                }
                let _ = ack.send(());
            }
            Ok(ExclusiveCommand::Seek(position_ms)) => {
                if let Some(active) = session.as_mut() {
                    active.seek(position_ms, &shared);
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }
        if let Some(active) = session.as_mut() {
            if !shared.exclusive.load(Ordering::SeqCst) {
                active.stop(&shared);
                session = None;
                continue;
            }
            if active.service(&shared).is_err() {
                active.stop(&shared);
                session = None;
            }
        }
    }
    if let Some(mut active) = session {
        active.stop(&shared);
    }
}

#[cfg(windows)]
fn find_render_device(
    enumerator: &wasapi::DeviceEnumerator,
    name: Option<&str>,
) -> Option<wasapi::Device> {
    use wasapi::Direction;
    if let Some(name) = name {
        if let Ok(collection) = enumerator.get_device_collection(Direction::Render) {
            if let Ok(count) = collection.get_nbr_devices() {
                for index in 0..count {
                    if let Ok(device) = collection.get_device_at_index(index) {
                        if device.get_friendlyname().ok().as_deref() == Some(name) {
                            return Some(device);
                        }
                    }
                }
            }
        }
    }
    enumerator.get_default_device(Direction::Render).ok()
}

#[cfg(windows)]
struct DsdSession {
    transport: DsdTransport,
    /// DoP 容器字节数（3 = s24le，4 = 左对齐 s32le）；Native 为 1。
    store_bytes: usize,
}

#[cfg(windows)]
struct Session {
    client: wasapi::AudioClient,
    render: wasapi::AudioRenderClient,
    blockalign: usize,
    /// 位置时钟速率：PCM / DoP 为载波采样率，Native 为「每声道字节帧率」。
    sample_rate: u32,
    channels: u16,
    path: PathBuf,
    /// PCM 时的 FFmpeg 解码进程；DSD 会话为 None。
    child: Option<Child>,
    ffmpeg_format: &'static str,
    dsd: Option<DsdSession>,
    reader_alive: Arc<AtomicBool>,
    queue: Arc<Mutex<VecDeque<u8>>>,
    eof: Arc<AtomicBool>,
    info: StreamInfo,
    dsd_result: Option<DsdLoadResult>,
    scratch: Vec<u8>,
    started: bool,
    /// DoP 暂停 / 欠载时保持标记交替。
    silence_phase: bool,
}

#[cfg(windows)]
impl Session {
    /// 打开独占输出流并启动服务线程。
    fn open(
        device_name: Option<&str>,
        path: &Path,
        start_ms: u64,
        sample_rate: u32,
        channels: u16,
        shared: Arc<Shared>,
    ) -> Result<Self, AudioError> {
        use wasapi::{DeviceEnumerator, Direction, SampleType, StreamMode, WaveFormat};

        if sample_rate == 0 || channels == 0 {
            return Err(AudioError::new(
                ErrorCode::InvalidArgument,
                "独占输出参数无效",
            ));
        }
        let enumerator = DeviceEnumerator::new().map_err(|error| {
            AudioError::new(ErrorCode::DeviceNotFound, format!("独占设备枚举失败：{error}"))
        })?;
        let device = find_render_device(&enumerator, device_name).ok_or_else(|| {
            AudioError::new(ErrorCode::DeviceNotFound, "独占输出设备不可用")
        })?;
        let mut client = device.get_iaudioclient().map_err(|error| {
            AudioError::new(ErrorCode::StreamOpenFailed, format!("独占客户端失败：{error}"))
        })?;
        let candidates: [(usize, usize, &'static str); 4] = [
            (24, 24, "s24le"),
            (32, 24, "s32le"),
            (32, 32, "s32le"),
            (16, 16, "s16le"),
        ];
        let mut opened = None;
        for (store, valid, ffmpeg_format) in candidates {
            let requested = WaveFormat::new(
                store,
                valid,
                SampleType::Int,
                sample_rate as usize,
                channels as usize,
                None,
            );
            let supported: WaveFormat =
                match client.is_supported_exclusive_with_quirks(&requested) {
                    Ok(format) => format,
                    Err(_) => continue,
                };
            let (def_period, _min_period) = match client.get_device_period() {
                Ok(value) => value,
                Err(_) => continue,
            };
            let period = client
                .calculate_aligned_period_near(def_period, Some(128), &supported)
                .unwrap_or(def_period);
            let mode = StreamMode::PollingExclusive {
                period_hns: period,
                buffer_duration_hns: period.saturating_mul(12),
            };
            if client
                .initialize_client(&supported, Direction::Render, mode, None)
                .is_ok()
            {
                let blockalign = supported.get_blockalign() as usize;
                opened = Some((supported, blockalign, ffmpeg_format));
                break;
            }
        }
        let Some((format, blockalign, ffmpeg_format)) = opened else {
            return Err(AudioError::new(
                ErrorCode::SampleRateUnsupported,
                format!(
                    "设备拒绝 {sample_rate} Hz / {channels} ch 的独占 PCM 格式（24/32/16 bit）"
                ),
            ));
        };
        let render = client.get_audiorenderclient().map_err(|error| {
            AudioError::new(ErrorCode::StreamOpenFailed, format!("独占渲染客户端失败：{error}"))
        })?;
        let queue = Arc::new(Mutex::new(VecDeque::new()));
        let eof = Arc::new(AtomicBool::new(false));
        let reader_alive = Arc::new(AtomicBool::new(true));
        let child = spawn_decoder(
            path,
            start_ms,
            sample_rate,
            channels,
            ffmpeg_format,
            queue.clone(),
            eof.clone(),
            reader_alive.clone(),
            blockalign,
        )?;
        let buffer_frames = client.get_buffer_size().unwrap_or(0) as usize;
        // 预缓冲 200 ms，避免开流瞬间因 FFmpeg 启动延迟产生欠载。
        let target_bytes = sample_rate as usize * blockalign / 5;
        let deadline = Instant::now() + Duration::from_millis(1500);
        while Instant::now() < deadline {
            let length = queue
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .len();
            if length >= target_bytes || eof.load(Ordering::SeqCst) {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        if buffer_frames > 0 {
            let silence = vec![0u8; buffer_frames * blockalign];
            render.write_to_device(&silence, None).map_err(|error| {
                AudioError::new(ErrorCode::StreamOpenFailed, format!("独占缓冲失败：{error}"))
            })?;
        }
        client.start_stream().map_err(|error| {
            AudioError::new(ErrorCode::StreamOpenFailed, format!("独占开流失败：{error}"))
        })?;
        shared.underrun.store(0, Ordering::SeqCst);
        shared.position_frames.store(
            ms_to_frames(start_ms, sample_rate),
            Ordering::SeqCst,
        );
        shared.sample_rate.store(sample_rate, Ordering::SeqCst);
        shared
            .stream_bits
            .store(u32::from(format.get_validbitspersample()), Ordering::SeqCst);
        shared.dsd_transport.store(0, Ordering::SeqCst);
        shared.dsd_rate.store(0, Ordering::SeqCst);
        shared.playing.store(true, Ordering::SeqCst);
        shared.active.store(true, Ordering::SeqCst);
        shared.eof.store(false, Ordering::SeqCst);
        shared.ended.store(false, Ordering::SeqCst);
        *shared
            .loaded_path
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) =
            Some(path.display().to_string());
        let info = StreamInfo {
            sample_rate: format.get_samplespersec(),
            bit_depth: format.get_validbitspersample(),
            exclusive: true,
            dsd: None,
            dsd_rate: 0,
        };
        Ok(Self {
            client,
            render,
            blockalign,
            sample_rate,
            channels,
            path: path.to_path_buf(),
            child: Some(child),
            ffmpeg_format,
            dsd: None,
            reader_alive,
            queue,
            eof,
            info,
            dsd_result: None,
            scratch: Vec::new(),
            started: true,
            silence_phase: false,
        })
    }

    /// 以独占方式打开 DSD 位流输出。
    fn open_dsd(
        device_name: Option<&str>,
        path: &Path,
        start_ms: u64,
        prefer_native: bool,
        shared: Arc<Shared>,
    ) -> Result<Self, AudioError> {
        use wasapi::{DeviceEnumerator, SampleType, WaveFormat};

        let dsf = read_dsf_info(path)?;
        let channels = dsf.channels;
        let dsd_rate = dsf.sample_rate;
        if channels == 0 || channels > 8 || dsd_rate == 0 {
            return Err(AudioError::new(
                ErrorCode::FormatUnsupported,
                "DSF 声道 / 位率参数无效",
            ));
        }
        let enumerator = DeviceEnumerator::new().map_err(|error| {
            AudioError::new(ErrorCode::DeviceNotFound, format!("独占设备枚举失败：{error}"))
        })?;
        let device = find_render_device(&enumerator, device_name).ok_or_else(|| {
            AudioError::new(ErrorCode::DeviceNotFound, "独占输出设备不可用")
        })?;
        let mut client = device.get_iaudioclient().map_err(|error| {
            AudioError::new(ErrorCode::StreamOpenFailed, format!("独占客户端失败：{error}"))
        })?;

        let mut native_reason: Option<String> = None;
        let mut native_format: Option<WaveFormat> = None;
        if prefer_native {
            match probe_native_format(&device, &client, dsd_rate, channels) {
                Ok(Some(format)) => match initialize_exclusive(&mut client, &format) {
                    Ok(()) => native_format = Some(format),
                    Err(error) => native_reason = Some(format!("设备拒绝 Native DSD：{error}")),
                },
                Ok(None) => {
                    native_reason = Some("设备驱动未声明 Native DSD 格式".into());
                }
                Err(error) => {
                    native_reason = Some(format!("Native DSD 探测失败：{error}"));
                }
            }
        }

        if let Some(format) = native_format {
            let blockalign = format.get_blockalign() as usize;
            let render = client.get_audiorenderclient().map_err(|error| {
                AudioError::new(ErrorCode::StreamOpenFailed, format!("独占渲染客户端失败：{error}"))
            })?;
            let position_rate = dsf.native_frame_rate().max(1);
            let queue: Arc<Mutex<VecDeque<u8>>> = Arc::new(Mutex::new(VecDeque::new()));
            let eof = Arc::new(AtomicBool::new(false));
            let reader_alive = Arc::new(AtomicBool::new(true));
            spawn_dsd_reader(
                path,
                start_ms,
                DsdTransport::Native,
                1,
                position_rate,
                blockalign,
                queue.clone(),
                eof.clone(),
                reader_alive.clone(),
            )?;
            start_dsd_stream(
                &client,
                &render,
                &shared,
                path,
                start_ms,
                position_rate,
                1,
                DsdTransport::Native,
                channels as usize,
                blockalign,
                1,
                &queue,
                &eof,
            )?;
            return Ok(Self {
                client,
                render,
                blockalign,
                sample_rate: position_rate,
                channels,
                path: path.to_path_buf(),
                child: None,
                ffmpeg_format: "s32le",
                dsd: Some(DsdSession {
                    transport: DsdTransport::Native,
                    store_bytes: 1,
                }),
                reader_alive,
                queue,
                eof,
                info: StreamInfo {
                    sample_rate: dsd_rate,
                    bit_depth: 1,
                    exclusive: true,
                    dsd: Some(DsdTransport::Native),
                    dsd_rate,
                },
                dsd_result: Some(DsdLoadResult {
                    transport: DsdTransport::Native,
                    dsd_rate,
                    sample_rate: dsd_rate,
                    bit_depth: 1,
                    channels,
                    duration_ms: dsf.duration_ms(),
                    reason: None,
                }),
                scratch: Vec::new(),
                started: true,
                silence_phase: false,
            });
        }

        // 回退 DoP：24-bit PCM 载波，采样率 = DSD 位率 / 16。
        let carrier_rate = dsf.dop_carrier_rate();
        if carrier_rate == 0 {
            return Err(AudioError::new(
                ErrorCode::FormatUnsupported,
                format!("DSD 位率 {dsd_rate} 无法构造 DoP 载波"),
            ));
        }
        let mut opened = None;
        for store in [24usize, 32usize] {
            let requested = WaveFormat::new(
                store,
                24,
                SampleType::Int,
                carrier_rate as usize,
                channels as usize,
                None,
            );
            let supported = match client.is_supported_exclusive_with_quirks(&requested) {
                Ok(format) => format,
                Err(_) => continue,
            };
            if initialize_exclusive(&mut client, &supported).is_ok() {
                let blockalign = supported.get_blockalign() as usize;
                opened = Some((supported, blockalign, store));
                break;
            }
        }
        let Some((format, blockalign, store_bytes)) = opened else {
            let mut message = format!(
                "设备拒绝 {carrier_rate} Hz / {channels} ch 的 24-bit DoP 载波"
            );
            if let Some(reason) = &native_reason {
                message.push_str(&format!("（{reason}）"));
            }
            return Err(AudioError::new(ErrorCode::SampleRateUnsupported, message));
        };
        let render = client.get_audiorenderclient().map_err(|error| {
            AudioError::new(ErrorCode::StreamOpenFailed, format!("独占渲染客户端失败：{error}"))
        })?;
        let queue = Arc::new(Mutex::new(VecDeque::new()));
        let eof = Arc::new(AtomicBool::new(false));
        let reader_alive = Arc::new(AtomicBool::new(true));
        spawn_dsd_reader(
            path,
            start_ms,
            DsdTransport::Dop,
            store_bytes,
            carrier_rate,
            blockalign,
            queue.clone(),
            eof.clone(),
            reader_alive.clone(),
        )?;
        start_dsd_stream(
            &client,
            &render,
            &shared,
            path,
            start_ms,
            carrier_rate,
            24,
            DsdTransport::Dop,
            channels as usize,
            blockalign,
            store_bytes,
            &queue,
            &eof,
        )?;
        let reason = native_reason;
        Ok(Self {
            client,
            render,
            blockalign,
            sample_rate: carrier_rate,
            channels,
            path: path.to_path_buf(),
            child: None,
            ffmpeg_format: "s32le",
            dsd: Some(DsdSession {
                transport: DsdTransport::Dop,
                store_bytes,
            }),
            reader_alive,
            queue,
            eof,
            info: StreamInfo {
                sample_rate: format.get_samplespersec(),
                bit_depth: format.get_validbitspersample(),
                exclusive: true,
                dsd: Some(DsdTransport::Dop),
                dsd_rate,
            },
            dsd_result: Some(DsdLoadResult {
                transport: DsdTransport::Dop,
                dsd_rate,
                sample_rate: format.get_samplespersec(),
                bit_depth: format.get_validbitspersample(),
                channels,
                duration_ms: dsf.duration_ms(),
                reason,
            }),
            scratch: Vec::new(),
            started: true,
            silence_phase: false,
        })
    }

    /// 独占输出主服务循环。
    fn service(&mut self, shared: &Shared) -> Result<(), AudioError> {
        if !self.started {
            return Ok(());
        }
        let space = self
            .client
            .get_available_space_in_frames()
            .map_err(|error| AudioError::new(ErrorCode::SeekFailed, format!("独占缓冲查询失败：{error}")))?
            as usize;
        if space == 0 {
            return Ok(());
        }
        let needed = space * self.blockalign;
        self.scratch.clear();
        self.scratch.resize(needed, 0);
        let playing = shared.playing.load(Ordering::Relaxed);
        let mut filled = 0usize;
        if playing {
            let mut queue = self
                .queue
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            while filled + self.blockalign <= needed {
                if queue.len() < self.blockalign {
                    break;
                }
                for slot in self
                    .scratch
                    .iter_mut()
                    .skip(filled)
                    .take(self.blockalign)
                {
                    *slot = queue.pop_front().unwrap_or(0);
                }
                filled += self.blockalign;
            }
            if filled < needed && !self.eof.load(Ordering::Relaxed) {
                shared.underrun.fetch_add(1, Ordering::Relaxed);
            }
            let frames = (filled / self.blockalign) as u64;
            if frames > 0 {
                shared
                    .position_frames
                    .fetch_add(frames, Ordering::Relaxed);
            }
        }
        // DSD 位流在暂停 / 欠载时写静音图案，避免 DAC 因全零 PCM 失锁。
        if let Some(transport) = self.info.dsd {
            if filled < needed {
                let store_bytes = self.dsd.as_ref().map(|dsd| dsd.store_bytes).unwrap_or(3);
                let rest = &mut self.scratch[filled..];
                match transport {
                    DsdTransport::Dop => fill_dop_silence(
                        rest,
                        self.channels as usize,
                        store_bytes,
                        &mut self.silence_phase,
                    ),
                    DsdTransport::Native => fill_native_silence(rest),
                }
            }
        }
        self.render
            .write_to_device(&self.scratch, None)
            .map_err(|error| AudioError::new(ErrorCode::StreamOpenFailed, format!("独占写入失败：{error}")))?;
        if playing && self.eof.load(Ordering::Relaxed) {
            let empty = self
                .queue
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .is_empty();
            if empty {
                shared.ended.store(true, Ordering::SeqCst);
                shared.playing.store(false, Ordering::SeqCst);
            }
        }
        Ok(())
    }

    /// 在独占流中跳转到指定位置。
    fn seek(&mut self, position_ms: u64, shared: &Shared) {
        self.reader_alive.store(false, Ordering::SeqCst);
        self.queue
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clear();
        self.eof.store(false, Ordering::SeqCst);
        let reader_alive = Arc::new(AtomicBool::new(true));
        let path = self.path.clone();
        let result = if let Some(dsd) = &self.dsd {
            spawn_dsd_reader(
                &path,
                position_ms,
                dsd.transport,
                dsd.store_bytes,
                self.sample_rate,
                self.blockalign,
                self.queue.clone(),
                self.eof.clone(),
                reader_alive.clone(),
            )
            .map(|()| None)
        } else {
            if let Some(child) = &mut self.child {
                kill_child(child);
            }
            spawn_decoder(
                &path,
                position_ms,
                self.sample_rate,
                self.channels,
                self.ffmpeg_format,
                self.queue.clone(),
                self.eof.clone(),
                reader_alive.clone(),
                self.blockalign,
            )
            .map(Some)
        };
        match result {
            Ok(child) => {
                self.child = child;
                self.reader_alive = reader_alive;
                self.silence_phase = false;
                shared.position_frames.store(
                    ms_to_frames(position_ms, self.sample_rate),
                    Ordering::SeqCst,
                );
                shared.ended.store(false, Ordering::SeqCst);
            }
            Err(_) => {
                shared.ended.store(true, Ordering::SeqCst);
            }
        }
    }

    /// 停止独占输出并释放设备。
    fn stop(&mut self, shared: &Shared) {
        self.reader_alive.store(false, Ordering::SeqCst);
        if let Some(child) = &mut self.child {
            kill_child(child);
        }
        let _ = self.client.stop_stream();
        self.queue
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clear();
        shared.exclusive.store(false, Ordering::SeqCst);
        shared.dsd_transport.store(0, Ordering::SeqCst);
        shared.dsd_rate.store(0, Ordering::SeqCst);
        shared.active.store(false, Ordering::SeqCst);
        shared.playing.store(false, Ordering::SeqCst);
        shared.eof.store(false, Ordering::SeqCst);
        shared.ended.store(false, Ordering::SeqCst);
        shared.position_frames.store(0, Ordering::SeqCst);
        shared
            .sample_rate
            .store(shared.shared_rate.load(Ordering::SeqCst), Ordering::SeqCst);
        shared
            .stream_bits
            .store(shared.shared_bits.load(Ordering::SeqCst), Ordering::SeqCst);
        *shared
            .loaded_path
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
    }
}

/// 按驱动声明的非 PCM 子格式探测 Native DSD。
#[cfg(windows)]
fn probe_native_format(
    device: &wasapi::Device,
    client: &wasapi::AudioClient,
    dsd_rate: u32,
    channels: u16,
) -> Result<Option<wasapi::WaveFormat>, String> {
    use wasapi::{SampleType, WaveFormat};

    let ranges = device
        .get_data_ranges()
        .map_err(|error| format!("读取设备格式范围失败：{error}"))?;
    for range in ranges {
        // PCM / IEEE float 是普通 PCM 路径；其余（且非零）才可能是原始 DSD。
        if range.sample_type().is_some() {
            continue;
        }
        if range.subformat == wasapi::GUID::from_u128(0) {
            continue;
        }
        if u32::from(channels) > range.max_channels {
            continue;
        }
        if dsd_rate < range.min_samplerate || dsd_rate > range.max_samplerate {
            continue;
        }
        let mut format = WaveFormat::new(
            8,
            8,
            SampleType::Int,
            dsd_rate as usize,
            channels as usize,
            None,
        );
        format.wave_fmt.Format.nBlockAlign = channels;
        format.wave_fmt.Format.nAvgBytesPerSec = dsd_rate / 8 * u32::from(channels);
        format.wave_fmt.SubFormat = range.subformat;
        if client
            .is_supported(&format, wasapi::ShareMode::Exclusive)
            .is_ok()
        {
            return Ok(Some(format));
        }
    }
    Ok(None)
}

#[cfg(windows)]
fn initialize_exclusive(
    client: &mut wasapi::AudioClient,
    format: &wasapi::WaveFormat,
) -> Result<(), wasapi::WasapiError> {
    use wasapi::StreamMode;
    let (def_period, _min_period) = client.get_device_period()?;
    let period = client
        .calculate_aligned_period_near(def_period, Some(128), format)
        .unwrap_or(def_period);
    let mode = StreamMode::PollingExclusive {
        period_hns: period,
        buffer_duration_hns: period.saturating_mul(12),
    };
    client.initialize_client(format, wasapi::Direction::Render, mode, None)
}

/// 预填充静音帧并启动独占流，同时写入共享状态。
#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
fn start_dsd_stream(
    client: &wasapi::AudioClient,
    render: &wasapi::AudioRenderClient,
    shared: &Shared,
    path: &Path,
    start_ms: u64,
    position_rate: u32,
    bit_depth: u16,
    transport: DsdTransport,
    channels: usize,
    blockalign: usize,
    store_bytes: usize,
    queue: &Arc<Mutex<VecDeque<u8>>>,
    eof: &Arc<AtomicBool>,
) -> Result<(), AudioError> {
    let buffer_frames = client.get_buffer_size().unwrap_or(0) as usize;
    // 等首块数据就绪（约 200 ms），避免开流即欠载。
    let target_bytes = position_rate as usize * blockalign / 5;
    let deadline = Instant::now() + Duration::from_millis(1500);
    while Instant::now() < deadline {
        let length = queue
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .len();
        if length >= target_bytes || eof.load(Ordering::SeqCst) {
            break;
        }
        thread::sleep(Duration::from_millis(10));
    }
    // 首缓冲写入与流格式匹配的静音，避免 DAC 在 DoP 锁定前听到爆音。
    if buffer_frames > 0 && blockalign > 0 {
        let frames = if transport == DsdTransport::Dop {
            buffer_frames & !1 // DoP 标记按双帧交替
        } else {
            buffer_frames
        };
        let mut silence = vec![0u8; frames * blockalign];
        match transport {
            DsdTransport::Dop => {
                let mut phase = false;
                fill_dop_silence(&mut silence, channels, store_bytes, &mut phase);
            }
            DsdTransport::Native => fill_native_silence(&mut silence),
        }
        render.write_to_device(&silence, None).map_err(|error| {
            AudioError::new(ErrorCode::StreamOpenFailed, format!("DSD 缓冲失败：{error}"))
        })?;
    }
    client.start_stream().map_err(|error| {
        AudioError::new(ErrorCode::StreamOpenFailed, format!("DSD 开流失败：{error}"))
    })?;
    shared.underrun.store(0, Ordering::SeqCst);
    shared
        .position_frames
        .store(ms_to_frames(start_ms, position_rate), Ordering::SeqCst);
    shared.sample_rate.store(position_rate, Ordering::SeqCst);
    shared
        .stream_bits
        .store(u32::from(bit_depth), Ordering::SeqCst);
    shared
        .dsd_transport
        .store(dsd_transport_code(Some(transport)), Ordering::SeqCst);
    shared.playing.store(true, Ordering::SeqCst);
    shared.active.store(true, Ordering::SeqCst);
    shared.eof.store(false, Ordering::SeqCst);
    shared.ended.store(false, Ordering::SeqCst);
    *shared
        .loaded_path
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) =
        Some(path.display().to_string());
    Ok(())
}

#[cfg(windows)]
fn spawn_decoder(
    path: &Path,
    start_ms: u64,
    sample_rate: u32,
    channels: u16,
    ffmpeg_format: &'static str,
    queue: Arc<Mutex<VecDeque<u8>>>,
    eof: Arc<AtomicBool>,
    alive: Arc<AtomicBool>,
    blockalign: usize,
) -> Result<Child, AudioError> {
    let tools = entropy_decoder::locate()
        .map_err(|error| AudioError::new(error.code, error.message))?;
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
        .args(["-f", ffmpeg_format, "-"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = command.spawn().map_err(|error| {
        AudioError::new(ErrorCode::DecodeFailed, format!("独占解码启动失败：{error}"))
    })?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| AudioError::new(ErrorCode::DecodeFailed, "独占解码无输出"))?;
    let max_bytes = sample_rate as usize * blockalign * MAX_BUFFER_SECONDS;
    thread::Builder::new()
        .name("entropy-exclusive-reader".into())
        .spawn(move || {
            let mut buffer = vec![0u8; 64 * 1024];
            loop {
                if !alive.load(Ordering::Acquire) {
                    break;
                }
                match stdout.read(&mut buffer) {
                    Ok(0) => {
                        eof.store(true, Ordering::SeqCst);
                        break;
                    }
                    Ok(size) => {
                        while alive.load(Ordering::Acquire) {
                            let length = queue
                                .lock()
                                .unwrap_or_else(|poisoned| poisoned.into_inner())
                                .len();
                            if length + size <= max_bytes {
                                break;
                            }
                            thread::sleep(Duration::from_millis(5));
                        }
                        if !alive.load(Ordering::Acquire) {
                            break;
                        }
                        // 在队列锁内复核 alive：避免切歌清空缓冲后又写入上一首的残留字节。
                        let mut sink = queue
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        if !alive.load(Ordering::Acquire) {
                            break;
                        }
                        sink.extend(&buffer[..size]);
                    }
                    Err(_) => {
                        eof.store(true, Ordering::SeqCst);
                        break;
                    }
                }
            }
        })
        .map_err(|error| {
            AudioError::new(ErrorCode::DecodeFailed, format!("独占解码线程失败：{error}"))
        })?;
    Ok(child)
}

/// DSF → DoP / Native 打包线程。
#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
fn spawn_dsd_reader(
    path: &Path,
    start_ms: u64,
    transport: DsdTransport,
    store_bytes: usize,
    position_rate: u32,
    blockalign: usize,
    queue: Arc<Mutex<VecDeque<u8>>>,
    eof: Arc<AtomicBool>,
    alive: Arc<AtomicBool>,
) -> Result<(), AudioError> {
    let mut source = DsfSource::open(path, start_ms)?;
    let max_bytes = position_rate as usize * blockalign * MAX_BUFFER_SECONDS;
    thread::Builder::new()
        .name("entropy-dsd-reader".into())
        .spawn(move || {
            let mut packed = Vec::with_capacity(64 * 1024);
            let mut marker_phase = false;
            loop {
                if !alive.load(Ordering::Acquire) {
                    break;
                }
                packed.clear();
                match source.next_packed(transport, store_bytes, &mut marker_phase, &mut packed) {
                    Ok(true) => {
                        while alive.load(Ordering::Acquire) {
                            let length = queue
                                .lock()
                                .unwrap_or_else(|poisoned| poisoned.into_inner())
                                .len();
                            if length + packed.len() <= max_bytes {
                                break;
                            }
                            thread::sleep(Duration::from_millis(5));
                        }
                        if !alive.load(Ordering::Acquire) {
                            break;
                        }
                        // 在队列锁内复核 alive，避免旧一代的数据混进新曲目的开头。
                        let mut sink = queue
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        if !alive.load(Ordering::Acquire) {
                            break;
                        }
                        sink.extend(&packed);
                    }
                    Ok(false) => {
                        eof.store(true, Ordering::SeqCst);
                        break;
                    }
                    Err(_) => {
                        eof.store(true, Ordering::SeqCst);
                        break;
                    }
                }
            }
        })
        .map_err(|error| {
            AudioError::new(ErrorCode::DecodeFailed, format!("DSD 读取线程失败：{error}"))
        })?;
    Ok(())
}

#[cfg(windows)]
fn kill_child(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}


