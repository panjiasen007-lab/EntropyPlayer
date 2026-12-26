//! FFmpeg sidecar 接入：媒体探测与解码预览。
//!
//! 设计约束（需求 7.2 / FR-DEC-001 / 007）：
//! - 不静态链接 FFmpeg，进程内不加载 libav*；通过 ffmpeg / ffprobe 可执行文件调用
//! - 音频文件只读，解码输出走 stdout 管道，不落盘
//! - 找不到 sidecar 时返回 E101 并可读原因，不 panic
//!
//! 查找顺序：`ENTROPY_FFMPEG` / `ENTROPY_FFPROBE` 显式路径 →
//! `ENTROPY_FFMPEG_DIR` → `tools/ffmpeg` → 可执行文件同目录 → `PATH`。

use std::collections::HashMap;
use std::env;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::Command;

use entropy_core::{judge_quality, AudioFormat, ErrorCode, Track};

pub mod sacd;
mod fast;

const DSD_RATES: [u32; 5] = [64, 128, 256, 512, 1024];
const PREVIEW_RATE: u32 = 48_000;
const PREVIEW_CHANNELS: u8 = 2;

/// 原生容器 / 标签探测入口（不启动外部进程）。
///
/// 扫描、标签修复与重扫都复用同一条解码路径，避免各调用方
/// 因为编码处理不一致再次产生乱码。
pub fn probe_native(path: &Path) -> Option<ProbeInfo> {
    fast::probe(path)
}

#[derive(Debug, Clone)]
pub struct DecodeError {
    pub code: ErrorCode,
    pub message: String,
}

impl DecodeError {
    /// 用错误码与说明构造解码错误。
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    /// 解码错误码字符串。
    pub fn code_str(&self) -> &'static str {
        self.code.code()
    }

    fn tool_missing() -> Self {
        Self::new(
            ErrorCode::DecodeFailed,
            "未找到 FFmpeg sidecar：请设置 ENTROPY_FFMPEG_DIR，或把 ffmpeg / ffprobe 放入 tools/ffmpeg/bin 或 PATH",
        )
    }
}

/* ============================================================
sidecar 定位
============================================================ */

#[derive(Debug, Clone)]
pub struct FfmpegTools {
    pub ffmpeg: PathBuf,
    pub ffprobe: PathBuf,
    pub source: String,
}

#[cfg(not(target_os = "android"))]
fn exe_name(base: &str) -> String {
    if cfg!(windows) {
        format!("{base}.exe")
    } else {
        base.to_string()
    }
}

/// Android 上可执行文件必须放在应用的原生库目录（只读、可执行），
/// 并以 `lib*.so` 命名才能随 APK 解压。这里从进程映射中找到该目录。
#[cfg(target_os = "android")]
fn android_native_dir() -> Option<PathBuf> {
    let maps = std::fs::read_to_string("/proc/self/maps").ok()?;
    for line in maps.lines() {
        let path = line.split_whitespace().last()?;
        if path.ends_with("/libentropy_player_lib.so") {
            return Path::new(path).parent().map(Path::to_path_buf);
        }
    }
    None
}

fn pair_in(dir: &Path) -> Option<(PathBuf, PathBuf)> {
    #[cfg(target_os = "android")]
    let (ffmpeg, ffprobe) = (dir.join("libffmpeg.so"), dir.join("libffprobe.so"));
    #[cfg(not(target_os = "android"))]
    let (ffmpeg, ffprobe) = (dir.join(exe_name("ffmpeg")), dir.join(exe_name("ffprobe")));
    if ffmpeg.is_file() && ffprobe.is_file() {
        Some((ffmpeg, ffprobe))
    } else {
        None
    }
}

