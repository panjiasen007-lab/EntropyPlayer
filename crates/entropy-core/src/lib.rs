//! Entropy Player 领域模型。
//!
//! 与《需求设计文档 V1.0》第 5.4 / 5.6 / 6.1 / 6.8 / 7.4 节对齐：
//! - 播放状态五态与合法迁移
//! - 信号路径恒 9 级、状态恒 5 个枚举
//! - 音质徽章只取容器元数据
//! - MQA 折叠流 8 项守卫
//! - Snapshot JSON 契约
//!
//! 本 crate 不依赖任何 UI 框架或第三方库。

use std::fmt;

pub type TrackId = String;

/* ============================================================
播放状态机
============================================================ */

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlaybackState {
    Idle,
    Loading,
    Playing,
    Paused,
    Error,
}

impl PlaybackState {
    /// 播放状态转字符串标识。
    pub fn as_str(self) -> &'static str {
        match self {
            PlaybackState::Idle => "idle",
            PlaybackState::Loading => "loading",
            PlaybackState::Playing => "playing",
            PlaybackState::Paused => "paused",
            PlaybackState::Error => "error",
        }
    }

    /// 合法迁移表（FR-ENG-001 / 5.5 节）。
    pub fn can_transition(self, to: PlaybackState) -> bool {
        use PlaybackState::*;
        match (self, to) {
            (a, b) if a == b => true,
            (Idle, Loading) => true,
            (Loading, Playing) | (Loading, Error) | (Loading, Idle) => true,
            (Playing, Paused) | (Playing, Loading) | (Playing, Idle) | (Playing, Error) => true,
            (Paused, Playing) | (Paused, Loading) | (Paused, Idle) => true,
            (Error, Idle) => true,
            _ => false,
        }
    }
}

/* ============================================================
播放模式 / 输出枚举
============================================================ */

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlayMode {
    Sequential,
    RepeatAll,
    RepeatOne,
    Shuffle,
}

impl PlayMode {
    /// 播放模式转字符串标识。
    pub fn as_str(self) -> &'static str {
        match self {
            PlayMode::Sequential => "sequential",
            PlayMode::RepeatAll => "repeat_all",
            PlayMode::RepeatOne => "repeat_one",
            PlayMode::Shuffle => "shuffle",
        }
    }

    /// 单键循环：顺序 → 列表循环 → 单曲循环 → 随机 → 顺序。
    pub fn cycle(self) -> PlayMode {
        match self {
            PlayMode::Sequential => PlayMode::RepeatAll,
            PlayMode::RepeatAll => PlayMode::RepeatOne,
            PlayMode::RepeatOne => PlayMode::Shuffle,
            PlayMode::Shuffle => PlayMode::Sequential,
        }
    }

    /// 从字符串解析播放模式。
    pub fn from_str(value: &str) -> Option<PlayMode> {
        match value {
            "sequential" => Some(PlayMode::Sequential),
            "repeat_all" => Some(PlayMode::RepeatAll),
            "repeat_one" => Some(PlayMode::RepeatOne),
            "shuffle" => Some(PlayMode::Shuffle),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutputMode {
    Shared,
    Exclusive,
    StrictExclusive,
}

impl OutputMode {
    /// 输出模式转字符串标识。
    pub fn as_str(self) -> &'static str {
        match self {
            OutputMode::Shared => "shared",
            OutputMode::Exclusive => "exclusive",
            OutputMode::StrictExclusive => "strict_exclusive",
        }
    }
    /// 从字符串解析输出模式。
    pub fn from_str(value: &str) -> Option<OutputMode> {
        match value {
            "shared" => Some(OutputMode::Shared),
            "exclusive" => Some(OutputMode::Exclusive),
            "strict_exclusive" => Some(OutputMode::StrictExclusive),
            _ => None,
        }
    }
}

/// DSD 输出策略：自动 / 原生位流 / DoP / 转 PCM。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DsdMode {
    Auto,
    Native,
    Dop,
    Pcm,
}

impl DsdMode {
    /// DSD 模式转字符串标识。
    pub fn as_str(self) -> &'static str {
        match self {
            DsdMode::Auto => "auto",
            DsdMode::Native => "native",
            DsdMode::Dop => "dop",
            DsdMode::Pcm => "pcm",
        }
    }

    /// 从字符串解析 DSD 模式。
    pub fn from_str(value: &str) -> Option<DsdMode> {
        match value {
            "auto" => Some(DsdMode::Auto),
            "native" => Some(DsdMode::Native),
            "dop" => Some(DsdMode::Dop),
            "pcm" => Some(DsdMode::Pcm),
            _ => None,
        }
    }
}

/// 实际承载 DSD 位流的传输方式（由音频后端开流成功后上报）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DsdTransport {
    /// 原始 1-bit DSD 位流直送设备（依赖驱动暴露非 PCM 子格式）。
    Native,
    /// DSD over PCM 1.1：24-bit PCM 容器，标记 0x05 / 0xFA 交替。
    Dop,
}

impl DsdTransport {
    /// DSD 传输方式转字符串标识。
    pub fn as_str(self) -> &'static str {
        match self {
            DsdTransport::Native => "native",
            DsdTransport::Dop => "DoP",
        }
    }
}

