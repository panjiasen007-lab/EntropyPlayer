//! SACD ISO（Scarletbook）只读解析与逐轨 DSF 缓存。
//!
//! - 曲目表来自 `scarletbook` 干净室解析器，不写源镜像；
//! - 播放时把单轨展开为临时 DSF 缓存（`std::env::temp_dir()/entropy-player/sacd-cache`），
//!   再交给 FFmpeg 的 DSF 解复用器解码；
//! - 缓存按镜像路径 + 大小 + 修改时间命名，镜像变化会重新展开。

use std::fs::{self, File};
use std::io::{BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use entropy_core::ErrorCode;
use scarletbook::output::{Format, OutputOptions};
use scarletbook::{Disc, Slot};

use crate::DecodeError;

/// SACD 音频区固定为 DSD64（2.8224 MHz）。
pub const SACD_SAMPLE_RATE: u32 = 2_822_400;
/// SACD 帧率：75 帧 / 秒。
const SACD_FRAMES_PER_SECOND: u64 = 75;

#[derive(Debug, Clone)]
pub struct SacdTrackInfo {
    pub number: u16,
    pub title: String,
    pub performer: String,
    pub duration_ms: u64,
    pub channels: u8,
}

#[derive(Debug, Clone)]
pub struct SacdAlbum {
    pub title: String,
    pub artist: String,
    pub tracks: Vec<SacdTrackInfo>,
}

fn sacd_error(context: &str, error: impl std::fmt::Display) -> DecodeError {
    DecodeError::new(
        ErrorCode::DecodeFailed,
        format!("SACD {context}：{error}"),
    )
}

fn pick_slot<R: std::io::Read + std::io::Seek>(disc: &Disc<R>) -> Option<Slot> {
    let toc = disc.toc();
    if toc.area(Slot::TwoChannel).is_some() {
        Some(Slot::TwoChannel)
    } else {
        toc.areas.first().map(|area| area.slot)
    }
}

fn file_stem(path: &Path) -> String {
    path.file_stem()
        .map(|value| value.to_string_lossy().trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "SACD ISO".into())
}

/// 读取镜像主 TOC / 音频区 TOC，返回逐轨元数据（不触碰音频扇区）。
pub fn read_sacd(path: &Path) -> Result<SacdAlbum, DecodeError> {
    if !path.is_file() {
        return Err(DecodeError::new(
            ErrorCode::PathUnreadable,
            format!("SACD 镜像不存在：{}", path.display()),
        ));
    }
    let file = File::open(path).map_err(|error| {
        DecodeError::new(
            ErrorCode::PathUnreadable,
            format!("无法读取 SACD 镜像：{error}"),
        )
    })?;
    let disc = Disc::open(BufReader::new(file)).map_err(|error| sacd_error("曲目表解析失败", error))?;
    let slot = pick_slot(&disc).ok_or_else(|| {
        DecodeError::new(ErrorCode::FormatUnsupported, "镜像中没有可用的 SACD 音频区")
    })?;
    let area = disc
        .toc()
        .area(slot)
        .ok_or_else(|| DecodeError::new(ErrorCode::FormatUnsupported, "SACD 音频区不可用"))?;
    let master = &disc.toc().master;
    let fallback_artist = master
        .text
        .album_artist
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("未知艺术家")
        .to_string();
    let title = master
        .text
        .album_title
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| file_stem(path));
    let tracks = area
        .tracks
        .iter()
        .map(|track| {
            let track_title = track
                .text
                .title
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| format!("第 {} 轨", track.number));
            let performer = track
                .text
                .performer
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| fallback_artist.clone());
            SacdTrackInfo {
                number: u16::from(track.number),
                title: track_title,
                performer,
                duration_ms: u64::from(track.duration_frames) * 1000
                    / SACD_FRAMES_PER_SECOND,
                channels: area.channel_count.max(1),
            }
        })
        .collect::<Vec<_>>();
    if tracks.is_empty() {
        return Err(DecodeError::new(
            ErrorCode::FormatUnsupported,
            "SACD 音频区没有曲目",
        ));
    }
    Ok(SacdAlbum {
        title,
        artist: fallback_artist,
        tracks,
    })
}

fn hash_text(value: &str) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in value.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// 单轨 DSF 缓存的稳定路径：镜像路径 + 大小 + 修改时间 + 轨号。
pub fn cached_dsf_path(iso: &Path, number: u16) -> PathBuf {
    let meta = fs::metadata(iso).ok();
    let size = meta.as_ref().map(|value| value.len()).unwrap_or(0);
    let modified = meta
        .as_ref()
        .and_then(|value| value.modified().ok())
        .and_then(|value| value.duration_since(UNIX_EPOCH).ok())
        .map(|value| value.as_secs())
        .unwrap_or(0);
    let key = format!(
        "{}|{size}|{modified}|{number}",
        iso.to_string_lossy().replace('\\', "/").to_lowercase()
    );
    std::env::temp_dir()
        .join("entropy-player")
        .join("sacd-cache")
        .join(format!("{:016x}-t{number:03}.dsf", hash_text(&key)))
}