/// 查找 ffmpeg / ffprobe。两个可执行文件必须同时存在。
pub fn locate() -> Result<FfmpegTools, DecodeError> {
    if let (Some(ffmpeg), Some(ffprobe)) = (
        env::var_os("ENTROPY_FFMPEG").map(PathBuf::from),
        env::var_os("ENTROPY_FFPROBE").map(PathBuf::from),
    ) {
        if ffmpeg.is_file() && ffprobe.is_file() {
            return Ok(FfmpegTools {
                ffmpeg,
                ffprobe,
                source: "环境变量".into(),
            });
        }
    }

    let mut candidates: Vec<PathBuf> = Vec::new();
    #[cfg(target_os = "android")]
    if let Some(dir) = android_native_dir() {
        candidates.push(dir);
    }
    if let Some(dir) = env::var_os("ENTROPY_FFMPEG_DIR").map(PathBuf::from) {
        candidates.push(dir.join("bin"));
        candidates.push(dir);
    }
    if let Some(dir) = env::var_os("FFMPEG_DIR").map(PathBuf::from) {
        candidates.push(dir.join("bin"));
        candidates.push(dir);
    }
    if let Ok(cwd) = env::current_dir() {
        let mut cursor = Some(cwd.as_path());
        for _ in 0..5 {
            let Some(dir) = cursor else { break };
            candidates.push(dir.join("tools").join("ffmpeg").join("bin"));
            candidates.push(dir.join("tools").join("ffmpeg"));
            cursor = dir.parent();
        }
    }
    if let Ok(exe) = env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("tools").join("ffmpeg").join("bin"));
            candidates.push(
                dir.join("resources")
                    .join("tools")
                    .join("ffmpeg")
                    .join("bin"),
            );
            candidates.push(dir.to_path_buf());
        }
    }
    if let Some(path) = env::var_os("PATH") {
        candidates.extend(env::split_paths(&path));
    }

    for dir in candidates {
        if let Some((ffmpeg, ffprobe)) = pair_in(&dir) {
            return Ok(FfmpegTools {
                ffmpeg,
                ffprobe,
                source: dir.display().to_string(),
            });
        }
    }

    Err(DecodeError::tool_missing())
}

/* ============================================================
ffprobe 探测
============================================================ */

#[derive(Debug, Clone, Default)]
pub struct ProbeInfo {
    pub path: String,
    pub container: String,
    pub codec: String,
    pub sample_rate: u32,
    pub bit_depth: u8,
    pub channels: u8,
    pub duration_ms: u64,
    pub bitrate_kbps: Option<u32>,
    pub is_dsd: bool,
    pub dsd_rate: Option<u32>,
    pub is_mqa: bool,
    pub mqa_fold: Option<u8>,
    pub lossless: bool,
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub year: Option<u32>,
    pub genre: Option<String>,
    /// 内嵌歌词标签原文（LYRICS / UNSYNCEDLYRICS 等）。
    pub lyrics: Option<String>,
}

fn parse_number<T: std::str::FromStr>(value: Option<&String>) -> Option<T> {
    value?.trim().parse::<T>().ok()
}

fn parse_seconds(value: Option<&String>) -> Option<f64> {
    let raw = value?.trim();
    if raw.is_empty() || raw.eq_ignore_ascii_case("N/A") {
        return None;
    }
    raw.parse::<f64>()
        .ok()
        .filter(|v| v.is_finite() && *v >= 0.0)
}

/// 由采样率反推 DSD 倍数。
///
/// 探测结果有两种常见形态：原始 DSD 位率（2822400 = DSD64）与 DSD/8 的 PCM
/// 等效速率（352800 → DSD64）。必须优先取「能精确命中已知倍数」的解释，
/// 否则 DSD256（1411200）会被当成 DSD64，导致转 PCM 时只到 176.4 kHz。
fn dsd_rate_from_sample_rate(sample_rate: u32) -> Option<u32> {
    if sample_rate == 0 {
        return None;
    }
    let raw = sample_rate as f64 / 44_100.0;
    let pcm = sample_rate as f64 * 8.0 / 44_100.0;
    if let Some(hit) = DSD_RATES
        .iter()
        .copied()
        .find(|rate| (*rate as f64 - raw).abs() < 0.5)
    {
        return Some(hit);
    }
    if let Some(hit) = DSD_RATES
        .iter()
        .copied()
        .find(|rate| (*rate as f64 - pcm).abs() < 0.5)
    {
        return Some(hit);
    }
    // 两种解释都不精确时按原始位率取最接近的倍数。
    DSD_RATES.iter().copied().min_by(|a, b| {
        (raw - *a as f64)
            .abs()
            .partial_cmp(&(raw - *b as f64).abs())
            .unwrap_or(std::cmp::Ordering::Equal)
    })
}