/// DSD 信号路径状态：配置策略 + 后端真实结果 + 回退原因。
#[derive(Debug, Clone)]
pub struct DsdPathState {
    pub mode: DsdMode,
    pub transport: Option<DsdTransport>,
    /// 实际传输的 DSD 位率（如 DSD64 = 2_822_400）。
    pub rate: u32,
    /// 回退原因（共享模式 / 设备不支持 Native / 开流失败等）。
    pub fallback_reason: Option<String>,
}

impl Default for DsdPathState {
    fn default() -> Self {
        Self {
            mode: DsdMode::Auto,
            transport: None,
            rate: 0,
            fallback_reason: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MqaMode {
    Auto,
    On,
    Off,
}

impl MqaMode {
    /// MQA 模式转字符串标识。
    pub fn as_str(self) -> &'static str {
        match self {
            MqaMode::Auto => "auto",
            MqaMode::On => "on",
            MqaMode::Off => "off",
        }
    }
    /// 从字符串解析 MQA 模式。
    pub fn from_str(value: &str) -> Option<MqaMode> {
        match value {
            "auto" => Some(MqaMode::Auto),
            "on" => Some(MqaMode::On),
            "off" => Some(MqaMode::Off),
            _ => None,
        }
    }
}

/* ============================================================
错误码（7.5 节）
============================================================ */

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorCode {
    InvalidArgument,
    UnknownCommand,
    StateConflict,
    FormatUnsupported,
    DecodeFailed,
    SeekFailed,
    MqaGuardFailed,
    DeviceNotFound,
    StreamOpenFailed,
    SampleRateUnsupported,
    PathUnreadable,
    ScanInterrupted,
    IndexWriteFailed,
    ConfigCorrupt,
}

impl ErrorCode {
    /// 错误码转字符串标识。
    pub fn code(self) -> &'static str {
        match self {
            ErrorCode::InvalidArgument => "E001",
            ErrorCode::UnknownCommand => "E002",
            ErrorCode::StateConflict => "E003",
            ErrorCode::FormatUnsupported => "E100",
            ErrorCode::DecodeFailed => "E101",
            ErrorCode::SeekFailed => "E105",
            ErrorCode::MqaGuardFailed => "E106",
            ErrorCode::DeviceNotFound => "E200",
            ErrorCode::StreamOpenFailed => "E202",
            ErrorCode::SampleRateUnsupported => "E203",
            ErrorCode::PathUnreadable => "E300",
            ErrorCode::ScanInterrupted => "E301",
            ErrorCode::IndexWriteFailed => "E303",
            ErrorCode::ConfigCorrupt => "E500",
        }
    }
}

#[derive(Debug, Clone)]
pub struct EngineError {
    pub code: ErrorCode,
    pub message: String,
}

impl EngineError {
    /// 用错误码与说明构造错误。
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl fmt::Display for EngineError {
    /// 按「错误码 · 说明」格式输出。
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} {}", self.code.code(), self.message)
    }
}

/* ============================================================
曲目与格式
============================================================ */

#[derive(Debug, Clone)]
pub struct AudioFormat {
    pub container: String,
    pub codec: String,
    pub sample_rate: u32,
    pub bit_depth: u8,
    pub channels: u8,
    pub is_dsd: bool,
    pub dsd_rate: Option<u32>,
    pub bitrate: Option<u32>,
    pub lossless: bool,
}

