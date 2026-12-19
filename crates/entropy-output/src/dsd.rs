//! DSF 解析与 DSD 位流封装。
//!
//! - 只读解析 DSF（DSD Stream File）头：`fmt ` 与 `data` 块，不修改源文件；
//! - DoP 1.1：每个 24-bit PCM 帧高 8 位为标记（0x05 / 0xFA 逐帧交替），
//!   低 16 位放 16 个 DSD 位，最早的一位在 bit 15；
//! - DSF 数据默认 LSB-first，放入 DoP 前按字节翻转位序；
//! - Native：把 DSF 的通道块转置为「每帧 N 字节/声道」的原始位流
//!   （UAC2 RAW_DATA 常用 32-bit 槽，即每帧 32 个 DSD 位）。

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use entropy_core::{DsdTransport, ErrorCode};

use crate::AudioError;

pub const DOP_MARKER_A: u8 = 0x05;
pub const DOP_MARKER_B: u8 = 0xFA;
/// DSD 静音图案（0x69 / 0x96 为业界常用值）；仅用于暂停 / 缓冲填充。
pub const DSD_SILENCE_BYTE: u8 = 0x69;

const DSF_MAGIC: &[u8; 4] = b"DSD ";
const FMT_MAGIC: &[u8; 4] = b"fmt ";
const DATA_MAGIC: &[u8; 4] = b"data";

#[derive(Debug, Clone, Copy)]
pub struct DsfInfo {
    /// DSD 位率（bit/s / 声道），如 2_822_400。
    pub sample_rate: u32,
    pub channels: u16,
    /// 1 = LSB first，8 = MSB first。
    pub bits_per_sample: u32,
    /// 每声道总位数。
    pub sample_count: u64,
    /// 每个数据块中每声道的字节数（DSF 规范为 4096）。
    pub block_size: u32,
    pub data_offset: u64,
    pub data_len: u64,
}

impl DsfInfo {
    /// 按帧数计算 DSD 时长（毫秒）。
    pub fn duration_ms(&self) -> u64 {
        if self.sample_rate == 0 {
            return 0;
        }
        self.sample_count.saturating_mul(1000) / u64::from(self.sample_rate)
    }

    /// 每声道有效字节数（不足一字节按一字节计）。
    pub fn bytes_per_channel(&self) -> u64 {
        self.sample_count.saturating_add(7) / 8
    }

    /// 数据是否为 MSB 优先。
    pub fn msb_first(&self) -> bool {
        self.bits_per_sample == 8
    }

    /// DoP 载波采样率 = DSD 位率 / 16（DSD64 → 176.4 kHz）。
    pub fn dop_carrier_rate(&self) -> u32 {
        self.sample_rate / 16
    }

    /// Native 位置时钟：每个「帧」= 每声道 1 字节 = 8 个 DSD 位。
    pub fn native_frame_rate(&self) -> u32 {
        self.sample_rate / 8
    }
}

fn dsd_error(context: &str, message: impl std::fmt::Display) -> AudioError {
    AudioError::new(
        ErrorCode::DecodeFailed,
        format!("DSF {context}：{message}"),
    )
}

fn read_u32(file: &mut File) -> Result<u32, AudioError> {
    let mut bytes = [0u8; 4];
    file.read_exact(&mut bytes)
        .map_err(|error| dsd_error("读取失败", error))?;
    Ok(u32::from_le_bytes(bytes))
}

fn read_u64(file: &mut File) -> Result<u64, AudioError> {
    let mut bytes = [0u8; 8];
    file.read_exact(&mut bytes)
        .map_err(|error| dsd_error("读取失败", error))?;
    Ok(u64::from_le_bytes(bytes))
}

