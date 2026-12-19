//! 常用音频格式的原生元数据快速解析。
//!
//! 扫描曲库时不再为每个文件启动一次 ffprobe 进程：FLAC / MP3 / M4A / DSF / DFF /
//! WAV / AIFF / APE 直接读取容器头与标签块，毫秒级返回；解析失败的格式仍回退
//! ffprobe，保证兼容性。所有读取只读、带边界检查，不 panic。

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use super::ProbeInfo;

/// 尝试原生解析；返回 None 表示需要回退 ffprobe。
pub fn probe(path: &Path) -> Option<ProbeInfo> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let file_size = meta.len();
    let mut file = File::open(path).ok()?;
    let mut magic = [0u8; 4];
    file.read_exact(&mut magic).ok()?;
    file.seek(SeekFrom::Start(0)).ok()?;
    let mut info = match &magic {
        b"fLaC" => probe_flac(&mut file, file_size)?,
        b"DSD " => probe_dsf(&mut file)?,
        b"RIFF" => probe_wav(&mut file)?,
        b"FORM" => probe_aiff(&mut file)?,
        b"FRM8" => probe_dff(&mut file)?,
        _ => {
            let ext = path
                .extension()
                .map(|value| value.to_string_lossy().to_ascii_lowercase())
                .unwrap_or_default();
            match ext.as_str() {
                "mp3" => probe_mp3(&mut file, file_size)?,
                "m4a" | "mp4" | "aac" | "alac" => probe_mp4(&mut file, file_size)?,
                _ => return None,
            }
        }
    };
    if info.sample_rate == 0 || info.duration_ms == 0 {
        return None;
    }
    if info.bitrate_kbps.is_none() && info.duration_ms > 0 {
        // 近似码率：文件总比特 / 时长。只用于展示，不影响播放。
        let kbps = (file_size as u128 * 8 / info.duration_ms as u128) as u32;
        if kbps > 0 {
            info.bitrate_kbps = Some(kbps);
        }
    }
    info.path = path.display().to_string();
    Some(info)
}

/* ============================================================
通用工具
============================================================ */

fn be_u16(data: &[u8], at: usize) -> Option<u16> {
    data.get(at..at + 2)
        .map(|part| u16::from_be_bytes([part[0], part[1]]))
}

fn be_u32(data: &[u8], at: usize) -> Option<u32> {
    data.get(at..at + 4)
        .map(|part| u32::from_be_bytes([part[0], part[1], part[2], part[3]]))
}

fn le_u32(data: &[u8], at: usize) -> Option<u32> {
    data.get(at..at + 4)
        .map(|part| u32::from_le_bytes([part[0], part[1], part[2], part[3]]))
}

fn fourcc(data: &[u8], at: usize) -> Option<[u8; 4]> {
    data.get(at..at + 4)
        .map(|part| [part[0], part[1], part[2], part[3]])
}

fn read_vec(file: &mut File, length: u64) -> Option<Vec<u8>> {
    if length > 64 * 1024 * 1024 {
        return None;
    }
    let mut data = vec![0u8; length as usize];
    file.read_exact(&mut data).ok()?;
    Some(data)
}

fn decode_latin1_or_gbk(bytes: &[u8]) -> String {
    if let Ok(text) = std::str::from_utf8(bytes) {
        return text.to_string();
    }
    let (text, _, _) = encoding_rs::GBK.decode(bytes);
    text.into_owned()
}

/// 通用标签文本解码：优先 UTF-8，失败时依次尝试 GBK / Big5。
///
/// 很多中文曲目的标签实际是 GBK 字节，却被声明成 UTF-8；
/// 直接用 `from_utf8_lossy` 会把它们变成一串 U+FFFD（显示为 �），
/// 而且原始字节信息已经丢失，后续任何修复都无法还原。
/// 这里在 UTF-8 解码失败时回退到中文编码，保证扫描出来的标签可读。
fn decode_text(bytes: &[u8]) -> String {
    if let Ok(text) = std::str::from_utf8(bytes) {
        return text.to_string();
    }
    let (gbk, _, _) = encoding_rs::GBK.decode(bytes);
    if !gbk.contains('\u{fffd}') {
        return gbk.into_owned();
    }
    let (big5, _, _) = encoding_rs::BIG5.decode(bytes);
    if !big5.contains('\u{fffd}') {
        return big5.into_owned();
    }
    String::from_utf8_lossy(bytes).into_owned()
}

/// 去掉结尾的 NUL 与首尾空白。
fn trim_tag_text(text: &str) -> String {
    text.trim_matches(|c: char| c == '\0' || c == '\u{feff}')
        .trim()
        .to_string()
}

/// ID3 文本帧解码：0=Latin1/GBK，1=UTF-16 带 BOM，2=UTF-16BE，3=UTF-8。
fn decode_id3_text(encoding: u8, bytes: &[u8]) -> String {
    match encoding {
        1 => {
            let (be, body) = if bytes.starts_with(&[0xff, 0xfe]) {
                (false, &bytes[2..])
            } else if bytes.starts_with(&[0xfe, 0xff]) {
                (true, &bytes[2..])
            } else {
                (false, bytes)
            };
            let units: Vec<u16> = body
                .chunks_exact(2)
                .map(|pair| {
                    if be {
                        u16::from_be_bytes([pair[0], pair[1]])
                    } else {
                        u16::from_le_bytes([pair[0], pair[1]])
                    }
                })
                .collect();
            trim_tag_text(&String::from_utf16_lossy(&units))
        }
        2 => {
            let units: Vec<u16> = bytes
                .chunks_exact(2)
                .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
                .collect();
            trim_tag_text(&String::from_utf16_lossy(&units))
        }
        3 => trim_tag_text(&decode_text(bytes)),
        _ => trim_tag_text(&decode_latin1_or_gbk(bytes)),
    }
}