impl AudioFormat {
    /// 构造 PCM 音频格式描述。
    pub fn pcm(container: &str, sample_rate: u32, bit_depth: u8, bitrate: u32) -> Self {
        Self {
            container: container.into(),
            codec: container.into(),
            sample_rate,
            bit_depth,
            channels: 2,
            is_dsd: false,
            dsd_rate: None,
            bitrate: Some(bitrate),
            lossless: true,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QualityTier {
    Dsd64,
    Dsd128,
    Dsd256,
    Dsd512,
    /// DXD：PCM 352.8 kHz / 384 kHz 及以上的高采样率无损。
    Dxd,
    HiRes,
    Sq,
    Hq,
    Standard,
    Unknown,
    Mqa,
}

impl QualityTier {
    /// 音质等级转字符串标识。
    pub fn as_str(self) -> &'static str {
        match self {
            QualityTier::Dsd64 => "dsd64",
            QualityTier::Dsd128 => "dsd128",
            QualityTier::Dsd256 => "dsd256",
            QualityTier::Dsd512 => "dsd512",
            QualityTier::Dxd => "dxd",
            QualityTier::HiRes => "hires",
            QualityTier::Sq => "sq",
            QualityTier::Hq => "hq",
            QualityTier::Standard => "standard",
            QualityTier::Unknown => "unknown",
            QualityTier::Mqa => "mqa",
        }
    }
}

/// 6.1 判定表：只取元数据，命中即停；MQA 折叠流优先。
pub fn judge_quality(format: &AudioFormat, is_mqa: bool) -> QualityTier {
    if is_mqa {
        return QualityTier::Mqa;
    }
    if format.sample_rate == 0 || format.bit_depth == 0 || format.codec.is_empty() {
        return QualityTier::Unknown;
    }
    if format.is_dsd {
        return match format.dsd_rate {
            Some(64) => QualityTier::Dsd64,
            Some(128) => QualityTier::Dsd128,
            Some(256) => QualityTier::Dsd256,
            Some(512) => QualityTier::Dsd512,
            _ => QualityTier::Unknown,
        };
    }
    // DXD：PCM 352.8 kHz / 384 kHz 及以上的高采样率无损。
    if format.lossless && format.sample_rate >= 352_800 && format.bit_depth >= 24 {
        return QualityTier::Dxd;
    }
    if format.lossless && format.sample_rate >= 96_000 && format.bit_depth >= 24 {
        return QualityTier::HiRes;
    }
    if format.lossless && format.sample_rate >= 48_000 && format.bit_depth >= 24 {
        return QualityTier::Sq;
    }
    if (format.lossless && format.sample_rate >= 44_100 && format.bit_depth >= 16)
        || (!format.lossless && format.bitrate.unwrap_or(0) >= 320)
    {
        return QualityTier::Hq;
    }
    QualityTier::Standard
}

#[derive(Debug, Clone)]
pub struct Track {
    pub id: TrackId,
    pub path: String,
    /// 入库时间（毫秒时间戳，0 表示尚未记录）；仅用于曲库排序与持久化。
    pub added_at: u64,
    pub cue_index: Option<u16>,
    /// CUE 轨在源文件中的起始偏移（毫秒）；普通曲目为 None。
    pub cue_start_ms: Option<u64>,
    /// 来源 CUE 表路径；用于曲库恢复时重新展开逐轨。
    pub cue_sheet: Option<String>,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub year: Option<u32>,
    pub genre: String,
    pub duration_ms: u64,
    pub format: AudioFormat,
    pub quality: QualityTier,
    pub is_mqa: bool,
    pub mqa_fold: Option<u8>,
    /// 文件内嵌歌词（LYRICS / UNSYNCEDLYRICS 标签原文）；只读，不写回文件。
    pub lyrics: Option<String>,
}

impl Track {
    /// 用基础元数据构造曲目。
    pub fn new(
        id: &str,
        title: &str,
        artist: &str,
        album: &str,
        duration_ms: u64,
        format: AudioFormat,
    ) -> Self {
        let quality = judge_quality(&format, false);
        Self {
            id: id.into(),
            path: format!("D:/Music/{artist}/{album}/{title}.{}", format.container),
            added_at: 0,
            cue_index: None,
            cue_start_ms: None,
            cue_sheet: None,
            title: title.into(),
            artist: artist.into(),
            album: album.into(),
            year: None,
            genre: String::new(),
            duration_ms,
            format,
            quality,
            is_mqa: false,
            mqa_fold: None,
            lyrics: None,
        }
    }

    /// 标记为 MQA 并设置折叠倍数。
    pub fn mqa(mut self, fold: u8) -> Self {
        self.is_mqa = true;
        self.mqa_fold = Some(fold);
        self.quality = judge_quality(&self.format, true);
        self
    }

    /// 标记为 DSD 并设置采样率倍数。
    pub fn dsd(mut self, rate: u32) -> Self {
        self.format.is_dsd = true;
        self.format.dsd_rate = Some(rate);
        self.format.codec = "dsd".into();
        self.quality = judge_quality(&self.format, false);
        self
    }
}

/* ============================================================
信号路径（9 级固定顺序）
============================================================ */

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StageStatus {
    Passthrough,
    Changed,
    Bypassed,
    Fallback,
    Error,
}

impl StageStatus {
    /// 信号级状态转字符串标识。
    pub fn as_str(self) -> &'static str {
        match self {
            StageStatus::Passthrough => "passthrough",
            StageStatus::Changed => "changed",
            StageStatus::Bypassed => "bypassed",
            StageStatus::Fallback => "fallback",
            StageStatus::Error => "error",
        }
    }
}

pub const STAGE_NAMES: [&str; 10] = [
    "source", "decode", "format", "gain", "eq", "mqa", "fade", "resample", "output", "device",
];

#[derive(Debug, Clone)]
pub struct SignalStage {
    pub name: &'static str,
    pub status: StageStatus,
    pub detail: String,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct Counters {
    pub underrun: u64,
    pub dropped_frames: u64,
    pub resample_count: u64,
    pub decode_errors: u64,
    pub gain_db: f32,
    pub last_gap_ms: f32,
}

#[derive(Debug, Clone)]
pub struct SignalPath {
    pub stages: Vec<SignalStage>,
    pub counters: Counters,
}

#[derive(Debug, Clone)]
pub struct MqaInfo {
    pub detected: bool,
    pub passthrough: bool,
    pub fold: Option<u8>,
    pub reason: Option<String>,
}

impl MqaInfo {
    /// 未检测到 MQA 时的空信息。
    pub fn none() -> Self {
        Self {
            detected: false,
            passthrough: false,
            fold: None,
            reason: None,
        }
    }
}

pub struct MqaGuardInput {
    pub detected: bool,
    pub mode: MqaMode,
    pub fold: Option<u8>,
    pub bit_depth: u8,
    pub sample_rate: u32,
    pub device_rate: u32,
    pub output_exclusive: bool,
    pub volume_db: f32,
    pub dsp_bypassed: bool,
    pub gapless: bool,
    pub dac_confirmed: bool,
}

/// 6.8 节 MQA 直通守卫：任一条件不满足即回退，并给出第一个原因。
pub fn mqa_guard(input: &MqaGuardInput) -> MqaInfo {
    if !input.detected {
        return MqaInfo::none();
    }
    if input.mode == MqaMode::Off {
        return MqaInfo {
            detected: true,
            passthrough: false,
            fold: input.fold,
            reason: Some("mode_off".into()),
        };
    }
    let mut reasons: Vec<&str> = Vec::new();
    if !input.output_exclusive {
        reasons.push("shared_resample");
    }
    if input.bit_depth < 16 {
        reasons.push("bit_depth");
    }
    if input.volume_db.abs() > f32::EPSILON {
        reasons.push("gain_not_zero");
    }
    if !input.dsp_bypassed {
        reasons.push("eq_enabled");
    }
    if input.sample_rate != input.device_rate {
        reasons.push("resample");
    }
    // 独占 / 直驱链路按位输出，无缝切歌不会引入重采样或增益处理；
    // 旧逻辑在直驱下也会因为 gapless 拦截 MQA 透传，这里只在共享输出时判定。
    if input.gapless && !input.output_exclusive {
        reasons.push("gapless_active");
    }
    if !input.dac_confirmed {
        reasons.push("dac_unconfirmed");
    }
    MqaInfo {
        detected: true,
        passthrough: reasons.is_empty(),
        fold: input.fold,
        reason: reasons.first().map(|r| (*r).to_string()),
    }
}

pub struct PathBuildInput<'a> {
    pub track: Option<&'a Track>,
    pub volume_db: f32,
    pub eq_enabled: bool,
    pub eq_preset: &'a str,
    pub fading: bool,
    pub shared: bool,
    pub output_label: &'a str,
    pub device_rate: u32,
    pub device_bit_depth: u8,
    pub mqa: &'a MqaInfo,
    pub dsd: DsdPathState,
    pub counters: Counters,
}

/// MQA 守卫失败原因 → 信号路径可读文案。
fn mqa_reason_label(reason: Option<&str>) -> &'static str {
    match reason {
        Some("mode_off") => "MQA 直通已关闭",
        Some("shared_resample") => "系统共享重采样",
        Some("bit_depth") => "位深不足 16 bit",
        Some("gain_not_zero") => "数字音量未旁路",
        Some("eq_enabled") => "EQ 未旁路",
        Some("resample") => "采样率不一致",
        Some("gapless_active") => "无缝切歌未关闭",
        Some("dac_unconfirmed") => "未确认 DAC 支持",
        _ => "条件不满足",
    }
}