fn is_lossless_codec(codec: &str, container: &str) -> bool {
    let codec = codec.to_ascii_lowercase();
    let container = container.to_ascii_lowercase();
    codec.starts_with("pcm_")
        || matches!(
            codec.as_str(),
            "flac" | "alac" | "ape" | "wavpack" | "truehd" | "mlp" | "tta" | "shorten"
        )
        || codec.starts_with("dsd")
        || matches!(
            container.as_str(),
            "flac" | "wav" | "aiff" | "ape" | "dsf" | "dff"
        )
}

fn tag_value<'a>(tags: &'a [(String, String)], keys: &[&str]) -> Option<&'a str> {
    tags.iter()
        .find(|(k, _)| keys.iter().any(|want| k.eq_ignore_ascii_case(want)))
        .map(|(_, v)| v.as_str())
}

/// 解析 `ffprobe -of default=noprint_wrappers=1` 的 key=value 输出。
pub fn parse_probe(raw: &str) -> ProbeInfo {
    let mut fields: HashMap<String, String> = HashMap::new();
    let mut tags: Vec<(String, String)> = Vec::new();
    // ffprobe 会把多行标签（如 LYRICS）按原样逐行输出：只有首行带 `TAG:...=` 前缀，
    // 后续行没有 key，需要续接到上一个标签，否则内嵌歌词只会保留第一行。
    let mut current_tag: Option<usize> = None;

    for line in raw.lines() {
        let line = line.trim_end_matches('\r');
        if line.is_empty() {
            continue;
        }
        if line.starts_with('#') && current_tag.is_none() {
            continue;
        }
        let parsed = line.split_once('=').filter(|(key, _)| {
            let key = key.trim();
            !key.is_empty()
                && key
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '-'))
        });
        let Some((key, value)) = parsed else {
            // 没有合法 key 前缀的行视为上一个多行标签的续行。
            if let Some(index) = current_tag {
                tags[index].1.push('\n');
                tags[index].1.push_str(line.trim_end());
            }
            continue;
        };
        let key = key.trim();
        let value = value.trim().to_string();
        if let Some(tag) = key.strip_prefix("TAG:") {
            tags.push((tag.to_ascii_uppercase(), value));
            current_tag = Some(tags.len() - 1);
        } else {
            current_tag = None;
            if !fields.contains_key(key) {
                fields.insert(key.to_string(), value);
            }
        }
    }

    let container = fields
        .get("format_name")
        .map(|v| v.split(',').next().unwrap_or(v).trim().to_string())
        .unwrap_or_default();
    let codec = fields.get("codec_name").cloned().unwrap_or_default();
    let sample_rate = parse_number::<u32>(fields.get("sample_rate")).unwrap_or(0);
    let channels = parse_number::<u32>(fields.get("channels"))
        .unwrap_or(2)
        .clamp(1, 8) as u8;

    let codec_lower = codec.to_ascii_lowercase();
    let container_lower = container.to_ascii_lowercase();
    let is_dsd =
        codec_lower.starts_with("dsd") || matches!(container_lower.as_str(), "dsf" | "dff" | "dsd");
    let dsd_rate = if is_dsd {
        dsd_rate_from_sample_rate(sample_rate)
    } else {
        None
    };

    let bit_depth = if is_dsd {
        1
    } else {
        parse_number::<u32>(fields.get("bits_per_raw_sample"))
            .or_else(|| parse_number::<u32>(fields.get("bits_per_sample")))
            .map(|v| v.clamp(1, 32) as u8)
            .unwrap_or(16)
    };

    let duration_ms = parse_seconds(fields.get("duration"))
        .map(|secs| (secs * 1000.0).round() as u64)
        .unwrap_or(0);
    let bitrate_kbps = parse_number::<u64>(fields.get("bit_rate")).map(|bps| (bps / 1000) as u32);

    // MQA FLAC 的常见标记：ENCODER / MQAENCODER 值里含 MQA，
    // 或带有 ORIGINAL_SAMPLE_RATE（MQA 折叠倍率）标签。
    let mqa_tag = tags.iter().any(|(k, v)| {
        let key = k.to_ascii_uppercase();
        key.contains("MQA")
            || key.contains("ORIGINALSAMPLERATE")
            || key.contains("ORIGINALRATE")
            || v.to_ascii_uppercase().contains("MQA")
    });
    let is_mqa = mqa_tag;
    let mqa_fold = if is_mqa {
        let original = tag_value(
            &tags,
            &["ORIGINALSAMPLERATE", "ORIGINAL_SAMPLE_RATE", "ORIGINALRATE"],
        )
        .and_then(|v| v.trim().parse::<u32>().ok());
        match (original, sample_rate) {
            (Some(original), rate) if rate > 0 && original > rate && original % rate == 0 => {
                let fold = original / rate;
                (1..=16).contains(&fold).then_some(fold as u8)
            }
            _ => None,
        }
    } else {
        None
    };

    ProbeInfo {
        path: String::new(),
        title: tag_value(&tags, &["TITLE"]).map(str::to_string),
        artist: tag_value(&tags, &["ARTIST"]).map(str::to_string),
        album: tag_value(&tags, &["ALBUM"]).map(str::to_string),
        year: tag_value(&tags, &["DATE", "YEAR"])
            .and_then(|v| v.get(..4))
            .and_then(|v| v.parse::<u32>().ok()),
        genre: tag_value(&tags, &["GENRE", "CONTENTGROUP", "GROUPING"]).map(str::to_string),
        lyrics: tag_value(
            &tags,
            &["LYRICS", "UNSYNCEDLYRICS", "UNSYNCED LYRICS", "SYNCEDLYRICS"],
        )
        .map(str::to_string),
        container,
        codec,
        sample_rate,
        bit_depth,
        channels,
        duration_ms,
        bitrate_kbps,
        is_dsd,
        dsd_rate,
        is_mqa,
        mqa_fold,
        lossless: is_lossless_codec(
            &fields.get("codec_name").cloned().unwrap_or_default(),
            &container_lower,
        ),
    }
}

