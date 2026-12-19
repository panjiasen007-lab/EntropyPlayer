//! 播放引擎骨架：唯一状态写入点。
//!
//! 对齐 FR-ENG-001 / 005 / 006 / 009 / 010 / 011、FR-DEC-007、FR-OUT-004 / 010：
//! - 五态迁移走 `set_state`，非法迁移返回 E003
//! - 队列移除自动补位，插播只改下一首
//! - 随机模式使用不重复采样（shuffle bag）
//! - MQA 守卫与信号路径由核心 crate 统一计算
//!
//! 真实内核在此之上接入解码线程、音频回调与 SQLite；本骨架保持零依赖、
//! 可在无设备环境做单元测试与冒烟。

use entropy_core::{
    build_signal_path, mqa_guard, AudioFormat, Counters, DeviceInfo, DsdMode, DsdPathState,
    DsdTransport, EngineError, ErrorCode, GaplessInfo, MqaGuardInput, MqaInfo, MqaMode, OutputMode,
    PathBuildInput, PlayMode, PlaybackState, QueueItem, Snapshot, Track, TrackId,
};
use entropy_dsp::{clamp_gain, BAND_COUNT, EQ_FREQS};
use std::collections::HashMap;

/// 后台时钟推进结果（Tauri 壳层每 100 ms 调用一次）。
#[derive(Debug, Clone, Copy)]
pub struct TickInfo {
    pub position_ms: u64,
    pub duration_ms: u64,
    pub state: PlaybackState,
    /// 曲目自然结束 / 切歌 / 进入 Idle 时为 true，需要下发完整 Snapshot。
    pub track_changed: bool,
}

#[derive(Debug, Clone)]
pub struct EngineConfig {
    pub output_mode: OutputMode,
    pub backend: String,
    pub device_name: String,
    /// 当前真实出声设备的传输类型：speaker / bluetooth / usb / wired / unknown。
    pub device_transport: String,
    pub gapless: bool,
    pub gapless_target_ms: u32,
    pub gapless_fallback: bool,
    pub mqa_mode: MqaMode,
    /// DSD 输出策略：自动 / 原生 / DoP / PCM。
    pub dsd_mode: DsdMode,
    /// DSD 转 PCM 时的目标采样率（Hz）；0 = 按 DSD 倍数自动选择。
    pub dsd_pcm_rate: u32,
    /// 采样率跟随源：关闭时固定系统混音采样率（48 kHz）。
    pub follow_sample_rate: bool,
    pub dac_confirmed: bool,
    /// 播放到文件夹 / 专辑末尾时是否继续播下一首。
    pub folder_skip: bool,
    pub album_skip: bool,
    /// 实际输出流参数，由音频后端在开流 / 切轨后上报。
    pub stream_rate: u32,
    pub stream_bits: u8,
    pub stream_exclusive: bool,
}

impl Default for EngineConfig {
    fn default() -> Self {
        Self {
            output_mode: OutputMode::Shared,
            backend: "wasapi".into(),
            device_name: "默认输出设备".into(),
            device_transport: "unknown".into(),
            gapless: true,
            gapless_target_ms: 5,
            gapless_fallback: true,
            mqa_mode: MqaMode::Auto,
            dsd_mode: DsdMode::Auto,
            dsd_pcm_rate: 0,
            follow_sample_rate: true,
            dac_confirmed: true,
            folder_skip: true,
            album_skip: true,
            stream_rate: 48_000,
            stream_bits: 16,
            stream_exclusive: false,
        }
    }
}

pub struct Engine {
    pub tracks: Vec<Track>,
    pub queue: Vec<TrackId>,
    pub current: usize,
    pub position_ms: u64,
    pub state: PlaybackState,
    pub mode: PlayMode,
    pub volume_db: f32,
    pub eq_enabled: bool,
    pub eq_preset: String,
    pub eq_bands: [f32; BAND_COUNT],
    pub config: EngineConfig,
    pub counters: Counters,
    pub queue_version: u64,
    pub last_error: Option<EngineError>,
    /// 当前曲目实际走通的 DSD 传输方式（None 表示 PCM / 非 DSD）。
    pub dsd_transport: Option<DsdTransport>,
    pub dsd_rate: u32,
    /// DSD 未能走位流时的可读原因（shared / native_unsupported / 开流错误）。
    pub dsd_reason: Option<String>,
    /// 最近一次输出失败的可读原因（开流失败 / 设备不支持等）；成功开流后清空。
    pub output_error: String,
    /// 当前是否真的有活跃的输出流。
    pub stream_active: bool,
    /// id → tracks 下标索引：5 万级曲库下避免每次查找都线性扫描。
    track_index: HashMap<String, usize>,
    rng: u64,
    shuffle_seen: Vec<usize>,
}

/// 曲目元数据是否一致：用于扫描时只回传 / 持久化真正变化的条目。
fn track_metadata_eq(a: &Track, b: &Track) -> bool {
    a.path == b.path
        && a.cue_index == b.cue_index
        && a.cue_start_ms == b.cue_start_ms
        && a.cue_sheet == b.cue_sheet
        && a.title == b.title
        && a.artist == b.artist
        && a.album == b.album
        && a.year == b.year
        && a.genre == b.genre
        && a.duration_ms == b.duration_ms
        && a.format.container == b.format.container
        && a.format.codec == b.format.codec
        && a.format.sample_rate == b.format.sample_rate
        && a.format.bit_depth == b.format.bit_depth
        && a.format.channels == b.format.channels
        && a.format.is_dsd == b.format.is_dsd
        && a.format.dsd_rate == b.format.dsd_rate
        && a.format.bitrate == b.format.bitrate
        && a.format.lossless == b.format.lossless
        && a.is_mqa == b.is_mqa
        && a.mqa_fold == b.mqa_fold
        && a.lyrics == b.lyrics
}

impl Engine {
    /// 用初始曲目构建引擎。
    pub fn new(tracks: Vec<Track>) -> Self {
        let queue: Vec<TrackId> = tracks.iter().map(|t| t.id.clone()).collect();
        let track_index: HashMap<String, usize> = tracks
            .iter()
            .enumerate()
            .map(|(position, track)| (track.id.clone(), position))
            .collect();
        Self {
            tracks,
            track_index,
            queue,
            current: 0,
            position_ms: 0,
            state: PlaybackState::Idle,
            mode: PlayMode::Sequential,
            volume_db: -6.0,
            eq_enabled: false,
            eq_preset: "flat".into(),
            eq_bands: [0.0; BAND_COUNT],
            config: EngineConfig::default(),
            counters: Counters {
                gain_db: -6.0,
                ..Counters::default()
            },
            queue_version: 1,
            last_error: None,
            dsd_transport: None,
            dsd_rate: 0,
            dsd_reason: None,
            output_error: String::new(),
            stream_active: false,
            rng: 0x9E37_79B9_7F4A_7C15,
            shuffle_seen: Vec::new(),
        }
    }