/// 构建信号路径；顺序固定为 10 级，前端按 name 取用。
pub fn build_signal_path(input: &PathBuildInput<'_>) -> SignalPath {
    let track = input.track;
    let mqa_pass = input.mqa.passthrough;
    let volume = input.volume_db;
    let dsd_source = track.map(|t| t.format.is_dsd).unwrap_or(false);
    // 只有后端实际开出 DSD 位流（Native / DoP）时才按 DSD 直通标注。
    let dsd_transport = if dsd_source { input.dsd.transport } else { None };
    let dsd_active = dsd_transport.is_some();
    let dsd_pcm_fallback = dsd_source && !dsd_active && input.dsd.mode != DsdMode::Pcm;
    let resampled = if dsd_active {
        false
    } else {
        track
            .map(|t| t.format.sample_rate != input.device_rate)
            .unwrap_or(false)
    };

    let source_detail = match track {
        Some(t) => {
            let spec = if t.format.is_dsd {
                format!("DSD{}", t.format.dsd_rate.unwrap_or(0))
            } else {
                format!("{}/{}", t.format.bit_depth, t.format.sample_rate / 1000)
            };
            format!(
                "{} · {}{}",
                t.format.container,
                spec,
                if mqa_pass { " · MQA 未展开" } else { "" }
            )
        }
        None => "idle".into(),
    };

    let decode_detail = match track {
        Some(t) if t.format.is_dsd => {
            let rate = t.format.dsd_rate.unwrap_or(0);
            match dsd_transport {
                Some(DsdTransport::Native) => format!("dsd{rate} · native 位流"),
                Some(DsdTransport::Dop) => format!(
                    "dsd{rate} · DoP 封装{}",
                    if input.dsd.fallback_reason.is_some() {
                        "（Native 不可用）"
                    } else {
                        ""
                    }
                ),
                None => format!("dsd{rate} → pcm {} kHz", input.device_rate / 1000),
            }
        }
        Some(t) if mqa_pass => format!(
            "pcm {}/{} · 折叠数据保留",
            t.format.bit_depth,
            t.format.sample_rate / 1000
        ),
        Some(t) => format!(
            "pcm {}/{} · {} ch",
            t.format.bit_depth,
            t.format.sample_rate / 1000,
            t.format.channels
        ),
        None => "—".into(),
    };

    let format_detail = match track {
        Some(_) if dsd_transport == Some(DsdTransport::Native) => "1-bit 原生位流".into(),
        Some(_) if dsd_transport == Some(DsdTransport::Dop) => "DoP · 24-bit 帧".into(),
        Some(t) if t.format.is_dsd => "dsd → pcm 转换".into(),
        Some(t) => format!("int{}", t.format.bit_depth),
        None => "—".into(),
    };

    let gain_status = if mqa_pass || dsd_active {
        StageStatus::Bypassed
    } else if volume.abs() < f32::EPSILON {
        StageStatus::Bypassed
    } else {
        StageStatus::Changed
    };
    let gain_detail = if dsd_active {
        "0 dB（DSD 位流旁路）".to_string()
    } else if mqa_pass {
        "0 dB（MQA 守卫）".to_string()
    } else {
        format!(
            "{:.1} dB{}",
            volume,
            if volume.abs() < f32::EPSILON {
                " · 已旁路"
            } else {
                ""
            }
        )
    };

    let eq_status = if mqa_pass || dsd_active {
        StageStatus::Bypassed
    } else if input.eq_enabled {
        StageStatus::Changed
    } else {
        StageStatus::Bypassed
    };

    let fade_status = if mqa_pass || dsd_active {
        StageStatus::Bypassed
    } else if input.fading {
        StageStatus::Changed
    } else {
        StageStatus::Bypassed
    };

    let resample_status = if mqa_pass || dsd_active {
        StageStatus::Passthrough
    } else if dsd_pcm_fallback {
        StageStatus::Changed
    } else if resampled {
        if input.shared {
            StageStatus::Fallback
        } else {
            StageStatus::Changed
        }
    } else {
        StageStatus::Passthrough
    };
    let resample_detail = if dsd_active {
        "none".to_string()
    } else if dsd_pcm_fallback {
        format!("dsd → pcm 载波 {} Hz", input.device_rate)
    } else if resampled && !mqa_pass {
        format!(
            "{} → {} Hz{}",
            track.map(|t| t.format.sample_rate).unwrap_or(0),
            input.device_rate,
            if input.shared {
                " · 系统重采样"
            } else {
                ""
            }
        )
    } else {
        "none".to_string()
    };

    let stages = vec![
        SignalStage {
            name: "source",
            status: StageStatus::Passthrough,
            detail: source_detail,
        },
        SignalStage {
            name: "decode",
            status: if dsd_active {
                StageStatus::Passthrough
            } else if dsd_pcm_fallback {
                StageStatus::Changed
            } else if dsd_source {
                StageStatus::Changed
            } else {
                StageStatus::Passthrough
            },
            detail: decode_detail,
        },
        SignalStage {
            name: "format",
            status: if dsd_active || !dsd_source {
                StageStatus::Passthrough
            } else {
                StageStatus::Changed
            },
            detail: format_detail,
        },
        SignalStage {
            name: "gain",
            status: gain_status,
            detail: gain_detail,
        },
        SignalStage {
            name: "eq",
            status: eq_status,
            detail: if dsd_active {
                "DSD 位流 · 强制旁路".into()
            } else if mqa_pass {
                "MQA 守卫 · 强制旁路".into()
            } else if input.eq_enabled {
                format!("{} · 31 段", input.eq_preset)
            } else {
                "flat · 默认旁路".into()
            },
        },
        SignalStage {
            name: "mqa",
            status: if track.map(|t| t.is_mqa).unwrap_or(false) {
                if mqa_pass {
                    StageStatus::Passthrough
                } else {
                    StageStatus::Changed
                }
            } else {
                StageStatus::Bypassed
            },
            detail: match track {
                Some(t) if t.is_mqa && mqa_pass => "已开启 · DAC 渲染".into(),
                Some(t) if t.is_mqa => format!(
                    "未开启 · {}",
                    mqa_reason_label(input.mqa.reason.as_deref())
                ),
                _ => "未检测到 MQA".into(),
            },
        },
        SignalStage {
            name: "fade",
            status: fade_status,
            detail: if dsd_active {
                "none · DSD 位流".into()
            } else if mqa_pass {
                "MQA 守卫 · 关闭".into()
            } else if input.fading {
                "5 ms 斜坡".into()
            } else {
                "none · 稳态".into()
            },
        },
        SignalStage {
            name: "resample",
            status: resample_status,
            detail: resample_detail,
        },
        SignalStage {
            name: "output",
            status: StageStatus::Passthrough,
            detail: input.output_label.to_string(),
        },
        SignalStage {
            name: "device",
            status: if dsd_active {
                StageStatus::Passthrough
            } else if dsd_pcm_fallback {
                StageStatus::Passthrough
            } else if resampled && !mqa_pass {
                StageStatus::Fallback
            } else {
                StageStatus::Passthrough
            },
            detail: match dsd_transport {
                Some(transport) => format!(
                    "{} Hz · {} bit · {}",
                    input.device_rate,
                    input.device_bit_depth,
                    transport.as_str()
                ),
                None if dsd_source => format!(
                    "{} Hz · {} bit · PCM 回退",
                    input.device_rate, input.device_bit_depth
                ),
                None => format!("{} Hz · {} bit", input.device_rate, input.device_bit_depth),
            },
        },
    ];

    SignalPath {
        stages,
        counters: input.counters,
    }
}