/// 读取 DSF 头（只读）。
pub fn read_dsf_info(path: &Path) -> Result<DsfInfo, AudioError> {
    let mut file = File::open(path).map_err(|error| {
        AudioError::new(
            ErrorCode::PathUnreadable,
            format!("无法读取 DSF 文件：{error}"),
        )
    })?;
    let total_len = file
        .metadata()
        .map(|meta| meta.len())
        .map_err(|error| dsd_error("无法读取文件大小", error))?;
    let mut magic = [0u8; 4];
    file.read_exact(&mut magic)
        .map_err(|_| dsd_error("文件过短", "缺少 DSD 头"))?;
    if &magic != DSF_MAGIC {
        return Err(AudioError::new(
            ErrorCode::FormatUnsupported,
            "不是 DSF 文件（仅支持 DSF；DFF 请走 PCM 回退）",
        ));
    }
    let header_size = read_u64(&mut file)?;
    let _file_size = read_u64(&mut file)?;
    let _metadata_offset = read_u64(&mut file)?;
    if header_size < 28 {
        return Err(dsd_error("头部损坏", "DSD chunk 长度异常"));
    }
    file.seek(SeekFrom::Start(header_size))
        .map_err(|error| dsd_error("定位失败", error))?;

    let mut info: Option<DsfInfo> = None;
    let mut data_offset = 0u64;
    let mut data_len = 0u64;
    let mut cursor = header_size;
    while cursor + 12 <= total_len {
        let mut id = [0u8; 4];
        if file.read_exact(&mut id).is_err() {
            break;
        }
        let size = read_u64(&mut file)?;
        if size < 12 {
            break;
        }
        let body_len = size - 12;
        if &id == FMT_MAGIC {
            let _version = read_u32(&mut file)?;
            let format_id = read_u32(&mut file)?;
            let _channel_type = read_u32(&mut file)?;
            let channels = read_u32(&mut file)?;
            let sample_rate = read_u32(&mut file)?;
            let bits_per_sample = read_u32(&mut file)?;
            let sample_count = read_u64(&mut file)?;
            let block_size = read_u32(&mut file)?;
            let _reserved = read_u32(&mut file)?;
            if format_id != 0 {
                return Err(AudioError::new(
                    ErrorCode::FormatUnsupported,
                    format!("DSF 压缩格式不受支持（format id {format_id}）"),
                ));
            }
            if channels == 0 || channels > 8 {
                return Err(dsd_error("声道数异常", channels));
            }
            if sample_rate == 0 || block_size == 0 || sample_count == 0 {
                return Err(dsd_error("参数字段无效", "采样率 / 块大小 / 位数为 0"));
            }
            if bits_per_sample != 1 && bits_per_sample != 8 {
                return Err(dsd_error(
                    "位序未知",
                    format!("bits per sample = {bits_per_sample}"),
                ));
            }
            info = Some(DsfInfo {
                sample_rate,
                channels: channels as u16,
                bits_per_sample,
                sample_count,
                block_size,
                data_offset: 0,
                data_len: 0,
            });
            let consumed = 40u64.min(body_len);
            if body_len > consumed {
                file.seek(SeekFrom::Current((body_len - consumed) as i64))
                    .map_err(|error| dsd_error("跳过扩展字段失败", error))?;
            }
        } else if &id == DATA_MAGIC {
            data_offset = cursor + 12;
            data_len = body_len.min(total_len.saturating_sub(data_offset));
            break;
        } else {
            file.seek(SeekFrom::Current(body_len as i64))
                .map_err(|error| dsd_error("跳过头块失败", error))?;
        }
        cursor += size;
    }

    let mut info = info.ok_or_else(|| dsd_error("缺少 fmt 块", "无法解析格式"))?;
    if data_offset == 0 || data_len == 0 {
        return Err(dsd_error("缺少 data 块", "没有 DSD 音频数据"));
    }
    info.data_offset = data_offset;
    info.data_len = data_len;
    Ok(info)
}

fn read_exact_or_eof(file: &mut File, buf: &mut [u8]) -> Result<usize, AudioError> {
    let mut filled = 0usize;
    while filled < buf.len() {
        match file.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(size) => filled += size,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(dsd_error("读取 DSD 数据失败", error)),
        }
    }
    Ok(filled)
}

/// 顺序读取 DSF 数据块组（每声道 block_size 字节，声道间按块交错）。
pub struct DsfSource {
    file: File,
    info: DsfInfo,
    block_index: u64,
    /// 首块内起始字节偏移（seek 后生效）。
    block_offset: usize,
    /// 跳转对齐粒度：DoP = 2 字节（16-bit 负载），Native 32-bit 槽 = 4 字节。
    align: usize,
    total_blocks: u64,
    group: Vec<u8>,
}