    /* ---------------- 查询 ---------------- */

    /// 获取当前播放曲目。
    pub fn current_track(&self) -> Option<&Track> {
        self.queue.get(self.current).and_then(|id| self.track_by_id(id))
    }

    /// 按 id 查找曲目。
    pub fn track_by_id(&self, id: &str) -> Option<&Track> {
        self.track_index
            .get(id)
            .and_then(|&index| self.tracks.get(index))
            .filter(|track| track.id == id)
    }

    /// 全部曲目（内置样例 + 扫描 / 导入的外部曲目）。
    pub fn all_tracks(&self) -> &[Track] {
        &self.tracks
    }

    /// 接入外部曲目（扫描 / FFmpeg 探测结果）；同 id 覆盖。
    pub fn insert_external_track(&mut self, track: Track) -> usize {
        if let Some(&index) = self.track_index.get(&track.id) {
            self.tracks[index] = track;
            index
        } else {
            self.tracks.push(track);
            let index = self.tracks.len() - 1;
            self.track_index
                .insert(self.tracks[index].id.clone(), index);
            index
        }
    }

    /// 批量合并外部曲目：一次构建 id → index 索引，避免大曲库逐首线性查找（O(n²)）。
    /// 返回新增数量，以及需要写入 SQLite / 回传前端的「新增或元数据变化」曲目。
    pub fn merge_external_tracks(&mut self, tracks: Vec<Track>) -> (usize, Vec<Track>) {
        let index = &mut self.track_index;
        let mut added = 0usize;
        let mut changed = Vec::new();
        for track in tracks {
            if let Some(&position) = index.get(&track.id) {
                if !track_metadata_eq(&self.tracks[position], &track) {
                    self.tracks[position] = track.clone();
                    changed.push(track);
                }
            } else {
                index.insert(track.id.clone(), self.tracks.len());
                added += 1;
                changed.push(track.clone());
                self.tracks.push(track);
            }
        }
        (added, changed)
    }

    /// 从曲库移除曲目（源文件由外壳决定是否删除）；正在播放的曲目被移除时回到 Idle。
    pub fn remove_tracks(&mut self, ids: &[String]) -> usize {
        let current_id = self.queue.get(self.current).cloned();
        let before = self.tracks.len();
        // 5 万级批量删除时逐项线性比对是 O(n×m)：改用集合一次判定。
        let remove_set: std::collections::HashSet<&str> =
            ids.iter().map(|id| id.as_str()).collect();
        self.tracks.retain(|track| !remove_set.contains(track.id.as_str()));
        let removed = before - self.tracks.len();
        if removed == 0 {
            return 0;
        }
        // 下标整体前移：重建 id → 下标索引，避免后续查找命中错误曲目。
        self.track_index = self
            .tracks
            .iter()
            .enumerate()
            .map(|(position, track)| (track.id.clone(), position))
            .collect();
        self.queue.retain(|id| !remove_set.contains(id.as_str()));
        self.shuffle_seen.clear();
        if current_id
            .as_ref()
            .map(|id| remove_set.contains(id.as_str()))
            .unwrap_or(false)
        {
            // 正在播放的曲目被移出曲库：连同队列一起清空，
            // 播放条回到“没有歌曲播放”的待机状态（下次播放从队列/曲库重新开始）。
            self.queue.clear();
            self.current = 0;
            self.state = PlaybackState::Idle;
            self.position_ms = 0;
        } else if self.current >= self.queue.len() {
            self.current = self.queue.len().saturating_sub(1);
        }
        self.queue_version += 1;
        removed
    }

    /// 用真实音频输出位置同步时钟（不触发切歌）。
    pub fn set_position(&mut self, position_ms: u64) {
        let duration = self.current_track().map(|t| t.duration_ms).unwrap_or(0);
        self.position_ms = position_ms.min(duration);
    }

    /// 推进播放时钟；只在 Playing 时前进，越过结尾时自动切歌。
    pub fn advance(&mut self, delta_ms: u64) -> Option<TickInfo> {
        if self.state != PlaybackState::Playing {
            return None;
        }
        let duration = self.current_track().map(|t| t.duration_ms).unwrap_or(0);
        if duration == 0 {
            return None;
        }
        self.position_ms = self.position_ms.saturating_add(delta_ms).min(duration);
        let mut track_changed = false;
        if self.position_ms >= duration {
            let _ = self.handle_track_end();
            track_changed = true;
        }
        Some(TickInfo {
            position_ms: self.position_ms,
            duration_ms: self.current_track().map(|t| t.duration_ms).unwrap_or(0),
            state: self.state,
            track_changed,
        })
    }

    /// 当前输出设备的采样率与位深。
    fn device_rates(&self) -> (u32, u8) {
        (
            self.config.stream_rate.max(1),
            self.config.stream_bits.max(1),
        )
    }

    /// 生成输出设备的展示文案。
    fn output_label(&self) -> String {
        // 真实出声设备名（系统路由上报）；占位名不参与显示。
        let device = self.config.device_name.trim();
        let device = if device.is_empty() || device == "默认输出设备" {
            ""
        } else {
            device
        };
        let base = match self.config.backend.as_str() {
            "wasapi" => {
                if self.config.stream_exclusive {
                    format!(
                        "WASAPI {}",
                        match self.config.output_mode {
                            OutputMode::StrictExclusive => "strict exclusive",
                            _ => "exclusive",
                        }
                    )
                } else {
                    "WASAPI shared".into()
                }
            }
            "android_hwa" => {
                if device.is_empty() {
                    "LHDC 无线（有损）".into()
                } else {
                    format!("{device} · LHDC 无线（有损）")
                }
            }
            "aaudio" if self.config.stream_exclusive => {
                if device.is_empty() {
                    "USB 直驱（绕过系统混音）".into()
                } else {
                    format!("{device} · USB 直驱")
                }
            }
            "aaudio" => {
                if device.is_empty() {
                    "AAudio 共享（系统重采样）".into()
                } else {
                    format!("{device} · AAudio 共享")
                }
            }
            other => other.to_string(),
        };
        match (self.dsd_transport, self.dsd_reason.as_deref()) {
            (Some(DsdTransport::Native), _) => format!("{base} · DSD native"),
            (Some(DsdTransport::Dop), Some(_)) => format!("{base} · DoP（Native 不可用）"),
            (Some(DsdTransport::Dop), None) => format!("{base} · DoP"),
            (None, Some(reason)) if reason == "pcm" => format!("{base} · DSD → PCM"),
            (None, Some(reason)) if !reason.is_empty() => format!("{base} · DSD 回退"),
            _ => base,
        }
    }