/* ============================================================
设备与 Snapshot
============================================================ */

#[derive(Debug, Clone)]
pub struct DeviceInfo {
    pub backend: String,
    pub id: String,
    pub name: String,
    pub mode: OutputMode,
    pub transport: String,
    pub codec: String,
    pub bitrate_kbps: u32,
    pub wireless_lossy: bool,
    pub sample_rate: u32,
    pub bit_depth: u8,
    pub opened: bool,
    /// 最近一次输出失败的可读原因（开流失败 / 设备不支持等）；成功开流后清空。
    pub last_error: String,
    /// 当前是否真的有活跃的输出流（播放中但为 false 说明「显示在播却没有声音」）。
    pub stream_active: bool,
}

#[derive(Debug, Clone)]
pub struct QueueItem {
    pub index: usize,
    pub track_id: TrackId,
    pub title: String,
    pub artist: String,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Copy)]
pub struct GaplessInfo {
    pub enabled: bool,
    pub target_ms: u32,
    pub fallback_active: bool,
    pub last_gap_ms: f32,
}

#[derive(Debug, Clone)]
pub struct Snapshot {
    pub state: PlaybackState,
    pub item: Option<Track>,
    pub position_ms: u64,
    pub duration_ms: u64,
    pub volume_db: f32,
    pub mode: PlayMode,
    pub gapless: GaplessInfo,
    pub mqa: MqaInfo,
    pub path: SignalPath,
    pub queue: Vec<QueueItem>,
    pub queue_version: u64,
    pub device: DeviceInfo,
}