impl DsfSource {
    /// 打开 DSF 文件并定位到起始位置（DoP 的 16-bit 对齐）。
    pub fn open(path: &Path, start_ms: u64) -> Result<Self, AudioError> {
        Self::open_aligned(path, start_ms, 2)
    }

    /// 按指定字节粒度对齐打开：Native 32-bit 容器需要 4 字节对齐，否则槽内位序会错位。
    pub fn open_aligned(path: &Path, start_ms: u64, align: usize) -> Result<Self, AudioError> {
        let info = read_dsf_info(path)?;
        let block_size = u64::from(info.block_size).max(1);
        let mut source = Self {
            file: File::open(path).map_err(|error| {
                AudioError::new(
                    ErrorCode::PathUnreadable,
                    format!("无法打开 DSF 文件：{error}"),
                )
            })?,
            info,
            block_index: 0,
            block_offset: 0,
            align: align.clamp(1, 8),
            total_blocks: info.bytes_per_channel().div_ceil(block_size),
            group: Vec::new(),
        };
        source.seek_ms(start_ms)?;
        Ok(source)
    }

    /// 按时间跳转；偏移按打开时的粒度向下对齐（DoP 2 字节 / Native 4 字节）。
    pub fn seek_ms(&mut self, position_ms: u64) -> Result<(), AudioError> {
        let bytes_per_channel = (u128::from(position_ms) * u128::from(self.info.sample_rate)
            / 8000)
            .min(u128::from(self.info.bytes_per_channel())) as u64;
        let block_size = u64::from(self.info.block_size);
        self.block_index = (bytes_per_channel / block_size).min(self.total_blocks);
        let mut offset = (bytes_per_channel % block_size) as usize;
        offset -= offset % self.align;
        self.block_offset = offset;
        let position = self.info.data_offset
            + self.block_index * block_size * u64::from(self.info.channels);
        self.file
            .seek(SeekFrom::Start(position))
            .map_err(|error| dsd_error("定位失败", error))?;
        Ok(())
    }

    /// 读取下一块组并打包；返回 false 表示 EOF。
    /// `store_bytes` 为每声道的容器字节数：DoP 为 3（s24le）或 4（左对齐 s32le），
    /// Native 为 UAC2 RAW_DATA 的槽字节数（通常 4 = 32 个 DSD 位）。
    pub fn next_packed(
        &mut self,
        transport: DsdTransport,
        store_bytes: usize,
        marker_phase: &mut bool,
        out: &mut Vec<u8>,
    ) -> Result<bool, AudioError> {
        if self.block_index >= self.total_blocks {
            return Ok(false);
        }
        let channels = usize::from(self.info.channels);
        let block_size = self.info.block_size as usize;
        let remaining =
            self.info.bytes_per_channel() - self.block_index * u64::from(self.info.block_size);
        let valid = remaining.min(u64::from(self.info.block_size)) as usize;
        if valid == 0 {
            return Ok(false);
        }
        let offset = self.block_offset;
        if offset >= valid {
            return Ok(false);
        }
        // 完整块按 block_size 存储；最后一个不满块在未填充文件里是「每声道 valid 字节」连续存放。
        let stride = if valid == block_size { block_size } else { valid };
        let want = channels * stride;
        self.group.resize(want, 0);
        let filled = read_exact_or_eof(&mut self.file, &mut self.group)?;
        if filled < channels {
            return Ok(false);
        }
        // 截断文件时保守裁剪，避免越界读取。
        let valid = valid.min(filled / channels);
        match transport {
            DsdTransport::Dop => pack_dop(
                &self.group,
                channels,
                stride,
                valid,
                offset,
                self.info.msb_first(),
                store_bytes.max(3),
                marker_phase,
                out,
            ),
            DsdTransport::Native => pack_native(
                &self.group,
                channels,
                stride,
                valid,
                offset,
                store_bytes.max(1),
                native_msb_first(self.info.msb_first()),
                out,
            ),
        }
        self.block_index += 1;
        self.block_offset = 0;
        Ok(true)
    }
}