    /// 音频后台上报实际开流参数；MQA 守卫与信号路径都以此为准。
    pub fn set_stream_status(&mut self, sample_rate: u32, bit_depth: u8, exclusive: bool) {
        self.config.stream_rate = sample_rate.max(1);
        self.config.stream_bits = bit_depth.max(1);
        self.config.stream_exclusive = exclusive;
    }

    /// 记录实际输出设备名（Android 使用系统默认设备时不再显示占位名）。
    pub fn set_device_name(&mut self, name: &str) {
        self.config.device_name = name.to_string();
    }

    /// 上报系统当前真实出声的设备与传输类型（由 Android / 移动端路由桥接调用）。
    pub fn set_device_route(&mut self, name: &str, transport: &str) {
        let name = name.trim();
        // 「默认输出设备」是占位名：收到真实扬声器 / 蓝牙 / USB 名称时才覆盖。
        if !name.is_empty() && name != "默认输出设备" {
            self.config.device_name = name.to_string();
        }
        let transport = transport.trim().to_lowercase();
        if !transport.is_empty() {
            self.config.device_transport = transport;
        }
    }

    /// 记录输出失败原因；空串表示清除（成功开流后调用）。
    pub fn set_output_error(&mut self, message: impl Into<String>) {
        self.output_error = message.into();
    }

    /// 记录当前是否真的有活跃输出流（播放中为 false 时界面应提示「没有声音」）。
    pub fn set_stream_active(&mut self, active: bool) {
        self.stream_active = active;
    }

    /// 计算当前曲目的 MQA 守卫结果。
    fn mqa_info(&self, track: Option<&Track>) -> MqaInfo {
        let track = match track {
            Some(t) if t.is_mqa => t,
            _ => return MqaInfo::none(),
        };
        let (rate, _) = self.device_rates();
        // Android USB 直驱：音量由 DAC 硬件承担、音源逐位送出，
        // 数字增益与无缝切歌都不参与链路，不能作为阻断 MQA 直通的理由。
        let android_direct = cfg!(target_os = "android") && self.config.stream_exclusive;
        mqa_guard(&MqaGuardInput {
            detected: track.is_mqa,
            mode: self.config.mqa_mode,
            fold: track.mqa_fold,
            bit_depth: track.format.bit_depth,
            sample_rate: track.format.sample_rate,
            device_rate: rate,
            output_exclusive: self.config.stream_exclusive,
            volume_db: if android_direct { 0.0 } else { self.volume_db },
            dsp_bypassed: !self.eq_enabled,
            gapless: if android_direct { false } else { self.config.gapless },
            // Android USB 直驱只连接真实 USB DAC：用户已确认设备支持 MQA，
            // 不再要求桌面端那一步「设备能力确认」。
            dac_confirmed: if android_direct {
                true
            } else {
                self.config.dac_confirmed
            },
        })
    }

    /// 构建当前播放快照。
    pub fn snapshot(&self) -> Snapshot {
        let track = self.current_track().cloned();
        let (rate, bit) = self.device_rates();
        let mqa = self.mqa_info(track.as_ref());
        let shared = !self.config.stream_exclusive;
        let counters = Counters {
            gain_db: self.volume_db,
            resample_count: if shared
                && self.dsd_transport.is_none()
                && track
                    .as_ref()
                    .map(|t| t.format.sample_rate != self.config.stream_rate)
                    .unwrap_or(false)
            {
                1
            } else {
                0
            },
            ..self.counters
        };
        let path = build_signal_path(&PathBuildInput {
            track: track.as_ref(),
            volume_db: self.volume_db,
            eq_enabled: self.eq_enabled,
            eq_preset: &self.eq_preset,
            fading: false,
            shared,
            output_label: &self.output_label(),
            device_rate: rate,
            device_bit_depth: bit,
            mqa: &mqa,
            dsd: DsdPathState {
                mode: self.config.dsd_mode,
                transport: self.dsd_transport,
                rate: self.dsd_rate,
                fallback_reason: self.dsd_reason.clone(),
            },
            counters,
        });
        // 队列快照只保留 id（序列化层同样不输出标题）：5 万首队列下
        // 逐项克隆曲名 / 艺术家会让每次 snapshot 多出数万次分配与复制。
        let queue = self
            .queue
            .iter()
            .enumerate()
            .map(|(index, id)| QueueItem {
                index,
                track_id: id.clone(),
                title: String::new(),
                artist: String::new(),
                duration_ms: 0,
            })
            .collect();
        Snapshot {
            state: self.state,
            item: track.clone(),
            position_ms: self.position_ms,
            duration_ms: track.as_ref().map(|t| t.duration_ms).unwrap_or(0),
            volume_db: self.volume_db,
            mode: self.mode,
            gapless: GaplessInfo {
                enabled: self.config.gapless,
                target_ms: self.config.gapless_target_ms,
                fallback_active: self.config.gapless_fallback
                    && self.counters.last_gap_ms > self.config.gapless_target_ms as f32
                    && self.counters.last_gap_ms > 0.0,
                last_gap_ms: self.counters.last_gap_ms,
            },
            mqa,
            path,
            queue,
            queue_version: self.queue_version,
            device: DeviceInfo {
                backend: self.config.backend.clone(),
                id: format!("{{route-{}}}", self.config.device_transport),
                name: self.config.device_name.clone(),
                mode: if self.config.stream_exclusive {
                    // 独占流真实生效即视为独占输出：Android USB 直驱不依赖设置页的
                    // output_mode（默认仍是 shared），否则信号路径 / 设置页会误报共享。
                    match self.config.output_mode {
                        OutputMode::StrictExclusive => OutputMode::StrictExclusive,
                        _ => OutputMode::Exclusive,
                    }
                } else {
                    OutputMode::Shared
                },
                transport: self.config.device_transport.clone(),
                codec: String::new(),
                bitrate_kbps: 0,
                wireless_lossy: self.config.device_transport == "bluetooth",
                sample_rate: rate,
                bit_depth: bit,
                opened: true,
                last_error: self.output_error.clone(),
                stream_active: self.stream_active,
            },
        }
    }

    /* ---------------- 状态机 ---------------- */

    /// 执行状态机迁移并校验合法性。
    fn set_state(&mut self, to: PlaybackState) -> Result<(), EngineError> {
        if !self.state.can_transition(to) {
            let err = EngineError::new(
                ErrorCode::StateConflict,
                format!("非法状态迁移 {} → {}", self.state.as_str(), to.as_str()),
            );
            self.last_error = Some(err.clone());
            return Err(err);
        }
        self.state = to;
        Ok(())
    }

    /// 从错误态恢复到空闲态。
    fn reset_from_error(&mut self) -> Result<(), EngineError> {
        if self.state == PlaybackState::Error {
            self.set_state(PlaybackState::Idle)?;
        }
        Ok(())
    }

    /* ---------------- 命令 ---------------- */