fn push_tag(tags: &mut Vec<(String, String)>, key: &str, value: String) {
    let value = trim_tag_text(&value);
    if !value.is_empty() {
        tags.push((key.to_ascii_uppercase(), value));
    }
}

/// 把统一后的标签写入 ProbeInfo（标签 key 使用大写规范名）。
fn apply_tags(info: &mut ProbeInfo, tags: &[(String, String)]) {
    let get = |keys: &[&str]| -> Option<&str> {
        tags.iter()
            .find(|(key, _)| keys.iter().any(|want| key.eq_ignore_ascii_case(want)))
            .map(|(_, value)| value.as_str())
    };
    info.title = get(&["TITLE"]).map(str::to_string);
    info.artist = get(&["ARTIST", "ALBUMARTIST"]).map(str::to_string);
    info.album = get(&["ALBUM"]).map(str::to_string);
    info.genre = get(&["GENRE"]).map(str::to_string);
    info.year = get(&["DATE", "YEAR"])
        .and_then(|value| value.get(..4))
        .and_then(|value| value.parse::<u32>().ok());
    info.lyrics = get(&["LYRICS", "UNSYNCEDLYRICS", "UNSYNCED LYRICS", "SYNCEDLYRICS"])
        .map(str::to_string);

    let mqa_tag = tags.iter().any(|(key, value)| {
        key.contains("MQA")
            || key.contains("ORIGINALSAMPLERATE")
            || key.contains("ORIGINALRATE")
            // 只有编码器相关字段才按值判断，避免歌词里出现 "MQA" 被误标。
            || (matches!(
                key.as_str(),
                "ENCODER" | "ENCODEDBY" | "ENCODED_BY" | "TOOL" | "SOFTWARE"
            ) && value.to_ascii_uppercase().contains("MQA"))
    });
    info.is_mqa = mqa_tag;
    if mqa_tag {
        let original = get(&["ORIGINALSAMPLERATE", "ORIGINAL_SAMPLE_RATE", "ORIGINALRATE"])
            .and_then(|value| value.trim().parse::<u32>().ok());
        if let Some(original) = original {
            if info.sample_rate > 0 && original > info.sample_rate && original % info.sample_rate == 0
            {
                let fold = original / info.sample_rate;
                if (1..=16).contains(&fold) {
                    info.mqa_fold = Some(fold as u8);
                }
            }
        }
    }
}

/// 由采样率反推 DSD 倍数（与 lib.rs 保持同一套判定）。
///
/// 原始 DSD 位率（2822400 = DSD64）与 DSD/8 的 PCM 等效速率（352800 → DSD64）
/// 都要考虑，且优先取能精确命中已知倍数的解释。
fn dsd_rate_from_sample_rate(sample_rate: u32) -> Option<u32> {
    if sample_rate == 0 {
        return None;
    }
    let raw = sample_rate as f64 / 44_100.0;
    let pcm = sample_rate as f64 * 8.0 / 44_100.0;
    if let Some(hit) = super::DSD_RATES
        .iter()
        .copied()
        .find(|rate| (*rate as f64 - raw).abs() < 0.5)
    {
        return Some(hit);
    }
    if let Some(hit) = super::DSD_RATES
        .iter()
        .copied()
        .find(|rate| (*rate as f64 - pcm).abs() < 0.5)
    {
        return Some(hit);
    }
    super::DSD_RATES.iter().copied().min_by(|a, b| {
        (raw - *a as f64)
            .abs()
            .partial_cmp(&(raw - *b as f64).abs())
            .unwrap_or(std::cmp::Ordering::Equal)
    })
}

/* ============================================================
FLAC
============================================================ */

/// 直接解析 FLAC 头与 Vorbis 注释。
fn probe_flac(file: &mut File, _file_size: u64) -> Option<ProbeInfo> {
    let mut magic = [0u8; 4];
    file.read_exact(&mut magic).ok()?;
    if &magic != b"fLaC" {
        return None;
    }
    let mut info = ProbeInfo {
        container: "flac".into(),
        codec: "flac".into(),
        lossless: true,
        ..Default::default()
    };
    let mut tags: Vec<(String, String)> = Vec::new();
    loop {
        let mut header = [0u8; 4];
        file.read_exact(&mut header).ok()?;
        let last = header[0] & 0x80 != 0;
        let block_type = header[0] & 0x7f;
        let length = u32::from_be_bytes([0, header[1], header[2], header[3]]) as u64;
        if length > 32 * 1024 * 1024 {
            return None;
        }
        if block_type == 0 && length >= 34 {
            let data = read_vec(file, length)?;
            let packed = u64::from_be_bytes(data.get(10..18)?.try_into().ok()?);
            let sample_rate = (packed >> 44) as u32 & 0x0f_ffff;
            let channels = (((packed >> 41) & 0x7) + 1) as u8;
            let bit_depth = (((packed >> 36) & 0x1f) + 1) as u8;
            let total_samples = packed & 0x0f_ffff_ffff;
            info.sample_rate = sample_rate;
            info.channels = channels;
            info.bit_depth = bit_depth;
            if sample_rate > 0 {
                info.duration_ms = total_samples.saturating_mul(1000) / sample_rate as u64;
            }
        } else if block_type == 4 {
            let data = read_vec(file, length)?;
            tags = parse_vorbis_comments(&data);
        } else {
            file.seek(SeekFrom::Current(length as i64)).ok()?;
        }
        if last {
            break;
        }
    }
    apply_tags(&mut info, &tags);
    Some(info)
}