/// 探测单个音频文件：优先读取容器头 / 标签块（毫秒级），
/// 不支持的格式再回退 ffprobe，保证兼容性。
///
/// 支持 `http://` / `https://` 远程地址（局域网 / NAS 流代理），
/// 此时直接交给 ffprobe 读取，不做本地文件检查。
pub fn probe(path: impl AsRef<Path>) -> Result<ProbeInfo, DecodeError> {
    let path = path.as_ref();
    let display = path.display().to_string();
    let remote = display.starts_with("http://") || display.starts_with("https://");
    if !remote && !path.is_file() {
        return Err(DecodeError::new(
            ErrorCode::PathUnreadable,
            format!("文件不存在或不可读：{display}"),
        ));
    }
    if !remote {
        if let Some(info) = fast::probe(path) {
            return Ok(info);
        }
    }
    let tools = locate()?;
    let output = Command::new(&tools.ffprobe)
        .args([
            "-v",
            "error",
            "-select_streams",
            "a:0",
            "-show_entries",
            "stream=codec_name,sample_fmt,sample_rate,channels,bits_per_sample,bits_per_raw_sample,duration,bit_rate",
            "-show_entries",
            "format=format_name,duration,bit_rate",
            "-show_entries",
            "format_tags",
            "-show_entries",
            "stream_tags",
            "-of",
            "default=noprint_wrappers=1",
        ])
        .arg(path)
        .output()
        .map_err(|e| {
            DecodeError::new(ErrorCode::DecodeFailed, format!("无法启动 ffprobe：{e}"))
        })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(DecodeError::new(
            ErrorCode::FormatUnsupported,
            format!("ffprobe 无法解析：{}", stderr.trim()),
        ));
    }

    let raw = String::from_utf8_lossy(&output.stdout);
    if !raw.contains("codec_name") {
        return Err(DecodeError::new(
            ErrorCode::FormatUnsupported,
            "文件中没有可用的音频流",
        ));
    }

    let mut info = parse_probe(&raw);
    info.path = path.display().to_string();
    Ok(info)
}

