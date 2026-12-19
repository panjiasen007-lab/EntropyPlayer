//! 源文件标签写入与乱码还原。
//!
//! 歌曲标签编辑、乱码修复都需要把结果写回音乐文件本身，
//! 而不是只改本地索引。这里统一使用 `lofty` 处理
//! FLAC / MP3 / M4A / WAV / AIFF / DSF 等常见容器的标签读写。

use std::path::Path;

use lofty::config::WriteOptions;
use lofty::file::TaggedFileExt;
use lofty::prelude::{Accessor, TagExt};
use lofty::probe::Probe;
use lofty::tag::Tag;

/// 需要写入源文件的标签字段；None 表示保持原值不变。
#[derive(Debug, Default, Clone)]
pub struct TagPatch {
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub year: Option<u32>,
    pub genre: Option<String>,
}

impl TagPatch {
    /// 是否包含任何需要写入的字段。
    pub fn is_empty(&self) -> bool {
        self.title.is_none()
            && self.artist.is_none()
            && self.album.is_none()
            && self.year.is_none()
            && self.genre.is_none()
    }
}

/// 把标签补丁写入源文件；只覆盖补丁中出现的字段，其余标签保持不变。
///
/// 返回的错误信息是给用户看的中文原因（例如格式不支持写入）。
pub fn write_tags(path: &str, patch: &TagPatch) -> Result<(), String> {
    if patch.is_empty() {
        return Ok(());
    }
    let file = Path::new(path);
    if !file.is_file() {
        return Err("源文件不存在或已被移动".to_string());
    }
    let mut tagged = Probe::open(file)
        .map_err(|error| format!("无法打开文件标签：{error}"))?
        .read()
        .map_err(|error| format!("无法解析文件标签：{error}"))?;
    let tag_type = tagged.primary_tag_type();
    if tagged.primary_tag().is_none() {
        tagged.insert_tag(Tag::new(tag_type));
    }
    let tag = tagged
        .primary_tag_mut()
        .ok_or_else(|| "该文件格式不支持写入标签".to_string())?;
    if let Some(title) = &patch.title {
        tag.set_title(title.clone());
    }
    if let Some(artist) = &patch.artist {
        tag.set_artist(artist.clone());
    }
    if let Some(album) = &patch.album {
        tag.set_album(album.clone());
    }
    if let Some(year) = patch.year {
        tag.set_year(year);
    }
    if let Some(genre) = &patch.genre {
        tag.set_genre(genre.clone());
    }
    tag.save_to_path(file, WriteOptions::default())
        .map_err(|error| format!("写入标签失败：{error}"))
}

/// 判断文本是否已经包含正常的东亚文字。
fn has_cjk(text: &str) -> bool {
    text.chars().any(|ch| {
        matches!(
            ch as u32,
            0x3040..=0x30ff | 0x3400..=0x4dbf | 0x4e00..=0x9fff | 0xac00..=0xd7af
        )
    })
}

/// 还原「UTF-8 / GBK 字节被误当成 Windows-1252 解读」产生的乱码。
///
/// 同时处理两类常见乱码：
/// 1. 不含中日韩文字的 Latin-1 / Windows-1252 误读（如「¸èÇú」→「歌曲」）；
/// 2. 本身已含汉字、但其实是 UTF-8 字节被误当成 GBK / Big5 / Shift_JIS 解码
///    的二次乱码（如「涓枃」→「中文」）。
///
/// 已经是正常文本、包含 U+FFFD 替换符（原始字节已丢失）或无法还原时返回 None。
pub fn fix_mojibake_text(value: &str) -> Option<String> {
    if value.is_empty() || value.contains('\u{fffd}') {
        return None;
    }
    let looks_good = |text: &str| text != value && has_cjk(text);

    // 1) 二次乱码：把当前文字按 GBK / Big5 / Shift_JIS 编回字节，
    //    若能还原成合法 UTF-8，说明原始标签其实是 UTF-8 但被错误编码读取。
    //    正常中文按 GBK 编码后几乎不可能同时构成合法 UTF-8，因此误判概率极低。
    for encoding in [
        encoding_rs::GBK,
        encoding_rs::BIG5,
        encoding_rs::SHIFT_JIS,
    ] {
        let (bytes, _, had_errors) = encoding.encode(value);
        if had_errors {
            continue;
        }
        let bytes = bytes.into_owned();
        if let Ok(text) = std::str::from_utf8(&bytes) {
            if looks_good(text) {
                return Some(text.to_string());
            }
        }
    }

    // 2) 不含 CJK 的乱码：Windows-1252 / Latin-1 误读。
    if has_cjk(value) {
        return None;
    }
    // 把乱码字符串按 Windows-1252 还原成原始字节；含中文等无法编码的字符时说明不是这种乱码。
    let (bytes, _, had_errors) = encoding_rs::WINDOWS_1252.encode(value);
    if had_errors {
        return None;
    }
    let high = bytes.iter().filter(|byte| **byte >= 0x80).count();
    if high < 2 {
        return None;
    }
    let bytes = bytes.into_owned();
    // 3) UTF-8 字节被当作 Windows-1252 读取。
    if let Ok(text) = std::str::from_utf8(&bytes) {
        if looks_good(text) {
            return Some(text.to_string());
        }
    }
    // 4) GBK 字节被当作 Windows-1252 / Latin-1 读取。
    let (gbk, _, _) = encoding_rs::GBK.decode(&bytes);
    if !gbk.contains('\u{fffd}') && looks_good(&gbk) {
        return Some(gbk.into_owned());
    }
    // 5) 繁体曲库常见的 Big5。
    let (big5, _, _) = encoding_rs::BIG5.decode(&bytes);
    if !big5.contains('\u{fffd}') && looks_good(&big5) {
        return Some(big5.into_owned());
    }
    None
}

#[cfg(test)]
mod tests {
    use super::fix_mojibake_text;

    #[test]
    fn repairs_gbk_read_as_latin1() {
        // “歌曲”的 GBK 字节 B8 E8 C7 FA 被当作 Latin-1 读取。
        let broken = "¸èÇú";
        assert_eq!(fix_mojibake_text(broken).as_deref(), Some("歌曲"));
    }

    #[test]
    fn repairs_utf8_read_as_gbk() {
        // “中文”的 UTF-8 字节被当作 GBK 读取，得到仍是汉字的二次乱码。
        let broken = "涓枃";
        assert_eq!(fix_mojibake_text(broken).as_deref(), Some("中文"));
        // “文件”的 UTF-8 字节被当作 GBK 读取。
        let broken = "鏂囦欢";
        assert_eq!(fix_mojibake_text(broken).as_deref(), Some("文件"));
    }

    #[test]
    fn keeps_normal_text() {
        assert_eq!(fix_mojibake_text("青花瓷"), None);
        assert_eq!(fix_mojibake_text("周杰伦"), None);
        assert_eq!(fix_mojibake_text("夜曲"), None);
        assert_eq!(fix_mojibake_text("晴天"), None);
        assert_eq!(fix_mojibake_text("Björk"), None);
        assert_eq!(fix_mojibake_text("Hello"), None);
    }
}