/* ============================================================
JSON（手写，避免引入依赖；字段与 7.4 契约一致）
============================================================ */

/// JSON 字符串转义。
fn jstr(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for c in value.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// 把浮点数格式化为 JSON 数值。
fn num(value: f32) -> String {
    format!("{value:.1}")
}

impl Track {
    /// 完整曲目 JSON（含内嵌歌词）。
    pub fn to_json(&self) -> String {
        self.to_json_inner(true)
    }

    /// 曲库列表使用的轻量 JSON：不携带内嵌歌词，避免大曲库整表序列化拖慢 IPC。
    /// 歌词在曲目真正播放时按需读取。
    pub fn to_json_lite(&self) -> String {
        self.to_json_inner(false)
    }

    /// 按需包含歌词的曲目 JSON 序列化。
    fn to_json_inner(&self, with_lyrics: bool) -> String {
        format!(
            concat!(
                "{{\"id\":{},\"path\":{},\"cue_index\":{},\"cue_start_ms\":{},\"cue_sheet\":{},\"title\":{},\"artist\":{},\"album\":{},\"year\":{},\"genre\":{},",
                "\"duration_ms\":{},\"format\":{{\"container\":{},\"codec\":{},\"sample_rate\":{},",
                "\"bit_depth\":{},\"channels\":{},\"is_dsd\":{},\"dsd_rate\":{},\"bitrate\":{}}},",
                "\"quality\":{},\"is_mqa\":{},\"mqa_fold\":{},\"added_at\":{},\"lyrics_text\":{}}}"
            ),
            jstr(&self.id),
            jstr(&self.path),
            self.cue_index
                .map(|v| v.to_string())
                .unwrap_or_else(|| "null".into()),
            self.cue_start_ms
                .map(|v| v.to_string())
                .unwrap_or_else(|| "null".into()),
            self.cue_sheet
                .as_deref()
                .map(jstr)
                .unwrap_or_else(|| "null".into()),
            jstr(&self.title),
            jstr(&self.artist),
            jstr(&self.album),
            self.year
                .map(|value| value.to_string())
                .unwrap_or_else(|| "null".into()),
            jstr(&self.genre),
            self.duration_ms,
            jstr(&self.format.container),
            jstr(&self.format.codec),
            self.format.sample_rate,
            self.format.bit_depth,
            self.format.channels,
            self.format.is_dsd,
            self.format
                .dsd_rate
                .map(|v| v.to_string())
                .unwrap_or_else(|| "null".into()),
            self.format
                .bitrate
                .map(|v| v.to_string())
                .unwrap_or_else(|| "null".into()),
            jstr(self.quality.as_str()),
            self.is_mqa,
            self.mqa_fold
                .map(|v| v.to_string())
                .unwrap_or_else(|| "null".into()),
            self.added_at,
            if with_lyrics {
                self.lyrics
                    .as_deref()
                    .map(jstr)
                    .unwrap_or_else(|| "null".into())
            } else {
                "null".into()
            },
        )
    }
}

impl Snapshot {
    /// 播放快照 JSON 序列化。
    pub fn to_json(&self) -> String {
        let item = match &self.item {
            Some(t) => t.to_json(),
            None => "null".into(),
        };
        let stages = self
            .path
            .stages
            .iter()
            .map(|s| {
                format!(
                    "{{\"name\":{},\"status\":{},\"detail\":{}}}",
                    jstr(s.name),
                    jstr(s.status.as_str()),
                    jstr(&s.detail)
                )
            })
            .collect::<Vec<_>>()
            .join(",");
        // 队列只传 id 列表：曲名 / 艺术家 / 时长由前端用本地曲库补齐，
        // 5 万首队列的 snapshot 载荷因此从数 MB 降到百 KB 级。
        let queue = self
            .queue
            .iter()
            .map(|q| {
                format!(
                    "{{\"index\":{},\"track_id\":{}}}",
                    q.index,
                    jstr(&q.track_id)
                )
            })
            .collect::<Vec<_>>()
            .join(",");
        let c = self.path.counters;
        let gapless = format!(
            "{{\"enabled\":{},\"target_ms\":{},\"fallback_active\":{},\"last_gap_ms\":{}}}",
            self.gapless.enabled,
            self.gapless.target_ms,
            self.gapless.fallback_active,
            num(self.gapless.last_gap_ms)
        );
        let mqa = format!(
            "{{\"detected\":{},\"passthrough\":{},\"fold\":{},\"reason\":{}}}",
            self.mqa.detected,
            self.mqa.passthrough,
            self.mqa
                .fold
                .map(|v| v.to_string())
                .unwrap_or_else(|| "null".into()),
            self.mqa
                .reason
                .as_ref()
                .map(|r| jstr(r))
                .unwrap_or_else(|| "null".into())
        );
        let counters = format!(
            "{{\"underrun\":{},\"dropped_frames\":{},\"resample_count\":{},\"decode_errors\":{},\"gain_db\":{},\"last_gap_ms\":{}}}",
            c.underrun,
            c.dropped_frames,
            c.resample_count,
            c.decode_errors,
            num(c.gain_db),
            num(c.last_gap_ms)
        );
        let path = format!("{{\"stages\":[{}],\"counters\":{}}}", stages, counters);
        let device = format!(
            "{{\"backend\":{},\"id\":{},\"name\":{},\"mode\":{},\"transport\":{},\"codec\":{},\"bitrate_kbps\":{},\"wireless_lossy\":{},\"sample_rate\":{},\"bit_depth\":{},\"opened\":{},\"last_error\":{},\"stream_active\":{}}}",
            jstr(&self.device.backend),
            jstr(&self.device.id),
            jstr(&self.device.name),
            jstr(self.device.mode.as_str()),
            jstr(&self.device.transport),
            jstr(&self.device.codec),
            self.device.bitrate_kbps,
            self.device.wireless_lossy,
            self.device.sample_rate,
            self.device.bit_depth,
            self.device.opened,
            jstr(&self.device.last_error),
            self.device.stream_active
        );
        format!(
            "{{\"schema\":\"snapshot/v1\",\"state\":{},\"item\":{},\"position_ms\":{},\"duration_ms\":{},\"volume_db\":{},\"mode\":{},\"gapless\":{},\"mqa\":{},\"path\":{},\"queue\":[{}],\"queue_version\":{},\"device\":{}}}",
            jstr(self.state.as_str()),
            item,
            self.position_ms,
            self.duration_ms,
            num(self.volume_db),
            jstr(self.mode.as_str()),
            gapless,
            mqa,
            path,
            queue,
            self.queue_version,
            device
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn state_machine_allows_only_documented_transitions() {
        assert!(PlaybackState::Idle.can_transition(PlaybackState::Loading));
        assert!(PlaybackState::Loading.can_transition(PlaybackState::Playing));
        assert!(PlaybackState::Playing.can_transition(PlaybackState::Paused));
        assert!(PlaybackState::Paused.can_transition(PlaybackState::Playing));
        assert!(PlaybackState::Playing.can_transition(PlaybackState::Idle));
        assert!(PlaybackState::Error.can_transition(PlaybackState::Idle));
        assert!(!PlaybackState::Idle.can_transition(PlaybackState::Playing));
        assert!(!PlaybackState::Paused.can_transition(PlaybackState::Error));
        assert!(!PlaybackState::Error.can_transition(PlaybackState::Playing));
    }

    #[test]
    fn play_mode_cycles_four_states() {
        assert_eq!(PlayMode::Sequential.cycle(), PlayMode::RepeatAll);
        assert_eq!(PlayMode::RepeatAll.cycle(), PlayMode::RepeatOne);
        assert_eq!(PlayMode::RepeatOne.cycle(), PlayMode::Shuffle);
        assert_eq!(PlayMode::Shuffle.cycle(), PlayMode::Sequential);
    }

    #[test]
    fn quality_badges_follow_table_and_mqa_wins() {
        let hi = AudioFormat::pcm("flac", 96_000, 24, 4617);
        assert_eq!(judge_quality(&hi, false), QualityTier::HiRes);
        let sq = AudioFormat::pcm("flac", 48_000, 24, 2304);
        assert_eq!(judge_quality(&sq, false), QualityTier::Sq);
        let hq = AudioFormat::pcm("flac", 44_100, 16, 1000);
        assert_eq!(judge_quality(&hq, false), QualityTier::Hq);
        let lossy = AudioFormat {
            codec: "mp3".into(),
            lossless: false,
            bitrate: Some(320),
            ..AudioFormat::pcm("mp3", 44_100, 16, 320)
        };
        assert_eq!(judge_quality(&lossy, false), QualityTier::Hq);
        assert_eq!(judge_quality(&hi, true), QualityTier::Mqa);
        let dsd = AudioFormat {
            is_dsd: true,
            dsd_rate: Some(256),
            codec: "dsd".into(),
            bit_depth: 1,
            ..AudioFormat::pcm("dsf", 352_800, 1, 22579)
        };
        assert_eq!(judge_quality(&dsd, false), QualityTier::Dsd256);
        let broken = AudioFormat {
            sample_rate: 0,
            ..AudioFormat::pcm("flac", 0, 0, 0)
        };
        assert_eq!(judge_quality(&broken, false), QualityTier::Unknown);
    }

    #[test]
    fn signal_path_is_always_nine_stages_in_order() {
        let track = Track::new(
            "t1",
            "曲终人散",
            "张宇",
            "雨一直下",
            239_000,
            AudioFormat::pcm("flac", 96_000, 24, 4617),
        );
        let mqa = MqaInfo::none();
        let path = build_signal_path(&PathBuildInput {
            track: Some(&track),
            volume_db: -6.0,
            eq_enabled: false,
            eq_preset: "flat",
            fading: false,
            shared: false,
            output_label: "WASAPI exclusive",
            device_rate: 96_000,
            device_bit_depth: 24,
            mqa: &mqa,
            dsd: DsdPathState::default(),
            counters: Counters::default(),
        });
        assert_eq!(path.stages.len(), 10);
        for (i, stage) in path.stages.iter().enumerate() {
            assert_eq!(stage.name, STAGE_NAMES[i]);
        }
        assert_eq!(path.stages[3].status, StageStatus::Changed);
        assert_eq!(path.stages[4].status, StageStatus::Bypassed);
    }

    #[test]
    fn mqa_guard_requires_all_conditions() {
        let ok = mqa_guard(&MqaGuardInput {
            detected: true,
            mode: MqaMode::Auto,
            fold: Some(2),
            bit_depth: 24,
            sample_rate: 96_000,
            device_rate: 96_000,
            output_exclusive: true,
            volume_db: 0.0,
            dsp_bypassed: true,
            gapless: false,
            dac_confirmed: true,
        });
        assert!(ok.passthrough);
        assert!(ok.reason.is_none());

        let shared = mqa_guard(&MqaGuardInput {
            detected: true,
            mode: MqaMode::Auto,
            fold: Some(2),
            bit_depth: 24,
            sample_rate: 96_000,
            device_rate: 48_000,
            output_exclusive: false,
            volume_db: -6.0,
            dsp_bypassed: true,
            gapless: false,
            dac_confirmed: true,
        });
        assert!(!shared.passthrough);
        assert_eq!(shared.reason.as_deref(), Some("shared_resample"));
    }

    #[test]
    fn snapshot_json_is_valid_shape() {
        let track = Track::new(
            "t1",
            "青花瓷",
            "周杰伦",
            "我很忙",
            239_000,
            AudioFormat::pcm("flac", 96_000, 24, 4617),
        );
        let mqa = MqaInfo::none();
        let path = build_signal_path(&PathBuildInput {
            track: Some(&track),
            volume_db: 0.0,
            eq_enabled: false,
            eq_preset: "flat",
            fading: false,
            shared: false,
            output_label: "WASAPI exclusive",
            device_rate: 96_000,
            device_bit_depth: 24,
            mqa: &mqa,
            dsd: DsdPathState::default(),
            counters: Counters::default(),
        });
        let snapshot = Snapshot {
            state: PlaybackState::Playing,
            item: Some(track),
            position_ms: 42_100,
            duration_ms: 239_000,
            volume_db: 0.0,
            mode: PlayMode::Sequential,
            gapless: GaplessInfo {
                enabled: true,
                target_ms: 5,
                fallback_active: false,
                last_gap_ms: 3.2,
            },
            mqa,
            path,
            queue: vec![QueueItem {
                index: 0,
                track_id: "t1".into(),
                title: "青花瓷".into(),
                artist: "周杰伦".into(),
                duration_ms: 239_000,
            }],
            queue_version: 1,
            device: DeviceInfo {
                backend: "wasapi".into(),
                id: "dac".into(),
                name: "USB Audio DAC".into(),
                mode: OutputMode::Exclusive,
                transport: "usb".into(),
                codec: String::new(),
                bitrate_kbps: 0,
                wireless_lossy: false,
                sample_rate: 96_000,
                bit_depth: 24,
                opened: true,
                last_error: String::new(),
                stream_active: true,
            },
        };
        let json = snapshot.to_json();
        assert!(json.contains("\"schema\":\"snapshot/v1\""));
        assert!(json.contains("\"stages\":["));
        assert!(json.contains("\"quality\":\"hires\""));
        assert!(json.ends_with('}'));
    }
}