/// 把一组 DSF 数据打包为 DoP 24-bit 帧（小端字节序）。
fn pack_dop(
    group: &[u8],
    channels: usize,
    block_size: usize,
    valid: usize,
    offset: usize,
    msb_first: bool,
    store_bytes: usize,
    marker_phase: &mut bool,
    out: &mut Vec<u8>,
) {
    let mut index = offset;
    while index < valid {
        let marker = if *marker_phase {
            DOP_MARKER_B
        } else {
            DOP_MARKER_A
        };
        for channel in 0..channels {
            let base = channel * block_size;
            let first = group
                .get(base + index)
                .copied()
                .unwrap_or(DSD_SILENCE_BYTE);
            let second = if index + 1 < valid {
                group
                    .get(base + index + 1)
                    .copied()
                    .unwrap_or(DSD_SILENCE_BYTE)
            } else {
                DSD_SILENCE_BYTE
            };
            // DoP：最早的一位在 16-bit 负载的 bit 15；DSF 为 LSB-first 时先翻转位序。
            let (high, low) = if msb_first {
                (first, second)
            } else {
                (first.reverse_bits(), second.reverse_bits())
            };
            if store_bytes >= 4 {
                // s32le 容器：24-bit 样本左对齐，低 8 位补零。
                out.push(0);
            }
            out.push(low);
            out.push(high);
            out.push(marker);
        }
        *marker_phase = !*marker_phase;
        index += 2;
    }
}

/// 把一组 DSF 数据转置为 Native 原始位流（每帧 `slot_bytes` 字节/声道）。
///
/// UAC2 RAW_DATA 的 32-bit 槽一次承载 32 个 DSD 位，位序规则与 DoP 完全一致：
/// **最早的一位放在整个槽的最高位**，槽本身按小端上总线。
/// 因此内存里的字节顺序是「槽内字节倒序」；DSF 为 LSB-first 时每个字节还要翻转位序。
/// 例：DSF 连续 4 字节 B0..B3（B0 最早）→ 内存 `[rev(B3), rev(B2), rev(B1), rev(B0)]`。
/// 原生 DSD 位序覆盖：0 = 按文件类型，1 = 强制 MSB-first，2 = 强制 LSB-first。
/// 不同桥片对 RAW_DATA 槽内位序的要求不一致（实测同一份 DSF 在不同 DAC 上结果相反），
/// 由上层按设备设置，播放时实时生效。
/// 默认 0（按文件类型）：DSF 为 LSB-first，逐字节翻转后配合槽内正序 = ALSA DSD_U32_BE。
/// 实测「槽内倒序 + LSB-first」与「槽内倒序 + MSB-first」在节奏坦克 M3 上都是沙沙声。
static NATIVE_BIT_ORDER: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);

/// 设置原生 DSD 位序（true = MSB-first，false = LSB-first）。
#[allow(dead_code)]
pub fn set_native_msb_first(msb_first: bool) {
    NATIVE_BIT_ORDER.store(if msb_first { 1 } else { 2 }, std::sync::atomic::Ordering::Relaxed);
}

/// 当前生效的原生 DSD 位序；未设置时沿用文件类型自带的位序。
fn native_msb_first(from_file: bool) -> bool {
    match NATIVE_BIT_ORDER.load(std::sync::atomic::Ordering::Relaxed) {
        1 => true,
        2 => false,
        _ => from_file,
    }
}

fn pack_native(
    group: &[u8],
    channels: usize,
    block_size: usize,
    valid: usize,
    offset: usize,
    slot_bytes: usize,
    msb_first: bool,
    out: &mut Vec<u8>,
) {
    let slot = slot_bytes.max(1);
    let mut index = offset;
    while index < valid {
        for channel in 0..channels {
            let base = channel * block_size;
            // 槽内字节正序：最早的字节落在槽的第一个字节（ALSA DSD_U32_BE 约定）。
            // 之前用倒序（小端字）+ 两种位翻转都试过，在节奏坦克 M3 上都是沙沙声。
            for byte in 0..slot {
                let at = index + byte;
                // 越过本块有效范围的槽尾用 DSD 静音补齐（不能读到下一声道的块里）。
                let raw = if at < valid {
                    group.get(base + at).copied().unwrap_or(DSD_SILENCE_BYTE)
                } else {
                    DSD_SILENCE_BYTE
                };
                out.push(if msb_first { raw } else { raw.reverse_bits() });
            }
        }
        index += slot;
    }
}