/* ============================================================
内嵌歌词快速读取
============================================================ */

/// 快速读取内嵌歌词：FLAC 直接解析 Vorbis Comment 元数据块（毫秒级），
/// 其他格式回退到 ffprobe。只读文件，不做任何写入。
pub fn read_embedded_lyrics(path: impl AsRef<Path>) -> Option<String> {
    let path = path.as_ref();
    let ext = path
        .extension()
        .map(|value| value.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    if ext == "flac" {
        if let Some(lyrics) = read_flac_lyrics(path) {
            return Some(lyrics);
        }
    }
    // MP3 / M4A / DSF 等格式直接读标签块，不必启动 ffprobe 进程。
    if let Some(info) = fast::probe(path) {
        if info.lyrics.is_some() {
            return info.lyrics;
        }
    }
    probe(path).ok().and_then(|info| info.lyrics)
}

/// 只读 FLAC 元数据块，跳过音频帧与封面，避免启动 ffprobe 进程。
fn read_flac_lyrics(path: &Path) -> Option<String> {
    let mut file = File::open(path).ok()?;
    let mut magic = [0u8; 4];
    file.read_exact(&mut magic).ok()?;
    if &magic != b"fLaC" {
        return None;
    }
    loop {
        let mut header = [0u8; 4];
        file.read_exact(&mut header).ok()?;
        let last = header[0] & 0x80 != 0;
        let block_type = header[0] & 0x7f;
        let length = u32::from_be_bytes([0, header[1], header[2], header[3]]) as usize;
        if block_type == 4 {
            let mut data = vec![0u8; length];
            file.read_exact(&mut data).ok()?;
            return parse_vorbis_lyrics(&data);
        }
        if last {
            return None;
        }
        file.seek(SeekFrom::Current(length as i64)).ok()?;
    }
}

/// 解析 Vorbis Comment：vendor 长度 + vendor + 条目数 + 每条 `KEY=value`。
fn parse_vorbis_lyrics(data: &[u8]) -> Option<String> {
    let mut position = 0usize;
    let read_u32 = |position: &mut usize| -> Option<u32> {
        if *position + 4 > data.len() {
            return None;
        }
        let value = u32::from_le_bytes([
            data[*position],
            data[*position + 1],
            data[*position + 2],
            data[*position + 3],
        ]);
        *position += 4;
        Some(value)
    };
    let vendor_len = read_u32(&mut position)? as usize;
    position = position.checked_add(vendor_len)?;
    if position > data.len() {
        return None;
    }
    let count = read_u32(&mut position)? as usize;
    for _ in 0..count {
        let length = read_u32(&mut position)? as usize;
        let end = position.checked_add(length)?;
        if end > data.len() {
            return None;
        }
        let text = std::str::from_utf8(&data[position..end]).ok()?;
        position = end;
        if let Some((key, value)) = text.split_once('=') {
            if matches!(
                key.to_ascii_uppercase().as_str(),
                "LYRICS" | "UNSYNCEDLYRICS" | "UNSYNCED LYRICS" | "SYNCEDLYRICS"
            ) {
                return Some(value.to_string());
            }
        }
    }
    None
}

/* ============================================================
解码预览（f32le → 峰值 / RMS）
============================================================ */

#[derive(Debug, Clone, Copy)]
pub struct PreviewStats {
    pub frames: u64,
    pub sample_rate: u32,
    pub channels: u8,
    pub duration_ms: u64,
    pub peak_dbfs: f32,
    pub rms_dbfs: f32,
}

/// 把线性幅度转换为 dBFS。
fn to_dbfs(value: f32) -> f32 {
    if value <= 1e-9 {
        -120.0
    } else {
        (20.0 * value.log10()).clamp(-120.0, 0.0)
    }
}

/// 用 ffmpeg 解码前 `seconds` 秒为 f32le 双声道，统计峰值与 RMS。
/// 仅用于能力验证 / 预览，不落盘。
pub fn decode_preview(path: impl AsRef<Path>, seconds: f32) -> Result<PreviewStats, DecodeError> {
    let path = path.as_ref();
    if !path.is_file() {
        return Err(DecodeError::new(
            ErrorCode::PathUnreadable,
            format!("文件不存在或不可读：{}", path.display()),
        ));
    }
    let tools = locate()?;
    let seconds = if seconds.is_finite() {
        seconds.clamp(0.1, 60.0)
    } else {
        5.0
    };

    let output = Command::new(&tools.ffmpeg)
        .args(["-v", "error", "-nostdin", "-i"])
        .arg(path)
        .args(["-map", "0:a:0", "-ac"])
        .arg(PREVIEW_CHANNELS.to_string())
        .args(["-ar"])
        .arg(PREVIEW_RATE.to_string())
        .args(["-t", &format!("{seconds:.3}"), "-f", "f32le", "-"])
        .output()
        .map_err(|e| DecodeError::new(ErrorCode::DecodeFailed, format!("无法启动 ffmpeg：{e}")))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(DecodeError::new(
            ErrorCode::DecodeFailed,
            format!("解码失败：{}", stderr.trim()),
        ));
    }

    let data = output.stdout;
    let bytes_per_frame = PREVIEW_CHANNELS as usize * 4;
    let frames = (data.len() / bytes_per_frame) as u64;
    if frames == 0 {
        return Err(DecodeError::new(
            ErrorCode::DecodeFailed,
            "解码输出为空（可能不是有效音频流）",
        ));
    }

    let mut peak = 0.0f32;
    let mut sum = 0.0f64;
    let mut samples = 0u64;
    for chunk in data.chunks_exact(4) {
        let sample = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        if sample.is_finite() {
            peak = peak.max(sample.abs());
            sum += (sample as f64) * (sample as f64);
            samples += 1;
        }
    }
    let rms = if samples == 0 {
        0.0
    } else {
        (sum / samples as f64).sqrt() as f32
    };

    Ok(PreviewStats {
        frames,
        sample_rate: PREVIEW_RATE,
        channels: PREVIEW_CHANNELS,
        duration_ms: frames.saturating_mul(1000) / PREVIEW_RATE as u64,
        peak_dbfs: to_dbfs(peak),
        rms_dbfs: to_dbfs(rms),
    })
}