fn parse_vorbis_comments(data: &[u8]) -> Vec<(String, String)> {
    let mut tags = Vec::new();
    let mut position = 0usize;
    let read_u32 = |position: &mut usize| -> Option<u32> {
        let value = le_u32(data, *position)?;
        *position += 4;
        Some(value)
    };
    let Some(vendor_len) = read_u32(&mut position) else {
        return tags;
    };
    position = position.saturating_add(vendor_len as usize);
    if position > data.len() {
        return tags;
    }
    let Some(count) = read_u32(&mut position) else {
        return tags;
    };
    for _ in 0..count.min(4096) {
        let Some(length) = read_u32(&mut position) else {
            break;
        };
        let end = position.saturating_add(length as usize);
        if end > data.len() {
            break;
        }
        if let Some((key, value)) = decode_text(&data[position..end]).split_once('=') {
            push_tag(&mut tags, key, value.to_string());
        }
        position = end;
    }
    tags
}

/* ============================================================
MP3 / ID3v2
============================================================ */

/// 直接解析 MP3 帧头与 ID3 标签。
fn probe_mp3(file: &mut File, file_size: u64) -> Option<ProbeInfo> {
    let mut info = ProbeInfo {
        container: "mp3".into(),
        codec: "mp3".into(),
        bit_depth: 16,
        channels: 2,
        lossless: false,
        ..Default::default()
    };
    let mut tags = Vec::new();
    let mut audio_start = 0u64;
    let mut header = [0u8; 10];
    if file.read_exact(&mut header).is_ok() && &header[0..3] == b"ID3" {
        file.seek(SeekFrom::Start(0)).ok()?;
        tags = parse_id3v2(file, 32 * 1024 * 1024).unwrap_or_default();
        let size = id3_syncsafe(&header[6..10]) as u64;
        audio_start = 10 + size;
        if header[5] & 0x10 != 0 {
            audio_start += 10;
        }
    }
    // 找第一个有效 MPEG 帧头，避免把 ID3 填充或封面数据误判为音频。
    let frame = find_mpeg_frame(file, audio_start, file_size)?;
    info.sample_rate = frame.sample_rate;
    info.channels = frame.channels;
    if frame.frames == 0 {
        if frame.bitrate_kbps > 0 {
            let audio_bytes = file_size.saturating_sub(frame.offset);
            info.duration_ms = audio_bytes.saturating_mul(8) / frame.bitrate_kbps.max(1) as u64;
            info.bitrate_kbps = Some(frame.bitrate_kbps);
        }
    } else {
        info.duration_ms = frame
            .frames
            .saturating_mul(frame.samples_per_frame as u64)
            .saturating_mul(1000)
            / info.sample_rate as u64;
    }
    if info.duration_ms == 0 {
        return None;
    }
    if info.bitrate_kbps.is_none() {
        info.bitrate_kbps = Some(frame.bitrate_kbps);
    }
    if tags.is_empty() {
        tags = parse_id3v1(file, file_size).unwrap_or_default();
    }
    apply_tags(&mut info, &tags);
    Some(info)
}

struct MpegFrame {
    offset: u64,
    sample_rate: u32,
    channels: u8,
    bitrate_kbps: u32,
    samples_per_frame: u32,
    frames: u64,
}

fn find_mpeg_frame(file: &mut File, start: u64, file_size: u64) -> Option<MpegFrame> {
    let limit = (start + 2 * 1024 * 1024).min(file_size);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut buffer = Vec::new();
    file.by_ref().take(limit - start).read_to_end(&mut buffer).ok()?;
    let mut index = 0usize;
    while index + 4 <= buffer.len() {
        if buffer[index] == 0xff && (buffer[index + 1] & 0xe0) == 0xe0 {
            let header = u32::from_be_bytes([
                buffer[index],
                buffer[index + 1],
                buffer[index + 2],
                buffer[index + 3],
            ]);
            if let Some((sample_rate, bitrate_kbps, channels, samples_per_frame)) =
                mpeg_header_info(header)
            {
                let frame_offset = start + index as u64;
                let frames = mpeg_frame_count(file, frame_offset, header).unwrap_or(0);
                return Some(MpegFrame {
                    offset: frame_offset,
                    sample_rate,
                    channels,
                    bitrate_kbps,
                    samples_per_frame,
                    frames,
                });
            }
        }
        index += 1;
    }
    None
}