/// DoP 静音填充：保持 0x05 / 0xFA 交替，避免 DAC 在暂停时丢失 DSD 锁定。
pub fn fill_dop_silence(
    out: &mut [u8],
    channels: usize,
    store_bytes: usize,
    marker_phase: &mut bool,
) {
    let sample_bytes = store_bytes.max(3);
    let frame = channels.max(1) * sample_bytes;
    for chunk in out.chunks_mut(frame) {
        let marker = if *marker_phase {
            DOP_MARKER_B
        } else {
            DOP_MARKER_A
        };
        *marker_phase = !*marker_phase;
        for sample in chunk.chunks_mut(sample_bytes) {
            for slot in sample.iter_mut() {
                *slot = 0;
            }
            if sample.len() >= 3 {
                let offset = sample.len() - 3;
                sample[offset] = DSD_SILENCE_BYTE;
                sample[offset + 1] = DSD_SILENCE_BYTE;
                sample[offset + 2] = marker;
            }
        }
    }
}

/// 用 DSD 静音填充 Native 缓冲。
pub fn fill_native_silence(out: &mut [u8]) {
    out.fill(DSD_SILENCE_BYTE);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn write_dsf(path: &Path, channels: u16, sample_rate: u32, bits: u32, sample_count: u64, block_size: u32, data: &[u8]) {
        let mut bytes = Vec::new();
        let data_len = data.len() as u64;
        let total = 28 + 52 + 12 + data_len;
        bytes.extend_from_slice(b"DSD ");
        bytes.extend_from_slice(&28u64.to_le_bytes());
        bytes.extend_from_slice(&total.to_le_bytes());
        bytes.extend_from_slice(&0u64.to_le_bytes());
        bytes.extend_from_slice(b"fmt ");
        bytes.extend_from_slice(&52u64.to_le_bytes());
        bytes.extend_from_slice(&1u32.to_le_bytes());
        bytes.extend_from_slice(&0u32.to_le_bytes());
        bytes.extend_from_slice(&2u32.to_le_bytes());
        bytes.extend_from_slice(&u32::from(channels).to_le_bytes());
        bytes.extend_from_slice(&sample_rate.to_le_bytes());
        bytes.extend_from_slice(&bits.to_le_bytes());
        bytes.extend_from_slice(&sample_count.to_le_bytes());
        bytes.extend_from_slice(&block_size.to_le_bytes());
        bytes.extend_from_slice(&0u32.to_le_bytes());
        bytes.extend_from_slice(b"data");
        bytes.extend_from_slice(&(12 + data_len).to_le_bytes());
        bytes.extend_from_slice(data);
        let mut file = File::create(path).expect("创建测试 DSF");
        file.write_all(&bytes).expect("写入测试 DSF");
    }

    fn temp_path(name: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!(
            "entropy-dsd-{}-{}-{name}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|value| value.as_nanos())
                .unwrap_or(0)
        ))
    }

    #[test]
    fn parses_header_and_duration() {
        let path = temp_path("header.dsf");
        // 2 声道 × 32 bit = 每声道 4 字节，block_size 8 足够容纳。
        let data = vec![0u8; 2 * 8];
        write_dsf(&path, 2, 2_822_400, 1, 32, 8, &data);
        let info = read_dsf_info(&path).expect("解析 DSF");
        assert_eq!(info.channels, 2);
        assert_eq!(info.sample_rate, 2_822_400);
        assert_eq!(info.block_size, 8);
        assert_eq!(info.duration_ms(), 0);
        assert_eq!(info.dop_carrier_rate(), 176_400);
        assert_eq!(info.native_frame_rate(), 352_800);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn dop_packs_earliest_bit_into_bit15() {
        let mut out = Vec::new();
        let mut phase = false;
        // LSB-first：0x01 的最早一位为 1 → 负载 bit15 = 1 → 高字节 0x80，小端输出 [0x00,0x80,0x05]。
        pack_dop(&[0x01, 0x00], 1, 2, 2, 0, false, 3, &mut phase, &mut out);
        assert_eq!(out, vec![0x00, 0x80, DOP_MARKER_A]);
        // 第二帧标记翻转。
        out.clear();
        pack_dop(&[0x00, 0x00], 1, 2, 2, 0, false, 3, &mut phase, &mut out);
        assert_eq!(out[2], DOP_MARKER_B);
    }

    #[test]
    fn native_transposes_channel_blocks() {
        let mut out = Vec::new();
        // 两个声道各 4 字节，按块排列：ch0 = 00 01 02 03，ch1 = 10 11 12 13。
        let data = vec![0x00, 0x01, 0x02, 0x03, 0x10, 0x11, 0x12, 0x13];
        // 1 字节槽：每帧 1 字节/声道，LSB-first 需要逐字节翻转位序。
        pack_native(&data, 2, 4, 4, 0, 1, false, &mut out);
        assert_eq!(
            out,
            vec![0x00, 0x08, 0x80, 0x88, 0x40, 0x48, 0xC0, 0xC8]
        );
        // 4 字节槽：每帧 4 字节/声道（32 个 DSD 位），槽内字节正序 + 位序翻转。
        out.clear();
        pack_native(&data, 2, 4, 4, 0, 4, false, &mut out);
        assert_eq!(
            out,
            vec![0x00, 0x80, 0x40, 0xC0, 0x08, 0x88, 0x48, 0xC8]
        );
        // MSB-first 源不翻位序，只按正序摆字节。
        out.clear();
        pack_native(&data, 2, 4, 4, 0, 4, true, &mut out);
        assert_eq!(
            out,
            vec![0x00, 0x01, 0x02, 0x03, 0x10, 0x11, 0x12, 0x13]
        );
    }

    #[test]
    fn source_reads_unpadded_last_block_and_eof() {
        let path = temp_path("dop.dsf");
        // 2 声道、每声道 4 字节（32 bit），块大小 8：末块未填充，按声道连续存放。
        let mut data = vec![0u8; 8];
        data[0] = 0x01; // ch0 第 0 字节
        data[4] = 0x02; // ch1 第 0 字节
        write_dsf(&path, 2, 2_822_400, 1, 32, 8, &data);
        let mut source = DsfSource::open(&path, 0).expect("打开 DSF");
        let mut out = Vec::new();
        let mut phase = false;
        assert!(source
            .next_packed(DsdTransport::Dop, 3, &mut phase, &mut out)
            .expect("读取"));
        assert_eq!(out.len(), 2 * 2 * 3); // 2 个 DoP 帧 × 2 声道
        assert_eq!(out[2], DOP_MARKER_A);
        assert_eq!(out[5], DOP_MARKER_A);
        assert_eq!(out[4], 0x40); // ch1 0x02 LSB-first 翻转为 0x40（bit15）
        assert_eq!(out[8], DOP_MARKER_B);
        assert_eq!(out[11], DOP_MARKER_B);
        out.clear();
        assert!(!source
            .next_packed(DsdTransport::Dop, 3, &mut phase, &mut out)
            .expect("EOF"));
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn seek_aligns_to_16_bit_boundary() {
        let path = temp_path("seek.dsf");
        let data = vec![0u8; 2 * 4096];
        write_dsf(&path, 2, 2_822_400, 1, 2 * 4096 * 8, 4096, &data);
        let mut source = DsfSource::open(&path, 0).expect("打开 DSF");
        // 1 ms ≈ 352.8 字节 → 偶对齐到 352。
        source.seek_ms(1).expect("跳转");
        assert_eq!(source.block_offset, 352);
        assert_eq!(source.block_index, 0);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn dop_silence_keeps_alternating_markers() {
        let mut buffer = vec![0u8; 2 * 3 * 3];
        let mut phase = false;
        fill_dop_silence(&mut buffer, 2, 3, &mut phase);
        assert_eq!(buffer[2], DOP_MARKER_A);
        assert_eq!(buffer[5], DOP_MARKER_A);
        assert_eq!(buffer[8], DOP_MARKER_B);
        assert_eq!(buffer[11], DOP_MARKER_B);
        assert_eq!(buffer[14], DOP_MARKER_A);
    }
}