    /// 打开指定曲目并开始播放。
    pub fn open(&mut self, track_id: &str) -> Result<Snapshot, EngineError> {
        let index = match self.queue.iter().position(|id| id == track_id) {
            Some(i) => i,
            None => {
                if self.track_by_id(track_id).is_none() {
                    return Err(
                        self.fail(ErrorCode::PathUnreadable, format!("曲目不存在：{track_id}"))
                    );
                }
                self.queue.push(track_id.to_string());
                self.queue_version += 1;
                self.queue.len() - 1
            }
        };
        self.reset_from_error()?;
        self.set_state(PlaybackState::Loading)?;
        self.current = index;
        self.position_ms = 0;
        self.counters.last_gap_ms = 0.0;
        self.set_state(PlaybackState::Playing)?;
        Ok(self.snapshot())
    }

    /// 开始或继续播放。
    pub fn play(&mut self) -> Result<Snapshot, EngineError> {
        match self.state {
            PlaybackState::Playing => Ok(self.snapshot()),
            PlaybackState::Paused => {
                self.set_state(PlaybackState::Playing)?;
                Ok(self.snapshot())
            }
            PlaybackState::Idle => {
                if self.queue.is_empty() {
                    return Err(self.fail(ErrorCode::StateConflict, "队列为空"));
                }
                self.set_state(PlaybackState::Loading)?;
                self.set_state(PlaybackState::Playing)?;
                Ok(self.snapshot())
            }
            PlaybackState::Loading => {
                Err(self.fail(ErrorCode::StateConflict, "正在加载，忽略 play"))
            }
            PlaybackState::Error => {
                Err(self.fail(ErrorCode::StateConflict, "错误态需先 reconnect"))
            }
        }
    }

    /// 暂停播放。
    pub fn pause(&mut self) -> Result<Snapshot, EngineError> {
        if self.state != PlaybackState::Playing {
            return Err(self.fail(ErrorCode::StateConflict, "仅 Playing 可暂停"));
        }
        self.set_state(PlaybackState::Paused)?;
        Ok(self.snapshot())
    }

    /// 停止播放并清空进度。
    pub fn stop(&mut self) -> Result<Snapshot, EngineError> {
        if self.state != PlaybackState::Idle {
            self.set_state(PlaybackState::Idle)?;
        }
        self.position_ms = 0;
        Ok(self.snapshot())
    }

    /// 跳转到指定播放位置。
    pub fn seek(&mut self, position_ms: u64) -> Result<Snapshot, EngineError> {
        let duration = match self.current_track() {
            Some(t) => t.duration_ms,
            None => return Err(self.fail(ErrorCode::StateConflict, "没有当前曲目")),
        };
        if self.state == PlaybackState::Idle || self.state == PlaybackState::Error {
            return Err(self.fail(ErrorCode::StateConflict, "当前状态不可 seek"));
        }
        self.position_ms = position_ms.min(duration);
        Ok(self.snapshot())
    }

    /// 设置播放模式。
    pub fn set_mode(&mut self, mode: PlayMode) -> Snapshot {
        self.mode = mode;
        self.shuffle_seen.clear();
        self.snapshot()
    }

    /// 依次切换播放模式。
    pub fn cycle_mode(&mut self) -> Snapshot {
        self.set_mode(self.mode.cycle())
    }

    /// 设置增益（分贝）。
    pub fn set_volume(&mut self, db: f32) -> Result<Snapshot, EngineError> {
        if !db.is_finite() || !(-60.0..=0.0).contains(&db) {
            return Err(self.fail(ErrorCode::InvalidArgument, "音量必须在 −60..0 dB"));
        }
        self.volume_db = (db * 2.0).round() / 2.0;
        self.counters.gain_db = self.volume_db;
        Ok(self.snapshot())
    }

    /// 启用或停用 EQ 预设。
    pub fn set_eq(&mut self, enabled: bool, preset: Option<&str>) -> Result<Snapshot, EngineError> {
        if let Some(preset) = preset {
            let Some(gains) = entropy_dsp::preset_gains(preset) else {
                return Err(self.fail(
                    ErrorCode::InvalidArgument,
                    format!("未知 EQ 预设：{preset}"),
                ));
            };
            self.eq_preset = preset.to_string();
            self.eq_bands = gains;
        }
        self.eq_enabled = enabled;
        Ok(self.snapshot())
    }

    /// 前端 31 段曲线整体下发；preset 为空表示自定义曲线。
    pub fn apply_eq(
        &mut self,
        enabled: bool,
        bands: &[f32],
        preset: Option<&str>,
    ) -> Result<Snapshot, EngineError> {
        if bands.len() != BAND_COUNT {
            return Err(self.fail(
                ErrorCode::InvalidArgument,
                format!("EQ 需要 {BAND_COUNT} 段增益"),
            ));
        }
        for (index, value) in bands.iter().enumerate() {
            self.eq_bands[index] = clamp_gain(*value);
        }
        self.eq_enabled = enabled;
        self.eq_preset = preset
            .filter(|key| entropy_dsp::preset_gains(key).is_some())
            .map(str::to_string)
            .unwrap_or_else(|| {
                if self.eq_bands.iter().any(|gain| gain.abs() > 0.01) {
                    "custom".into()
                } else {
                    "flat".into()
                }
            });
        Ok(self.snapshot())
    }

    /// 调整单个 EQ 频段增益。
    pub fn set_eq_band(&mut self, index: usize, db: f32) -> Result<Snapshot, EngineError> {
        if index >= EQ_FREQS.len() {
            return Err(self.fail(ErrorCode::InvalidArgument, "EQ 频点索引越界"));
        }
        let value = clamp_gain(db);
        self.eq_bands[index] = value;
        if value.abs() > 0.0 {
            self.eq_enabled = true;
            self.eq_preset = "custom".into();
        }
        Ok(self.snapshot())
    }

    /// 开关无缝播放。
    pub fn set_gapless(&mut self, enabled: bool) -> Snapshot {
        self.config.gapless = enabled;
        self.snapshot()
    }

    /// 设置共享或独占输出模式。
    pub fn set_output_mode(&mut self, mode: OutputMode) -> Snapshot {
        self.config.output_mode = mode;
        self.snapshot()
    }

    /// 用户确认 DAC 支持 MQA；守卫第 8 项。
    pub fn set_dac_confirmed(&mut self, confirmed: bool) -> Snapshot {
        self.config.dac_confirmed = confirmed;
        self.snapshot()
    }

    /// 文件夹 / 专辑跳曲开关：关闭后播到边界即停止。
    pub fn set_track_boundaries(&mut self, folder: bool, album: bool) -> Snapshot {
        self.config.folder_skip = folder;
        self.config.album_skip = album;
        self.snapshot()
    }

    /// 设置 DSD 输出方式。
    pub fn set_dsd_mode(&mut self, mode: DsdMode) -> Snapshot {
        self.config.dsd_mode = mode;
        self.snapshot()
    }