/* ============================================================
转换为内核曲目 + JSON
============================================================ */

impl ProbeInfo {
    /// 把探测结果转换为核心曲目模型。
    pub fn to_track(&self, id: &str, path: &str) -> Track {
        let format = AudioFormat {
            container: self.container.clone(),
            codec: self.codec.clone(),
            sample_rate: self.sample_rate,
            bit_depth: self.bit_depth,
            channels: self.channels,
            is_dsd: self.is_dsd,
            dsd_rate: self.dsd_rate,
            bitrate: self.bitrate_kbps,
            lossless: self.lossless,
        };
        let fallback_title = Path::new(path)
            .file_stem()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "未命名曲目".into());
        let mut track = Track::new(
            id,
            self.title.as_deref().unwrap_or(&fallback_title),
            self.artist.as_deref().unwrap_or("未知艺术家"),
            self.album.as_deref().unwrap_or("未知专辑"),
            self.duration_ms,
            format,
        );
        track.path = path.to_string();
        track.is_mqa = self.is_mqa;
        track.mqa_fold = self.mqa_fold;
        track.lyrics = self.lyrics.clone();
        track.year = self.year;
        track.genre = self.genre.clone().unwrap_or_default();
        track.quality = judge_quality(&track.format, self.is_mqa);
        track
    }

    /// 探测结果 JSON 序列化。
    pub fn to_json(&self) -> String {
        let opt_str = |value: &Option<String>| {
            value
                .as_ref()
                .map(|v| json_str(v))
                .unwrap_or_else(|| "null".into())
        };
        let opt_num = |value: Option<u32>| {
            value
                .map(|v| v.to_string())
                .unwrap_or_else(|| "null".into())
        };
        format!(
            concat!(
                "{{\"path\":{},\"container\":{},\"codec\":{},\"sample_rate\":{},\"bit_depth\":{},",
                "\"channels\":{},\"duration_ms\":{},\"bitrate_kbps\":{},\"is_dsd\":{},\"dsd_rate\":{},",
                "\"is_mqa\":{},\"mqa_fold\":{},\"lossless\":{},\"title\":{},\"artist\":{},\"album\":{},\"year\":{},",
                "\"genre\":{},\"lyrics_text\":{}}}"
            ),
            json_str(&self.path),
            json_str(&self.container),
            json_str(&self.codec),
            self.sample_rate,
            self.bit_depth,
            self.channels,
            self.duration_ms,
            opt_num(self.bitrate_kbps),
            self.is_dsd,
            opt_num(self.dsd_rate),
            self.is_mqa,
            self.mqa_fold
                .map(|v| v.to_string())
                .unwrap_or_else(|| "null".into()),
            self.lossless,
            opt_str(&self.title),
            opt_str(&self.artist),
            opt_str(&self.album),
            opt_num(self.year),
            opt_str(&self.genre),
            opt_str(&self.lyrics),
        )
    }
}