/// 把单轨展开为 DSF 文件；已存在且非空时直接复用。
pub fn extract_track_dsf(iso: &Path, number: u16, dest: &Path) -> Result<(), DecodeError> {
    if dest
        .metadata()
        .map(|meta| meta.is_file() && meta.len() > 44)
        .unwrap_or(false)
    {
        return Ok(());
    }
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|error| {
            DecodeError::new(
                ErrorCode::IndexWriteFailed,
                format!("无法创建 SACD 缓存目录：{error}"),
            )
        })?;
    }
    let file = File::open(iso).map_err(|error| {
        DecodeError::new(
            ErrorCode::PathUnreadable,
            format!("无法读取 SACD 镜像：{error}"),
        )
    })?;
    let mut disc =
        Disc::open(BufReader::new(file)).map_err(|error| sacd_error("曲目表解析失败", error))?;
    let slot = pick_slot(&disc)
        .ok_or_else(|| DecodeError::new(ErrorCode::FormatUnsupported, "SACD 音频区不可用"))?;
    let (first, end) = disc
        .track_range_with_pause(slot, u32::from(number))
        .map_err(|error| sacd_error("轨道定位失败", error))?;
    let layout = disc
        .output_layout(slot, first, end, Format::Dsf, &OutputOptions::default())
        .map_err(|error| sacd_error("DSF 布局失败", error))?;
    let part = dest.with_extension(format!("dsf.{}.part", std::process::id()));
    let writer_file = File::create(&part).map_err(|error| {
        DecodeError::new(
            ErrorCode::IndexWriteFailed,
            format!("无法写入 SACD 缓存：{error}"),
        )
    })?;
    let mut writer = BufWriter::with_capacity(1 << 20, writer_file);
    let mut buffer = vec![0u8; 4 << 20];
    let size = layout.size();
    let mut offset = 0u64;
    while offset < size {
        let filled = layout
            .read_at(&mut disc, offset, &mut buffer)
            .map_err(|error| sacd_error("DSD 数据展开失败", error))?;
        if filled == 0 {
            break;
        }
        writer.write_all(&buffer[..filled]).map_err(|error| {
            DecodeError::new(
                ErrorCode::IndexWriteFailed,
                format!("写入 SACD 缓存失败：{error}"),
            )
        })?;
        offset += filled as u64;
    }
    writer.flush().map_err(|error| {
        DecodeError::new(
            ErrorCode::IndexWriteFailed,
            format!("刷新 SACD 缓存失败：{error}"),
        )
    })?;
    drop(writer);
    if offset != size {
        let _ = fs::remove_file(&part);
        return Err(DecodeError::new(
            ErrorCode::DecodeFailed,
            format!("SACD 轨道数据不完整：{offset}/{size} 字节"),
        ));
    }
    if fs::rename(&part, dest).is_err() {
        let _ = fs::remove_file(&part);
        if !dest.is_file() {
            return Err(DecodeError::new(
                ErrorCode::IndexWriteFailed,
                "无法完成 SACD 缓存写入",
            ));
        }
    }
    Ok(())
}

/// 确保单轨 DSF 缓存存在并返回路径。
pub fn ensure_track_dsf(iso: &Path, number: u16) -> Result<PathBuf, DecodeError> {
    let dest = cached_dsf_path(iso, number);
    extract_track_dsf(iso, number, &dest)?;
    Ok(dest)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn duration_frames_convert_to_milliseconds() {
        let ms = u64::from(75u32) * 1000 / SACD_FRAMES_PER_SECOND;
        assert_eq!(ms, 1000);
    }

    #[test]
    fn cache_path_is_stable_and_track_specific() {
        let iso = Path::new("D:/Music/SACD/Sampler.iso");
        let first = cached_dsf_path(iso, 1);
        let again = cached_dsf_path(iso, 1);
        let second = cached_dsf_path(iso, 2);
        assert_eq!(first, again);
        assert_ne!(first, second);
        assert!(first.to_string_lossy().contains("sacd-cache"));
    }

    #[test]
    fn parses_and_extracts_when_test_image_is_provided() {
        let Some(image) = std::env::var_os("ENTROPY_SACD_TEST_ISO") else {
            return;
        };
        let image = PathBuf::from(image);
        let album = read_sacd(&image).expect("SACD TOC");
        assert!(!album.tracks.is_empty());
        let track = &album.tracks[0];
        assert!(track.duration_ms > 0);
        let dest = cached_dsf_path(&image, track.number);
        extract_track_dsf(&image, track.number, &dest).expect("SACD track extraction");
        assert!(fs::metadata(&dest).map(|meta| meta.len() > 44).unwrap_or(false));
        let _ = fs::remove_file(&dest);
    }
}