    /// 设置 DSD 转 PCM 的目标采样率；0 表示按 DSD 倍数自动选择。
    pub fn set_dsd_pcm_rate(&mut self, rate: u32) -> Snapshot {
        // 只接受常见无损档位（含 DSD256 / DSD512 对应的 705.6 kHz / 1411.2 kHz），
        // 避免用户误传导致开流失败；设备不支持时由输出层按同家族逐级减半。
        self.config.dsd_pcm_rate = match rate {
            44_100 | 48_000 | 88_200 | 96_000 | 176_400 | 192_000 | 352_800 | 384_000
            | 705_600 | 768_000 | 1_411_200 | 1_536_000 => rate,
            _ => 0,
        };
        self.snapshot()
    }

    /// 开关跟随源采样率。
    pub fn set_follow_sample_rate(&mut self, enabled: bool) -> Snapshot {
        self.config.follow_sample_rate = enabled;
        self.snapshot()
    }

    /// 音频后台上报真实 DSD 传输结果；None 表示当前曲目没有走 DSD 位流。
    pub fn set_dsd_status(
        &mut self,
        transport: Option<DsdTransport>,
        rate: u32,
        reason: Option<String>,
    ) {
        self.dsd_transport = transport;
        self.dsd_rate = rate;
        self.dsd_reason = reason;
    }

    /// 设置 MQA 模式并校验守卫。
    pub fn set_mqa_mode(&mut self, mode: MqaMode) -> Result<Snapshot, EngineError> {
        if mode == MqaMode::On {
            if let Some(track) = self.current_track().cloned() {
                if track.is_mqa {
                    let previous = self.config.mqa_mode;
                    self.config.mqa_mode = MqaMode::On;
                    let info = self.mqa_info(Some(&track));
                    self.config.mqa_mode = previous;
                    if !info.passthrough {
                        return Err(self.fail(
                            ErrorCode::MqaGuardFailed,
                            format!(
                                "MQA 直通条件不满足：{}",
                                info.reason.unwrap_or_else(|| "unknown".into())
                            ),
                        ));
                    }
                }
            }
        }
        self.config.mqa_mode = mode;
        Ok(self.snapshot())
    }

    /// 切换到下一首。
    pub fn next(&mut self, auto: bool) -> Result<Snapshot, EngineError> {
        if self.queue.is_empty() {
            return Err(self.fail(ErrorCode::StateConflict, "队列为空"));
        }
        if auto && self.mode == PlayMode::RepeatOne {
            self.position_ms = 0;
            return Ok(self.snapshot());
        }
        let previous = self.current;
        let target = match self.mode {
            PlayMode::Sequential => {
                if self.current + 1 < self.queue.len() {
                    self.current + 1
                } else if auto {
                    self.set_state(PlaybackState::Idle)?;
                    self.position_ms = 0;
                    return Ok(self.snapshot());
                } else {
                    0
                }
            }
            PlayMode::RepeatAll => (self.current + 1) % self.queue.len(),
            PlayMode::RepeatOne => (self.current + 1) % self.queue.len(),
            PlayMode::Shuffle => self.shuffle_next(),
        };
        let same_rate = self
            .track_by_id(&self.queue[previous])
            .zip(self.track_by_id(&self.queue[target]))
            .map(|(a, b)| a.format.sample_rate == b.format.sample_rate)
            .unwrap_or(false);
        let gapless_now = self.config.gapless && same_rate;
        let was_playing = self.state == PlaybackState::Playing;
        self.reset_from_error()?;
        if !(was_playing && gapless_now) {
            self.set_state(PlaybackState::Loading)?;
            self.set_state(PlaybackState::Playing)?;
        }
        self.current = target;
        self.position_ms = 0;
        self.counters.last_gap_ms = if gapless_now {
            3.2
        } else if self.config.gapless_fallback {
            48.0
        } else {
            120.0
        };
        Ok(self.snapshot())
    }

    /// 切换到上一首。
    pub fn prev(&mut self) -> Result<Snapshot, EngineError> {
        if self.queue.is_empty() {
            return Err(self.fail(ErrorCode::StateConflict, "队列为空"));
        }
        if self.position_ms > 8_000 {
            self.position_ms = 0;
            return Ok(self.snapshot());
        }
        let target = if self.current == 0 {
            self.queue.len() - 1
        } else {
            self.current - 1
        };
        self.reset_from_error()?;
        self.set_state(PlaybackState::Loading)?;
        self.set_state(PlaybackState::Playing)?;
        self.current = target;
        self.position_ms = 0;
        self.counters.last_gap_ms = 3.2;
        Ok(self.snapshot())
    }

    /// 曲目自然结束：单曲循环回 0；顺序末曲进 Idle；其余走 next(auto)。
    pub fn handle_track_end(&mut self) -> Result<Snapshot, EngineError> {
        if self.mode == PlayMode::RepeatOne {
            self.position_ms = 0;
            return Ok(self.snapshot());
        }
        if self.mode == PlayMode::Sequential && self.current + 1 >= self.queue.len() {
            self.set_state(PlaybackState::Idle)?;
            self.position_ms = 0;
            return Ok(self.snapshot());
        }
        // 文件夹 / 专辑跳曲：顺序播放时到达边界按开关决定是否继续。
        if self.mode == PlayMode::Sequential {
            if let (Some(current_id), Some(next_id)) = (
                self.queue.get(self.current).cloned(),
                self.queue.get(self.current + 1).cloned(),
            ) {
                let folder_of = |path: &str| {
                    std::path::Path::new(path)
                        .parent()
                        .map(|parent| parent.to_string_lossy().to_string())
                        .unwrap_or_default()
                };
                let (current_folder, current_album) = self
                    .track_by_id(&current_id)
                    .map(|track| (folder_of(&track.path), track.album.clone()))
                    .unwrap_or_default();
                let (next_folder, next_album) = self
                    .track_by_id(&next_id)
                    .map(|track| (folder_of(&track.path), track.album.clone()))
                    .unwrap_or_default();
                let folder_boundary = current_folder != next_folder;
                let album_boundary = current_album != next_album;
                if (!self.config.folder_skip && folder_boundary)
                    || (!self.config.album_skip && album_boundary)
                {
                    self.set_state(PlaybackState::Idle)?;
                    self.position_ms = 0;
                    return Ok(self.snapshot());
                }
            }
        }
        self.next(true)
    }

    /// 从队列移除指定位置曲目。
    pub fn remove_queue_item(&mut self, index: usize) -> Result<Snapshot, EngineError> {
        if index >= self.queue.len() {
            return Err(self.fail(ErrorCode::InvalidArgument, "队列索引越界"));
        }
        let was_current = index == self.current;
        self.queue.remove(index);
        self.queue_version += 1;
        if index < self.current {
            self.current -= 1;
        }
        if self.queue.is_empty() {
            self.current = 0;
            self.position_ms = 0;
            self.set_state(PlaybackState::Idle)?;
        } else if was_current {
            self.current = self.current.min(self.queue.len() - 1);
            self.position_ms = 0;
        }
        Ok(self.snapshot())
    }