impl PreviewStats {
    /// 预览统计 JSON 序列化。
    pub fn to_json(&self) -> String {
        format!(
            "{{\"frames\":{},\"sample_rate\":{},\"channels\":{},\"duration_ms\":{},\"peak_dbfs\":{:.1},\"rms_dbfs\":{:.1}}}",
            self.frames,
            self.sample_rate,
            self.channels,
            self.duration_ms,
            self.peak_dbfs,
            self.rms_dbfs
        )
    }
}

/// 与 entropy-ipc 一致的 JSON 字符串转义。
pub fn json_str(value: &str) -> String {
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

#[cfg(test)]
mod tests {
    use super::*;

    /// DSD 倍数反推：原始位率与 DSD/8 等效速率都要能命中，且 DSD256 / DSD512 不能被误判成 DSD64。
    #[test]
    fn dsd_rate_prefers_exact_multiple() {
        assert_eq!(dsd_rate_from_sample_rate(2_822_400), Some(64));
        assert_eq!(dsd_rate_from_sample_rate(5_644_800), Some(128));
        assert_eq!(dsd_rate_from_sample_rate(11_289_600), Some(256));
        assert_eq!(dsd_rate_from_sample_rate(22_579_200), Some(512));
        assert_eq!(dsd_rate_from_sample_rate(45_158_400), Some(1024));
        // ffprobe 报 DSD/8 的 PCM 等效速率：352800 → DSD64、1411200 → DSD256、2822400 按原始位率算 DSD64。
        assert_eq!(dsd_rate_from_sample_rate(352_800), Some(64));
        assert_eq!(dsd_rate_from_sample_rate(1_411_200), Some(256));
        assert_eq!(dsd_rate_from_sample_rate(0), None);
    }

    const FLAC_MQA: &str = "\
codec_name=flac
sample_fmt=s32
sample_rate=96000
channels=2
bits_per_raw_sample=24
duration=239.000000
bit_rate=4617000
format_name=flac
duration=239.120000
bit_rate=4617000
TAG:ARTIST=Miles Davis
TAG:ALBUM=Kind of Blue
TAG:TITLE=So What
TAG:ORIGINALSAMPLERATE=192000
TAG:ENCODER=MQAEncode v1.1
TAG:LYRICS=[00:01.00]第一行
";

    const DSF: &str = "\
codec_name=dsd_lsbf_planar
sample_fmt=s32p
sample_rate=352800
channels=2
bits_per_raw_sample=1
duration=372.000000
format_name=dsf
";

    #[test]
    fn parses_pcm_tags_and_stream_duration() {
        let info = parse_probe(FLAC_MQA);
        assert_eq!(info.container, "flac");
        assert_eq!(info.codec, "flac");
        assert_eq!(info.sample_rate, 96_000);
        assert_eq!(info.bit_depth, 24);
        assert_eq!(info.channels, 2);
        assert_eq!(info.duration_ms, 239_000);
        assert_eq!(info.bitrate_kbps, Some(4617));
        assert!(info.lossless);
        assert_eq!(info.title.as_deref(), Some("So What"));
        assert_eq!(info.artist.as_deref(), Some("Miles Davis"));
        assert_eq!(info.lyrics.as_deref(), Some("[00:01.00]第一行"));
    }

    #[test]
    fn keeps_multiline_lyrics_tag() {
        let raw = "\
codec_name=flac
format_name=flac
TAG:LYRICS=[00:01.00]第一行
[00:05.00]第二行
[00:09.00]带等号=也要保留
TAG:TITLE=歌名
";
        let info = parse_probe(raw);
        assert_eq!(
            info.lyrics.as_deref(),
            Some("[00:01.00]第一行\n[00:05.00]第二行\n[00:09.00]带等号=也要保留")
        );
        assert_eq!(info.title.as_deref(), Some("歌名"));
    }

    #[test]
    fn detects_mqa_and_fold_from_original_sample_rate() {
        let info = parse_probe(FLAC_MQA);
        assert!(info.is_mqa);
        assert_eq!(info.mqa_fold, Some(2));
    }

    #[test]
    fn detects_dsd_rate_from_dsf_sample_rate() {
        let info = parse_probe(DSF);
        assert!(info.is_dsd);
        assert_eq!(info.bit_depth, 1);
        assert_eq!(info.dsd_rate, Some(64));
        assert!(info.lossless);
    }

    #[test]
    fn format_tags_do_not_override_stream_duration() {
        let info = parse_probe("duration=12.5\nformat_name=wav\nduration=13.0\n");
        assert_eq!(info.duration_ms, 12_500);
    }

    #[test]
    fn builds_core_track_with_quality() {
        let info = parse_probe(FLAC_MQA);
        let track = info.to_track("file-1", "D:/Music/a.flac");
        assert_eq!(track.id, "file-1");
        assert_eq!(track.path, "D:/Music/a.flac");
        assert_eq!(track.artist, "Miles Davis");
        assert_eq!(track.quality, entropy_core::QualityTier::Mqa);
        assert_eq!(track.mqa_fold, Some(2));
    }

    /* ---------------- sidecar 集成（缺失时跳过） ---------------- */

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
            let sample = (phase.sin() * 0.5 * 32767.0) as i16;
            bytes.extend_from_slice(&sample.to_le_bytes());
            bytes.extend_from_slice(&sample.to_le_bytes());
        }
        std::fs::write(path, bytes).expect("写入测试 WAV");
    }

    #[test]
    fn probes_and_decodes_generated_wav_when_sidecar_present() {
        let dir = std::env::temp_dir().join(format!(
            "entropy-decoder-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).expect("创建临时目录");
        let wav = dir.join("tone.wav");
        write_sine_wav(&wav, 44_100, 0.25);

        match probe(&wav) {
            Ok(info) => {
                assert_eq!(info.sample_rate, 44_100);
                assert_eq!(info.channels, 2);
                assert!(!info.is_dsd);
                assert!((info.duration_ms as i64 - 250).abs() < 80);
                let stats = decode_preview(&wav, 0.25).expect("解码预览");
                assert!(stats.frames > 1_000, "frames={}", stats.frames);
                assert_eq!(stats.channels, 2);
                assert!(stats.peak_dbfs > -12.0, "peak={}", stats.peak_dbfs);
            }
            Err(error) if error.message.contains("FFmpeg sidecar") => {
                eprintln!("跳过：{}", error.message);
            }
            Err(error) => panic!("探测失败：{} {}", error.code_str(), error.message),
        }

        let _ = std::fs::remove_dir_all(&dir);
    }
}