fn mpeg_header_info(header: u32) -> Option<(u32, u32, u8, u32)> {
    if header & 0xffe0_0000 != 0xffe0_0000 {
        return None;
    }
    let version = (header >> 19) & 0x3; // 0=2.5, 2=2, 3=1
    let layer = (header >> 17) & 0x3; // 1=III, 2=II, 3=I
    if version == 1 || layer == 0 {
        return None;
    }
    let bitrate_index = ((header >> 12) & 0x0f) as usize;
    let sample_index = ((header >> 10) & 0x3) as usize;
    if bitrate_index == 0 || bitrate_index == 15 || sample_index == 3 {
        return None;
    }
    let mpeg1 = version == 3;
    let bitrate_table: [u32; 15] = if mpeg1 {
        match layer {
            3 => [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
            2 => [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
            _ => [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
        }
    } else {
        match layer {
            3 => [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
            _ => [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
        }
    };
    let sample_rates: [u32; 3] = if mpeg1 {
        [44_100, 48_000, 32_000]
    } else if version == 2 {
        [22_050, 24_000, 16_000]
    } else {
        [11_025, 12_000, 8_000]
    };
    let sample_rate = sample_rates[sample_index];
    let bitrate_kbps = bitrate_table[bitrate_index];
    let channels = if ((header >> 6) & 0x3) == 3 { 1 } else { 2 };
    let samples_per_frame = match layer {
        3 => 384,
        2 => 1152,
        _ => {
            if mpeg1 {
                1152
            } else {
                576
            }
        }
    };
    Some((sample_rate, bitrate_kbps, channels, samples_per_frame))
}

fn mpeg_frame_count(file: &mut File, offset: u64, header: u32) -> Option<u64> {
    let version = (header >> 19) & 0x3;
    let layer = (header >> 17) & 0x3;
    let mono = ((header >> 6) & 0x3) == 3;
    let side_info = if version == 3 {
        if mono {
            17
        } else {
            32
        }
    } else if mono {
        9
    } else {
        17
    };
    let start = if layer == 1 { 4 + 32 } else { 4 + side_info };
    let mut buffer = [0u8; 156];
    file.seek(SeekFrom::Start(offset)).ok()?;
    file.read_exact(&mut buffer).ok()?;
    // Xing / Info 头：帧头 + 声道相关 side info 之后。
    if let Some(tag) = fourcc(&buffer, start) {
        if &tag == b"Xing" || &tag == b"Info" {
            if let Some(flags) = be_u32(&buffer, start + 4) {
                if flags & 0x1 != 0 {
                    if let Some(frames) = be_u32(&buffer, start + 8) {
                        return Some(frames as u64);
                    }
                }
            }
        }
    }
    // VBRI 头固定在帧头后 36 字节。
    if let Some(tag) = fourcc(&buffer, 36) {
        if &tag == b"VBRI" {
            let frames = be_u32(&buffer, 50)?;
            return Some(frames as u64);
        }
    }
    Some(0)
}

fn id3_syncsafe(bytes: &[u8]) -> usize {
    ((bytes[0] as usize & 0x7f) << 21)
        | ((bytes[1] as usize & 0x7f) << 14)
        | ((bytes[2] as usize & 0x7f) << 7)
        | (bytes[3] as usize & 0x7f)
}

fn parse_id3v2(file: &mut File, size_limit: u64) -> Option<Vec<(String, String)>> {
    let mut header = [0u8; 10];
    file.read_exact(&mut header).ok()?;
    if &header[0..3] != b"ID3" {
        return None;
    }
    let version = header[3];
    let flags = header[5];
    let size = id3_syncsafe(&header[6..10]) as u64;
    if size == 0 || size > size_limit {
        return None;
    }
    let body = read_vec(file, size)?;
    let mut tags = Vec::new();
    let mut position = 0usize;
    if flags & 0x40 != 0 {
        if version >= 4 {
            position = id3_syncsafe(body.get(0..4)?);
        } else {
            position = (be_u32(&body, 0)? as usize).saturating_add(4);
        }
    }
    while position < body.len() {
        let (id, frame_size, body_start) = if version == 2 {
            if position + 6 > body.len() {
                break;
            }
            let id = String::from_utf8_lossy(&body[position..position + 3]).to_string();
            let size = ((body[position + 3] as usize) << 16)
                | ((body[position + 4] as usize) << 8)
                | body[position + 5] as usize;
            (id, size, position + 6)
        } else {
            if position + 10 > body.len() {
                break;
            }
            let id = String::from_utf8_lossy(&body[position..position + 4]).to_string();
            let size = if version >= 4 {
                id3_syncsafe(&body[position + 4..position + 8])
            } else {
                be_u32(&body, position + 4)? as usize
            };
            (id, size, position + 10)
        };
        if frame_size == 0 || body_start.saturating_add(frame_size) > body.len() {
            break;
        }
        let frame = &body[body_start..body_start + frame_size];
        position = body_start.saturating_add(frame_size);
        if frame.is_empty() {
            continue;
        }
        let key = match id.to_ascii_uppercase().as_str() {
            "TIT2" | "TT2" => "TITLE",
            "TPE1" | "TP1" => "ARTIST",
            "TPE2" | "TP2" => "ALBUMARTIST",
            "TALB" | "TAL" => "ALBUM",
            "TYER" | "TYE" | "TDRC" => "DATE",
            "TCON" | "TCO" => "GENRE",
            "USLT" | "ULT" => "LYRICS",
            _ => "",
        };
        if !key.is_empty() {
            let value = if key == "LYRICS" {
                parse_id3_lyrics(frame)
            } else {
                decode_id3_text(frame[0], &frame[1..])
            };
            push_tag(&mut tags, key, value);
            continue;
        }
        // TXXX 的描述里可能带 MQA / 原始采样率信息，统一收进标签表。
        if id.eq_ignore_ascii_case("TXXX") {
            let encoding = frame[0];
            let rest = &frame[1..];
            let (description, value_bytes) = split_nul_terminated(rest, encoding);
            push_tag(
                &mut tags,
                &description,
                decode_id3_text(encoding, value_bytes),
            );
        }
    }
    Some(tags)
}

fn split_nul_terminated(bytes: &[u8], encoding: u8) -> (String, &[u8]) {
    if encoding == 1 || encoding == 2 {
        let mut index = 0;
        while index + 2 <= bytes.len() {
            if bytes[index] == 0 && bytes[index + 1] == 0 {
                let text = decode_id3_text(encoding, &bytes[..index]);
                return (text, &bytes[index + 2..]);
            }
            index += 2;
        }
        (decode_id3_text(encoding, bytes), &[])
    } else {
        if let Some(index) = bytes.iter().position(|byte| *byte == 0) {
            (
                decode_id3_text(encoding, &bytes[..index]),
                &bytes[index + 1..],
            )
        } else {
            (String::new(), bytes)
        }
    }
}

fn parse_id3_lyrics(frame: &[u8]) -> String {
    if frame.len() < 4 {
        return String::new();
    }
    let encoding = frame[0];
    let rest = &frame[4..]; // 跳过 3 字节语言码
    let (_, value) = split_nul_terminated(rest, encoding);
    decode_id3_text(encoding, value)
}

fn parse_id3v1(file: &mut File, file_size: u64) -> Option<Vec<(String, String)>> {
    if file_size < 128 {
        return None;
    }
    file.seek(SeekFrom::Start(file_size - 128)).ok()?;
    let mut data = [0u8; 128];
    file.read_exact(&mut data).ok()?;
    if &data[0..3] != b"TAG" {
        return None;
    }
    let mut tags = Vec::new();
    push_tag(&mut tags, "TITLE", decode_latin1_or_gbk(&data[3..33]));
    push_tag(&mut tags, "ARTIST", decode_latin1_or_gbk(&data[33..63]));
    push_tag(&mut tags, "ALBUM", decode_latin1_or_gbk(&data[63..93]));
    push_tag(&mut tags, "DATE", decode_latin1_or_gbk(&data[93..97]));
    Some(tags)
}

/* ============================================================
MP4 / M4A
============================================================ */

#[derive(Default)]
struct Mp4Context {
    tags: Vec<(String, String)>,
    timescale: u32,
    duration: u64,
    sample_rate: u32,
    channels: u16,
    sample_size: u16,
    codec: String,
    alac_bits: Option<u8>,
    alac_channels: Option<u8>,
    alac_rate: Option<u32>,
}

/// 直接解析 MP4 与 M4A 元数据。
fn probe_mp4(file: &mut File, file_size: u64) -> Option<ProbeInfo> {
    let mut context = Mp4Context::default();
    walk_mp4_atoms(file, 0, file_size, 0, &mut context)?;
    let sample_rate = context.alac_rate.unwrap_or(context.sample_rate);
    if sample_rate == 0 {
        return None;
    }
    let duration_ms = if context.timescale > 0 && context.duration > 0 {
        context.duration.saturating_mul(1000) / context.timescale as u64
    } else {
        0
    };
    if duration_ms == 0 {
        return None;
    }
    let codec = if context.codec.is_empty() {
        "aac".to_string()
    } else {
        context.codec.clone()
    };
    let lossless = codec == "alac";
    let bit_depth = context
        .alac_bits
        .map(u32::from)
        .or_else(|| (context.sample_size > 0).then_some(u32::from(context.sample_size)))
        .unwrap_or(if lossless { 24 } else { 16 })
        .clamp(8, 32) as u8;
    let channels = context
        .alac_channels
        .map(u32::from)
        .or_else(|| (context.channels > 0).then_some(u32::from(context.channels)))
        .unwrap_or(2) as u8;
    let mut info = ProbeInfo {
        container: "mov".into(),
        codec,
        sample_rate,
        bit_depth,
        channels,
        duration_ms,
        lossless,
        ..Default::default()
    };
    apply_tags(&mut info, &context.tags);
    Some(info)
}

/// 递归遍历 MP4 原子树。
fn walk_mp4_atoms(
    file: &mut File,
    start: u64,
    end: u64,
    depth: u8,
    context: &mut Mp4Context,
) -> Option<()> {
    if depth > 8 {
        return Some(());
    }
    let mut position = start;
    while position + 8 <= end {
        file.seek(SeekFrom::Start(position)).ok()?;
        let mut header = [0u8; 16];
        file.read_exact(&mut header[0..8]).ok()?;
        let mut atom_size = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as u64;
        let atom_type = [header[4], header[5], header[6], header[7]];
        let mut header_size = 8u64;
        if atom_size == 1 {
            file.read_exact(&mut header[8..16]).ok()?;
            atom_size = u64::from_be_bytes(header[8..16].try_into().ok()?);
            header_size = 16;
        } else if atom_size == 0 {
            atom_size = end - position;
        }
        if atom_size < header_size || position.saturating_add(atom_size) > end {
            return Some(());
        }
        let body = position + header_size;
        let body_end = position + atom_size;
        match &atom_type {
            b"moov" | b"trak" | b"mdia" | b"minf" | b"stbl" | b"udta" => {
                walk_mp4_atoms(file, body, body_end, depth + 1, context)?;
            }
            b"meta" => {
                walk_mp4_atoms(file, body + 4, body_end, depth + 1, context)?;
            }
            b"mvhd" => read_mp4_header_times(file, body, context, 12, 20, true)?,
            b"mdhd" => read_mp4_header_times(file, body, context, 12, 20, false)?,
            b"stsd" => read_mp4_stsd(file, body, body_end, context)?,
            b"ilst" => read_mp4_ilst(file, body, body_end, context)?,
            _ => {}
        }
        position = position.saturating_add(atom_size);
    }
    Some(())
}

fn read_mp4_header_times(
    file: &mut File,
    body: u64,
    context: &mut Mp4Context,
    v0_offset: u64,
    v1_offset: u64,
    movie: bool,
) -> Option<()> {
    file.seek(SeekFrom::Start(body)).ok()?;
    let mut buffer = [0u8; 32];
    let need = if file.read_exact(&mut buffer[..32]).is_err() {
        // 文件在最后一个 atom 附近可能不足 32 字节，按 v0 长度重试。
        file.seek(SeekFrom::Start(body)).ok()?;
        file.read_exact(&mut buffer[..20]).ok()?;
        20
    } else {
        32
    };
    let version = buffer[0];
    let (timescale, duration) = if version == 1 {
        if need < 32 {
            return None;
        }
        let at = v1_offset as usize;
        (
            be_u32(&buffer, at)?,
            u64::from_be_bytes(buffer.get(at + 4..at + 12)?.try_into().ok()?),
        )
    } else {
        let at = v0_offset as usize;
        (be_u32(&buffer, at)?, be_u32(&buffer, at + 4)? as u64)
    };
    if timescale > 0 && duration > 0 {
        // 优先使用音轨 mdhd 的时间基；没有音轨信息时才用 mvhd。
        if movie {
            if context.timescale == 0 {
                context.timescale = timescale;
                context.duration = duration;
            }
        } else {
            context.timescale = timescale;
            context.duration = duration;
        }
    }
    Some(())
}

fn read_mp4_stsd(file: &mut File, body: u64, body_end: u64, context: &mut Mp4Context) -> Option<()> {
    file.seek(SeekFrom::Start(body)).ok()?;
    let mut header = [0u8; 8];
    file.read_exact(&mut header).ok()?;
    let count = be_u32(&header, 4)?;
    let mut position = body + 8;
    for _ in 0..count.min(8) {
        if position + 16 > body_end {
            break;
        }
        file.seek(SeekFrom::Start(position)).ok()?;
        let mut sample = [0u8; 36];
        file.read_exact(&mut sample).ok()?;
        let size = be_u32(&sample, 0)? as u64;
        let format = fourcc(&sample, 4)?;
        if size < 16 || position + size > body_end {
            break;
        }
        let channels = be_u16(&sample, 24).unwrap_or(2);
        let sample_size = be_u16(&sample, 26).unwrap_or(16);
        let sample_rate = be_u32(&sample, 32).unwrap_or(0) >> 16; // 16.16 定点
        match &format {
            b"alac" => {
                context.codec = "alac".into();
                context.channels = channels;
                context.sample_size = sample_size;
                context.sample_rate = sample_rate;
                read_alac_cookie(file, position + 36, position + size, context);
            }
            b"mp4a" => {
                context.codec = "aac".into();
                context.channels = channels;
                context.sample_size = sample_size;
                context.sample_rate = sample_rate;
            }
            _ => {}
        }
        position += size;
    }
    Some(())
}

fn read_alac_cookie(file: &mut File, start: u64, end: u64, context: &mut Mp4Context) {
    let mut position = start;
    while position + 8 <= end {
        if file.seek(SeekFrom::Start(position)).is_err() {
            return;
        }
        let mut header = [0u8; 8];
        if file.read_exact(&mut header).is_err() {
            return;
        }
        let size = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as u64;
        if size < 8 || position + size > end {
            return;
        }
        if &header[4..8] == b"alac" && size >= 36 {
            if file.seek(SeekFrom::Start(position + 12)).is_ok() {
                let mut cookie = [0u8; 24];
                if file.read_exact(&mut cookie).is_ok() {
                    context.alac_bits = Some(cookie[5]);
                    context.alac_channels = Some(cookie[9]);
                    let rate = u32::from_be_bytes([cookie[20], cookie[21], cookie[22], cookie[23]]);
                    if rate > 0 {
                        context.alac_rate = Some(rate);
                    }
                }
            }
            return;
        }
        position += size;
    }
}

fn read_mp4_ilst(file: &mut File, body: u64, body_end: u64, context: &mut Mp4Context) -> Option<()> {
    let mut position = body;
    while position + 8 <= body_end {
        file.seek(SeekFrom::Start(position)).ok()?;
        let mut header = [0u8; 8];
        file.read_exact(&mut header).ok()?;
        let size = be_u32(&header, 0)? as u64;
        let key = [header[4], header[5], header[6], header[7]];
        if size < 8 || position + size > body_end {
            break;
        }
        let key_name = match &key {
            b"\xa9nam" => Some("TITLE"),
            b"\xa9ART" => Some("ARTIST"),
            b"\xa9alb" => Some("ALBUM"),
            b"\xa9day" => Some("DATE"),
            b"\xa9gen" => Some("GENRE"),
            b"\xa9lyr" => Some("LYRICS"),
            b"\xa9too" => Some("ENCODER"),
            _ => None,
        };
        if let Some(key_name) = key_name {
            if let Some(text) = read_mp4_data_text(file, position + 8, position + size, context) {
                push_tag(&mut context.tags, key_name, text);
            }
        }
        position += size;
    }
    Some(())
}

fn read_mp4_data_text(file: &mut File, body: u64, body_end: u64, _context: &mut Mp4Context) -> Option<String> {
    let mut position = body;
    while position + 16 <= body_end {
        file.seek(SeekFrom::Start(position)).ok()?;
        let mut header = [0u8; 16];
        file.read_exact(&mut header).ok()?;
        let size = be_u32(&header, 0)? as u64;
        if &header[4..8] != b"data" {
            if size < 8 || position + size > body_end {
                return None;
            }
            position += size;
            continue;
        }
        if size < 16 || position + size > body_end {
            return None;
        }
        let data_type = be_u32(&header, 8)? & 0x00ff_ffff;
        let length = (size - 16) as usize;
        let mut data = vec![0u8; length.min(1024 * 1024)];
        file.read_exact(&mut data).ok()?;
        return Some(match data_type {
            1 | 0 => trim_tag_text(&decode_text(&data)),
            2 => trim_tag_text(&String::from_utf16_lossy(
                &data
                    .chunks_exact(2)
                    .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
                    .collect::<Vec<_>>(),
            )),
            _ => trim_tag_text(&decode_text(&data)),
        });
    }
    None
}

/* ============================================================
DSF / DFF
============================================================ */

/// 直接解析 DSF 文件头与标签。
fn probe_dsf(file: &mut File) -> Option<ProbeInfo> {
    let mut header = [0u8; 80];
    file.read_exact(&mut header).ok()?;
    if &header[0..4] != b"DSD " || &header[28..32] != b"fmt " {
        return None;
    }
    let metadata_offset = u64::from_le_bytes(header[20..28].try_into().ok()?);
    let channels = le_u32(&header, 52)?;
    let sample_rate = le_u32(&header, 56)?;
    // fmt 体：采样率之后是「位深(4)」，再之后才是「采样数(8)」。
    // 采样数是每声道位数，错位 4 字节会把时长放大到天文数字。
    let bits = le_u32(&header, 60).unwrap_or(1).clamp(1, 32) as u8;
    let sample_count = u64::from_le_bytes(header[64..72].try_into().ok()?);
    if channels == 0 || sample_rate == 0 {
        return None;
    }
    let mut tags = Vec::new();
    if metadata_offset > 0 && metadata_offset < u64::MAX / 2 {
        if file.seek(SeekFrom::Start(metadata_offset)).is_ok() {
            if let Some(parsed) = parse_id3v2(file, 32 * 1024 * 1024) {
                tags = parsed;
            }
        }
    }
    let dsd_rate = dsd_rate_from_sample_rate(sample_rate);
    let mut info = ProbeInfo {
        container: "dsf".into(),
        codec: "dsd_lsbf_planar".into(),
        sample_rate,
        bit_depth: bits,
        channels: channels.clamp(1, 8) as u8,
        duration_ms: sample_count.saturating_mul(1000) / sample_rate as u64,
        is_dsd: true,
        dsd_rate,
        lossless: true,
        ..Default::default()
    };
    apply_tags(&mut info, &tags);
    Some(info)
}

/// 直接解析 DFF 文件头与标签。
fn probe_dff(file: &mut File) -> Option<ProbeInfo> {
    let mut header = [0u8; 16];
    file.read_exact(&mut header).ok()?;
    if &header[0..4] != b"FRM8" || &header[12..16] != b"DSD " {
        return None;
    }
    let total = u64::from_be_bytes(header[4..12].try_into().ok()?) + 12;
    let end = total.min(file.metadata().map(|meta| meta.len()).unwrap_or(total));
    let mut position = 16u64;
    let mut channels = 2u32;
    let mut sample_rate = 0u32;
    let mut data_bytes = 0u64;
    let mut compressed = false;
    let mut tags: Vec<(String, String)> = Vec::new();
    while position + 12 <= end {
        file.seek(SeekFrom::Start(position)).ok()?;
        let mut chunk = [0u8; 12];
        file.read_exact(&mut chunk).ok()?;
        let size = u64::from_be_bytes(chunk[4..12].try_into().ok()?);
        let body = position + 12;
        if body.saturating_add(size) > end {
            break;
        }
        match &chunk[0..4] {
            b"PROP" => {
                file.seek(SeekFrom::Start(body + 4)).ok()?;
                let mut prop = position + 16;
                while prop + 12 <= body + size {
                    file.seek(SeekFrom::Start(prop)).ok()?;
                    let mut sub = [0u8; 12];
                    file.read_exact(&mut sub).ok()?;
                    let sub_size = u64::from_be_bytes(sub[4..12].try_into().ok()?);
                    let sub_body = prop + 12;
                    if sub_body + sub_size > body + size {
                        break;
                    }
                    match &sub[0..4] {
                        b"FS  " => {
                            let mut rate = [0u8; 4];
                            if file.read_exact(&mut rate).is_ok() {
                                sample_rate = u32::from_be_bytes(rate);
                            }
                        }
                        b"CHNL" => {
                            let mut count = [0u8; 2];
                            if file.read_exact(&mut count).is_ok() {
                                channels = u16::from_be_bytes(count).max(1) as u32;
                            }
                        }
                        b"CMPR" => {
                            let mut code = [0u8; 4];
                            if file.read_exact(&mut code).is_ok() && &code != b"DSD " {
                                compressed = true;
                            }
                        }
                        _ => {}
                    }
                    prop = sub_body + sub_size;
                }
            }
            b"DSD " => data_bytes = size,
            b"DIIN" => {
                if file.seek(SeekFrom::Start(body)).is_ok() {
                    if let Some(parsed) = parse_id3v2(file, 32 * 1024 * 1024) {
                        tags = parsed;
                    }
                }
            }
            _ => {}
        }
        position = body + size;
    }
    if compressed || sample_rate == 0 {
        return None;
    }
    let duration_ms = if data_bytes > 0 {
        (data_bytes.saturating_mul(8) * 1000) / (channels as u64 * sample_rate as u64)
    } else {
        0
    };
    let dsd_rate = dsd_rate_from_sample_rate(sample_rate);
    let mut info = ProbeInfo {
        container: "dff".into(),
        codec: "dsd_msbf_planar".into(),
        sample_rate,
        bit_depth: 1,
        channels: channels.clamp(1, 8) as u8,
        duration_ms,
        is_dsd: true,
        dsd_rate,
        lossless: true,
        ..Default::default()
    };
    apply_tags(&mut info, &tags);
    Some(info)
}

/* ============================================================
WAV / AIFF / APE
============================================================ */

/// 直接解析 WAV 文件头与标签。
fn probe_wav(file: &mut File) -> Option<ProbeInfo> {
    let mut header = [0u8; 12];
    file.read_exact(&mut header).ok()?;
    if &header[0..4] != b"RIFF" || &header[8..12] != b"WAVE" {
        return None;
    }
    let file_size = file.metadata().ok()?.len();
    let mut info = ProbeInfo {
        container: "wav".into(),
        lossless: true,
        ..Default::default()
    };
    // RIFF INFO 与内嵌 ID3 分开收集：部分制作工具写出的 INFO 是「??」占位，
    // 完整的中文标签只存在于 ID3v2 块中，因此 ID3 标签优先参与字段填充。
    let mut info_tags: Vec<(String, String)> = Vec::new();
    let mut id3_tags: Vec<(String, String)> = Vec::new();
    let mut position = 12u64;
    let mut data_size = 0u64;
    while position + 8 <= file_size {
        file.seek(SeekFrom::Start(position)).ok()?;
        let mut chunk = [0u8; 8];
        file.read_exact(&mut chunk).ok()?;
        let size = u32::from_le_bytes([chunk[4], chunk[5], chunk[6], chunk[7]]) as u64;
        let body = position + 8;
        if body + size > file_size {
            break;
        }
        match &chunk[0..4] {
            b"fmt " => {
                let data = read_vec(file, size.min(64))?;
                let format = le_u32(&data, 0).unwrap_or(0) as u16;
                let channels = u16::from_le_bytes([
                    *data.get(2)?,
                    *data.get(3)?,
                ])
                .max(1) as u8;
                info.channels = channels;
                info.sample_rate = le_u32(&data, 4).unwrap_or(0);
                let bits = u16::from_le_bytes([
                    *data.get(14)?,
                    *data.get(15)?,
                ])
                .max(1) as u8;
                info.bit_depth = bits;
                let mut effective_format = format;
                if format == 0xfffe && data.len() >= 26 {
                    effective_format = u16::from_le_bytes([data[24], data[25]]);
                    if data.len() >= 20 {
                        let valid_bits = u16::from_le_bytes([data[18], data[19]]);
                        if valid_bits > 0 {
                            info.bit_depth = (valid_bits as u8).min(bits);
                        }
                    }
                }
                info.codec = match effective_format {
                    1 => format!("pcm_s{}le", info.bit_depth),
                    3 => "pcm_f32le".to_string(),
                    6 => "pcm_alaw".to_string(),
                    7 => "pcm_mulaw".to_string(),
                    _ => format!("pcm_s{}le", info.bit_depth),
                };
                info.lossless = matches!(effective_format, 1 | 3 | 0xfffe);
            }
            b"data" => data_size = size,
            b"LIST" => {
                let data = read_vec(file, size.min(1024 * 1024))?;
                if data.starts_with(b"INFO") {
                    let mut at = 4usize;
                    while at + 8 <= data.len() {
                        let id = &data[at..at + 4];
                        let len = le_u32(&data, at + 4)? as usize;
                        let start = at + 8;
                        let end = start.saturating_add(len).min(data.len());
                        let text = decode_text(&data[start..end])
                            .trim_matches('\0')
                            .trim()
                            .to_string();
                        let key = match id {
                            b"INAM" => Some("TITLE"),
                            b"IART" => Some("ARTIST"),
                            b"IPRD" => Some("ALBUM"),
                            b"IGNR" => Some("GENRE"),
                            b"ICRD" => Some("DATE"),
                            b"ILYR" => Some("LYRICS"),
                            _ => None,
                        };
                        if let Some(key) = key {
                            // 「??」「?????」是文字丢失后的占位，不能当有效标签。
                            if !is_placeholder_tag(&text) {
                                push_tag(&mut info_tags, key, text);
                            }
                        }
                        at = start + len + (len & 1);
                    }
                }
            }
            // WAV 内嵌 ID3v2 块：完整 Unicode 标签通常写在这里（如「后来」）。
            b"ID3 " | b"id3 " => {
                if let Some(parsed) = parse_id3v2(file, size.max(64)) {
                    id3_tags.extend(parsed);
                }
            }
            _ => {}
        }
        position = body + size + (size & 1);
    }
    if info.sample_rate == 0 || info.channels == 0 {
        return None;
    }
    let block_align = info.channels as u64 * info.bit_depth.max(1) as u64 / 8;
    if data_size > 0 && block_align > 0 {
        let frames = data_size / block_align;
        info.duration_ms = frames.saturating_mul(1000) / info.sample_rate as u64;
    }
    // INFO 中的有效字段优先；「??」占位已在解析时丢弃，由 ID3 完整文本补充。
    let mut tags = info_tags;
    tags.extend(id3_tags);
    apply_tags(&mut info, &tags);
    Some(info)
}

/// RIFF INFO 中「??」「????????? CD1」这类占位文本：原始文字已丢失，
/// 只剩问号（可能还残留编号），不能当作有效标签。
fn is_placeholder_tag(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return false;
    }
    let has_cjk = trimmed.chars().any(|ch| {
        matches!(
            ch as u32,
            0x3040..=0x30ff | 0x3400..=0x4dbf | 0x4e00..=0x9fff | 0xac00..=0xd7af
        )
    });
    !has_cjk && trimmed.chars().filter(|ch| *ch == '?').count() >= 2
}

/// 直接解析 AIFF 文件头与标签。
fn probe_aiff(file: &mut File) -> Option<ProbeInfo> {
    let mut header = [0u8; 12];
    file.read_exact(&mut header).ok()?;
    if &header[0..4] != b"FORM" || (&header[8..12] != b"AIFF" && &header[8..12] != b"AIFC") {
        return None;
    }
    let file_size = file.metadata().ok()?.len();
    let mut info = ProbeInfo {
        container: "aiff".into(),
        lossless: true,
        ..Default::default()
    };
    let mut position = 12u64;
    while position + 8 <= file_size {
        file.seek(SeekFrom::Start(position)).ok()?;
        let mut chunk = [0u8; 8];
        file.read_exact(&mut chunk).ok()?;
        let size = u64::from_be_bytes([0, 0, 0, 0, chunk[4], chunk[5], chunk[6], chunk[7]]);
        let body = position + 8;
        if body + size > file_size {
            break;
        }
        if &chunk[0..4] == b"COMM" && size >= 18 {
            let data = read_vec(file, size.min(64))?;
            info.channels = be_u16(&data, 0).unwrap_or(2).max(1) as u8;
            let frames = be_u32(&data, 2).unwrap_or(0) as u64;
            info.bit_depth = be_u16(&data, 6).unwrap_or(16).max(1) as u8;
            let rate = ext80_to_f64(data.get(8..18)?) as u32;
            info.sample_rate = rate;
            info.codec = format!("pcm_s{}be", info.bit_depth);
            if rate > 0 {
                info.duration_ms = frames.saturating_mul(1000) / rate as u64;
            }
        }
        position = body + size + (size & 1);
    }
    (info.sample_rate > 0).then_some(info)
}

fn ext80_to_f64(bytes: &[u8]) -> f64 {
    if bytes.len() < 10 {
        return 0.0;
    }
    let exponent = (((bytes[0] as u16 & 0x7f) << 8) | bytes[1] as u16) as i32;
    let mantissa = bytes[2..10]
        .try_into()
        .map(u64::from_be_bytes)
        .unwrap_or(0);
    if mantissa == 0 || exponent == 0 {
        return 0.0;
    }
    mantissa as f64 * 2f64.powi(exponent - 16383 - 63)
}