    /// 拖拽排序：保留当前曲目身份，索引随位置重算。
    pub fn move_queue_item(&mut self, from: usize, to: usize) -> Result<Snapshot, EngineError> {
        if from >= self.queue.len() || to >= self.queue.len() {
            return Err(self.fail(ErrorCode::InvalidArgument, "队列索引越界"));
        }
        if from == to {
            return Ok(self.snapshot());
        }
        let current_id = self.queue.get(self.current).cloned();
        let item = self.queue.remove(from);
        self.queue.insert(to, item);
        if let Some(id) = current_id {
            self.current = self.queue.iter().position(|x| *x == id).unwrap_or(0);
        }
        self.queue_version += 1;
        Ok(self.snapshot())
    }

    /// 把曲目插到当前曲目之后。
    pub fn insert_next(&mut self, track_id: &str) -> Result<Snapshot, EngineError> {
        if self.track_by_id(track_id).is_none() {
            return Err(self.fail(ErrorCode::PathUnreadable, format!("曲目不存在：{track_id}")));
        }
        if let Some(existing) = self.queue.iter().position(|id| id == track_id) {
            self.queue.remove(existing);
            if existing < self.current {
                self.current -= 1;
            }
        }
        let insert_at = (self.current + 1).min(self.queue.len());
        self.queue.insert(insert_at, track_id.to_string());
        self.queue_version += 1;
        Ok(self.snapshot())
    }

    /// 整体替换队列（歌单 / 收藏等批量播放），保持暂停态，由后续 open 启动。
    pub fn set_queue(
        &mut self,
        track_ids: &[TrackId],
        current_id: Option<&str>,
    ) -> Result<Snapshot, EngineError> {
        let valid: Vec<TrackId> = track_ids
            .iter()
            .filter(|id| self.track_by_id(id).is_some())
            .cloned()
            .collect();
        if valid.is_empty() {
            return Err(self.fail(ErrorCode::StateConflict, "队列为空或曲目不可用"));
        }
        self.queue = valid;
        self.queue_version += 1;
        self.current = current_id
            .and_then(|id| self.queue.iter().position(|item| item == id))
            .unwrap_or(0);
        self.position_ms = 0;
        self.state = PlaybackState::Paused;
        Ok(self.snapshot())
    }

    /// 播放全部：整体替换队列，但保持当前曲目与播放状态。
    ///
    /// 前端先本地起播第一首，再异步补全队列；避免大目录等待整队快照序列化后才出声。
    pub fn replace_queue_keep_state(
        &mut self,
        track_ids: &[TrackId],
        current_id: Option<&str>,
    ) -> Snapshot {
        let valid: Vec<TrackId> = track_ids
            .iter()
            .filter(|id| self.track_by_id(id).is_some())
            .cloned()
            .collect();
        if valid.is_empty() {
            return self.snapshot();
        }
        let previous = self.queue.get(self.current).cloned();
        self.queue = valid;
        self.queue_version += 1;
        let target = current_id
            .filter(|id| self.queue.iter().any(|item| item == *id))
            .map(|id| id.to_string())
            .or_else(|| previous.clone().filter(|id| self.queue.contains(id)))
            .unwrap_or_else(|| self.queue[0].clone());
        self.current = self.queue.iter().position(|item| item == &target).unwrap_or(0);
        if previous.as_deref() != Some(target.as_str()) {
            self.position_ms = 0;
        }
        self.snapshot()
    }

    /// 恢复上次会话：队列 / 当前曲目 / 位置 / 模式 / 音量，不自动播放。
    ///
    /// 磁盘上已不存在的曲目会被过滤；当前曲目缺失时回退到队首。
    pub fn restore_queue(
        &mut self,
        track_ids: &[TrackId],
        current_id: Option<&str>,
        position_ms: u64,
        mode: PlayMode,
        volume_db: f32,
    ) -> Snapshot {
        let valid: Vec<TrackId> = track_ids
            .iter()
            .filter(|id| self.track_by_id(id).is_some())
            .cloned()
            .collect();
        if !valid.is_empty() {
            self.queue = valid;
            self.queue_version += 1;
            self.current = current_id
                .and_then(|id| self.queue.iter().position(|item| item == id))
                .unwrap_or(0);
        }
        let duration = self.current_track().map(|track| track.duration_ms).unwrap_or(0);
        self.position_ms = position_ms.min(duration);
        self.mode = mode;
        if volume_db.is_finite() {
            self.volume_db = (volume_db.clamp(-60.0, 0.0) * 2.0).round() / 2.0;
            self.counters.gain_db = self.volume_db;
        }
        self.state = PlaybackState::Paused;
        self.snapshot()
    }

    /// 把曲目追加到队列尾部（保持当前曲目、进度与播放状态）。
    ///
    /// 用于「加入队列 / 下一首播放」等操作：旧的 set_queue 会把状态改成暂停，
    /// 导致播放中的音频还在输出、但时钟与进度条停止。
    pub fn append_to_queue(&mut self, track_ids: &[TrackId]) -> Snapshot {
        for id in track_ids {
            if self.track_by_id(id).is_none() {
                continue;
            }
            if self.queue.iter().any(|item| item == id) {
                continue;
            }
            self.queue.push(id.clone());
            self.queue_version += 1;
        }
        self.snapshot()
    }

    /// 清空队列并保留当前曲目。
    pub fn clear_queue(&mut self) -> Snapshot {
        // 清空队列 = 不保留任何歌曲：同时停止播放并回到无曲目的待机状态。
        self.queue.clear();
        self.current = 0;
        self.position_ms = 0;
        self.state = PlaybackState::Idle;
        self.queue_version += 1;
        self.snapshot()
    }

    /// 清零信号路径计数器。
    pub fn reset_counters(&mut self) -> Snapshot {
        self.counters = Counters {
            gain_db: self.volume_db,
            ..Counters::default()
        };
        self.snapshot()
    }

    /// 记录错误并返回引擎错误。
    fn fail(&mut self, code: ErrorCode, message: impl Into<String>) -> EngineError {
        let err = EngineError::new(code, message);
        self.last_error = Some(err.clone());
        err
    }

    /// 随机挑选下一首并维护洗牌袋。
    fn shuffle_next(&mut self) -> usize {
        let len = self.queue.len();
        if len <= 1 {
            return 0;
        }
        if self.shuffle_seen.len() + 1 >= len {
            self.shuffle_seen.clear();
        }
        for _ in 0..128 {
            self.rng = self
                .rng
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            let candidate = ((self.rng >> 33) as usize) % len;
            if candidate != self.current && !self.shuffle_seen.contains(&candidate) {
                self.shuffle_seen.push(candidate);
                return candidate;
            }
        }
        (self.current + 1) % len
    }
}

/* ============================================================
演示曲库（无文件依赖，供 headless / 单测使用）
============================================================ */

/// 生成内置示例曲目。
pub fn demo_tracks() -> Vec<Track> {
    let mut t1 = Track::new(
        "t01",
        "曲终人散",
        "张宇",
        "雨一直下",
        239_000,
        AudioFormat::pcm("flac", 96_000, 24, 4617),
    );
    t1.cue_index = Some(1);
    let t2 = Track::new(
        "t02",
        "青花瓷",
        "周杰伦",
        "我很忙",
        239_000,
        AudioFormat::pcm("flac", 96_000, 24, 4617),
    );
    let t3 = Track::new(
        "t03",
        "夜曲",
        "周杰伦",
        "十一月的萧邦",
        228_000,
        AudioFormat::pcm("flac", 44_100, 16, 1058),
    );
    let t4 = Track::new(
        "t04",
        "稻香",
        "周杰伦",
        "魔杰座",
        223_000,
        AudioFormat::pcm("flac", 44_100, 16, 1006),
    );
    let t5 = Track::new(
        "t05",
        "Kind of Blue",
        "Miles Davis",
        "Kind of Blue",
        337_000,
        AudioFormat::pcm("flac", 192_000, 24, 9216),
    );
    let t6 = Track::new(
        "t06",
        "千里之外",
        "周杰伦",
        "依然范特西",
        256_000,
        AudioFormat::pcm("mp3", 44_100, 16, 320),
    );
    let t7 = Track::new(
        "t07",
        "Folded 02",
        "Studio A",
        "MQA Sampler",
        271_000,
        AudioFormat::pcm("flac", 96_000, 24, 4608),
    )
    .mqa(2);
    let mut t8_fmt = AudioFormat::pcm("dsf", 352_800, 1, 22579);
    t8_fmt.is_dsd = true;
    t8_fmt.dsd_rate = Some(256);
    t8_fmt.codec = "dsd".into();
    let t8 = Track::new(
        "t08",
        "DSD Sampler",
        "Various Artists",
        "DSD Reference",
        372_000,
        t8_fmt,
    )
    .dsd(256);
    let t9 = Track::new(
        "t09",
        "富士山下",
        "陈奕迅",
        "What's Going On…?",
        259_000,
        AudioFormat::pcm("flac", 44_100, 16, 1000),
    );
    let t10 = Track::new(
        "t10",
        "Bohemian Rhapsody",
        "Queen",
        "A Night at the Opera",
        355_000,
        AudioFormat::pcm("flac", 96_000, 24, 4608),
    );
    let mut t11_fmt = AudioFormat::pcm("iso", 2_822_400, 1, 5645);
    t11_fmt.is_dsd = true;
    t11_fmt.dsd_rate = Some(64);
    t11_fmt.codec = "dsd".into();
    let mut t11 = Track::new(
        "t11",
        "Symphony No.5 — I. Allegro",
        "Wiener Philharmoniker",
        "SACD Sampler",
        522_000,
        t11_fmt,
    )
    .dsd(64);
    t11.cue_index = Some(1);
    let t12 = Track::new(
        "t12",
        "晴天",
        "周杰伦",
        "叶惠美",
        269_000,
        AudioFormat::pcm("flac", 44_100, 16, 1002),
    );
    vec![t1, t2, t3, t4, t5, t6, t7, t8, t9, t10, t11, t12]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn engine() -> Engine {
        Engine::new(demo_tracks())
    }

    #[test]
    fn open_starts_playing_and_snapshot_has_ten_stages() {
        let mut e = engine();
        let snap = e.open("t02").unwrap();
        assert_eq!(snap.state, PlaybackState::Playing);
        assert_eq!(snap.item.as_ref().unwrap().title, "青花瓷");
        assert_eq!(snap.path.stages.len(), 10);
        assert_eq!(snap.path.stages[0].name, "source");
        assert_eq!(snap.path.stages[9].name, "device");
    }

    #[test]
    fn illegal_transitions_return_e003() {
        let mut e = engine();
        let err = e.pause().unwrap_err();
        assert_eq!(err.code, ErrorCode::StateConflict);
        assert_eq!(e.state, PlaybackState::Idle);
        e.open("t01").unwrap();
        e.stop().unwrap();
        let err = e.play_from_error_for_test();
        assert!(err);
    }

    #[test]
    fn seek_is_clamped_to_duration() {
        let mut e = engine();
        e.open("t03").unwrap();
        let snap = e.seek(999_999_999).unwrap();
        assert_eq!(snap.position_ms, 228_000);
    }

    #[test]
    fn set_queue_replaces_queue_and_stays_paused() {
        let mut e = engine();
        let ids = vec!["t03".to_string(), "missing".to_string(), "t01".to_string()];
        let snap = e.set_queue(&ids, Some("t01")).unwrap();
        assert_eq!(snap.queue.len(), 2);
        assert_eq!(snap.item.as_ref().unwrap().id, "t01");
        assert_eq!(snap.state, PlaybackState::Paused);
        assert_eq!(snap.position_ms, 0);
        assert!(matches!(
            e.set_queue(&["missing".to_string()], None),
            Err(error) if error.code == ErrorCode::StateConflict
        ));
    }

    #[test]
    fn restore_queue_filters_unknown_and_does_not_autoplay() {
        let mut e = engine();
        let ids = vec!["t03".to_string(), "missing".to_string(), "t01".to_string()];
        let snap = e.restore_queue(
            &ids,
            Some("t01"),
            12_000,
            PlayMode::RepeatAll,
            -12.0,
        );
        assert_eq!(snap.queue.len(), 2);
        assert_eq!(snap.queue[0].track_id, "t03");
        assert_eq!(snap.item.as_ref().unwrap().id, "t01");
        assert_eq!(snap.state, PlaybackState::Paused);
        assert_eq!(snap.position_ms, 12_000);
        assert_eq!(e.mode, PlayMode::RepeatAll);
        assert_eq!(e.volume_db, -12.0);
    }

    #[test]
    fn queue_remove_compacts_and_adjusts_current() {
        let mut e = engine();
        e.open("t03").unwrap();
        let before = e.volume_db;
        let _ = before;
        let snap = e.remove_queue_item(0).unwrap();
        assert_eq!(snap.queue.len(), 11);
        assert_eq!(snap.queue[0].track_id, "t02");
        assert_eq!(snap.queue[1].track_id, "t03");
        assert_eq!(e.current, 1);
        let ids: Vec<usize> = snap.queue.iter().map(|q| q.index).collect();
        assert_eq!(ids, (0..11).collect::<Vec<_>>());
    }

    #[test]
    fn insert_next_does_not_disturb_rest() {
        let mut e = engine();
        e.open("t01").unwrap();
        let snap = e.insert_next("t06").unwrap();
        assert_eq!(snap.queue[0].track_id, "t01");
        assert_eq!(snap.queue[1].track_id, "t06");
        assert_eq!(snap.queue[2].track_id, "t02");
    }

    #[test]
    fn shuffle_never_repeats_immediately_and_consumes_bag() {
        let mut e = engine();
        e.open("t01").unwrap();
        e.set_mode(PlayMode::Shuffle);
        let mut seen = std::collections::HashSet::new();
        let mut previous = e.current;
        for _ in 0..11 {
            e.next(true).unwrap();
            assert_ne!(e.current, previous, "shuffle 立即重复");
            seen.insert(e.current);
            previous = e.current;
        }
        assert!(seen.len() >= 6);
    }

    #[test]
    fn repeat_one_resets_position_on_track_end() {
        let mut e = engine();
        e.open("t01").unwrap();
        e.set_mode(PlayMode::RepeatOne);
        e.seek(100_000).unwrap();
        let snap = e.handle_track_end().unwrap();
        assert_eq!(snap.position_ms, 0);
        assert_eq!(snap.state, PlaybackState::Playing);
    }

    #[test]
    fn sequential_last_track_ends_idle() {
        let mut e = engine();
        e.open("t12").unwrap();
        e.current = e.queue.len() - 1;
        e.position_ms = e.current_track().unwrap().duration_ms;
        let snap = e.handle_track_end().unwrap();
        assert_eq!(snap.state, PlaybackState::Idle);
        assert_eq!(snap.position_ms, 0);
    }

    #[test]
    fn mqa_passthrough_requires_guards() {
        let mut e = engine();
        e.open("t07").unwrap();
        e.set_output_mode(OutputMode::Exclusive);
        e.set_stream_status(96_000, 24, true);
        e.set_volume(0.0).unwrap();
        e.set_eq(false, Some("flat")).unwrap();
        e.set_gapless(false);
        let snap = e.snapshot();
        assert!(snap.mqa.detected);
        assert!(snap.mqa.passthrough, "reason: {:?}", snap.mqa.reason);
        e.set_volume(-6.0).unwrap();
        let snap = e.snapshot();
        assert!(!snap.mqa.passthrough);
        assert_eq!(snap.mqa.reason.as_deref(), Some("gain_not_zero"));
    }

    #[test]
    fn apply_eq_stores_bands_and_marks_custom() {
        let mut e = engine();
        let mut bands = [0.0f32; BAND_COUNT];
        bands[17] = 6.0;
        bands[30] = -3.0;
        e.apply_eq(true, &bands, None).unwrap();
        assert!(e.eq_enabled);
        assert_eq!(e.eq_preset, "custom");
        assert_eq!(e.eq_bands[17], 6.0);
        assert_eq!(e.eq_bands[30], -3.0);
        let err = e.apply_eq(true, &[0.0; 10], None).unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidArgument);
        e.set_eq(true, Some("low")).unwrap();
        assert_eq!(e.eq_preset, "low");
        assert!(e.eq_bands.iter().any(|gain| *gain != 0.0));
    }

    #[test]
    fn mqa_on_rejects_when_guard_fails() {
        let mut e = engine();
        e.open("t07").unwrap();
        let err = e.set_mqa_mode(MqaMode::On).unwrap_err();
        assert_eq!(err.code, ErrorCode::MqaGuardFailed);
        assert_eq!(e.config.mqa_mode, MqaMode::Auto);
    }

    #[test]
    fn shared_output_reports_fallback_resample() {
        let mut e = engine();
        e.open("t02").unwrap();
        e.set_output_mode(OutputMode::Shared);
        let snap = e.snapshot();
        let resample = snap
            .path
            .stages
            .iter()
            .find(|s| s.name == "resample")
            .unwrap();
        assert_eq!(resample.status, entropy_core::StageStatus::Fallback);
        assert_eq!(snap.device.sample_rate, 48_000);
    }

    #[test]
    fn snapshot_json_contains_queue_and_path() {
        let mut e = engine();
        e.open("t01").unwrap();
        let json = e.snapshot().to_json();
        assert!(json.starts_with('{'));
        assert!(json.contains("\"queue\":["));
        assert!(json.contains("\"queue_version\":"));
        assert!(json.contains("\"schema\":\"snapshot/v1\""));
    }

    #[test]
    fn advance_moves_position_and_rolls_to_next_track() {
        let mut e = engine();
        e.open("t01").unwrap();
        e.seek(238_900).unwrap();
        let tick = e.advance(200).expect("playing tick");
        assert!(tick.track_changed);
        assert_eq!(tick.state, PlaybackState::Playing);
        assert_eq!(e.current, 1);
        assert_eq!(e.position_ms, 0);
    }

    #[test]
    fn advance_on_last_track_enters_idle() {
        let mut e = engine();
        e.queue = vec!["t01".into()];
        e.open("t01").unwrap();
        e.seek(238_900).unwrap();
        let tick = e.advance(200).expect("playing tick");
        assert!(tick.track_changed);
        assert_eq!(tick.state, PlaybackState::Idle);
        assert_eq!(e.position_ms, 0);
    }

    #[test]
    fn advance_is_noop_when_paused() {
        let mut e = engine();
        e.open("t02").unwrap();
        e.pause().unwrap();
        assert!(e.advance(100).is_none());
        assert_eq!(e.position_ms, 0);
    }

    #[test]
    fn set_position_clamps_to_duration() {
        let mut e = engine();
        e.open("t03").unwrap();
        e.set_position(999_999);
        assert_eq!(e.position_ms, 228_000);
        e.set_position(12_345);
        assert_eq!(e.position_ms, 12_345);
    }

    #[test]
    fn external_track_can_be_inserted_and_opened() {
        let mut e = Engine::new(Vec::new());
        let track = Track::new(
            "file-1",
            "外部曲目",
            "未知艺术家",
            "未知专辑",
            10_000,
            AudioFormat::pcm("flac", 44_100, 16, 900),
        );
        e.insert_external_track(track);
        let snap = e.open("file-1").unwrap();
        assert_eq!(
            snap.item.as_ref().map(|t| t.title.as_str()),
            Some("外部曲目")
        );
    }

    #[test]
    fn moving_queue_item_keeps_current_track() {
        let mut e = engine();
        e.open("t03").unwrap();
        let snap = e.move_queue_item(0, 2).unwrap();
        assert_eq!(snap.queue[0].track_id, "t02");
        assert_eq!(snap.queue[2].track_id, "t01");
        assert_eq!(e.current_track().map(|t| t.id.as_str()), Some("t03"));
    }
}

#[cfg(test)]
impl Engine {
    fn play_from_error_for_test(&mut self) -> bool {
        self.state = PlaybackState::Error;
        self.play().is_err()
    }
}
