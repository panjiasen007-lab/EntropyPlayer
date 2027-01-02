//! Tauri 2 桌面壳层：命令下行、Snapshot 上行、100 ms 播放时钟。
//!
//! 前端只读 Snapshot；所有状态写入都经过 entropy-engine。
//! 媒体探测 / 解码预览通过 entropy-decoder 调用 FFmpeg sidecar；
//! 真实播放通过 entropy-output（FFmpeg → cpal/WASAPI）输出。

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard, OnceLock};

use entropy_core::{AudioFormat, EngineError, ErrorCode, OutputMode, PlayMode, PlaybackState, Track};
use entropy_decoder::{decode_preview, probe, DecodeError};
use entropy_engine::{demo_tracks, Engine};
use entropy_output::{list_output_devices, AudioHandle};
use tauri::plugin::Builder as PluginBuilder;
#[cfg(target_os = "android")]
use tauri::plugin::PluginHandle;
#[cfg(desktop)]
use tauri::menu::{Menu, MenuItem};
#[cfg(desktop)]
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager, Runtime, State};

const AUDIO_EXTENSIONS: &[&str] = &[
    "flac", "wav", "ape", "dsf", "dff", "iso", "mp3", "m4a", "aac", "ogg", "opus", "wv", "aiff",
    "aif", "cue", "wma", "mka", "mpc", "tta", "oga", "aifc", "m4b", "dxd",
];

mod dlna;
mod lan;
mod library_db;
mod tag_writer;
mod usb_direct;

use library_db::LibraryDb;
use tag_writer::{fix_mojibake_text, write_tags, TagPatch};

static SCAN_CANCEL: AtomicBool = AtomicBool::new(false);
/// 播放中但没有活跃输出流的占位错误（流恢复后会被清除）。
const STALL_ERROR: &str = "播放中但没有活跃的输出流";
static SCAN_PAUSE: AtomicBool = AtomicBool::new(false);
/// 安卓 JNI 回调需要访问 Tauri AppHandle：从最近任务划掉应用时立即停止播放。
#[cfg(target_os = "android")]
static ANDROID_APP: std::sync::OnceLock<tauri::AppHandle> = std::sync::OnceLock::new();
/// 主窗口重建是否正在进行：连续点击图标可能触发多次 ActivityRequested。
#[cfg(target_os = "android")]
static ATTACH_IN_FLIGHT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

struct AppState {
    engine: Mutex<Engine>,
    audio: Mutex<Option<AudioHandle>>,
    /// 曲库 SQLite 索引；启动 setup 阶段打开，之后扫描 / 导入 / 删除都会同步写入。
    library: Mutex<Option<LibraryDb>>,
}

impl AppState {
    /// 获取引擎互斥锁，中毒时取回内部数据。
    fn engine(&self) -> MutexGuard<'_, Engine> {
        self.engine
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// 克隆当前音频输出句柄。
    fn audio(&self) -> Option<AudioHandle> {
        self.audio
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// 替换当前音频输出句柄。
    fn replace_audio(&self, audio: Option<AudioHandle>) {
        *self
            .audio
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = audio;
    }

    /// 启动阶段音频后端异步就绪；只有槽位为空时才安装，避免覆盖重建后的新句柄。
    fn install_audio_if_needed(&self, handle: AudioHandle) -> bool {
        let mut slot = self
            .audio
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if slot.is_some() {
            return false;
        }
        *slot = Some(handle);
        true
    }

    /// 取出当前输出句柄；重建路由前先同步关闭旧流，避免与系统抢占设备。
    fn take_audio(&self) -> Option<AudioHandle> {
        self.audio
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take()
    }

    /// 获取曲库索引互斥锁。
    fn library(&self) -> MutexGuard<'_, Option<LibraryDb>> {
        self.library
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// 曲目元数据写入 SQLite；失败只记录日志，不影响播放主流程。
    fn library_upsert(&self, tracks: &[Track]) {
        if tracks.is_empty() {
            return;
        }
        if let Some(db) = self.library().as_mut() {
            if let Err(error) = db.upsert_many(tracks) {
                eprintln!("[library] SQLite 写入失败: {error}");
            }
        }
    }

    /// 从曲库索引删除指定曲目。
    fn library_remove(&self, ids: &[String]) {
        if ids.is_empty() {
            return;
        }
        if let Some(db) = self.library().as_mut() {
            if let Err(error) = db.remove(ids) {
                eprintln!("[library] SQLite 删除失败: {error}");
            }
        }
    }
}

/// 把解码错误转换为带错误码的消息。
fn decode_error(error: &DecodeError) -> String {
    entropy_ipc::error_json(&EngineError::new(error.code, error.message.clone()))
}

/// 路径稳定哈希：同一文件重复打开会覆盖同一条外部曲目。
fn stable_track_id(path: &str) -> String {
    let normalized = path.replace('\\', "/").to_lowercase();
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in normalized.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("file-{hash:016x}")
}

/// 曲目是否具备可播放的路径与时长。
///
/// 局域网媒体通过本机 HTTP 流代理播放，URL 不做本地文件检查。
fn track_is_playable(track: &Track) -> bool {
    if track.path.is_empty() {
        return false;
    }
    if track.path.starts_with("http://") || track.path.starts_with("https://") {
        return true;
    }
    Path::new(&track.path).is_file()
}

/// 把 SACD ISO 曲目表展开为逐轨条目（只读；播放时才展开 DSD 数据）。
fn expand_sacd(path: &Path) -> Result<Vec<Track>, DecodeError> {
    let album = entropy_decoder::sacd::read_sacd(path)?;
    let display = path.display().to_string();
    let mut tracks = Vec::with_capacity(album.tracks.len());
    for info in album.tracks {
        let id = stable_track_id(&format!("{display}#sacd-{}", info.number));
        let format = AudioFormat {
            container: "iso".into(),
            codec: "dsd".into(),
            sample_rate: entropy_decoder::sacd::SACD_SAMPLE_RATE,
            bit_depth: 1,
            channels: info.channels,
            is_dsd: true,
            dsd_rate: Some(64),
            bitrate: Some(5645),
            lossless: true,
        };
        let mut track = Track::new(
            &id,
            &info.title,
            &info.performer,
            &album.title,
            info.duration_ms,
            format,
        );
        track.path = display.clone();
        track.cue_index = Some(info.number);
        track.cue_sheet = Some(display.clone());
        tracks.push(track);
    }
    Ok(tracks)
}

/// 实际交给 FFmpeg 的播放路径：SACD 轨先展开为 DSF 缓存。
fn playback_path(track: &Track) -> Result<PathBuf, String> {
    if let Some(sheet) = track.cue_sheet.as_deref() {
        let sheet = Path::new(sheet);
        if has_extension(sheet, "iso") {
            let number = track.cue_index.unwrap_or(1);
            return entropy_decoder::sacd::ensure_track_dsf(sheet, number)
                .map_err(|error| format!("{} · {}", error.code_str(), error.message));
        }
    }
    Ok(PathBuf::from(&track.path))
}

/// 把音频文件的绝对位置换算为 CUE 轨内相对位置，并判断是否到达轨尾。
fn cue_position(track: Option<&Track>, audio_position_ms: u64) -> (u64, bool) {
    let Some(track) = track else {
        return (0, false);
    };
    let relative = audio_position_ms.saturating_sub(track.cue_start_ms.unwrap_or(0));
    let ended = track.duration_ms > 0 && relative >= track.duration_ms;
    (relative, ended)
}

/// 曲目的 DSD 倍数（DSD64 = 64）：优先用探测出的 dsd_rate，否则按采样率反推。
fn dsd_multiple_of(track: &Track) -> u32 {
    track
        .format
        .dsd_rate
        .filter(|rate| *rate > 0)
        .unwrap_or_else(|| {
            if track.format.sample_rate >= 1_000_000 {
                track.format.sample_rate / 44_100
            } else {
                track.format.sample_rate.saturating_mul(8) / 44_100
            }
        })
        .max(1)
}

/// DSD 转 PCM 的目标采样率：手动挡位优先，自动模式按 DSD 倍数换算载波。
///
/// 自动模式按「DSD 倍数 ÷ 16」换算：DSD64 → 176.4 kHz、DSD128 → 352.8 kHz、
/// DSD256 → 705.6 kHz、DSD512 → 1411.2 kHz。设备不支持时由输出层按同家族逐级
/// 减半（USB 直驱在协商阶段挑设备支持的最高挡位），不会因为采样率过高而没声音。
fn dsd_pcm_rate_for(track: &Track, configured: u32) -> Option<u32> {
    if !track.format.is_dsd {
        return None;
    }
    if configured >= 44_100 {
        return Some(configured);
    }
    let carrier = 44_100u32.saturating_mul(dsd_multiple_of(track)) / 16;
    Some(if carrier >= 44_100 { carrier } else { 176_400 })
}

/// 后台预取 SACD 镜像的下一轨：切歌时 DSF 缓存已经就绪，不再等待展开。
///
/// 镜像越大、轨道越靠后，首次展开越慢（要从音频区开头顺序扫到该轨）；预取后
/// 下一轨命中缓存只需一次文件检查。与播放共用进程内的展开串行锁，不会重复写缓存。
fn prefetch_sacd_next(track: &Track) {
    let Some(sheet) = track.cue_sheet.as_deref() else {
        return;
    };
    let iso = Path::new(sheet);
    if !has_extension(iso, "iso") {
        return;
    }
    let Some(number) = track.cue_index else {
        return;
    };
    if number == 0 {
        return;
    }
    let next = number.saturating_add(1);
    let dest = entropy_decoder::sacd::cached_dsf_path(iso, next);
    if dest.is_file() {
        return;
    }
    static PREFETCHING: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
    let pending = PREFETCHING.get_or_init(|| Mutex::new(HashSet::new()));
    {
        let mut guard = pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !guard.insert(dest.clone()) {
            return;
        }
    }
    let iso = iso.to_path_buf();
    let _ = std::thread::Builder::new()
        .name("entropy-sacd-prefetch".into())
        .spawn(move || {
            let _ = entropy_decoder::sacd::ensure_track_dsf(&iso, next);
            if let Some(pending) = PREFETCHING.get() {
                pending
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .remove(&dest);
            }
        });
}

/// 让真实音频输出跟随内核的当前曲目 / 播放状态。
fn sync_audio(engine: &mut Engine, audio: &AudioHandle, force_reload: bool) {
    #[cfg(target_os = "android")]
    if engine.state != PlaybackState::Playing {
        // 暂停 / 待机 / 启动恢复时不占用输出：避免插上 DAC 或刚打开 App
        // 就在未播放的情况下建立 384 kHz 等 PCM 数据流（DAC 会误显示采样率）。
        // 恢复播放时 engine.play 会按当前位置重新开流。
        usb_direct::shutdown();
        audio.close_stream();
        engine.set_dsd_status(None, 0, None);
        engine.set_stream_status(48_000, 16, false);
        engine.set_stream_active(false);
        return;
    }
    let Some(track) = engine.current_track().cloned() else {
        audio.close_stream();
        engine.set_dsd_status(None, 0, None);
        engine.set_stream_status(48_000, 16, false);
        engine.set_stream_active(false);
        return;
    };
    if !track_is_playable(&track) {
        audio.close_stream();
        engine.set_dsd_status(None, 0, None);
        engine.set_stream_status(48_000, 16, false);
        engine.set_stream_active(false);
        engine.set_output_error("当前曲目文件不可用");
        return;
    }
    let Ok(path) = playback_path(&track) else {
        audio.close_stream();
        engine.set_dsd_status(None, 0, None);
        engine.set_stream_status(48_000, 16, false);
        engine.set_stream_active(false);
        engine.set_output_error("无法准备播放路径（SACD 展开失败）");
        return;
    };
    let cue_start = track.cue_start_ms.unwrap_or(0);
    let target = cue_start + engine.position_ms;
    let path_string = path.to_string_lossy().to_string();
    #[cfg(not(target_os = "android"))]
    let dsd_shared = engine.config.output_mode == OutputMode::Shared;
    #[cfg(not(target_os = "android"))]
    let want_dsd = track.format.is_dsd
        && engine.config.dsd_mode != entropy_core::DsdMode::Pcm
        && !dsd_shared;
    #[cfg(not(target_os = "android"))]
    let want_exclusive = track.is_mqa
        && engine.config.output_mode != OutputMode::Shared
        && engine.config.dac_confirmed
        && engine.volume_db.abs() < f32::EPSILON
        && !engine.eq_enabled
        && !engine.config.gapless
        && track.format.bit_depth >= 24
        && track.format.channels <= 2;
    #[cfg(target_os = "android")]
    let direct_key = format!("{}@{}", track.id, track.cue_start_ms.unwrap_or(0));
    #[cfg(target_os = "android")]
    if usb_direct::enabled() && usb_direct::preflight(&direct_key) {
        // 先彻底关闭共享流，避免系统混音与 USB 直驱同时占用同一 DAC。
        audio.close_stream();
        let is_dsd = track.format.is_dsd;
        // DSD 没有可直写的 PCM 采样率：按 DSD 倍数换算载波
        // （DSD64 → 176.4 kHz、DSD128 → 352.8 kHz、DSD256 → 705.6 kHz、DSD512 → 1411.2 kHz）。
        let dsd_multiple = dsd_multiple_of(&track);
        let carrier_rate = 44_100u32.saturating_mul(dsd_multiple) / 16;
        let carrier_rate = if carrier_rate >= 44_100 {
            carrier_rate
        } else {
            176_400
        };
        let dsd_bitrate = 44_100u32.saturating_mul(dsd_multiple);
        let dsd_mode = engine.config.dsd_mode;
        // DSF 才能直接读原始位流；DFF 暂由 FFmpeg 解码为 PCM。
        // 局域网曲目没有文件名扩展名（代理地址），以探测到的容器判断。
        let is_dsf = track.format.container.eq_ignore_ascii_case("dsf")
            || path
                .extension()
                .and_then(|ext| ext.to_str())
                .map(|ext| ext.eq_ignore_ascii_case("dsf"))
                .unwrap_or(false);
        // Native DSD（UAC2 RAW_DATA）：XMOS 方案用 32-bit 槽，
        // 容器采样率 = DSD 位率 / 32（DSD64 → 88.2 kHz … DSD512 → 705.6 kHz）。
        let native_rate = dsd_bitrate / 32;
        let want_native = is_dsd
            && is_dsf
            && matches!(
                dsd_mode,
                entropy_core::DsdMode::Auto | entropy_core::DsdMode::Native
            );
        let want_dop = is_dsd && is_dsf && dsd_mode != entropy_core::DsdMode::Pcm;
        // DoP 载波必须严格按 DSD 倍数换算；走 PCM 解码时尊重用户挡位（自动 = 按倍数）。
        let pcm_rate = if is_dsd {
            dsd_pcm_rate_for(&track, engine.config.dsd_pcm_rate).unwrap_or(carrier_rate)
        } else if track.format.sample_rate > 0 {
            track.format.sample_rate
        } else {
            // 局域网曲目探测失败时采样率可能为 0：直驱按 48 kHz 兜底，避免开流被拒。
            48_000
        };
        // MQA 曲目本身是 24 bit PCM：直驱不做任何 DSP / 重采样，DAC 才能识别并渲染 MQA。
        let direct_bits = if is_dsd {
            24
        } else {
            u32::from(track.format.bit_depth)
        };
        let supported = direct_bits > 0 && track.format.channels <= 2;
        let key = direct_key;
        let channels = u32::from(track.format.channels);
        let mut used_native = false;
        let mut used_dop = false;
        let mut started: Result<usb_direct::Started, String> =
            Err("多声道暂不支持 USB 直驱".to_string());
        if supported {
            // 1) 原生 DSD：位精确直送，设备不支持时自动降为 DoP。
            if want_native {
                match usb_direct::start(
                    &path,
                    target,
                    native_rate,
                    32,
                    channels,
                    &key,
                    force_reload,
                    false,
                    true,
                    false,
                ) {
                    Ok(value) => {
                        used_native = true;
                        started = Ok(value);
                    }
                    Err(error) => started = Err(error),
                }
            }
            // 2) DoP：载波采样率 = DSD 位率 / 16。容器用 32-bit 槽（4 字节/帧）：
            //    不少 DAC 的 DoP 检测在 32-bit 槽下更稳（海贝等播放器同样用 32-bit 封装），
            //    实测 24-bit 槽在 176.4 kHz 载波（DSD64）下会周期性掉锁卡顿。
            //    设备若没有 32-bit 备用设置，协商失败会自动改试原生 DSD。
            if started.is_err() && want_dop {
                match usb_direct::start(
                    &path,
                    target,
                    carrier_rate,
                    32,
                    channels,
                    &key,
                    force_reload,
                    true,
                    false,
                    false,
                ) {
                    Ok(value) => {
                        used_dop = true;
                        started = Ok(value);
                    }
                    Err(error) => started = Err(error),
                }
            }
            // 2b) 手动锁定 DoP 但协商失败（例如 DSD512 的载波超出端点包长）：
            //     改试原生 DSD，否则只能退回 PCM，白白丢掉位精确直送。
            if started.is_err() && want_dop && !want_native {
                match usb_direct::start(
                    &path,
                    target,
                    native_rate,
                    32,
                    channels,
                    &key,
                    force_reload,
                    false,
                    true,
                    false,
                ) {
                    Ok(value) => {
                        used_native = true;
                        started = Ok(value);
                    }
                    Err(error) => started = Err(error),
                }
            }
            // 3) 普通 PCM（含 DFF 回退）：允许按设备能力调整采样率。
            if started.is_err() && !want_native && !want_dop {
                started = usb_direct::start(
                    &path,
                    target,
                    pcm_rate,
                    direct_bits,
                    channels,
                    &key,
                    force_reload,
                    false,
                    false,
                    !track.is_mqa,
                );
            }
            // 4) DSD 位流全部失败：退回 PCM 解码，保证 DSD 也能出声。
            if started.is_err() && (want_native || want_dop) {
                started = usb_direct::start(
                    &path,
                    target,
                    pcm_rate,
                    direct_bits,
                    channels,
                    &key,
                    true,
                    false,
                    false,
                    true,
                );
            }
        }
        match started {
            Ok(started) => {
                audio.stop();
                if is_dsd {
                    if used_native {
                        engine.set_dsd_status(
                            Some(entropy_core::DsdTransport::Native),
                            dsd_bitrate,
                            None,
                        );
                    } else if used_dop {
                        engine.set_dsd_status(
                            Some(entropy_core::DsdTransport::Dop),
                            dsd_bitrate,
                            if want_native {
                                Some("Native 不可用 · 已用 DoP".into())
                            } else {
                                None
                            },
                        );
                    } else {
                        engine.set_dsd_status(None, 0, Some("pcm".into()));
                    }
                } else {
                    engine.set_dsd_status(None, 0, None);
                }
                engine.set_stream_status(started.rate, started.display_bits as u8, true);
                engine.set_device_route(&started.device_name, "usb");
                engine.set_output_error("");
                engine.set_stream_active(true);
                return;
            }
            Err(reason) => {
                usb_direct::shutdown();
                engine.set_output_error(format!("USB 直驱不可用，已回退共享输出：{reason}"));
                eprintln!("USB 直驱不可用，回退共享输出：{reason}");
            }
        }
    }
    let need_load = force_reload
        || audio.loaded_path().as_deref() != Some(path_string.as_str())
        || target.abs_diff(audio.position_ms()) > 750;
    if need_load {
        #[cfg_attr(not(target_os = "android"), allow(unused_mut))]
        let mut load_error = String::new();
        #[cfg(target_os = "android")]
        let loaded = {
            engine.set_dsd_status(
                None,
                0,
                if track.format.is_dsd {
                    Some("pcm".into())
                } else {
                    None
                },
            );
            let preferred_rate = if track.format.is_dsd {
                // DSD 走共享输出时不再固定 48 kHz：按倍数或用户挡位解码为高采样率 PCM。
                dsd_pcm_rate_for(&track, engine.config.dsd_pcm_rate)
            } else if !engine.config.follow_sample_rate {
                None
            } else {
                Some(track.format.sample_rate).filter(|rate| *rate > 0)
            };
            match audio.load_with(&path, target, preferred_rate) {
                Ok(()) => true,
                Err(error) => {
                    load_error = format!("{} {}", error.code_str(), error.message);
                    false
                }
            }
        };
        #[cfg(not(target_os = "android"))]
        let loaded = if want_dsd {
            let prefer_native =
                engine.config.dsd_mode == entropy_core::DsdMode::Native;
            match audio.load_dsd(&path, target, prefer_native) {
                Ok(result) => {
                    if let Some(reason) = &result.reason {
                        eprintln!("DSD Native 回退 DoP：{reason}");
                    }
                    engine.set_dsd_status(
                        Some(result.transport),
                        result.dsd_rate,
                        result.reason,
                    );
                    true
                }
                Err(error) => {
                    eprintln!(
                        "DSD 位流不可用，回退 PCM：{} {}",
                        error.code_str(),
                        error.message
                    );
                    engine.set_dsd_status(
                        None,
                        0,
                        Some(format!("{} {}", error.code_str(), error.message)),
                    );
                    audio.load(&path, target).is_ok()
                }
            }
        } else if want_exclusive {
            engine.set_dsd_status(None, 0, None);
            match audio.load_exclusive(
                &path,
                target,
                track.format.sample_rate,
                track.format.channels.into(),
            ) {
                Ok(_) => true,
                Err(error) => {
                    eprintln!(
                        "MQA 独占输出回退共享：{} {}",
                        error.code_str(),
                        error.message
                    );
                    audio.load(&path, target).is_ok()
                }
            }
        } else {
            engine.set_dsd_status(
                None,
                0,
                if track.format.is_dsd {
                    Some(if dsd_shared {
                        "shared".into()
                    } else {
                        "pcm".into()
                    })
                } else {
                    None
                },
            );
            let preferred = dsd_pcm_rate_for(&track, engine.config.dsd_pcm_rate);
            if preferred.is_some() {
                audio.load_with(&path, target, preferred).is_ok()
            } else {
                audio.load(&path, target).is_ok()
            }
        };
        if !loaded {
            // 开流失败必须让用户看到：否则表现就是「显示在播、进度不动、没有声音」。
            audio.close_stream();
            engine.set_dsd_status(None, 0, None);
            engine.set_stream_status(48_000, 16, false);
            let reason = if load_error.is_empty() {
                audio.last_error()
            } else {
                load_error
            };
            engine.set_output_error(if reason.is_empty() {
                "输出流打开失败".to_string()
            } else {
                reason
            });
            engine.set_stream_active(false);
            return;
        }
        engine.set_output_error("");
        audio.set_gain_db(effective_gain_db(engine.volume_db));
        // 采样率可能随曲目变化；按新速率重算 EQ 系数，避免滤波频点漂移。
        audio.set_eq(engine.eq_enabled, &engine.eq_bands);
        prefetch_sacd_next(&track);
    }
    engine.set_stream_active(audio.is_active());
    let info = audio.stream_info();
    engine.set_stream_status(info.sample_rate, info.bit_depth as u8, info.exclusive);
    #[cfg(target_os = "android")]
    {
        engine.config.backend = "aaudio".into();
    }
    if engine.state == PlaybackState::Playing {
        audio.play();
    } else {
        audio.pause();
    }
}

/// 判断命令返回信封是否为成功。
fn is_ok_envelope(response: &str) -> bool {
    response.starts_with("{\"code\":\"E000\",\"ok\":true")
}

/// Android 音量交给系统媒体音量：内核增益固定 0 dB。
/// USB 独占时系统音量不参与，用户直接在 DAC 上调节。
fn effective_gain_db(db: f32) -> f32 {
    #[cfg(target_os = "android")]
    {
        let _ = db;
        0.0
    }
    #[cfg(not(target_os = "android"))]
    {
        db
    }
}

/* ============================================================
系统音量（Android AudioManager 桥）
============================================================ */

#[cfg(target_os = "android")]
struct SystemVolumeHandle<R: Runtime>(PluginHandle<R>);

#[cfg(target_os = "android")]
fn init_system_volume<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    PluginBuilder::new("system-volume")
        .setup(|app, api| {
            let handle = api
                .register_android_plugin("com.entropyplayer.desktop", "SystemVolumePlugin")?;
            app.manage(SystemVolumeHandle(handle));
            Ok(())
        })
        .build()
}

#[cfg(not(target_os = "android"))]
fn init_system_volume<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    PluginBuilder::new("system-volume").build()
}

/// 读取 Android 系统媒体音量。
#[cfg(target_os = "android")]
#[tauri::command]
fn system_volume_get<R: Runtime>(app: tauri::AppHandle<R>) -> Result<serde_json::Value, String> {
    let handle = app.state::<SystemVolumeHandle<R>>();
    handle
        .0
        .run_mobile_plugin::<serde_json::Value>("getVolume", ())
        .map_err(|error| error.to_string())
}

/// 桌面端不支持系统音量，返回空值。
#[cfg(not(target_os = "android"))]
#[tauri::command]
fn system_volume_get() -> Result<serde_json::Value, String> {
    Ok(serde_json::json!({ "level": 0, "max": 1, "available": false }))
}

#[cfg(target_os = "android")]
#[derive(serde::Serialize)]
struct SystemVolumePayload {
    level: i32,
}

/// 设置 Android 系统媒体音量。
#[cfg(target_os = "android")]
#[tauri::command]
fn system_volume_set<R: Runtime>(
    app: tauri::AppHandle<R>,
    level: i32,
) -> Result<serde_json::Value, String> {
    let handle = app.state::<SystemVolumeHandle<R>>();
    handle
        .0
        .run_mobile_plugin::<serde_json::Value>("setVolume", SystemVolumePayload { level })
        .map_err(|error| error.to_string())
}

/// 桌面端不支持系统音量，返回空值。
#[cfg(not(target_os = "android"))]
#[tauri::command]
fn system_volume_set(level: i32) -> Result<serde_json::Value, String> {
    Ok(serde_json::json!({ "level": level, "max": 1, "available": false }))
}

/* ============================================================
屏幕方向（Android Activity 桥）
============================================================ */

#[cfg(target_os = "android")]
struct ScreenOrientationHandle<R: Runtime>(PluginHandle<R>);

#[cfg(target_os = "android")]
fn init_screen_orientation<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    PluginBuilder::new("screen-orientation")
        .setup(|app, api| {
            let handle = api
                .register_android_plugin("com.entropyplayer.desktop", "ScreenOrientationPlugin")?;
            app.manage(ScreenOrientationHandle(handle));
            Ok(())
        })
        .build()
}

#[cfg(not(target_os = "android"))]
fn init_screen_orientation<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    PluginBuilder::new("screen-orientation").build()
}

/// 按界面设置锁定屏幕方向：system / portrait / landscape。
#[cfg(target_os = "android")]
#[tauri::command]
fn set_screen_orientation<R: Runtime>(
    app: tauri::AppHandle<R>,
    mode: String,
) -> Result<serde_json::Value, String> {
    let handle = app.state::<ScreenOrientationHandle<R>>();
    handle
        .0
        .run_mobile_plugin::<serde_json::Value>("setOrientation", serde_json::json!({ "mode": mode }))
        .map_err(|error| error.to_string())
}

/// 桌面端不支持锁定屏幕方向，直接返回未锁定。
#[cfg(not(target_os = "android"))]
#[tauri::command]
fn set_screen_orientation(mode: String) -> Result<serde_json::Value, String> {
    Ok(serde_json::json!({ "mode": mode, "locked": false }))
}

/// 上报当前真实出声的设备与传输类型，信号路径 / 设置页据此显示实际输出端口。
#[tauri::command]
fn set_output_route<R: Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppState>,
    name: String,
    transport: String,
) {
    let mut engine = state.engine();
    // USB 直驱会话活跃时由直驱自己维护设备信息；直驱未活跃（例如拔出 USB 后
    // 声音回落到扬声器）必须跟随系统真实路由更新，否则信号路径会一直停在 USB DAC。
    if engine.config.stream_exclusive && usb_direct::active() {
        return;
    }
    engine.set_device_route(&name, &transport);
    let snapshot = engine.snapshot().to_json();
    drop(engine);
    // 路由变化后立刻推一帧快照：设置页 / 信号路径无需等下一次播放状态变化。
    let _ = app.emit("snapshot", snapshot);
}

/// HWA / 蓝牙高清编码需要 BLUETOOTH_CONNECT 运行时权限，开启前先向系统申请。
#[cfg(target_os = "android")]
#[tauri::command]
fn request_bluetooth_permission<R: Runtime>(
    app: tauri::AppHandle<R>,
) -> Result<serde_json::Value, String> {
    let handle = app.state::<AudioRouteHandle<R>>();
    handle
        .0
        .run_mobile_plugin::<serde_json::Value>("requestBluetoothPermission", ())
        .map_err(|error| error.to_string())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
fn request_bluetooth_permission() -> Result<serde_json::Value, String> {
    Ok(serde_json::json!({ "granted": false, "available": false }))
}

/// 主动拉取系统当前真实输出路由。
///
/// 原生插件在 WebView 刚加载时推送的路由事件可能早于页面脚本就绪而丢失，
/// 页面启动后主动拉取一次，保证信号路径 / 设置页拿到真实设备名。
#[cfg(target_os = "android")]
#[tauri::command]
fn audio_route_current<R: Runtime>(
    app: tauri::AppHandle<R>,
) -> Result<serde_json::Value, String> {
    let handle = app.state::<AudioRouteHandle<R>>();
    handle
        .0
        .run_mobile_plugin::<serde_json::Value>("getRoute", ())
        .map_err(|error| error.to_string())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
fn audio_route_current() -> Result<serde_json::Value, String> {
    Ok(serde_json::json!({}))
}

/// 查询省电策略是否已设为「无限制」（忽略电池优化）。
#[cfg(target_os = "android")]
#[tauri::command]
fn battery_optimization_status<R: Runtime>(
    app: tauri::AppHandle<R>,
) -> Result<serde_json::Value, String> {
    let handle = app.state::<AudioRouteHandle<R>>();
    handle
        .0
        .run_mobile_plugin::<serde_json::Value>("batteryStatus", ())
        .map_err(|error| error.to_string())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
fn battery_optimization_status() -> Result<serde_json::Value, String> {
    Ok(serde_json::json!({ "ignoring": false, "available": false }))
}

/// 申请「无限制」省电策略：由原生层拉起系统的忽略电池优化授权页。
#[cfg(target_os = "android")]
#[tauri::command]
fn request_battery_unrestricted<R: Runtime>(
    app: tauri::AppHandle<R>,
) -> Result<serde_json::Value, String> {
    let handle = app.state::<AudioRouteHandle<R>>();
    handle
        .0
        .run_mobile_plugin::<serde_json::Value>("requestBatteryUnrestricted", ())
        .map_err(|error| error.to_string())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
fn request_battery_unrestricted() -> Result<serde_json::Value, String> {
    Ok(serde_json::json!({ "ignoring": false, "requested": false }))
}

/* ============================================================
Android 音频路由 / USB DAC 权限
============================================================ */

#[cfg(target_os = "android")]
struct AudioRouteHandle<R: Runtime>(PluginHandle<R>);

#[cfg(target_os = "android")]
fn init_audio_route<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    PluginBuilder::new("audio-route")
        .setup(|app, api| {
            let handle =
                api.register_android_plugin("com.entropyplayer.desktop", "AudioRoutePlugin")?;
            app.manage(AudioRouteHandle(handle));
            Ok(())
        })
        .build()
}

#[cfg(not(target_os = "android"))]
fn init_audio_route<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    PluginBuilder::new("audio-route").build()
}

/* ============================================================
锁屏 / 通知栏媒体控制（Android MediaSession 桥）
============================================================ */

#[cfg(target_os = "android")]
struct MediaSessionHandle<R: Runtime>(PluginHandle<R>);

#[cfg(target_os = "android")]
fn init_media_session<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    PluginBuilder::new("media-session")
        .setup(|app, api| {
            let handle =
                api.register_android_plugin("com.entropyplayer.desktop", "MediaSessionPlugin")?;
            app.manage(MediaSessionHandle(handle));
            Ok(())
        })
        .build()
}

#[cfg(not(target_os = "android"))]
fn init_media_session<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    PluginBuilder::new("media-session").build()
}

/// 更新 Android 锁屏媒体信息。
#[cfg(target_os = "android")]
#[tauri::command]
fn media_session_update<R: Runtime>(
    app: tauri::AppHandle<R>,
    payload: serde_json::Value,
) -> Result<(), String> {
    let handle = app.state::<MediaSessionHandle<R>>();
    handle
        .0
        .run_mobile_plugin::<serde_json::Value>("update", payload)
        .map(|_| ())
        .map_err(|error| error.to_string())
}

/// 桌面端无锁屏媒体会话，直接忽略。
#[cfg(not(target_os = "android"))]
#[tauri::command]
fn media_session_update(payload: serde_json::Value) -> Result<(), String> {
    let _ = payload;
    Ok(())
}

/// 关闭 Android 锁屏媒体会话。
#[cfg(target_os = "android")]
#[tauri::command]
fn media_session_clear<R: Runtime>(app: tauri::AppHandle<R>) -> Result<(), String> {
    let handle = app.state::<MediaSessionHandle<R>>();
    handle
        .0
        .run_mobile_plugin::<serde_json::Value>("clear", ())
        .map(|_| ())
        .map_err(|error| error.to_string())
}

/// 桌面端无锁屏媒体会话，直接忽略。
#[cfg(not(target_os = "android"))]
#[tauri::command]
fn media_session_clear() -> Result<(), String> {
    Ok(())
}

/* ============================================================
IPC 命令
============================================================ */

/// 创建并显示桌面迷你播放器窗口。
#[cfg(desktop)]
fn create_mini_window(app: &tauri::AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("mini") {
        let _ = window.show();
        let _ = window.set_focus();
        return Ok(());
    }
    let window = tauri::WebviewWindowBuilder::new(
        app,
        "mini",
        tauri::WebviewUrl::App("mini.html".into()),
    )
    .title("Entropy Player · 迷你条")
    .inner_size(388.0, 96.0)
    .min_inner_size(340.0, 88.0)
    .max_inner_size(560.0, 120.0)
    .resizable(false)
    .decorations(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .shadow(true)
    .build()
    .map_err(|error| format!("无法创建迷你条：{error}"))?;
    if let Ok(Some(monitor)) = window.current_monitor() {
        let monitor_size = monitor.size();
        let window_size = window
            .outer_size()
            .unwrap_or_else(|_| tauri::PhysicalSize::new(388u32, 96u32));
        let margin = (24.0 * monitor.scale_factor()) as i32;
        let x = monitor_size.width as i32 - window_size.width as i32 - margin;
        let y = monitor_size.height as i32 - window_size.height as i32 - 72;
        let _ = window.set_position(tauri::PhysicalPosition::new(x.max(0), y.max(0)));
    }
    Ok(())
}

/// 移动端不支持迷你窗口，直接返回。
#[cfg(mobile)]
fn create_mini_window(_app: &tauri::AppHandle) -> Result<(), String> {
    Err("手机端不支持桌面迷你条".into())
}

/// 打开或聚焦迷你播放器窗口。
#[tauri::command]
async fn open_mini_player(app: tauri::AppHandle) -> Result<String, String> {
    create_mini_window(&app)?;
    Ok("{\"ok\":true}".into())
}

/// 关闭迷你播放器窗口。
#[tauri::command]
fn close_mini_player(app: tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("mini") {
        let _ = window.close();
    }
}

/// 查询迷你播放器窗口是否可见。
#[tauri::command]
fn mini_player_visible(app: tauri::AppHandle) -> bool {
    app.get_webview_window("mini")
        .and_then(|window| window.is_visible().ok())
        .unwrap_or(false)
}

/// 显示并聚焦主窗口。
#[tauri::command]
fn show_main_window(app: tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// 执行窗口最小化、最大化或关闭操作。
#[cfg(desktop)]
#[tauri::command]
fn window_action(window: tauri::WebviewWindow, action: String) -> Result<(), String> {
    match action.as_str() {
        "minimize" => window.minimize().map_err(|error| error.to_string()),
        "maximize" => {
            if window.is_maximized().unwrap_or(false) {
                window.unmaximize().map_err(|error| error.to_string())
            } else {
                window.maximize().map_err(|error| error.to_string())
            }
        }
        "close" => window.close().map_err(|error| error.to_string()),
        other => Err(format!("未知窗口动作：{other}")),
    }
}

/// 移动端无桌面窗口操作，直接返回。
#[cfg(mobile)]
#[tauri::command]
fn window_action(_window: tauri::WebviewWindow, action: String) -> Result<(), String> {
    Err(format!("手机端不支持窗口动作：{action}"))
}

/// 返回当前播放快照 JSON。
#[tauri::command]
fn get_snapshot(state: State<'_, AppState>) -> String {
    state.engine().snapshot().to_json()
}

/// 分发前端命令并返回结果信封。
#[tauri::command(async)]
fn send_command(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    method: String,
    params: Option<String>,
) -> String {
    let params = params.unwrap_or_else(|| "{}".into());
    let audio = state.audio();
    let mut engine = state.engine();
    // 打开曲目前先校验文件：文件缺失时直接拒绝，避免先进入 Playing、
    // 3 秒后才被停顿检测回退成暂停（表现为「显示在播却没声音」）。
    if method == "engine.open" {
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(&params) {
            if let Some(track_id) = value.get("track_id").and_then(|item| item.as_str()) {
                if let Some(track) = engine.track_by_id(track_id) {
                    if !track_is_playable(track) {
                        return entropy_ipc::error_json(&EngineError::new(
                            ErrorCode::PathUnreadable,
                            "当前曲目文件不可用",
                        ));
                    }
                }
            }
        }
    }
    // 恢复播放同样先确认文件仍然可用（文件可能在退出期间被移动 / 删除）。
    if method == "engine.play" {
        if let Some(track) = engine.current_track() {
            if !track_is_playable(track) {
                return entropy_ipc::error_json(&EngineError::new(
                    ErrorCode::PathUnreadable,
                    "当前曲目文件不可用",
                ));
            }
        }
    }
    let response = entropy_ipc::dispatch(&mut engine, &method, &params);

    if is_ok_envelope(&response) {
        if let Some(audio) = audio {
            let mqa_track = engine
                .current_track()
                .map(|track| track.is_mqa)
                .unwrap_or(false);
            match method.as_str() {
                "engine.open" | "engine.play" => sync_audio(&mut engine, &audio, false),
                "engine.pause" => sync_audio(&mut engine, &audio, false),
                "engine.stop" => {
                    #[cfg(target_os = "android")]
                    usb_direct::shutdown();
                    audio.close_stream();
                }
                "engine.seek" => {
                    let offset = engine
                        .current_track()
                        .map(|track| track.cue_start_ms.unwrap_or(0))
                        .unwrap_or(0);
                    let target = offset + engine.position_ms;
                    #[cfg(target_os = "android")]
                    {
                        // 直驱播放中：重启解码到目标位置，USB 会话保持不中断。
                        if usb_direct::active() {
                            if let Err(reason) = usb_direct::seek(target) {
                                engine.set_output_error(format!("USB 直驱跳转失败：{reason}"));
                            }
                        } else {
                            audio.seek(target);
                        }
                    }
                    #[cfg(not(target_os = "android"))]
                    audio.seek(target);
                }
                "engine.next" | "engine.prev" | "engine.clear_queue" | "engine.remove"
                | "engine.move" => sync_audio(&mut engine, &audio, false),
                "engine.set_volume" => {
                    audio.set_gain_db(effective_gain_db(engine.volume_db));
                    if mqa_track {
                        sync_audio(&mut engine, &audio, true);
                    }
                }
                "engine.set_gapless" | "output.set_mode" | "output.set_mqa_passthrough"
                | "output.set_dac_confirmed" | "output.set_dsd_mode"
                | "output.set_follow_sample_rate" => {
                    let dsd_track = engine
                        .current_track()
                        .map(|track| track.format.is_dsd)
                        .unwrap_or(false);
                    // 切换输出 / DSD / MQA 策略后按当前曲目重新开流。
                    let reload_output = mqa_track || dsd_track;
                    if reload_output {
                        sync_audio(&mut engine, &audio, true);
                    }
                }
                "dsp.set_eq" | "dsp.set_eq_band" => {
                    audio.set_eq(engine.eq_enabled, &engine.eq_bands);
                    if mqa_track {
                        sync_audio(&mut engine, &audio, true);
                    }
                }
                _ => {}
            }
        }
        let transport = format!(
            "{{\"state\":\"{}\",\"position_ms\":{},\"item\":{}}}",
            engine.state.as_str(),
            engine.position_ms,
            engine
                .current_track()
                .map(|track| track.to_json())
                .unwrap_or_else(|| "null".into())
        );
        let _ = app.emit("transport", transport);
        let _ = app.emit("snapshot", engine.snapshot().to_json());
    }

    response
}

/// 返回当前输出流的采样率与位深。
#[tauri::command]
fn audio_status(state: State<'_, AppState>) -> String {
    // USB 直驱不经过共享 AudioHandle：输出流是否活跃要直接看直驱会话。
    if usb_direct::active() {
        let engine = state.engine();
        return format!(
            "{{\"available\":true,\"active\":true,\"position_ms\":{},\"underruns\":0,\"path\":\"\",\"stream_rate\":{},\"stream_bits\":{},\"exclusive\":true}}",
            engine.position_ms, engine.config.stream_rate, engine.config.stream_bits
        );
    }
    match state.audio() {
        Some(audio) => {
            let info = audio.stream_info();
            format!(
                "{{\"available\":true,\"active\":{},\"position_ms\":{},\"underruns\":{},\"path\":{},\"stream_rate\":{},\"stream_bits\":{},\"exclusive\":{}}}",
                audio.is_active(),
                audio.position_ms(),
                audio.underruns(),
                entropy_ipc::json_string(audio.loaded_path().as_deref().unwrap_or("")),
                info.sample_rate,
                info.bit_depth,
                info.exclusive
            )
        }
        None => {
            "{\"available\":false,\"active\":false,\"position_ms\":0,\"underruns\":0,\"path\":\"\"}"
                .into()
        }
    }
}

/// USB 直驱能力 / 状态（设备、授权、协议、支持的采样率与位深）。
#[tauri::command(async)]
fn usb_direct_status() -> Result<serde_json::Value, String> {
    usb_direct::status()
}

/// 请求 USB DAC 的访问授权（直驱前置条件）。
#[tauri::command(async)]
fn usb_direct_request_permission() -> Result<serde_json::Value, String> {
    usb_direct::request_permission()
}

/// 直驱链路诊断：端点、协商格式、时钟回读、缓冲水位与传输状态。
#[tauri::command(async)]
fn usb_direct_diagnostics() -> Result<serde_json::Value, String> {
    usb_direct::diagnostics()
}

/// 清空连续失败熔断并立即重试直驱；播放中会按新结果重建输出链路。
#[tauri::command(async)]
fn usb_direct_retry(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let status = usb_direct::retry()?;
    if let Some(audio) = state.audio() {
        let mut engine = state.engine();
        if engine.state == PlaybackState::Playing {
            sync_audio(&mut engine, &audio, true);
        }
        let snapshot = engine.snapshot().to_json();
        drop(engine);
        let _ = app.emit("snapshot", snapshot);
    }
    Ok(status)
}

/// DAC 音量：hardware / fixed 走 DAC 硬件，digital 由应用侧处理。
#[tauri::command(async)]
fn usb_direct_set_volume(mode: String, db: f64) -> Result<serde_json::Value, String> {
    usb_direct::set_volume(&mode, db)
}

/// 开关 USB 直驱；播放中立即按新策略重开或回退共享。
#[tauri::command(async)]
fn usb_direct_set_enabled(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<serde_json::Value, String> {
    usb_direct::set_enabled(enabled);
    if enabled {
        // 清除失败记录后先探测一次；未连接 / 未授权时保持共享输出。
        let _ = usb_direct::status();
    }
    if let Some(audio) = state.audio() {
        let mut engine = state.engine();
        if engine.state == PlaybackState::Playing {
            sync_audio(&mut engine, &audio, true);
        } else {
            audio.close_stream();
            engine.set_dsd_status(None, 0, None);
            engine.set_stream_status(48_000, 16, false);
            engine.set_stream_active(false);
        }
        // 开关直驱会改变真实输出端口 / 采样率 / 位深：立即推一帧快照，
        // 信号路径与设置页无需等到下一次切歌才刷新。
        let snapshot = engine.snapshot().to_json();
        drop(engine);
        let _ = app.emit("snapshot", snapshot);
    }
    usb_direct::status()
}

/// 链路状态与诊断：共享输出的真实状态 + USB 直驱链路状态。
#[tauri::command(async)]
fn link_diagnostics(state: State<'_, AppState>) -> String {
    // 系统真实路由（扬声器 / 蓝牙 / USB）优先于音频后端枚举名，避免链路页显示旧 DAC 名。
    let routed_name = {
        let engine = state.engine();
        engine.config.device_name.clone()
    };
    let shared = match state.audio() {
        Some(audio) => {
            let info = audio.stream_info();
            let device_name = if routed_name.is_empty() || routed_name == "默认输出设备" {
                audio.device_name()
            } else {
                routed_name.clone()
            };
            format!(
                concat!(
                    "{{\"deviceName\":{},\"active\":{},\"sampleRate\":{},\"bitDepth\":{},",
                    "\"exclusive\":{},\"underruns\":{},\"positionMs\":{},\"loadedPath\":{},\"lastError\":{}}}"
                ),
                entropy_ipc::json_string(&device_name),
                audio.is_active(),
                info.sample_rate,
                info.bit_depth,
                info.exclusive,
                audio.underruns(),
                audio.position_ms(),
                entropy_ipc::json_string(audio.loaded_path().as_deref().unwrap_or("")),
                entropy_ipc::json_string(&audio.last_error()),
            )
        }
        None => concat!(
            "{\"deviceName\":\"\",\"active\":false,\"sampleRate\":0,\"bitDepth\":0,",
            "\"exclusive\":false,\"underruns\":0,\"positionMs\":0,\"loadedPath\":\"\",\"lastError\":\"音频后端未启动\"}"
        )
        .to_string(),
    };
    let mut direct = usb_direct::diagnostics().unwrap_or_else(|error| {
        serde_json::json!({ "state": "unavailable", "reason": error })
    });
    // 直驱运行时把真实 DAC 名一并带回：信号路径 / 链路页可直接显示当前输出端口，
    // 不再回退到上一次的旧设备名。
    if let Some(object) = direct.as_object_mut() {
        if object.get("state").and_then(|value| value.as_str()) == Some("streaming") {
            object.insert(
                "deviceName".into(),
                serde_json::Value::String(routed_name.clone()),
            );
        }
    }
    format!("{{\"shared\":{},\"direct\":{}}}", shared, direct)
}

/// 返回实时频谱的 24 段能量。
#[tauri::command]
fn spectrum_bars(state: State<'_, AppState>) -> String {
    let bars = state.audio().map(|audio| audio.spectrum()).unwrap_or_default();
    let values: Vec<String> = bars.iter().map(|value| format!("{value:.3}")).collect();
    format!("{{\"ok\":true,\"bars\":[{}]}}", values.join(","))
}

/// 探测单个音频文件的元数据。
#[tauri::command(async)]
fn probe_media(path: String) -> String {
    match probe(&path) {
        Ok(info) => entropy_ipc::ok_data(&info.to_json()),
        Err(error) => decode_error(&error),
    }
}

/// 只读取内嵌歌词，常见格式走毫秒级元数据解析，其他格式回退 ffprobe。
#[tauri::command(async)]
fn read_embedded_lyrics(path: String) -> String {
    match entropy_decoder::read_embedded_lyrics(&path) {
        Some(lyrics) => serde_json::json!({ "ok": true, "lyrics": lyrics }).to_string(),
        None => "{\"ok\":true,\"lyrics\":null}".into(),
    }
}

/// 解码音频片段并返回峰值统计。
#[tauri::command(async)]
fn decode_media_preview(path: String, seconds: Option<f32>) -> String {
    match decode_preview(&path, seconds.unwrap_or(3.0)) {
        Ok(stats) => entropy_ipc::ok_data(&stats.to_json()),
        Err(error) => decode_error(&error),
    }
}

/// 按 CUE 分轨打开对应的音频区间。
fn open_cue_media(state: State<'_, AppState>, path: &str) -> String {
    let tracks = match expand_cue(Path::new(path)) {
        Ok(tracks) if !tracks.is_empty() => tracks,
        Ok(_) => {
            return entropy_ipc::error_json(&EngineError::new(
                ErrorCode::PathUnreadable,
                "CUE 中没有可播放音轨",
            ))
        }
        Err(message) => {
            return entropy_ipc::error_json(&EngineError::new(ErrorCode::PathUnreadable, message))
        }
    };
    let first = tracks[0].clone();
    let start = first.cue_start_ms.unwrap_or(0);
    let audio = state.audio();
    let mut engine = state.engine();
    for track in tracks {
        engine.insert_external_track(track);
    }
    let params = format!("{{\"track_id\":\"{}\"}}", first.id);
    let response = entropy_ipc::dispatch(&mut engine, "engine.open", &params);
    if is_ok_envelope(&response) {
        if let Some(audio) = audio {
            if audio.load(&first.path, start).is_ok() {
                audio.set_gain_db(effective_gain_db(engine.volume_db));
                audio.play();
            } else {
                audio.close_stream();
            }
        }
    }
    response
}

/// 打开音频文件（含 SACD 镜像）并播放。
#[tauri::command(async)]
fn open_media(state: State<'_, AppState>, path: String) -> String {
    if has_extension(Path::new(&path), "cue") {
        return open_cue_media(state, &path);
    }
    if has_extension(Path::new(&path), "iso") {
        let mut expanded = match expand_sacd(Path::new(&path)) {
            Ok(tracks) if !tracks.is_empty() => tracks,
            Ok(_) => {
                return decode_error(&DecodeError::new(
                    ErrorCode::FormatUnsupported,
                    "SACD 镜像没有可用曲目",
                ))
            }
            Err(error) => return decode_error(&error),
        };
        let first = expanded.remove(0);
        let id = first.id.clone();
        let audio = state.audio();
        let mut engine = state.engine();
        engine.insert_external_track(first);
        let params = format!("{{\"track_id\":\"{id}\"}}");
        let response = entropy_ipc::dispatch(&mut engine, "engine.open", &params);
        if is_ok_envelope(&response) {
            if let Some(audio) = audio {
                sync_audio(&mut engine, &audio, true);
            }
        }
        return response;
    }
    match probe(&path) {
        Ok(info) => {
            let id = stable_track_id(&path);
            let track = info.to_track(&id, &path);
            let audio = state.audio();
            let mut engine = state.engine();
            engine.insert_external_track(track);
            let params = format!("{{\"track_id\":\"{id}\"}}");
            let response = entropy_ipc::dispatch(&mut engine, "engine.open", &params);
            if is_ok_envelope(&response) {
                if let Some(audio) = audio {
                    sync_audio(&mut engine, &audio, true);
                }
            }
            response
        }
        Err(error) => decode_error(&error),
    }
}

/// 弹出文件选择器并打开所选文件。
#[cfg(desktop)]
#[tauri::command(async)]
fn pick_and_open(state: State<'_, AppState>) -> Option<String> {
    let file = rfd::FileDialog::new()
        .set_title("打开音频文件")
        .add_filter("音频", AUDIO_EXTENSIONS)
        .pick_file()?;
    Some(open_media(state, file.display().to_string()))
}

/// 移动端不支持文件选择器，返回空。
#[cfg(mobile)]
#[tauri::command(async)]
fn pick_and_open(_state: State<'_, AppState>) -> Option<String> {
    None
}

/* ---------------- 局域网媒体（NAS / WebDAV / SMB） ---------------- */

/// 局域网服务器的稳定曲目 id：同一服务器 + 路径每次启动保持一致。
fn lan_track_id(server_id: &str, path: &str) -> String {
    let base = stable_track_id(&format!("{server_id}:{path}"));
    format!("lan-{}", &base[5..])
}

fn lan_error(message: &str) -> String {
    entropy_ipc::error_json(&EngineError::new(ErrorCode::PathUnreadable, message))
}

/// 远程曲目默认元数据（未探测前）：按扩展名给一个保守的 PCM 规格。
fn lan_default_track(id: &str, server_id: &str, remote_path: &str, url: &str) -> Track {
    let name = Path::new(remote_path)
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_else(|| remote_path.to_string());
    let title = Path::new(&name)
        .file_stem()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_else(|| name.clone());
    let container = Path::new(&name)
        .extension()
        .map(|value| value.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let _ = server_id;
    let format = AudioFormat {
        container,
        codec: String::new(),
        sample_rate: 44_100,
        bit_depth: 16,
        channels: 2,
        is_dsd: false,
        dsd_rate: None,
        bitrate: None,
        lossless: true,
    };
    let mut track = Track::new(id, &title, "", "", 0, format);
    track.path = url.to_string();
    track
}

#[tauri::command]
fn lan_servers() -> String {
    lan::servers_json()
}

/// 开始扫描局域网 SMB 服务器（后台线程，前端轮询状态看进度）。
#[tauri::command(async)]
fn lan_discover_start() -> String {
    match lan::discover_start() {
        Ok(()) => "{\"ok\":true}".into(),
        Err(message) => format!("{{\"ok\":false,\"message\":{}}}", entropy_ipc::json_string(&message)),
    }
}

#[tauri::command]
fn lan_discover_status() -> String {
    lan::discover_status_json()
}

/// 列出某台 SMB 主机的共享（局域网发现后直接浏览，无需先保存服务器）。
#[tauri::command(async)]
fn lan_smb_shares(host: String, port: u16) -> String {
    match lan::smb_shares(&host, port, "", "") {
        Ok(shares) => {
            let items: Vec<String> = shares
                .iter()
                .map(|(name, comment)| {
                    format!(
                        "{{\"name\":{},\"comment\":{}}}",
                        entropy_ipc::json_string(name),
                        entropy_ipc::json_string(comment)
                    )
                })
                .collect();
            format!("{{\"ok\":true,\"shares\":[{}]}}", items.join(","))
        }
        Err(message) => format!("{{\"ok\":false,\"message\":{}}}", entropy_ipc::json_string(&message)),
    }
}

/// 快速添加：识别主机可用的协议与共享，免去手填端口 / 路径。
#[tauri::command(async)]
fn lan_probe(payload: String) -> String {
    #[derive(serde::Deserialize)]
    struct ProbePayload {
        address: String,
        #[serde(default)]
        username: String,
        #[serde(default)]
        password: String,
    }
    let Ok(payload) = serde_json::from_str::<ProbePayload>(&payload) else {
        return lan_error("参数格式错误");
    };
    match lan::probe(&payload.address, &payload.username, &payload.password) {
        Ok(candidates) => {
            let items: Vec<String> = candidates
                .iter()
                .map(|item| {
                    let shares: Vec<String> = item
                        .shares
                        .iter()
                        .map(|name| entropy_ipc::json_string(name))
                        .collect();
                    format!(
                        "{{\"protocol\":{},\"host\":{},\"port\":{},\"path\":{},\"shares\":[{}],\"note\":{}}}",
                        entropy_ipc::json_string(&item.protocol),
                        entropy_ipc::json_string(&item.host),
                        item.port,
                        entropy_ipc::json_string(&item.path),
                        shares.join(","),
                        entropy_ipc::json_string(&item.note)
                    )
                })
                .collect();
            format!("{{\"ok\":true,\"candidates\":[{}]}}", items.join(","))
        }
        Err(message) => lan_error(&message),
    }
}

/// 主机连通性诊断：返回路由与关键端口的尝试结果（添加失败时展示原因）。
#[tauri::command(async)]
fn lan_diagnose(host: String) -> String {
    let lines: Vec<String> = lan::diagnose(&host)
        .iter()
        .map(|(label, ok, detail)| {
            format!(
                "{{\"label\":{},\"ok\":{},\"detail\":{}}}",
                entropy_ipc::json_string(label),
                ok,
                entropy_ipc::json_string(detail)
            )
        })
        .collect();
    format!("{{\"ok\":true,\"lines\":[{}]}}", lines.join(","))
}

/// 递归收集目录下的音频文件（播放全部 / 加入队列）。
#[tauri::command(async)]
fn lan_collect(server_id: String, path: String) -> String {
    match lan::collect_audio(&server_id, &path) {
        Ok(paths) => {
            let items: Vec<String> = paths
                .iter()
                .map(|item| entropy_ipc::json_string(item))
                .collect();
            format!("{{\"ok\":true,\"paths\":[{}]}}", items.join(","))
        }
        Err(message) => lan_error(&message),
    }
}

/// 把远程曲目加入当前播放队列（曲库「入队」的远程版本）。
#[tauri::command(async)]
fn lan_enqueue(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    server_id: String,
    paths: Vec<String>,
) -> String {
    if paths.is_empty() {
        return lan_error("没有可加入队列的歌曲");
    }
    let mut ids = Vec::with_capacity(paths.len());
    let mut pairs: Vec<(String, String)> = Vec::with_capacity(paths.len());
    let mut engine = state.engine();
    for remote_path in &paths {
        let Ok(url) = lan::prepare_stream(&server_id, remote_path) else {
            return lan_error("无法准备远程流");
        };
        let id = lan_track_id(&server_id, remote_path);
        engine.insert_external_track(lan_default_track(&id, &server_id, remote_path, &url));
        ids.push(id.clone());
        pairs.push((id, url));
    }
    let before_len = engine.snapshot().queue.len();
    let snapshot = engine.append_to_queue(&ids);
    drop(engine);
    let _ = app.emit("snapshot", snapshot.to_json());
    let added = snapshot.queue.len().saturating_sub(before_len);
    // 后台补探测：让播放列表里的远程曲目显示真实标题 / 时长 / 规格。
    if !pairs.is_empty() {
        let handle = app.clone();
        std::thread::spawn(move || {
            let mut probed = 0usize;
            for (id, url) in pairs {
                let Ok(info) = probe(&url) else { continue };
                let state = handle.state::<AppState>();
                let mut engine = state.engine();
                engine.insert_external_track(info.to_track(&id, &url));
                drop(engine);
                probed += 1;
                if probed % 4 == 0 {
                    let _ = handle.emit("tracks_updated", "{}");
                }
            }
            let _ = handle.emit("tracks_updated", "{}");
        });
    }
    format!("{{\"ok\":true,\"added\":{}}}", ids.len())
}

/// 按 id 批量取曲目元数据（远程队列补全标题 / 艺术家 / 时长）。
#[tauri::command]
fn tracks_meta(state: State<'_, AppState>, track_ids: Vec<String>) -> String {
    let engine = state.engine();
    let tracks: Vec<String> = track_ids
        .iter()
        .filter_map(|id| engine.track_by_id(id))
        .map(|track| track.to_json_lite())
        .collect();
    format!("{{\"ok\":true,\"tracks\":[{}]}}", tracks.join(","))
}

#[tauri::command(async)]
fn lan_add_server(payload: String) -> String {
    match lan::add_server(&payload) {
        Ok(server) => format!(
            "{{\"ok\":true,\"id\":{},\"name\":{}}}",
            entropy_ipc::json_string(&server.id),
            entropy_ipc::json_string(&server.name)
        ),
        Err(message) => format!("{{\"ok\":false,\"message\":{}}}", entropy_ipc::json_string(&message)),
    }
}

#[tauri::command(async)]
fn lan_remove_server(id: String) -> String {
    match lan::remove_server(&id) {
        Ok(()) => "{\"ok\":true}".into(),
        Err(message) => format!("{{\"ok\":false,\"message\":{}}}", entropy_ipc::json_string(&message)),
    }
}

#[tauri::command(async)]
fn lan_list(server_id: String, path: String) -> String {
    match lan::list(&server_id, &path) {
        Ok(entries) => {
            let items: Vec<String> = entries
                .iter()
                .map(|entry| {
                    format!(
                        "{{\"name\":{},\"path\":{},\"isDir\":{},\"size\":{}}}",
                        entropy_ipc::json_string(&entry.name),
                        entropy_ipc::json_string(&entry.path),
                        entry.is_dir,
                        entry.size
                    )
                })
                .collect();
            format!("{{\"ok\":true,\"entries\":[{}]}}", items.join(","))
        }
        Err(message) => format!("{{\"ok\":false,\"message\":{}}}", entropy_ipc::json_string(&message)),
    }
}

/// 播放局域网目录中的一首歌：注册整目录为播放队列，当前曲目做完整探测。
#[tauri::command(async)]
fn lan_play(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    server_id: String,
    paths: Vec<String>,
    start: usize,
) -> String {
    if paths.is_empty() {
        return lan_error("没有可播放的歌曲");
    }
    let start = start.min(paths.len() - 1);
    // 先把所有路径注册成流代理 URL：探测线程与播放共用，避免重复建 token。
    let mut urls = Vec::with_capacity(paths.len());
    for remote_path in &paths {
        match lan::prepare_stream(&server_id, remote_path) {
            Ok(url) => urls.push(url),
            Err(message) => return lan_error(&message),
        }
    }
    let current_url = urls[start].clone();
    let current_id = lan_track_id(&server_id, &paths[start]);
    // 当前曲目先探测：拿到真实采样率 / 位深 / 时长后再开流。
    let current_track = match probe(&current_url) {
        Ok(info) => info.to_track(&current_id, &current_url),
        Err(error) => return decode_error(&error),
    };
    let audio = state.audio();
    let mut engine = state.engine();
    let mut ids: Vec<String> = Vec::with_capacity(paths.len());
    for (index, remote_path) in paths.iter().enumerate() {
        let id = lan_track_id(&server_id, remote_path);
        if index != start {
            engine.insert_external_track(lan_default_track(
                &id,
                &server_id,
                remote_path,
                &urls[index],
            ));
        }
        ids.push(id);
    }
    engine.insert_external_track(current_track);
    if ids.len() > 1 {
        let _ = engine.set_queue(&ids, Some(&ids[start]));
    }
    let params = format!(
        "{{\"track_id\":{}}}",
        entropy_ipc::json_string(&ids[start])
    );
    let response = entropy_ipc::dispatch(&mut engine, "engine.open", &params);
    if is_ok_envelope(&response) {
        if let Some(audio) = audio {
            sync_audio(&mut engine, &audio, true);
        }
    }
    drop(engine);
    // 远程起播没有走本地 play 命令，这里主动推一帧完整快照，
    // 让播放页、队列与锁屏立即拿到远程曲目（否则会停留在「未在播放」）。
    let _ = app.emit("snapshot", state.engine().snapshot().to_json());
    // 后台补齐其余曲目的真实规格：自动切歌时按正确采样率开流。
    if paths.len() > 1 {
        let handle = app.clone();
        let server = server_id.clone();
        let list = paths.clone();
        let url_list = urls.clone();
        std::thread::spawn(move || {
            // 从当前曲目的下一首开始补探测：自动切歌最可能先用到下一首，
            // 按顺序探测能最大化「切歌时规格已就绪」的概率。
            let total = list.len();
            let order = (1..total).map(|offset| (start + offset) % total);
            let mut probed = 0usize;
            for index in order {
                if index == start {
                    continue;
                }
                let Some(url) = url_list.get(index) else { continue };
                let Ok(info) = probe(url) else { continue };
                let id = lan_track_id(&server, &list[index]);
                let state = handle.state::<AppState>();
                let audio = state.audio();
                let mut engine = state.engine();
                let playing_id = engine.current_track().map(|track| track.id.clone());
                engine.insert_external_track(info.to_track(&id, url));
                if playing_id.as_deref() == Some(id.as_str())
                    && engine.state == PlaybackState::Playing
                {
                    if let Some(audio) = audio {
                        sync_audio(&mut engine, &audio, true);
                    }
                }
                drop(engine);
                // 每探测 4 首通知一次前端刷新队列元数据，避免 42 次 IPC。
                probed += 1;
                if probed % 4 == 0 {
                    let _ = handle.emit("tracks_updated", "{}");
                }
            }
            let _ = handle.emit("tracks_updated", "{}");
        });
    }
    response
}

/* ---------------- DLNA 投送 ---------------- */

/// 搜索局域网内的 DLNA 渲染器（电视 / 音箱 / 功放）。
#[tauri::command(async)]
fn dlna_discover() -> String {
    let devices = dlna::discover(4500);
    let items: Vec<String> = devices
        .iter()
        .map(|device| {
            format!(
                "{{\"name\":{},\"controlUrl\":{},\"location\":{}}}",
                entropy_ipc::json_string(&device.name),
                entropy_ipc::json_string(&device.control_url),
                entropy_ipc::json_string(&device.location)
            )
        })
        .collect();
    format!("{{\"ok\":true,\"devices\":[{}]}}", items.join(","))
}

/// 手动添加 DLNA 设备：输入 IP 或设备描述地址，返回可用的渲染器。
#[tauri::command(async)]
fn dlna_probe(target: String) -> String {
    let devices = dlna::probe(&target);
    let items: Vec<String> = devices
        .iter()
        .map(|device| {
            format!(
                "{{\"name\":{},\"controlUrl\":{},\"location\":{}}}",
                entropy_ipc::json_string(&device.name),
                entropy_ipc::json_string(&device.control_url),
                entropy_ipc::json_string(&device.location)
            )
        })
        .collect();
    format!("{{\"ok\":true,\"devices\":[{}]}}", items.join(","))
}

/// 把当前曲目推送到指定 DLNA 渲染器并开始播放。
#[tauri::command(async)]
fn dlna_cast(
    state: State<'_, AppState>,
    control_url: String,
    title: String,
    mime: Option<String>,
) -> String {
    let (path, fallback_title) = {
        let engine = state.engine();
        match engine.current_track() {
            Some(track) => (track.path.clone(), track.title.clone()),
            None => return lan_error("请先播放一首歌，再推送到 DLNA 设备"),
        }
    };
    let url = match lan::lan_url_for(&path) {
        Ok(url) => url,
        Err(message) => return lan_error(&message),
    };
    let name = if title.trim().is_empty() {
        fallback_title
    } else {
        title
    };
    let mime = mime
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "audio/mpeg".into());
    if let Err(message) = dlna::cast(&control_url, &url, &name, &mime) {
        return lan_error(&message);
    }
    // 推送成功后暂停本地输出：避免本机与渲染器同时出声。
    let audio = state.audio();
    let mut engine = state.engine();
    let _ = engine.pause();
    if let Some(audio) = audio {
        sync_audio(&mut engine, &audio, false);
    }
    "{\"ok\":true}".into()
}

/* ---------------- 曲库：真实导入与目录扫描 ---------------- */

/// 把整库曲目序列化为返回 JSON。
fn library_json(engine: &Engine, extra: &str) -> String {
    library_payload(extra, engine.all_tracks(), &[])
}

/// 曲库命令的统一返回：只回传新增 / 变化的曲目与已删除 id。
/// 大曲库执行扫描 / 删除后不再重复序列化整库（含歌词）造成 IPC 卡顿。
fn library_payload(extra: &str, tracks: &[Track], removed_ids: &[String]) -> String {
    let json: Vec<String> = tracks.iter().map(|track| track.to_json_lite()).collect();
    let removed: Vec<String> = removed_ids
        .iter()
        .map(|id| entropy_ipc::json_string(id))
        .collect();
    format!(
        "{{\"ok\":true{extra},\"tracks\":[{}],\"removed_ids\":[{}]}}",
        json.join(","),
        removed.join(",")
    )
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScanOptions {
    formats: Vec<String>,
    excludes: Vec<String>,
    include_hidden: bool,
    max_depth: usize,
    skip_existing: bool,
    /// 小于该字节数的歌曲跳过（参考图：不扫描 500KB 以下）。
    #[serde(default)]
    min_file_size: u64,
    /// 短于该时长的歌曲跳过（参考图：不扫描 60 秒以下）。
    #[serde(default)]
    min_duration_ms: u64,
    /// 扫描时根据 .m3u 文件创建歌单。
    #[serde(default)]
    create_playlists: bool,
    /// 并行扫描文件。
    #[serde(default)]
    parallel: bool,
}

impl Default for ScanOptions {
    fn default() -> Self {
        Self {
            formats: AUDIO_EXTENSIONS.iter().map(|ext| ext.to_string()).collect(),
            excludes: vec!["@eadir".into(), "._temp".into(), "*sample*".into()],
            include_hidden: false,
            max_depth: 8,
            skip_existing: true,
            min_file_size: 0,
            min_duration_ms: 0,
            create_playlists: false,
            parallel: true,
        }
    }
}

/* ---------------- CUE 表解析：逐轨 INDEX 01 定位 ---------------- */

#[derive(Debug, Clone)]
struct CueTrackInfo {
    number: u16,
    title: String,
    performer: String,
    start_ms: u64,
    audio: PathBuf,
}

#[derive(Debug, Clone, Default)]
struct CueSheetInfo {
    album: String,
    performer: String,
    tracks: Vec<CueTrackInfo>,
}

/// 判断路径扩展名是否匹配（忽略大小写）。
fn has_extension(path: &Path, wanted: &str) -> bool {
    path.extension()
        .and_then(|value| value.to_str())
        .map(|value| value.eq_ignore_ascii_case(wanted))
        .unwrap_or(false)
}

/// 依次按 UTF-8、GBK 读取文本文件。
fn read_text_flexible(path: &Path) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    match std::str::from_utf8(&bytes) {
        Ok(text) => Some(text.trim_start_matches('\u{feff}').to_string()),
        Err(_) => {
            let (text, _, _) = encoding_rs::GBK.decode(&bytes);
            Some(text.into_owned())
        }
    }
}

/// 把 CUE 的 mm:ss:ff 时间转换为毫秒。
fn cue_time_ms(raw: &str) -> Option<u64> {
    let mut parts = raw.trim().split(':');
    let minutes: u64 = parts.next()?.trim().parse().ok()?;
    let seconds: u64 = parts.next()?.trim().parse().ok()?;
    let frames: u64 = parts.next().unwrap_or("0").trim().parse().ok()?;
    Some((minutes * 60 + seconds) * 1000 + frames * 1000 / 75)
}

/// 去掉 CUE 字段两端的引号。
fn unquote(value: &str) -> String {
    let trimmed = value.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 2 && bytes[0] == b'"' && bytes[bytes.len() - 1] == b'"' {
        trimmed[1..trimmed.len() - 1].to_string()
    } else {
        trimmed.to_string()
    }
}

/// 从 CUE 的 FILE 行提取纯文件名。
fn cue_file_name(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix('"') {
        if let Some(end) = rest.find('"') {
            return rest[..end].to_string();
        }
    }
    trimmed
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_string()
}

/// 把 CUE 内的相对路径解析为绝对路径。
fn cue_audio_path(cue_dir: &Path, raw: &str) -> PathBuf {
    let cleaned = raw.replace('\\', "/");
    let candidate = PathBuf::from(&cleaned);
    let path = if candidate.is_absolute() {
        candidate
    } else {
        cue_dir.join(candidate)
    };
    if path.is_file() {
        return path;
    }
    // Android 文件系统区分大小写：CUE 里的文件名大小写与真实文件不一致时，
    // 在所在目录 / CUE 目录中按文件名忽略大小写找回，否则整张专辑会被当成一首。
    let file_name = path
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_default();
    if !file_name.is_empty() {
        let mut dirs = Vec::new();
        if let Some(parent) = path.parent() {
            dirs.push(parent.to_path_buf());
        }
        dirs.push(cue_dir.to_path_buf());
        for dir in dirs {
            if let Ok(entries) = std::fs::read_dir(&dir) {
                for entry in entries.flatten() {
                    if entry
                        .file_name()
                        .to_string_lossy()
                        .eq_ignore_ascii_case(&file_name)
                    {
                        return entry.path();
                    }
                }
            }
        }
    }
    path
}

/// 追加一条 CUE 分轨到结果列表。
fn push_cue_track(
    tracks: &mut Vec<CueTrackInfo>,
    audio: &Option<PathBuf>,
    number: u16,
    title: &str,
    performer: &str,
    index01: Option<u64>,
    index00: Option<u64>,
) {
    let (Some(audio), Some(start)) = (audio.as_ref(), index01.or(index00)) else {
        return;
    };
    if number == 0 {
        return;
    }
    tracks.push(CueTrackInfo {
        number,
        title: title.trim().to_string(),
        performer: performer.trim().to_string(),
        start_ms: start,
        audio: audio.clone(),
    });
}

/// 解析 CUE 文件并提取分轨信息。
fn parse_cue(path: &Path) -> Option<CueSheetInfo> {
    let text = read_text_flexible(path)?;
    let cue_dir = path.parent().unwrap_or(Path::new("."));
    let mut sheet = CueSheetInfo::default();
    let mut audio: Option<PathBuf> = None;
    let mut in_track = false;
    let mut number = 0u16;
    let mut title = String::new();
    let mut performer = String::new();
    let mut index00: Option<u64> = None;
    let mut index01: Option<u64> = None;
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        let mut parts = line.splitn(2, char::is_whitespace);
        let command = parts.next().unwrap_or("").to_ascii_uppercase();
        let rest = parts.next().unwrap_or("").trim();
        match command.as_str() {
            "FILE" => {
                push_cue_track(&mut sheet.tracks, &audio, number, &title, &performer, index01, index00);
                in_track = false;
                number = 0;
                title.clear();
                performer.clear();
                index00 = None;
                index01 = None;
                audio = Some(cue_audio_path(cue_dir, &cue_file_name(rest)));
            }
            "TRACK" => {
                push_cue_track(&mut sheet.tracks, &audio, number, &title, &performer, index01, index00);
                in_track = true;
                number = rest
                    .split_whitespace()
                    .next()
                    .and_then(|value| value.parse().ok())
                    .unwrap_or(0);
                title.clear();
                performer.clear();
                index00 = None;
                index01 = None;
            }
            "TITLE" => {
                if in_track {
                    title = unquote(rest);
                } else {
                    sheet.album = unquote(rest);
                }
            }
            "PERFORMER" => {
                if in_track {
                    performer = unquote(rest);
                } else {
                    sheet.performer = unquote(rest);
                }
            }
            "INDEX" => {
                let mut fields = rest.split_whitespace();
                let kind = fields.next().unwrap_or("");
                if let Some(time) = fields.next().and_then(cue_time_ms) {
                    // 兼容 INDEX 1 / INDEX 01 / INDEX 0 三种写法。
                    let index: u32 = kind.trim_start_matches('0').parse().unwrap_or(0);
                    if index == 1 {
                        index01 = Some(time);
                    } else if kind == "0" || kind == "00" {
                        index00 = Some(time);
                    }
                }
            }
            _ => {}
        }
    }
    push_cue_track(&mut sheet.tracks, &audio, number, &title, &performer, index01, index00);
    Some(sheet)
}

/// 把 CUE 展开为逐轨曲目列表。
fn expand_cue(cue_path: &Path) -> Result<Vec<Track>, String> {
    let sheet = parse_cue(cue_path).ok_or_else(|| "CUE 解析失败".to_string())?;
    if sheet.tracks.is_empty() {
        return Err("CUE 中没有可用音轨".into());
    }
    let mut probes: std::collections::HashMap<PathBuf, entropy_decoder::ProbeInfo> =
        std::collections::HashMap::new();
    let mut tracks = Vec::new();
    for (index, info) in sheet.tracks.iter().enumerate() {
        if !info.audio.is_file() {
            continue;
        }
        if !probes.contains_key(&info.audio) {
            let Ok(probe_info) = probe(&info.audio) else {
                continue;
            };
            probes.insert(info.audio.clone(), probe_info);
        }
        let probe_info = &probes[&info.audio];
        let next_start = sheet.tracks[index + 1..]
            .iter()
            .find(|item| item.audio == info.audio)
            .map(|item| item.start_ms);
        let duration = match next_start {
            Some(next) => next.saturating_sub(info.start_ms),
            None => probe_info.duration_ms.saturating_sub(info.start_ms),
        };
        if duration == 0 {
            continue;
        }
        let display = info.audio.display().to_string();
        let id = stable_track_id(&format!(
            "{}#{}#cue{}",
            cue_path.display(),
            info.audio.display(),
            info.number
        ));
        let mut track = probe_info.to_track(&id, &display);
        if !info.title.is_empty() {
            track.title = info.title.clone();
        }
        track.artist = if !info.performer.is_empty() {
            info.performer.clone()
        } else if !sheet.performer.is_empty() {
            sheet.performer.clone()
        } else {
            track.artist
        };
        if !sheet.album.is_empty() {
            track.album = sheet.album.clone();
        }
        track.duration_ms = duration;
        track.cue_index = Some(info.number);
        track.cue_start_ms = Some(info.start_ms);
        track.cue_sheet = Some(cue_path.display().to_string());
        tracks.push(track);
    }
    if tracks.is_empty() {
        Err("CUE 引用的音频不可读".into())
    } else {
        Ok(tracks)
    }
}

/// 归一化路径写法，便于跨平台比较。
fn normalize_media_path(value: &str) -> String {
    value.replace('\\', "/").to_lowercase()
}

/// CUE / SACD 展开后，清理旧版本按整文件入库的单条记录，避免“整轨 + 逐轨”重复。
/// 返回被清理的旧记录 id，调用方需要同步从 SQLite 索引删除。
fn remove_whole_file_entries(engine: &mut Engine, tracks: &[Track]) -> Vec<String> {
    let ids: Vec<String> = tracks
        .iter()
        .filter(|track| track.cue_index.is_some())
        .map(|track| stable_track_id(&track.path))
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    if !ids.is_empty() {
        let _ = engine.remove_tracks(&ids);
    }
    ids
}

/// 展开一批路径：CUE 逐轨优先，CUE 引用的整轨文件不再重复入库。
fn expand_media_paths(paths: Vec<PathBuf>) -> (Vec<Track>, usize) {
    let mut failed = 0usize;
    let mut cue_tracks = Vec::new();
    let mut referenced = HashSet::new();
    for path in &paths {
        if !has_extension(path, "cue") {
            continue;
        }
        match expand_cue(path) {
            Ok(tracks) => {
                for track in &tracks {
                    referenced.insert(normalize_media_path(&track.path));
                }
                cue_tracks.extend(tracks);
            }
            Err(_) => failed += 1,
        }
    }
    let mut tracks = Vec::new();
    for path in &paths {
        if has_extension(path, "cue") || referenced.contains(&normalize_media_path(&path.display().to_string())) {
            continue;
        }
        if has_extension(path, "iso") {
            match expand_sacd(path) {
                Ok(mut expanded) => tracks.append(&mut expanded),
                Err(_) => failed += 1,
            }
            continue;
        }
        let display = path.display().to_string();
        match probe(path) {
            Ok(info) => tracks.push(info.to_track(&stable_track_id(&display), &display)),
            Err(_) => failed += 1,
        }
    }
    tracks.extend(cue_tracks);
    (tracks, failed)
}

/// 递归收集受支持的音频文件路径。
fn collect_audio_files(root: &Path, options: &ScanOptions, depth: usize, out: &mut Vec<PathBuf>) {
    if depth > options.max_depth || out.len() >= 50_000 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    let excludes: Vec<String> = options
        .excludes
        .iter()
        .map(|value| value.replace('*', "").trim().to_lowercase())
        .filter(|value| !value.is_empty())
        .collect();
    let formats: Vec<String> = options
        .formats
        .iter()
        .map(|value| value.trim().trim_start_matches('.').to_lowercase())
        .collect();
    for entry in entries.flatten() {
        if out.len() >= 50_000 {
            return;
        }
        let path = entry.path();
        let name = path
            .file_name()
            .map(|value| value.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        if !options.include_hidden && name.starts_with('.') {
            continue;
        }
        if excludes.iter().any(|exclude| name.contains(exclude)) {
            continue;
        }
        if path.is_dir() {
            if name == "@eadir" {
                continue;
            }
            collect_audio_files(&path, options, depth + 1, out);
        } else if let Some(ext) = path.extension().and_then(|value| value.to_str()) {
            let ext = ext.to_lowercase();
            let allowed = ext == "cue"
                || if formats.is_empty() {
                    AUDIO_EXTENSIONS.contains(&ext.as_str())
                } else {
                    formats.iter().any(|value| value == &ext)
                };
            if allowed {
                if options.min_file_size > 0 && ext != "cue" {
                    let too_small = entry
                        .metadata()
                        .map(|meta| meta.is_file() && meta.len() < options.min_file_size)
                        .unwrap_or(false);
                    if too_small {
                        continue;
                    }
                }
                out.push(path);
            }
        }
    }
}

/// 递归收集 .m3u / .m3u8 文件（受深度与隐藏文件规则约束）。
fn collect_m3u_files(root: &Path, options: &ScanOptions, depth: usize, out: &mut Vec<PathBuf>) {
    if depth > options.max_depth {
        return;
    }
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = path
            .file_name()
            .map(|value| value.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        if !options.include_hidden && name.starts_with('.') {
            continue;
        }
        if path.is_dir() {
            collect_m3u_files(&path, options, depth + 1, out);
        } else if name.ends_with(".m3u") || name.ends_with(".m3u8") {
            out.push(path);
        }
    }
}

/// 解析单个 M3U 播放列表为 `{"name","paths"}` JSON。
fn parse_m3u(path: &Path) -> Option<String> {
    let text = read_text_flexible(path)?;
    let base = path.parent()?;
    let mut paths: Vec<String> = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let candidate = PathBuf::from(line);
        let absolute = if candidate.is_absolute() {
            candidate
        } else {
            base.join(candidate)
        };
        paths.push(absolute.display().to_string());
    }
    if paths.is_empty() {
        return None;
    }
    let name = path
        .file_stem()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_else(|| "播放列表".into());
    let quoted: Vec<String> = paths.iter().map(|value| entropy_ipc::json_string(value)).collect();
    Some(format!(
        "{{\"name\":{},\"paths\":[{}]}}",
        entropy_ipc::json_string(&name),
        quoted.join(",")
    ))
}

/// 返回整库曲目 JSON。
#[tauri::command(async)]
fn list_library(state: State<'_, AppState>) -> String {
    library_json(&state.engine(), "")
}

/// 分页返回曲库曲目：5 万级曲库启动时避免一次性传输整库 JSON，
/// 前端逐页合并后即可交互，不再阻塞到整库解析完成。
#[tauri::command(async)]
fn list_library_page(state: State<'_, AppState>, offset: usize, limit: usize) -> String {
    let engine = state.engine();
    let tracks = engine.all_tracks();
    if offset >= tracks.len() || limit == 0 {
        return library_payload("", &[], &[]);
    }
    let end = offset.saturating_add(limit).min(tracks.len());
    library_payload("", &tracks[offset..end], &[])
}

/// 把歌曲标签编辑结果写入源文件，并同步引擎与 SQLite 索引。
///
/// 仅更新前端实际修改的字段；CUE 分轨指向整轨文件，写入会破坏其他分轨，
/// 因此明确拒绝并提示用户。
#[tauri::command(async)]
fn write_track_tags(
    state: State<'_, AppState>,
    track_id: String,
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
    year: Option<u32>,
    genre: Option<String>,
) -> Result<String, String> {
    let patch = TagPatch {
        title,
        artist,
        album,
        year,
        genre,
    };
    if patch.is_empty() {
        return Err("没有需要保存的修改".to_string());
    }
    let mut track = {
        let engine = state.engine();
        engine
            .track_by_id(&track_id)
            .cloned()
            .ok_or_else(|| "曲目不存在".to_string())?
    };
    if track.cue_index.is_some() {
        return Err("CUE 分轨不支持写入源文件标签".to_string());
    }
    if !Path::new(&track.path).is_file() {
        return Err("源文件不存在或已被移动".to_string());
    }
    // 先写文件；失败时保持内存索引与数据库不变，避免显示已保存但文件没变。
    write_tags(&track.path, &patch)?;
    if let Some(value) = &patch.title {
        track.title = value.clone();
    }
    if let Some(value) = &patch.artist {
        track.artist = value.clone();
    }
    if let Some(value) = &patch.album {
        track.album = value.clone();
    }
    if let Some(value) = patch.year {
        track.year = Some(value);
    }
    if let Some(value) = &patch.genre {
        track.genre = value.clone();
    }
    {
        let mut engine = state.engine();
        engine.insert_external_track(track.clone());
    }
    state.library_upsert(std::slice::from_ref(&track));
    Ok(library_payload(
        ",\"written\":1",
        std::slice::from_ref(&track),
        &[],
    ))
}

/// 字段是否为已丢失文字的占位（如「??」「????????? CD1」）。
fn is_placeholder_text(value: &str) -> bool {
    let trimmed = value.trim();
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

/// 用原生探测重新读取的标签文本修正音轨字段。
///
/// 优先修复可逆的 Windows-1252 乱码；字段里已经有 U+FFFD 或只剩
/// 「??」占位时说明之前的读取过程丢失了原始字节，只能用重新探测的结果覆盖。
fn repaired_tag_field(current: &str, probed: Option<&str>) -> Option<String> {
    let mut repaired = fix_mojibake_text(current);
    if current.contains('\u{fffd}') || is_placeholder_text(current) {
        if let Some(probed) = probed {
            let probed = fix_mojibake_text(probed).unwrap_or_else(|| probed.to_string());
            if !probed.trim().is_empty()
                && !probed.contains('\u{fffd}')
                && !is_placeholder_text(&probed)
                && probed != current
            {
                repaired = Some(probed);
            }
        }
    }
    repaired.filter(|value| !value.trim().is_empty() && value != current)
}

/// 扫描曲库并修复乱码标签，结果直接写回源文件。
///
/// 返回发生变化的曲目，前端据此增量刷新列表，不需要整库重载。
#[tauri::command(async)]
fn repair_mojibake_tags(state: State<'_, AppState>) -> Result<String, String> {
    let tracks = {
        let db = state.library();
        db.as_ref().map(|db| db.all()).unwrap_or_default()
    };
    let tracks = if tracks.is_empty() {
        state.engine().all_tracks().to_vec()
    } else {
        tracks
    };
    let mut changed: Vec<Track> = Vec::new();
    let mut scanned = 0usize;
    let mut failed = 0usize;
    for mut track in tracks {
        if track.cue_index.is_some() || track.path.is_empty() {
            continue;
        }
        scanned += 1;
        let needs_reprobe = [&track.title, &track.artist, &track.album, &track.genre]
            .iter()
            .any(|value| value.contains('\u{fffd}') || is_placeholder_text(value));
        let probe = if needs_reprobe {
            entropy_decoder::probe_native(Path::new(&track.path))
        } else {
            None
        };
        let mut patch = TagPatch::default();
        if let Some(value) =
            repaired_tag_field(&track.title, probe.as_ref().and_then(|info| info.title.as_deref()))
        {
            patch.title = Some(value);
        }
        if let Some(value) =
            repaired_tag_field(&track.artist, probe.as_ref().and_then(|info| info.artist.as_deref()))
        {
            patch.artist = Some(value);
        }
        if let Some(value) =
            repaired_tag_field(&track.album, probe.as_ref().and_then(|info| info.album.as_deref()))
        {
            patch.album = Some(value);
        }
        if let Some(value) =
            repaired_tag_field(&track.genre, probe.as_ref().and_then(|info| info.genre.as_deref()))
        {
            patch.genre = Some(value);
        }
        if patch.is_empty() {
            continue;
        }
        if let Err(error) = write_tags(&track.path, &patch) {
            eprintln!("[tagfix] {} 写入失败: {error}", track.path);
            failed += 1;
            continue;
        }
        if let Some(value) = &patch.title {
            track.title = value.clone();
        }
        if let Some(value) = &patch.artist {
            track.artist = value.clone();
        }
        if let Some(value) = &patch.album {
            track.album = value.clone();
        }
        if let Some(value) = &patch.genre {
            track.genre = value.clone();
        }
        changed.push(track);
    }
    if !changed.is_empty() {
        {
            let mut engine = state.engine();
            engine.merge_external_tracks(changed.clone());
        }
        state.library_upsert(&changed);
        eprintln!("[tagfix] 扫描 {scanned} 首 · 修复 {} 首 · 失败 {failed} 首", changed.len());
    } else {
        eprintln!("[tagfix] 扫描 {scanned} 首 · 未发现可还原的乱码 · 失败 {failed} 首");
    }
    Ok(library_payload(
        &format!(",\"scanned\":{scanned},\"failed\":{failed}"),
        &changed,
        &[],
    ))
}

/// 批量探测媒体路径（不写入曲库）。
#[tauri::command(async)]
fn probe_media_paths(paths: Vec<String>) -> String {
    let (tracks, failed) = expand_media_paths(paths.into_iter().map(PathBuf::from).collect());
    let json: Vec<String> = tracks.iter().map(|track| track.to_json()).collect();
    format!(
        "{{\"ok\":true,\"failed\":{failed},\"tracks\":[{}]}}",
        json.join(",")
    )
}

/// 弹出多选对话框并探测所选文件。
#[cfg(desktop)]
#[tauri::command(async)]
fn pick_library_files() -> String {
    let Some(files) = rfd::FileDialog::new()
        .set_title("添加音频文件")
        .add_filter("音频", AUDIO_EXTENSIONS)
        .pick_files()
    else {
        return "{\"ok\":true,\"cancelled\":true,\"tracks\":[]}".into();
    };
    let mut tracks = Vec::new();
    let (expanded, failed) = expand_media_paths(files);
    tracks.extend(expanded.iter().map(|track| track.to_json()));
    format!(
        "{{\"ok\":true,\"cancelled\":false,\"failed\":{failed},\"tracks\":[{}]}}",
        tracks.join(",")
    )
}

/// 把已探测的文件写入曲库索引。
#[tauri::command(async)]
fn register_media_paths(state: State<'_, AppState>, paths: Vec<String>) -> String {
    let (probed, failed) = expand_media_paths(paths.into_iter().map(PathBuf::from).collect());
    let mut engine = state.engine();
    let removed = remove_whole_file_entries(&mut engine, &probed);
    let (added, changed) = engine.merge_external_tracks(probed);
    drop(engine);
    state.library_remove(&removed);
    state.library_upsert(&changed);
    library_payload(
        &format!(",\"added\":{added},\"failed\":{failed}"),
        &changed,
        &removed,
    )
}

/// 启动时用前端缓存的曲目索引直接恢复曲库，避免逐首 ffprobe 造成长时间空库。
#[tauri::command(async)]
fn restore_library_cache(state: State<'_, AppState>, tracks: Vec<serde_json::Value>) -> String {
    let mut restored_tracks = Vec::new();
    let mut engine = state.engine();
    let mut restored = 0usize;
    for value in tracks {
        let id = value.get("id").and_then(|item| item.as_str()).unwrap_or("");
        let path = value.get("path").and_then(|item| item.as_str()).unwrap_or("");
        if id.is_empty() || path.is_empty() || !Path::new(path).is_file() {
            continue;
        }
        let format_json = value.get("format").cloned().unwrap_or(serde_json::Value::Null);
        let number = |source: &serde_json::Value, key: &str| {
            source.get(key).and_then(|item| item.as_u64()).unwrap_or(0)
        };
        let text = |key: &str| {
            value
                .get(key)
                .and_then(|item| item.as_str())
                .unwrap_or("")
                .to_string()
        };
        let sample_rate = number(&format_json, "sample_rate").max(44_100) as u32;
        let bit_depth = number(&format_json, "bit_depth").clamp(8, 64) as u8;
        let channels = number(&format_json, "channels").clamp(1, 8) as u8;
        let is_dsd = format_json
            .get("is_dsd")
            .and_then(|item| item.as_bool())
            .unwrap_or(false);
        let dsd_rate = format_json
            .get("dsd_rate")
            .and_then(|item| item.as_u64())
            .map(|rate| rate as u32);
        let bitrate = format_json
            .get("bitrate")
            .and_then(|item| item.as_u64())
            .map(|rate| rate as u32);
        let format = AudioFormat {
            container: format_json
                .get("container")
                .and_then(|item| item.as_str())
                .unwrap_or("")
                .to_string(),
            codec: format_json
                .get("codec")
                .and_then(|item| item.as_str())
                .unwrap_or("pcm")
                .to_string(),
            sample_rate,
            bit_depth,
            channels,
            is_dsd,
            dsd_rate,
            bitrate,
            lossless: true,
        };
        let duration_ms = number(&value, "duration_ms");
        if duration_ms == 0 {
            // 旧版缓存可能缺少时长；跳过并交给逐文件探测重建。
            continue;
        }
        let mut track = Track::new(
            id,
            &text("title"),
            &text("artist"),
            &text("album"),
            duration_ms,
            format,
        );
        track.path = path.to_string();
        track.year = value.get("year").and_then(|item| item.as_u64()).map(|v| v as u32);
        track.genre = text("genre");
        track.lyrics = value
            .get("lyrics_text")
            .and_then(|item| item.as_str())
            .map(|lyric| lyric.to_string());
        track.cue_index = value
            .get("cue_index")
            .and_then(|item| item.as_u64())
            .map(|index| index as u16);
        track.cue_start_ms = value.get("cue_start_ms").and_then(|item| item.as_u64());
        track.cue_sheet = value
            .get("cue_sheet")
            .and_then(|item| item.as_str())
            .map(|sheet| sheet.to_string());
        track.added_at = value
            .get("added_at")
            .and_then(|item| item.as_u64())
            .unwrap_or(0);
        if let Some(fold) = value.get("mqa_fold").and_then(|item| item.as_u64()) {
            track = track.mqa(fold.clamp(1, 4) as u8);
        }
        // MQA 可能没有折叠倍率标签：仍要恢复 is_mqa，否则重启后标签与直通守卫丢失。
        if value.get("is_mqa").and_then(|item| item.as_bool()).unwrap_or(false) {
            track.is_mqa = true;
        }
        if let Some(rate) = dsd_rate {
            track = track.dsd(rate);
        }
        engine.insert_external_track(track.clone());
        restored_tracks.push(track);
        restored += 1;
    }
    drop(engine);
    // 旧版本前端缓存迁移进 SQLite，后续启动不再依赖 localStorage 整库 JSON。
    state.library_upsert(&restored_tracks);
    let engine = state.engine();
    library_json(&engine, &format!(",\"restored\":{restored}"))
}

/// 从曲库移除曲目；delete_files 为真时同时删除源文件（需用户二次确认）。
#[tauri::command(async)]
fn remove_library_entries(
    state: State<'_, AppState>,
    ids: Vec<String>,
    delete_files: bool,
) -> String {
    let (removed, deleted, failed, was_current) = {
        let mut engine = state.engine();
        let mut deleted = 0usize;
        let mut failed = 0usize;
        if delete_files {
            for id in &ids {
                let Some(track) = engine.track_by_id(id) else {
                    continue;
                };
                let path = PathBuf::from(&track.path);
                if !path.is_file() {
                    continue;
                }
                match std::fs::remove_file(&path) {
                    Ok(()) => deleted += 1,
                    Err(_) => failed += 1,
                }
            }
        }
        let was_current = engine
            .current_track()
            .map(|track| ids.contains(&track.id))
            .unwrap_or(false);
        let removed = engine.remove_tracks(&ids);
        drop(engine);
        state.library_remove(&ids);
        (removed, deleted, failed, was_current)
    };
    // 正在播放的曲目被移出曲库：必须立刻停声并释放设备 / 直驱会话，
    // 否则音频线程还会继续播完这一首。
    if was_current {
        #[cfg(target_os = "android")]
        usb_direct::shutdown();
        if let Some(audio) = state.audio() {
            audio.stop();
            audio.close_stream();
        }
        let mut engine = state.engine();
        engine.set_dsd_status(None, 0, None);
        engine.set_stream_status(48_000, 16, false);
        engine.set_stream_active(false);
        engine.set_output_error("");
    }
    library_payload(
        &format!(",\"removed\":{removed},\"deleted\":{deleted},\"failed\":{failed}"),
        &[],
        &ids,
    )
}

/// 递归扫描目录并增量写入曲库。
#[tauri::command(async)]
fn scan_library(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    root: String,
    options_json: Option<String>,
) -> String {
    let path = PathBuf::from(&root);
    if !path.is_dir() {
        return entropy_ipc::error_json(&EngineError::new(
            ErrorCode::PathUnreadable,
            format!("目录不存在或不可读：{root}"),
        ));
    }
    let options = options_json
        .and_then(|raw| serde_json::from_str::<ScanOptions>(&raw).ok())
        .unwrap_or_default();
    SCAN_CANCEL.store(false, Ordering::SeqCst);
    SCAN_PAUSE.store(false, Ordering::SeqCst);
    let scan_started = std::time::Instant::now();
    let mut files = Vec::new();
    collect_audio_files(&path, &options, 0, &mut files);
    let scanned = files.len();
    // 增量扫描：已入库的路径直接跳过，不再逐首启动解析。这是增量扫描快的关键。
    let (existing_paths, existing_cue_sheets) = {
        let engine = state.engine();
        let paths: HashSet<String> = if options.skip_existing {
            engine
                .all_tracks()
                .iter()
                .map(|track| normalize_media_path(&track.path))
                .collect()
        } else {
            HashSet::new()
        };
        let sheets: HashSet<String> = if options.skip_existing {
            engine
                .all_tracks()
                .iter()
                .filter_map(|track| track.cue_sheet.as_ref())
                .map(|sheet| normalize_media_path(sheet))
                .collect()
        } else {
            HashSet::new()
        };
        (paths, sheets)
    };
    let mut probed = Vec::new();
    let mut processed = 0usize;
    let mut cancelled = false;
    let _ = app.emit(
        "scan_progress",
        format!("{{\"scanned\":0,\"total\":{scanned},\"added\":0}}"),
    );
    let mut referenced = HashSet::new();
    let mut cue_tracks = Vec::new();
    for file in &files {
        if !has_extension(file, "cue") {
            continue;
        }
        if SCAN_CANCEL.load(Ordering::SeqCst) {
            cancelled = true;
            break;
        }
        // 这张 CUE 已经入库：整张跳过，不重复展开逐轨。
        if existing_cue_sheets.contains(&normalize_media_path(&file.display().to_string())) {
            continue;
        }
        if let Ok(tracks) = expand_cue(file) {
            for track in &tracks {
                referenced.insert(normalize_media_path(&track.path));
            }
            cue_tracks.extend(tracks);
        }
    }
    let is_known = |file: &Path| {
        existing_paths.contains(&normalize_media_path(&file.display().to_string()))
    };
    if cancelled {
        files.clear();
    }
    if options.parallel {
        // 并行扫描：SACD ISO 仍串行展开，普通音频按 CPU 核心数 probe。
        use std::sync::atomic::AtomicUsize;
        use std::sync::Arc;
        for file in &files {
            if !has_extension(file, "iso") {
                continue;
            }
            if SCAN_CANCEL.load(Ordering::SeqCst) {
                cancelled = true;
                break;
            }
            let display = file.display().to_string();
            if referenced.contains(&normalize_media_path(&display)) || is_known(file) {
                continue;
            }
            if let Ok(mut expanded) = expand_sacd(file) {
                probed.append(&mut expanded);
            }
        }
        if !cancelled {
            let pending: Vec<PathBuf> = files
                .iter()
                .filter(|file| {
                    !has_extension(file, "cue")
                        && !has_extension(file, "iso")
                        && !referenced
                            .contains(&normalize_media_path(&file.display().to_string()))
                        && !is_known(file)
                })
                .cloned()
                .collect();
            let total_pending = pending.len();
            let cursor = Arc::new(AtomicUsize::new(0));
            let finished = Arc::new(AtomicUsize::new(0));
            let last_emit = Arc::new(std::sync::atomic::AtomicU64::new(0));
            let collected: Arc<Mutex<Vec<(usize, Track)>>> = Arc::new(Mutex::new(Vec::new()));
            let workers = std::thread::available_parallelism()
                .map(|value| value.get())
                .unwrap_or(4)
                .clamp(2, 6)
                .min(total_pending.max(1));
            let mut handles = Vec::new();
            for _ in 0..workers {
                let cursor = cursor.clone();
                let finished = finished.clone();
                let last_emit = last_emit.clone();
                let collected = collected.clone();
                let pending = pending.clone();
                let app_handle = app.clone();
                let min_duration = options.min_duration_ms;
                handles.push(
                    std::thread::Builder::new()
                        .name("entropy-scan".into())
                        .spawn(move || loop {
                            if SCAN_CANCEL.load(Ordering::SeqCst) {
                                break;
                            }
                            while SCAN_PAUSE.load(Ordering::SeqCst) {
                                if SCAN_CANCEL.load(Ordering::SeqCst) {
                                    return;
                                }
                                std::thread::sleep(std::time::Duration::from_millis(60));
                            }
                            let index = cursor.fetch_add(1, Ordering::SeqCst);
                            if index >= pending.len() {
                                break;
                            }
                            let file = &pending[index];
                            let display = file.display().to_string();
                            if let Ok(info) = probe(file) {
                                if info.duration_ms >= min_duration {
                                    let id = stable_track_id(&display);
                                    let track = info.to_track(&id, &display);
                                    if let Ok(mut guard) = collected.lock() {
                                        guard.push((index, track));
                                    }
                                }
                            }
                            let done = finished.fetch_add(1, Ordering::SeqCst) + 1;
                            // 原生解析很快：按时间节流进度事件，避免为每个文件刷一次 IPC 拖慢扫描。
                            let now = std::time::SystemTime::now()
                                .duration_since(std::time::UNIX_EPOCH)
                                .map(|value| value.as_millis() as u64)
                                .unwrap_or(0);
                            let previous = last_emit.load(Ordering::Relaxed);
                            if done == total_pending || now.saturating_sub(previous) >= 100 {
                                last_emit.store(now, Ordering::Relaxed);
                                let added =
                                    collected.lock().map(|guard| guard.len()).unwrap_or(0);
                                let _ = app_handle.emit(
                                    "scan_progress",
                                    format!(
                                        "{{\"scanned\":{done},\"total\":{total_pending},\"added\":{added}}}"
                                    ),
                                );
                            }
                        })
                        .ok(),
                );
            }
            for handle in handles.into_iter().flatten() {
                let _ = handle.join();
            }
            if let Ok(mut guard) = collected.lock() {
                let mut ordered = std::mem::take(&mut *guard);
                ordered.sort_by_key(|(index, _)| *index);
                probed.extend(ordered.into_iter().map(|(_, track)| track));
            }
            processed = total_pending;
            if SCAN_CANCEL.load(Ordering::SeqCst) {
                cancelled = true;
            }
        }
    } else {
        let mut last_progress = 0u64;
        for (index, file) in files.into_iter().enumerate() {
            while SCAN_PAUSE.load(Ordering::SeqCst) {
                if SCAN_CANCEL.load(Ordering::SeqCst) {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(60));
            }
            if SCAN_CANCEL.load(Ordering::SeqCst) {
                cancelled = true;
                break;
            }
            let display = file.display().to_string();
            let skipped = has_extension(&file, "cue")
                || referenced.contains(&normalize_media_path(&display))
                || is_known(&file);
            if !skipped {
                if has_extension(&file, "iso") {
                    if let Ok(mut expanded) = expand_sacd(&file) {
                        probed.append(&mut expanded);
                    }
                } else if let Ok(info) = probe(&file) {
                    if info.duration_ms >= options.min_duration_ms {
                        let id = stable_track_id(&display);
                        probed.push(info.to_track(&id, &display));
                    }
                }
            }
            processed = index + 1;
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|value| value.as_millis() as u64)
                .unwrap_or(0);
            if index + 1 >= scanned || now.saturating_sub(last_progress) >= 100 {
                last_progress = now;
                let _ = app.emit(
                    "scan_progress",
                    format!(
                        "{{\"scanned\":{},\"total\":{scanned},\"added\":{}}}",
                        index + 1,
                        probed.len() + cue_tracks.len()
                    ),
                );
            }
        }
    }
    if !cancelled {
        probed.extend(cue_tracks);
    }
    let mut playlists_extra = String::new();
    if options.create_playlists && !cancelled {
        let mut m3u_files = Vec::new();
        collect_m3u_files(&path, &options, 0, &mut m3u_files);
        let entries: Vec<String> = m3u_files.iter().filter_map(|file| parse_m3u(file)).collect();
        playlists_extra = format!(",\"m3u\":[{}]", entries.join(","));
    }
    let mut engine = state.engine();
    let removed = remove_whole_file_entries(&mut engine, &probed);
    // 一次性批量合并：索引只构建一次，避免大曲库逐首线性查找造成的 O(n²) 卡顿。
    let (added, changed) = engine.merge_external_tracks(probed);
    drop(engine);
    state.library_remove(&removed);
    state.library_upsert(&changed);
    eprintln!(
        "[scan] {} 个文件 · 处理 {} · 新增 {} · 变化 {} · 耗时 {} ms",
        scanned,
        processed,
        added,
        changed.len(),
        scan_started.elapsed().as_millis()
    );
    // 只回传新增 / 变化的曲目，不再重复序列化整库（歌词等大字段会拖慢 IPC）。
    library_payload(
        &format!(
            ",\"scanned\":{scanned},\"processed\":{processed},\"added\":{added},\"cancelled\":{cancelled}{playlists_extra}"
        ),
        &changed,
        &removed,
    )
}

/// 请求取消正在进行的曲库扫描。
#[tauri::command]
fn cancel_library_scan() {
    SCAN_CANCEL.store(true, Ordering::SeqCst);
    SCAN_PAUSE.store(false, Ordering::SeqCst);
}

/// 暂停或继续正在进行的曲库扫描。
#[tauri::command]
fn pause_library_scan(paused: bool) {
    SCAN_PAUSE.store(paused, Ordering::SeqCst);
}

/// 读取文本文件，仅允许歌词等文本类型。
#[tauri::command]
fn read_text_file(path: String) -> Option<String> {
    // 只允许读取歌词 / 文本类文件，避免该命令被用来读取任意本地文件。
    let ext = Path::new(&path)
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase())
        .unwrap_or_default();
    if !matches!(ext.as_str(), "lrc" | "txt" | "srt" | "ass" | "json") {
        return None;
    }
    std::fs::read_to_string(path).ok()
}

/// 读取文件夹或内嵌封面并转为缩略图 data URL。
/// 返回 JSON：{"url": dataUrl, "scope": "folder" | "embedded"}；
/// 缩略图会同时缓存到内存与磁盘，重启后仍可秒开。
#[tauri::command(async)]
fn local_cover(app: tauri::AppHandle, path: String) -> Option<String> {
    local_cover_inner(&app, &path)
}

/// 批量读取封面：曲库列表一次 IPC 取回一屏封面，减少跨端往返。
#[tauri::command(async)]
fn local_covers(app: tauri::AppHandle, paths: Vec<String>) -> Vec<Option<String>> {
    paths
        .iter()
        .map(|path| local_cover_inner(&app, path))
        .collect()
}

/// 常见封面文件名（按优先级）。
const COVER_NAMES: &[&str] = &[
    "folder.jpg",
    "cover.jpg",
    "front.jpg",
    "album.jpg",
    "albumart.jpg",
    "folder.png",
    "cover.png",
    "folder.jpeg",
    "cover.jpeg",
];

/// 计算封面缓存签名：目录封面优先，其次文件内嵌；包含尺寸与修改时间，
/// 封面或标签变化后自动失效。
fn cover_signature(file: &Path) -> Option<(String, Option<PathBuf>)> {
    let directory = file.parent()?;
    for name in COVER_NAMES {
        let candidate = directory.join(name);
        if !candidate.is_file() {
            continue;
        }
        let meta = std::fs::metadata(&candidate).ok()?;
        let modified = meta
            .modified()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|time| time.as_millis())
            .unwrap_or(0);
        let signature = format!(
            "folder:{}:{}:{}",
            candidate.to_string_lossy(),
            meta.len(),
            modified
        );
        return Some((signature, Some(candidate)));
    }
    let meta = std::fs::metadata(file).ok()?;
    let modified = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|time| time.as_millis())
        .unwrap_or(0);
    Some((
        format!("file:{}:{}:{}", file.to_string_lossy(), meta.len(), modified),
        None,
    ))
}

/// 缩略图磁盘缓存目录（应用缓存目录下 covers/）。
fn cover_cache_dir(app: &tauri::AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_cache_dir().ok()?.join("covers");
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir)
}

/// 清掉过期缩略图，避免长期使用后缓存无限增长。
fn prune_cover_cache(dir: &Path) {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    if COUNTER.fetch_add(1, Ordering::Relaxed) % 128 != 0 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let cutoff = std::time::SystemTime::now()
        .checked_sub(std::time::Duration::from_secs(30 * 24 * 3600))
        .unwrap_or(std::time::UNIX_EPOCH);
    for entry in entries.flatten() {
        if let Ok(meta) = entry.metadata() {
            if meta.modified().map(|time| time < cutoff).unwrap_or(false) {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
}

/// 单个封面的完整读取流程：内存缓存 → 磁盘缓存 → 读源图生成缩略图。
fn local_cover_inner(app: &tauri::AppHandle, path: &str) -> Option<String> {
    let file = Path::new(path);
    let (signature, folder_cover) = cover_signature(file)?;
    {
        let cache = cover_cache().lock().unwrap_or_else(|error| error.into_inner());
        if let Some(cached) = cache.get(&signature) {
            return cached.clone();
        }
    }
    let cache_dir = cover_cache_dir(app);
    let cache_file = cache_dir.as_ref().map(|dir| {
        dir.join(format!("{}.txt", stable_track_id(&signature)))
    });
    if let Some(cache_file) = cache_file.as_ref() {
        if let Ok(text) = std::fs::read_to_string(cache_file) {
            let text = text.trim().to_string();
            if !text.is_empty() {
                let payload = if text == "none" { None } else { Some(text) };
                remember_cover(&signature, payload.clone());
                return payload;
            }
        }
    }
    let result = folder_cover
        .and_then(|cover| {
            std::fs::read(&cover).ok().and_then(|bytes| {
                if bytes.len() > 12 * 1024 * 1024 {
                    return None;
                }
                let mime = if cover
                    .extension()
                    .and_then(|ext| ext.to_str())
                    .map(|ext| ext.eq_ignore_ascii_case("png"))
                    .unwrap_or(false)
                {
                    "image/png"
                } else {
                    "image/jpeg"
                };
                cover_thumbnail_url(&bytes, mime).map(|url| (url, "folder"))
            })
        })
        .or_else(|| {
            embedded_cover(file).and_then(|(mime, bytes)| {
                cover_thumbnail_url(&bytes, mime).map(|url| (url, "embedded"))
            })
        });
    let payload = result.map(|(url, scope)| {
        format!(
            "{{\"url\":{},\"scope\":{}}}",
            entropy_ipc::json_string(&url),
            entropy_ipc::json_string(scope)
        )
    });
    if let (Some(cache_file), Some(dir)) = (cache_file, cache_dir.as_ref()) {
        let bytes = payload.as_deref().unwrap_or("none");
        let tmp = cache_file.with_extension("tmp");
        if std::fs::write(&tmp, bytes).is_ok() {
            let _ = std::fs::rename(&tmp, &cache_file);
        }
        prune_cover_cache(dir);
    }
    remember_cover(&signature, payload.clone());
    payload
}

/// 写入内存封面缓存；条目过多时整表清理，保证长时间滚动不无限增长。
fn remember_cover(signature: &str, payload: Option<String>) {
    let mut cache = cover_cache().lock().unwrap_or_else(|error| error.into_inner());
    if cache.len() > 512 {
        cache.clear();
    }
    cache.insert(signature.to_string(), payload);
}

/// 封面缩略图内存缓存（签名 → 缩略图 JSON）。
fn cover_cache() -> &'static Mutex<HashMap<String, Option<String>>> {
    static CACHE: std::sync::OnceLock<Mutex<HashMap<String, Option<String>>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 生成最长边 512px 的封面缩略图 data URL；无法解码时保留原图（限制体积）。
fn cover_thumbnail_url(bytes: &[u8], mime: &str) -> Option<String> {
    use base64::Engine as _;
    // 快速路径：本身已是小图（常见 folder.jpg 512px）时不解码、不重编码，
    // 直接把原始字节转成 data URL，避免滚动曲库时大量无谓的 JPEG 解码。
    let already_small = bytes.len() <= 320 * 1024
        && image::ImageReader::new(std::io::Cursor::new(bytes))
            .with_guessed_format()
            .ok()
            .and_then(|reader| reader.into_dimensions().ok())
            .map(|(width, height)| width <= 512 && height <= 512)
            .unwrap_or(false);
    if already_small {
        return Some(format!(
            "data:{mime};base64,{}",
            base64::engine::general_purpose::STANDARD.encode(bytes)
        ));
    }
    let decoded = image::load_from_memory(bytes).ok();
    if let Some(source) = decoded {
        let resized = if source.width() > 512 || source.height() > 512 {
            source.thumbnail(512, 512)
        } else {
            source
        };
        let rgb = resized.to_rgb8();
        let mut out = Vec::new();
        let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 82);
        if encoder.encode_image(&rgb).is_ok() && !out.is_empty() {
            return Some(format!(
                "data:image/jpeg;base64,{}",
                base64::engine::general_purpose::STANDARD.encode(out)
            ));
        }
    }
    // 无法解码（罕见格式）：小于 1.5 MB 时直接回传原图，避免缺图。
    if bytes.len() <= 1_536 * 1024 {
        return Some(format!(
            "data:{mime};base64,{}",
            base64::engine::general_purpose::STANDARD.encode(bytes)
        ));
    }
    None
}

/// 读取内嵌封面：FLAC 的 PICTURE 块，或 MP3 / DSF 末尾 ID3v2 的 APIC 帧。
fn embedded_cover(file: &Path) -> Option<(&'static str, Vec<u8>)> {
    use std::io::{Seek, SeekFrom};
    let mut handle = std::fs::File::open(file).ok()?;
    let mut magic = [0u8; 4];
    handle.read_exact(&mut magic).ok()?;
    if &magic == b"fLaC" {
        return flac_cover(&mut handle);
    }
    if &magic == b"DSD " {
        // DSF 头：20..28 为元数据（ID3v2）偏移，0 表示没有。
        handle.seek(SeekFrom::Start(20)).ok()?;
        let mut raw = [0u8; 8];
        handle.read_exact(&mut raw).ok()?;
        let offset = u64::from_le_bytes(raw);
        if offset == 0 {
            return None;
        }
        handle.seek(SeekFrom::Start(offset)).ok()?;
        return id3_cover(&mut handle);
    }
    if &magic[..3] == b"ID3" {
        handle.seek(SeekFrom::Start(0)).ok()?;
        return id3_cover(&mut handle);
    }
    None
}

/// 归一化封面 MIME 类型。
fn normalized_cover_mime(mime: &str, data: &[u8]) -> Option<&'static str> {
    let mime = mime.trim().to_ascii_lowercase();
    if mime.contains("png") || data.starts_with(&[0x89, 0x50, 0x4e, 0x47]) {
        return Some("image/png");
    }
    if mime.contains("jpeg") || mime.contains("jpg") || data.starts_with(&[0xff, 0xd8]) {
        return Some("image/jpeg");
    }
    if mime.contains("webp") || (data.starts_with(b"RIFF") && data.get(8..12) == Some(b"WEBP")) {
        return Some("image/webp");
    }
    if mime.contains("gif") || data.starts_with(b"GIF8") {
        return Some("image/gif");
    }
    None
}

/// 解析 FLAC 元数据块，找到 PICTURE（type 6）。
fn flac_cover<R: Read>(reader: &mut R) -> Option<(&'static str, Vec<u8>)> {
    loop {
        let mut header = [0u8; 4];
        reader.read_exact(&mut header).ok()?;
        let last = header[0] & 0x80 != 0;
        let block_type = header[0] & 0x7f;
        let len = u32::from_be_bytes([0, header[1], header[2], header[3]]) as usize;
        if len > 32 * 1024 * 1024 {
            return None;
        }
        let mut block = vec![0u8; len];
        reader.read_exact(&mut block).ok()?;
        if block_type == 6 {
            return parse_flac_picture(&block);
        }
        if last {
            break;
        }
    }
    None
}

/// 解析 FLAC 的 PICTURE 元数据块。
fn parse_flac_picture(block: &[u8]) -> Option<(&'static str, Vec<u8>)> {
    let read_u32 = |at: usize| -> Option<usize> {
        block
            .get(at..at + 4)
            .map(|b| u32::from_be_bytes([b[0], b[1], b[2], b[3]]) as usize)
    };
    let mime_len = read_u32(4)?;
    let mime_end = 8usize.checked_add(mime_len)?;
    let mime = std::str::from_utf8(block.get(8..mime_end)?).ok()?;
    let desc_len = read_u32(mime_end)?;
    let data_len_at = mime_end.checked_add(4 + desc_len + 16)?;
    let data_len = read_u32(data_len_at)?;
    let data_start = data_len_at.checked_add(4)?;
    let data = block.get(data_start..data_start.checked_add(data_len)?)?.to_vec();
    let mime = normalized_cover_mime(mime, &data)?;
    Some((mime, data))
}

/// 解析 ID3 同步安全整数。
fn id3_syncsafe(bytes: &[u8]) -> usize {
    ((bytes[0] as usize & 0x7f) << 21)
        | ((bytes[1] as usize & 0x7f) << 14)
        | ((bytes[2] as usize & 0x7f) << 7)
        | (bytes[3] as usize & 0x7f)
}

/// 解析 ID3v2 标签，找到 APIC（封面）帧。
fn id3_cover<R: Read>(reader: &mut R) -> Option<(&'static str, Vec<u8>)> {
    let mut header = [0u8; 10];
    reader.read_exact(&mut header).ok()?;
    if &header[0..3] != b"ID3" {
        return None;
    }
    let version = header[3];
    let flags = header[5];
    let size = id3_syncsafe(&header[6..10]);
    if size == 0 || size > 32 * 1024 * 1024 {
        return None;
    }
    let mut tag = vec![0u8; size];
    reader.read_exact(&mut tag).ok()?;
    let mut pos = 0usize;
    if flags & 0x40 != 0 {
        let ext_len = id3_syncsafe(tag.get(0..4)?);
        pos = if version >= 4 { ext_len } else { ext_len + 4 };
    }
    while pos + 10 <= tag.len() {
        let id = &tag[pos..pos + 4];
        if id.iter().all(|b| *b == 0) {
            break;
        }
        let frame_size = if version >= 4 {
            id3_syncsafe(&tag[pos + 4..pos + 8])
        } else {
            u32::from_be_bytes([tag[pos + 4], tag[pos + 5], tag[pos + 6], tag[pos + 7]]) as usize
        };
        let frame_start = pos + 10;
        let frame_end = frame_start.checked_add(frame_size)?;
        if frame_size == 0 || frame_end > tag.len() {
            break;
        }
        if id == b"APIC" {
            return parse_apic(&tag[frame_start..frame_end]);
        }
        pos = frame_end;
    }
    None
}

/// 解析 ID3 的 APIC 封面帧。
fn parse_apic(frame: &[u8]) -> Option<(&'static str, Vec<u8>)> {
    let encoding = *frame.first()?;
    let mime_end = frame.iter().skip(1).position(|b| *b == 0)? + 1;
    let mime = std::str::from_utf8(&frame[1..mime_end]).unwrap_or("");
    let mut pos = mime_end + 1; // MIME 结尾的 NUL
    pos += 1; // 图片类型
    if matches!(encoding, 1 | 2) {
        // UTF-16 描述以双 NUL 结尾。
        while pos + 1 < frame.len() {
            if frame[pos] == 0 && frame[pos + 1] == 0 {
                pos += 2;
                break;
            }
            pos += 2;
        }
    } else {
        while pos < frame.len() && frame[pos] != 0 {
            pos += 1;
        }
        pos += 1;
    }
    if pos >= frame.len() {
        return None;
    }
    let data = frame[pos..].to_vec();
    let mime = normalized_cover_mime(mime, &data)?;
    Some((mime, data))
}

/// 校验在线请求地址：只允许 http / https，阻止 file:// 等本地协议被滥用。
fn validate_http_url(url: &str) -> Result<(), String> {
    let lower = url.trim().to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        Ok(())
    } else {
        Err("仅支持 http / https 地址".to_string())
    }
}

/// 通过系统网络栈拉取 JSON（支持 HTTP 代理与超时）。
///
/// 前端在线歌词 / 封面走这里，使设置中的代理与超时真正生效；
/// WebView 的 fetch 无法单独指定代理。
#[tauri::command]
async fn http_get_json(url: String, proxy: Option<String>, timeout_ms: Option<u64>) -> Result<String, String> {
    validate_http_url(&url)?;
    tauri::async_runtime::spawn_blocking(move || {
        let timeout = std::time::Duration::from_millis(timeout_ms.unwrap_or(8000).clamp(1000, 60_000));
        let mut builder = ureq::AgentBuilder::new().timeout(timeout);
        if let Some(proxy) = proxy.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
            let parsed = ureq::Proxy::new(proxy).map_err(|error| format!("代理地址无效：{error}"))?;
            builder = builder.proxy(parsed);
        }
        let agent = builder.build();
        let response = agent
            .get(&url)
            .set(
                "User-Agent",
                "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) EntropyPlayer/1.0",
            )
            .set("Accept", "application/json,text/plain,*/*")
            .call()
            .map_err(|error| match error {
                ureq::Error::Status(code, _) => format!("HTTP {code}"),
                other => other.to_string(),
            })?;
        response.into_string().map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

/// 下载图片并转换为 data URL。
#[tauri::command]
async fn http_get_data_url(url: String, proxy: Option<String>, timeout_ms: Option<u64>) -> Result<String, String> {
    validate_http_url(&url)?;
    use base64::Engine as _;
    use std::io::Read as _;
    tauri::async_runtime::spawn_blocking(move || {
        let timeout = std::time::Duration::from_millis(timeout_ms.unwrap_or(8000).clamp(1000, 60_000));
        let mut builder = ureq::AgentBuilder::new().timeout(timeout);
        if let Some(proxy) = proxy.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
            let parsed = ureq::Proxy::new(proxy).map_err(|error| format!("代理地址无效：{error}"))?;
            builder = builder.proxy(parsed);
        }
        let agent = builder.build();
        let response = agent
            .get(&url)
            .set(
                "User-Agent",
                "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) EntropyPlayer/1.0",
            )
            .set("Accept", "application/json,text/plain,*/*")
            .call()
            .map_err(|error| match error {
                ureq::Error::Status(code, _) => format!("HTTP {code}"),
                other => other.to_string(),
            })?;
        let mime = response
            .header("content-type")
            .unwrap_or("image/jpeg")
            .split(';')
            .next()
            .unwrap_or("image/jpeg")
            .to_string();
        let mut bytes: Vec<u8> = Vec::new();
        response
            .into_reader()
            .take(6 * 1024 * 1024)
            .read_to_end(&mut bytes)
            .map_err(|error| error.to_string())?;
        Ok(format!(
            "data:{mime};base64,{}",
            base64::engine::general_purpose::STANDARD.encode(bytes)
        ))
    })
    .await
    .map_err(|error| error.to_string())?
}

/// 发送 HTTP POST 请求并返回响应。
#[tauri::command]
async fn http_post_json(
    url: String,
    body: String,
    proxy: Option<String>,
    timeout_ms: Option<u64>,
) -> Result<String, String> {
    validate_http_url(&url)?;
    tauri::async_runtime::spawn_blocking(move || {
        let timeout = std::time::Duration::from_millis(timeout_ms.unwrap_or(8000).clamp(1000, 60_000));
        let mut builder = ureq::AgentBuilder::new().timeout(timeout);
        if let Some(proxy) = proxy.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
            let parsed = ureq::Proxy::new(proxy).map_err(|error| format!("代理地址无效：{error}"))?;
            builder = builder.proxy(parsed);
        }
        let agent = builder.build();
        let response = agent
            .post(&url)
            .set("Content-Type", "application/json")
            .send_string(&body)
            .map_err(|error| match error {
                ureq::Error::Status(code, _) => format!("HTTP {code}"),
                other => other.to_string(),
            })?;
        response.into_string().map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

/// 用给定曲目整体替换播放队列。
#[tauri::command]
fn set_queue(
    state: State<'_, AppState>,
    track_ids: Vec<String>,
    current_id: Option<String>,
) -> Result<String, String> {
    match state
        .engine()
        .set_queue(&track_ids, current_id.as_deref())
    {
        Ok(snapshot) => Ok(snapshot.to_json()),
        Err(error) => Err(error.message),
    }
}

/// 播放全部：整体替换队列但保持当前播放状态。
/// 先返回轻量确认让前端立即起播，随后用 snapshot 事件补全队列，避免整队序列化阻塞出声。
#[tauri::command]
fn replace_queue(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    track_ids: Vec<String>,
    current_id: Option<String>,
) -> String {
    let mut engine = state.engine();
    let snapshot = engine.replace_queue_keep_state(&track_ids, current_id.as_deref()).to_json();
    let _ = app.emit("snapshot", snapshot);
    "{\"ok\":true}".into()
}

/// 追加曲目到队列尾部，保持当前曲目与播放状态（不打断正在播放的音频）。
#[tauri::command]
fn append_queue(state: State<'_, AppState>, track_ids: Vec<String>) -> String {
    let mut engine = state.engine();
    engine.append_to_queue(&track_ids).to_json()
}

/// 设置 EQ 开关、曲线与预设。
#[tauri::command]
fn set_eq(
    state: State<'_, AppState>,
    enabled: bool,
    bands: Vec<f32>,
    preset: Option<String>,
) -> Result<String, String> {
    let mut engine = state.engine();
    let snapshot = match engine.apply_eq(enabled, &bands, preset.as_deref()) {
        Ok(snapshot) => snapshot,
        Err(error) => return Err(error.message),
    };
    if let Some(audio) = state.audio() {
        audio.set_eq(enabled, &engine.eq_bands);
    }
    Ok(snapshot.to_json())
}

/// 按持久化会话恢复播放状态。
#[tauri::command]
fn restore_session(
    state: State<'_, AppState>,
    track_ids: Vec<String>,
    current_id: Option<String>,
    position_ms: u64,
    mode: String,
    _volume_db: f32,
) -> String {
    // Android 数字增益固定 0 dB，音量由系统 / DAC 控制。
    #[cfg(target_os = "android")]
    let volume_db = 0.0;
    #[cfg(not(target_os = "android"))]
    let volume_db = _volume_db;
    let mut engine = state.engine();
    let play_mode = PlayMode::from_str(&mode).unwrap_or(PlayMode::Sequential);
    engine
        .restore_queue(
            &track_ids,
            current_id.as_deref(),
            position_ms,
            play_mode,
            volume_db,
        )
        .to_json()
}

/// 查询输出设备支持的采样率与位深。
#[tauri::command(async)]
fn probe_device_capabilities(name: Option<String>) -> Result<String, String> {
    match entropy_output::probe_device_capabilities(name.as_deref()) {
        Ok(caps) => {
            let ranges: Vec<String> = caps
                .ranges
                .iter()
                .map(|range| {
                    format!(
                        "{{\"minRate\":{},\"maxRate\":{},\"channels\":{},\"format\":{},\"bits\":{}}}",
                        range.min_rate,
                        range.max_rate,
                        range.channels,
                        entropy_ipc::json_string(&range.format),
                        range.bits
                    )
                })
                .collect();
            Ok(format!(
                "{{\"name\":{},\"defaultRate\":{},\"defaultBits\":{},\"defaultChannels\":{},\"defaultFormat\":{},\"ranges\":[{}]}}",
                entropy_ipc::json_string(&caps.name),
                caps.default_rate,
                caps.default_bits,
                caps.default_channels,
                entropy_ipc::json_string(&caps.default_format),
                ranges.join(",")
            ))
        }
        Err(error) => Err(error.message),
    }
}

/// 播放 / 暂停 / 起播的淡入淡出时长；0 只保留 3 ms 防爆音。
#[tauri::command]
fn set_fade_ms(state: State<'_, AppState>, ms: u32) -> Result<(), String> {
    if let Some(audio) = state.audio() {
        audio.set_fade_ms(ms);
    }
    Ok(())
}

/// 枚举系统输出设备名称。
#[tauri::command(async)]
fn list_audio_devices() -> String {    let names: Vec<String> = list_output_devices()
        .iter()
        .map(|name| entropy_ipc::json_string(name))
        .collect();
    format!("[{}]", names.join(","))
}

/// 切换输出设备并重新开流。
#[tauri::command(async)]
fn select_audio_device(state: State<'_, AppState>, name: String) -> String {
    rebuild_audio_output_inner(state, if name.is_empty() { None } else { Some(&name) })
}

/// 蓝牙 / USB 路由变化后用系统默认设备重建输出，并从当前位置恢复播放。
#[tauri::command(async)]
fn rebuild_audio_output(state: State<'_, AppState>) -> String {
    rebuild_audio_output_inner(state, None)
}

/// 按指定设备名重建输出流。
fn rebuild_audio_output_inner(state: State<'_, AppState>, name: Option<&str>) -> String {
    // 先完全释放旧输出流，再按新的系统默认设备开流：
    // 蓝牙 / USB 热插拔时若新旧两路同时占用设备，系统会继续把声音送到旧路由。
    let previous = state.take_audio();
    if let Some(handle) = &previous {
        handle.close_stream();
    }
    drop(previous);
    let (eq_enabled, eq_bands) = {
        let engine = state.engine();
        (engine.eq_enabled, engine.eq_bands)
    };
    let handle = match AudioHandle::spawn_with_device(name) {
        Ok(handle) => handle,
        Err(error) => {
            return entropy_ipc::error_json(&EngineError::new(error.code, error.message));
        }
    };
    handle.set_eq(eq_enabled, &eq_bands);
    state.replace_audio(Some(handle.clone()));
    let mut engine = state.engine();
    let selected = name.unwrap_or("");
    let lower = selected.to_lowercase();
    let transport = if lower.contains("usb") {
        "usb"
    } else if lower.contains("bluetooth") || lower.contains("蓝牙") {
        "bluetooth"
    } else {
        "unknown"
    };
    engine.set_device_route(selected, transport);
    // 与正常切歌共用输出决策：按当前配置恢复共享 / USB 独占 / DSD，并保留播放进度。
    sync_audio(&mut engine, &handle, true);
    let loaded = handle.loaded_path().is_some();
    let info = handle.stream_info();
    if loaded {
        engine.set_stream_status(info.sample_rate, info.bit_depth as u8, info.exclusive);
    } else {
        // 未播放 / 暂停时没有真实流，不把上次的 384 kHz 等参数留在状态里。
        engine.set_stream_status(48_000, 16, false);
    }
    #[cfg(target_os = "android")]
    {
        engine.config.backend = "aaudio".into();
    }
    format!(
        "{{\"ok\":true,\"device\":{},\"loaded\":{loaded}}}",
        entropy_ipc::json_string(&name.unwrap_or("系统默认"))
    )
}

#[cfg(mobile)]
#[tauri::command(async)]
fn pick_library_files() -> String {
    "{\"ok\":true,\"cancelled\":true,\"tracks\":[]}".into()
}

/// 弹出保存对话框并写入文本文件。
#[cfg(desktop)]
#[tauri::command(async)]
fn save_text_file(default_name: String, content: String) -> Result<Option<String>, String> {
    let Some(path) = rfd::FileDialog::new()
        .set_title("保存文件")
        .set_file_name(&default_name)
        .save_file()
    else {
        return Ok(None);
    };
    std::fs::write(&path, content).map_err(|error| error.to_string())?;
    Ok(Some(path.display().to_string()))
}

#[cfg(mobile)]
#[tauri::command(async)]
fn save_text_file(_default_name: String, _content: String) -> Result<Option<String>, String> {
    Err("手机端暂不支持保存对话框".into())
}

/// 弹出目录选择对话框。
#[cfg(desktop)]
#[tauri::command(async)]
fn pick_directory() -> Option<String> {
    rfd::FileDialog::new()
        .set_title("选择音乐文件夹")
        .pick_folder()
        .map(|path| path.display().to_string())
}

#[cfg(mobile)]
#[tauri::command(async)]
fn pick_directory() -> Option<String> {
    None
}

/// 默认浏览根目录：手机为公共存储，桌面为用户主目录。
fn default_browse_root() -> PathBuf {
    #[cfg(target_os = "android")]
    {
        PathBuf::from("/storage/emulated/0")
    }
    #[cfg(not(target_os = "android"))]
    {
        std::env::var("USERPROFILE")
            .or_else(|_| std::env::var("HOME"))
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from("/"))
    }
}

/// 列出可用的存储卷（安卓：内部存储 / SD 卡 / U 盘；桌面返回空）。
///
/// 安卓 11+ 的「所有文件访问权限」覆盖可移动存储，但应用内目录浏览器默认从
/// `/storage/emulated/0` 起步，用户很难自己找到 `/storage/XXXX-XXXX` 的 SD 卡。
/// 这里直接枚举卷，供扫描页一键跳转。
#[cfg(target_os = "android")]
fn android_volumes() -> Vec<(String, String, bool)> {
    let mut items: Vec<(String, String, bool)> = Vec::new();
    let internal = PathBuf::from("/storage/emulated/0");
    if internal.is_dir() {
        items.push(("内部存储".into(), internal.display().to_string(), false));
    }
    // `/storage` 本身是 550 media_rw：普通应用连目录都无法列举，
    // 因此不能靠 read_dir("/storage") 找 SD 卡 / U 盘，改读 mountinfo。
    let mut fuse_names: Vec<String> = Vec::new();
    let mut raw_names: Vec<String> = Vec::new();
    if let Ok(mounts) = std::fs::read_to_string("/proc/self/mountinfo") {
        for line in mounts.lines() {
            // 字段依次为 id parent major:minor root mount_point ...
            let Some(mount_point) = line.split_whitespace().nth(4) else {
                continue;
            };
            let entry = if let Some(name) = mount_point.strip_prefix("/storage/") {
                Some((name, &mut fuse_names))
            } else {
                mount_point
                    .strip_prefix("/mnt/media_rw/")
                    .map(|name| (name, &mut raw_names))
            };
            let Some((name, bucket)) = entry else {
                continue;
            };
            let name = name.trim_matches('/').to_string();
            if name.is_empty()
                || name.contains('/')
                || name.starts_with('.')
                || matches!(name.as_str(), "emulated" | "self" | "runtime" | "expand")
            {
                continue;
            }
            if !bucket.iter().any(|existing| existing == &name) {
                bucket.push(name);
            }
        }
    }
    for name in fuse_names {
        items.push((
            format!("SD 卡 / U 盘（{name}）"),
            format!("/storage/{name}"),
            true,
        ));
    }
    for name in raw_names {
        // 只有原始挂载点、没有 /storage 视图时回落到 /mnt/media_rw。
        if items.iter().any(|(_, path, _)| *path == format!("/storage/{name}")) {
            continue;
        }
        items.push((
            format!("SD 卡 / U 盘（{name}）"),
            format!("/mnt/media_rw/{name}"),
            true,
        ));
    }
    items
}

#[tauri::command(async)]
fn storage_volumes() -> String {
    #[allow(unused_mut)]
    let mut items: Vec<(String, String, bool)> = Vec::new();
    #[cfg(target_os = "android")]
    {
        items = android_volumes();
    }
    let payload: Vec<String> = items
        .iter()
        .map(|(name, path, removable)| {
            format!(
                "{{\"name\":{},\"path\":{},\"removable\":{}}}",
                entropy_ipc::json_string(name),
                entropy_ipc::json_string(path),
                removable
            )
        })
        .collect();
    format!("{{\"ok\":true,\"volumes\":[{}]}}", payload.join(","))
}

/// 列出目录下的子文件夹，供手机端选择扫描目录。
#[tauri::command(async)]
fn list_directories(path: Option<String>) -> String {
    let root = path
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(default_browse_root);
    if !root.is_dir() {
        return entropy_ipc::error_json(&EngineError::new(
            ErrorCode::PathUnreadable,
            format!("目录不可读：{}", root.display()),
        ));
    }
    let mut dirs: Vec<(String, String)> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&root) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let name = path
                .file_name()
                .map(|value| value.to_string_lossy().to_string())
                .unwrap_or_default();
            if name.is_empty() || name.starts_with('.') {
                continue;
            }
            dirs.push((name, path.display().to_string()));
        }
    }
    dirs.sort_by(|a, b| a.0.to_lowercase().cmp(&b.0.to_lowercase()));
    let items: Vec<String> = dirs
        .iter()
        .map(|(name, path)| {
            format!(
                "{{\"name\":{},\"path\":{}}}",
                entropy_ipc::json_string(name),
                entropy_ipc::json_string(path)
            )
        })
        .collect();
    let parent = root
        .parent()
        .map(|value| entropy_ipc::json_string(&value.display().to_string()))
        .unwrap_or_else(|| "null".into());
    format!(
        "{{\"ok\":true,\"path\":{},\"parent\":{},\"dirs\":[{}]}}",
        entropy_ipc::json_string(&root.display().to_string()),
        parent,
        items.join(",")
    )
}

/* ============================================================
入口
============================================================ */

/// 构建并运行 Tauri 应用。
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Android 启动时不要把音频设备初始化放在 WebView 之前：Oboe 打开 USB / 系统输出
    // 可能阻塞数秒，导致启动画面停留。先创建界面，音频在 setup 后异步就绪。
    #[cfg(not(target_os = "android"))]
    let audio = match AudioHandle::spawn() {
        Ok(handle) => {
            handle.set_gain_db(effective_gain_db(-6.0));
            Some(handle)
        }
        Err(error) => {
            eprintln!("音频输出不可用：{} {}", error.code_str(), error.message);
            None
        }
    };
    #[cfg(target_os = "android")]
    let audio: Option<AudioHandle> = None;
    // Android 发布包不内置示例曲目：曲库从零开始，由用户扫描本地音乐。
    let initial_tracks = if cfg!(target_os = "android") {
        Vec::new()
    } else {
        demo_tracks()
    };
    let mut engine = Engine::new(initial_tracks);
    #[cfg(target_os = "android")]
    {
        engine.config.backend = "aaudio".into();
        // Android 音量完全交给系统 / DAC；数字增益固定 0 dB，MQA 守卫才可按真实链路判断。
        engine.volume_db = 0.0;
    }
    if let Some(audio) = &audio {
        // Android 启动阶段不建立输出流，状态里也不要留下 384 kHz 之类的默认值。
        #[cfg(target_os = "android")]
        {
            let _ = audio;
            engine.set_stream_status(48_000, 16, false);
        }
        #[cfg(not(target_os = "android"))]
        {
            let info = audio.stream_info();
            engine.set_stream_status(info.sample_rate, info.bit_depth as u8, info.exclusive);
            // 桌面端同样显示真实默认输出设备，而不是配置里的 USB DAC 占位名。
            let name = audio.device_name();
            if !name.trim().is_empty() {
                engine.set_device_name(&name);
            }
        }
    }

    tauri::Builder::default()
        .manage(AppState {
            engine: Mutex::new(engine),
            audio: Mutex::new(audio),
            library: Mutex::new(None),
        })
        .plugin(init_system_volume())
        .plugin(init_audio_route())
        .plugin(init_media_session())
        .plugin(init_screen_orientation())
        .plugin(usb_direct::init())
        .invoke_handler(tauri::generate_handler![
            get_snapshot,
            send_command,
            open_mini_player,
            close_mini_player,
            mini_player_visible,
            show_main_window,
            window_action,
            audio_status,
            link_diagnostics,
            usb_direct_status,
            usb_direct_request_permission,
            usb_direct_diagnostics,
            usb_direct_retry,
            usb_direct_set_volume,
            usb_direct_set_enabled,
            spectrum_bars,
            system_volume_get,
            system_volume_set,
            set_screen_orientation,
            request_bluetooth_permission,
            audio_route_current,
            battery_optimization_status,
            request_battery_unrestricted,
            set_output_route,
            media_session_update,
            media_session_clear,
            probe_media,
            read_embedded_lyrics,
            decode_media_preview,
            open_media,
            pick_and_open,
            list_library,
            list_library_page,
            write_track_tags,
            repair_mojibake_tags,
            probe_media_paths,
            pick_library_files,
            register_media_paths,
            restore_library_cache,
            remove_library_entries,
            scan_library,
            cancel_library_scan,
            pause_library_scan,
            list_audio_devices,
            probe_device_capabilities,
            select_audio_device,
            rebuild_audio_output,
            set_fade_ms,
            set_queue,
            replace_queue,
            append_queue,
            set_eq,
            restore_session,
            read_text_file,
            local_cover,
            local_covers,
            http_get_json,
            http_get_data_url,
            http_post_json,
            save_text_file,
            pick_directory,
            list_directories,
            storage_volumes,
            lan_servers,
            lan_add_server,
            lan_probe,
            lan_diagnose,
            lan_collect,
            lan_enqueue,
            tracks_meta,
            lan_remove_server,
            lan_list,
            lan_play,
            lan_discover_start,
            lan_discover_status,
            lan_smb_shares,
            dlna_discover,
            dlna_probe,
            dlna_cast
        ])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .setup(|app| {
            // 安卓：保存 AppHandle 供 JNI 回调（划掉任务时停止播放）使用。
            #[cfg(target_os = "android")]
            let _ = ANDROID_APP.set(app.handle().clone());
            // 曲库索引持久化到 SQLite：启动直接加载，前端不再解析/回传整库 JSON。
            if let Ok(data_dir) = app.path().app_data_dir() {
                let _ = std::fs::create_dir_all(&data_dir);
                // 局域网媒体：启动流代理与 SMB 工作线程，并加载已保存的服务器。
                lan::init(data_dir.clone());
                match LibraryDb::open(&data_dir.join("library.sqlite3")) {
                    Ok(db) => {
                        let restored = db.all();
                        let count = restored.len();
                        if count > 0 {
                            let state = app.state::<AppState>();
                            let mut engine = state.engine();
                            // 必须走 merge_external_tracks：它会同时维护 id → index 索引。
                            // 旧实现直接 push 到 tracks，索引缺失导致重启后所有曲目都无法播放 / 恢复会话。
                            let (added, _changed) = engine.merge_external_tracks(restored);
                            eprintln!("[library] SQLite 已加载 {count} 首曲目（新增 {added}）");
                        }
                        let state = app.state::<AppState>();
                        *state.library() = Some(db);
                    }
                    Err(error) => eprintln!("[library] SQLite 打开失败: {error}"),
                }
            }
            #[cfg(desktop)]
            if let Some(icon) = app.default_window_icon().cloned() {
                let toggle = MenuItem::with_id(app, "toggle", "播放 / 暂停", true, None::<&str>)?;
                let prev = MenuItem::with_id(app, "prev", "上一曲", true, None::<&str>)?;
                let next = MenuItem::with_id(app, "next", "下一曲", true, None::<&str>)?;
                let mini = MenuItem::with_id(app, "mini", "迷你条 / 置顶", true, None::<&str>)?;
                let show = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
                let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
                let menu = Menu::with_items(app, &[&toggle, &prev, &next, &mini, &show, &quit])?;
                let _tray = TrayIconBuilder::new()
                    .icon(icon)
                    .tooltip("Entropy Player · 混沌音乐")
                    .menu(&menu)
                    .show_menu_on_left_click(false)
                    .on_menu_event(|app, event| match event.id.as_ref() {
                        "toggle" => {
                            let state = app.state::<AppState>();
                            let playing = state.engine().state == PlaybackState::Playing;
                            let _ = send_command(
                                app.clone(),
                                state,
                                if playing { "engine.pause" } else { "engine.play" }.into(),
                                None,
                            );
                        }
                        "prev" => {
                            let _ = send_command(
                                app.clone(),
                                app.state::<AppState>(),
                                "engine.prev".into(),
                                None,
                            );
                        }
                        "next" => {
                            let _ = send_command(
                                app.clone(),
                                app.state::<AppState>(),
                                "engine.next".into(),
                                None,
                            );
                        }
                        "mini" => {
                            let handle = app.clone();
                            std::thread::spawn(move || {
                                let _ = create_mini_window(&handle);
                            });
                        }
                        "show" => {
                            if let Some(window) = app.get_webview_window("main") {
                                let _ = window.show();
                                let _ = window.set_focus();
                            }
                        }
                        "quit" => app.exit(0),
                        _ => {}
                    })
                    .on_tray_icon_event(|tray, event| {
                        if let TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        } = event
                        {
                            let app = tray.app_handle();
                            if let Some(window) = app.get_webview_window("main") {
                                let _ = window.show();
                                let _ = window.set_focus();
                            }
                        }
                    })
                    .build(app)?;
            }
            // 音频后端异步初始化：界面先出，Oboe 打开设备不阻塞启动画面。
            #[cfg(target_os = "android")]
            {
                let audio_handle = app.handle().clone();
                std::thread::spawn(move || match AudioHandle::spawn() {
                    Ok(audio) => {
                        audio.set_gain_db(effective_gain_db(-6.0));
                        let state = audio_handle.state::<AppState>();
                        if state.install_audio_if_needed(audio.clone()) {
                            let mut engine = state.engine();
                            // Android 的 cpal 枚举名常是手机型号（如 23116PN5BC）：
                            // 共享输出统一显示「系统默认」，直驱接管后才显示真实 DAC 名。
                            if engine.state == PlaybackState::Playing {
                                sync_audio(&mut engine, &audio, false);
                            } else {
                                // 未播放：不把默认设备采样率写进状态。
                                engine.set_stream_status(48_000, 16, false);
                            }
                            let snapshot = engine.snapshot().to_json();
                            drop(engine);
                            let _ = audio_handle.emit("snapshot", snapshot);
                        }
                    }
                    Err(error) => {
                        eprintln!("音频输出不可用：{} {}", error.code_str(), error.message);
                    }
                });
            }
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                // 播放中但输出不活跃的连续 tick 数：≥3 时强制重开一次，仍失败则报错。
                let mut stalled_ticks = 0u32;
                let mut retried = false;
                loop {
                std::thread::sleep(std::time::Duration::from_millis(100));
                let state = handle.state::<AppState>();
                let audio = state.audio();
                let mut engine = state.engine();
                let mut tick: Option<(u64, u64, &'static str)> = None;
                let mut full_snapshot: Option<String> = None;

                if engine.state == PlaybackState::Playing {
                    let mut position_ms: Option<u64> = None;
                    let mut ended = false;
                    #[cfg(target_os = "android")]
                    if usb_direct::active() {
                        position_ms = Some(usb_direct::position_ms());
                        ended = usb_direct::take_ended();
                    }
                    if position_ms.is_none() {
                        if let Some(audio_ref) = audio.as_ref().filter(|handle| handle.is_active()) {
                            position_ms = Some(audio_ref.position_ms());
                            ended = audio_ref.take_ended();
                        }
                    }
                    if let Some(position) = position_ms {
                        stalled_ticks = 0;
                        retried = false;
                        engine.set_stream_active(true);
                        // 流已经活了：清掉我们自己的「没有活跃输出流」占位错误，
                        // 以及上一次直驱失败留下的旧错误（链路已经恢复）。
                        if engine.output_error == STALL_ERROR
                            || engine.output_error.starts_with("USB 直驱")
                        {
                            engine.set_output_error("");
                        }
                        let (relative, reached_end) =
                            cue_position(engine.current_track(), position);
                        engine.set_position(relative);
                        if ended || reached_end {
                            let _ = engine.handle_track_end();
                            if engine.state == PlaybackState::Playing {
                                if let Some(audio_ref) = audio.as_ref() {
                                    sync_audio(&mut engine, audio_ref, true);
                                }
                            } else {
                                // 队列播完 / 暂停：USB 直驱会话与共享流都必须释放，
                                // 否则直驱会继续占用 DAC 输出静音（系统提示音也听不到）。
                                #[cfg(target_os = "android")]
                                {
                                    usb_direct::shutdown();
                                    engine.set_dsd_status(None, 0, None);
                                    engine.set_stream_status(48_000, 16, false);
                                    engine.set_stream_active(false);
                                }
                                if let Some(audio_ref) = audio.as_ref() {
                                    audio_ref.close_stream();
                                }
                            }
                            full_snapshot = Some(engine.snapshot().to_json());
                        }
                    } else {
                        // 显示在播却没有活跃输出：先重试一次开流，仍失败就把原因交给界面。
                        engine.set_stream_active(false);
                        stalled_ticks = stalled_ticks.saturating_add(1);
                        if stalled_ticks >= 3 && !retried {
                            retried = true;
                            if let Some(audio_ref) = audio.as_ref() {
                                sync_audio(&mut engine, audio_ref, true);
                            }
                            full_snapshot = Some(engine.snapshot().to_json());
                        } else if stalled_ticks >= 30 {
                            // 起播开流需要时间（尤其 DAC 刚被占用 / 释放后内核重新绑定），
                            // 连续 3 秒没有活跃输出才判定为异常。
                            if engine.output_error.is_empty() {
                                engine.set_output_error(STALL_ERROR);
                            }
                            // 输出已确认停止：同步把播放状态收为暂停，
                            // 否则界面 / 锁屏会一直显示「正在播放」却没有声音。
                            if engine.state == PlaybackState::Playing {
                                let _ = engine.pause();
                            }
                            full_snapshot = Some(engine.snapshot().to_json());
                        }
                    }
                    tick = Some((
                        engine.position_ms,
                        engine
                            .current_track()
                            .map(|track| track.duration_ms)
                            .unwrap_or(0),
                        engine.state.as_str(),
                    ));
                } else {
                    stalled_ticks = 0;
                    retried = false;
                }
                // 直驱运行中失效：立即回退共享输出并把原因交给界面。
                #[cfg(target_os = "android")]
                if let Some(reason) = usb_direct::take_lost() {
                    engine.set_output_error(format!("USB 直驱已回退共享输出：{reason}"));
                    if let Some(audio_ref) = audio.as_ref() {
                        sync_audio(&mut engine, audio_ref, true);
                    }
                    full_snapshot = Some(engine.snapshot().to_json());
                }
                drop(engine);

                if let Some((position, duration, state_name)) = tick {
                    let payload = format!(
                        "{{\"position_ms\":{},\"duration_ms\":{},\"state\":\"{}\"}}",
                        position, duration, state_name
                    );
                    let _ = handle.emit("position_tick", payload);
                }
                if let Some(snapshot) = full_snapshot {
                    let _ = handle.emit("snapshot", snapshot);
                }
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Entropy Player 启动失败")
        .run(|app_handle, event| {
            #[cfg(target_os = "android")]
            match event {
                // 活动被系统回收 / 用户从最近任务划掉时，Tauri 默认直接退出进程：
                // Android 音频线程、前台媒体服务与锁屏会话都在同一进程里，
                // 进程一退出后台播放就被掐断，再打开应用等于冷启动（旧问题）。
                // 只要仍在播放就阻止退出，让媒体服务与音频线程继续工作。
                tauri::RunEvent::ExitRequested { api, code, .. } => {
                    if code.is_none() {
                        let playing = app_handle.state::<AppState>().engine().state
                            == PlaybackState::Playing;
                        if playing {
                            api.prevent_exit();
                        }
                    }
                }
                // 进程存活但活动已被系统回收时，用户点图标会新建一个未挂载窗口的活动；
                // 在这里把主 WebView 重新挂上去，页面才能重新接上仍在播放的内核。
                tauri::RunEvent::ActivityRequested { activity_id, .. } => {
                    attach_main_webview(app_handle, activity_id);
                }
                // 回到前台：部分 OEM 会保留系统启动图直到窗口被主动显示一次，
                // 这里统一 show + focus，避免「卡在载入界面，点一下才进去」。
                tauri::RunEvent::Resumed => {
                    if let Some(window) = app_handle.get_webview_window("main") {
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                }
                _ => {}
            }
        });
}

/// 安卓活动重建后，把主 WebView 挂到新活动上。
///
/// 创建窗口可能失败：旧窗口还没从窗口管理器移除、新活动尚未 resume 完等。
/// 失败时活动只剩系统启动图（用户看到的就是「卡在载入界面」），
/// 因此先销毁残留的旧窗口，再在后台按间隔重试挂载。
#[cfg(target_os = "android")]
fn attach_main_webview(app: &tauri::AppHandle, activity_id: i32) {
    use std::sync::atomic::Ordering;
    // 用户可能连点图标触发多次请求：只保留一轮挂载，避免互相销毁刚建好的窗口。
    if ATTACH_IN_FLIGHT.swap(true, Ordering::SeqCst) {
        return;
    }
    let Some(window_config) = app.config().app.windows.first().cloned() else {
        ATTACH_IN_FLIGHT.store(false, Ordering::SeqCst);
        return;
    };
    let handle = app.clone();
    std::thread::spawn(move || {
        let attached = (|| {
            for attempt in 0..20u32 {
                // 首次稍等，让新活动完成 resume，避免 WebView 挂在尚未可见的窗口上。
                std::thread::sleep(std::time::Duration::from_millis(if attempt == 0 {
                    200
                } else {
                    250
                }));
                let (tx, rx) = std::sync::mpsc::channel();
                let inner = handle.clone();
                let config = window_config.clone();
                let dispatched = handle.run_on_main_thread(move || {
                    // 成功挂载前还存在的窗口都属于已销毁的活动：先移除，等事件循环处理后再建新窗口。
                    if let Some(stale) = inner.get_webview_window("main") {
                        let _ = stale.destroy();
                        let _ = tx.send(false);
                        return;
                    }
                    let built = tauri::WebviewWindowBuilder::from_config(&inner, &config)
                        .and_then(|builder| builder.activity_id(activity_id).build());
                    match built {
                        Ok(window) => {
                            let _ = window.show();
                            let _ = window.set_focus();
                            let _ = tx.send(true);
                        }
                        Err(error) => {
                            eprintln!("[android] 主窗口挂载失败（第 {} 次）：{error}", attempt + 1);
                            let _ = tx.send(false);
                        }
                    }
                });
                if dispatched.is_err() {
                    return false;
                }
                if matches!(rx.recv_timeout(std::time::Duration::from_secs(2)), Ok(true)) {
                    return true;
                }
            }
            false
        })();
        if !attached {
            eprintln!("[android] 主窗口多次挂载失败，放弃本次重建");
        } else {
            // 活动重建后部分 OEM 会短暂保留系统启动图：连续主动 show 数次，确保内容真正显示。
            for _ in 0..3 {
                std::thread::sleep(std::time::Duration::from_millis(260));
                let inner = handle.clone();
                let _ = handle.run_on_main_thread(move || {
                    if let Some(window) = inner.get_webview_window("main") {
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                });
            }
        }
        ATTACH_IN_FLIGHT.store(false, Ordering::SeqCst);
    });
}

/// 安卓「从最近任务划掉应用」= 关闭播放器。
///
/// 仅靠 ExitRequested 的 prevent_exit，进程保活后音乐会在无界面状态下继续播放，
/// 重新打开时显示成「直接就在播放」。这里由前台服务通过 JNI 调回 Rust：
/// 暂停内核、关闭输出流并同步快照，随后服务结束、进程随活动销毁退出。
#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_com_entropyplayer_desktop_MediaBridge_nativeStopPlayback(
    _env: jni::JNIEnv<'_>,
    _obj: jni::objects::JObject<'_>,
) {
    let Some(handle) = ANDROID_APP.get() else {
        return;
    };
    let state = handle.state::<AppState>();
    let mut engine = state.engine();
    if engine.state != PlaybackState::Playing {
        return;
    }
    let _ = engine.pause();
    if let Some(audio) = state.audio() {
        audio.close_stream();
    }
    let snapshot = engine.snapshot().to_json();
    drop(engine);
    let _ = handle.emit("snapshot", snapshot);
}

#[cfg(test)]
mod dsd_rate_tests {
    use super::*;

    fn dsd_track(multiple: u32) -> Track {
        let format = AudioFormat {
            container: "dsf".into(),
            codec: "dsd".into(),
            sample_rate: 44_100 * multiple,
            bit_depth: 1,
            channels: 2,
            is_dsd: true,
            dsd_rate: Some(multiple),
            bitrate: None,
            lossless: true,
        };
        let mut track = Track::new("id", "title", "artist", "album", 1_000, format);
        track.path = "/tmp/test.dsf".into();
        track
    }

    /// DSD 转 PCM 的目标采样率必须按倍数换算，不能被 352.8 kHz 封顶。
    #[test]
    fn dsd_pcm_rate_follows_multiple() {
        assert_eq!(dsd_pcm_rate_for(&dsd_track(64), 0), Some(176_400));
        assert_eq!(dsd_pcm_rate_for(&dsd_track(128), 0), Some(352_800));
        assert_eq!(dsd_pcm_rate_for(&dsd_track(256), 0), Some(705_600));
        assert_eq!(dsd_pcm_rate_for(&dsd_track(512), 0), Some(1_411_200));
        assert_eq!(dsd_pcm_rate_for(&dsd_track(1024), 0), Some(2_822_400));
    }

    /// 手动挡位优先于自动换算；非 DSD 曲目不参与换算。
    #[test]
    fn dsd_pcm_rate_prefers_manual_rate() {
        assert_eq!(dsd_pcm_rate_for(&dsd_track(256), 176_400), Some(176_400));
        assert_eq!(dsd_pcm_rate_for(&dsd_track(512), 705_600), Some(705_600));
        let mut pcm = dsd_track(64);
        pcm.format.is_dsd = false;
        assert_eq!(dsd_pcm_rate_for(&pcm, 0), None);
    }

    /// dsd_rate 缺失时按采样率反推（原始位率与 DSD/8 两种报告方式都要覆盖）。
    #[test]
    fn dsd_multiple_falls_back_to_sample_rate() {
        let mut track = dsd_track(256);
        track.format.dsd_rate = None;
        track.format.sample_rate = 11_289_600;
        assert_eq!(dsd_multiple_of(&track), 256);
        track.format.sample_rate = 1_411_200; // ffprobe 报 DSD/8 的 PCM 等效速率
        assert_eq!(dsd_multiple_of(&track), 256);
        track.format.sample_rate = 352_800;
        assert_eq!(dsd_multiple_of(&track), 64);
    }
}

#[cfg(test)]
mod cue_tests {
    use super::*;

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "entropy-cue-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|value| value.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_silent_wav(path: &Path, seconds: u32) {
        let sample_rate = 8000u32;
        let channels = 1u16;
        let bits = 16u16;
        let data_len = sample_rate * seconds * u32::from(channels) * u32::from(bits / 8);
        let mut bytes = Vec::new();
        bytes.extend(b"RIFF");
        bytes.extend((36 + data_len).to_le_bytes());
        bytes.extend(b"WAVEfmt ");
        bytes.extend(16u32.to_le_bytes());
        bytes.extend(1u16.to_le_bytes());
        bytes.extend(channels.to_le_bytes());
        bytes.extend(sample_rate.to_le_bytes());
        bytes.extend((sample_rate * u32::from(channels) * u32::from(bits / 8)).to_le_bytes());
        bytes.extend((u16::from(channels) * (bits / 8)).to_le_bytes());
        bytes.extend(bits.to_le_bytes());
        bytes.extend(b"data");
        bytes.extend(data_len.to_le_bytes());
        bytes.resize(bytes.len() + data_len as usize, 0);
        std::fs::write(path, bytes).unwrap();
    }

    #[test]
    fn parses_flac_picture_and_id3_apic() {
        let cover = [0xffu8, 0xd8, 0xff, 0xe0, 1, 2, 3];
        let mime = b"image/jpeg";
        let mut block = Vec::new();
        block.extend(3u32.to_be_bytes()); // 图片类型：封面
        block.extend((mime.len() as u32).to_be_bytes());
        block.extend(mime);
        block.extend(0u32.to_be_bytes()); // 描述为空
        block.extend(1u32.to_be_bytes()); // 宽
        block.extend(1u32.to_be_bytes()); // 高
        block.extend(24u32.to_be_bytes()); // 位深
        block.extend(0u32.to_be_bytes()); // 颜色数
        block.extend((cover.len() as u32).to_be_bytes());
        block.extend(cover);
        let (mime, data) = parse_flac_picture(&block).unwrap();
        assert_eq!(mime, "image/jpeg");
        assert_eq!(data, cover);

        let mut frame = Vec::new();
        frame.push(0); // Latin-1 描述
        frame.extend(b"image/png\0");
        frame.push(3); // 正面封面
        frame.push(0); // 空描述
        frame.extend([0x89u8, 0x50, 0x4e, 0x47, 9, 9]);
        let (mime, data) = parse_apic(&frame).unwrap();
        assert_eq!(mime, "image/png");
        assert_eq!(data, [0x89u8, 0x50, 0x4e, 0x47, 9, 9]);
    }

    #[test]
    fn parses_cue_titles_indexes_and_gbk() {
        let dir = temp_dir();
        let cue = dir.join("album.cue");
        std::fs::write(
            &cue,
            "PERFORMER \"测试艺术家\"\nTITLE \"测试专辑\"\nFILE \"album.wav\" WAVE\n  TRACK 01 AUDIO\n    TITLE \"第一轨\"\n    INDEX 01 00:00:00\n  TRACK 02 AUDIO\n    TITLE \"第二轨\"\n    INDEX 00 03:00:00\n    INDEX 01 03:02:00\n  TRACK 03 AUDIO\n    PERFORMER \"客座歌手\"\n    TITLE \"第三轨\"\n    INDEX 01 05:30:37\n",
        )
        .unwrap();
        let sheet = parse_cue(&cue).expect("cue 应可解析");
        assert_eq!(sheet.album, "测试专辑");
        assert_eq!(sheet.performer, "测试艺术家");
        assert_eq!(sheet.tracks.len(), 3);
        assert_eq!(sheet.tracks[0].start_ms, 0);
        assert_eq!(sheet.tracks[1].start_ms, 182_000);
        assert_eq!(sheet.tracks[2].start_ms, 330_493);
        assert_eq!(sheet.tracks[2].performer, "客座歌手");
        assert_eq!(sheet.tracks[2].audio, dir.join("album.wav"));
        let gbk_cue = dir.join("gbk.cue");
        let (encoded, _, _) = encoding_rs::GBK.encode(
            "PERFORMER \"测试艺术家\"\nTITLE \"测试专辑\"\nFILE \"album.wav\" WAVE\n  TRACK 01 AUDIO\n    TITLE \"第一轨\"\n    INDEX 01 00:00:00\n",
        );
        std::fs::write(&gbk_cue, encoded.as_ref()).unwrap();
        let gbk_sheet = parse_cue(&gbk_cue).expect("GBK cue 应可解析");
        assert_eq!(gbk_sheet.album, "测试专辑");
        assert_eq!(gbk_sheet.tracks[0].title, "第一轨");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cue_accepts_unpadded_index_and_case_mismatched_file() {
        let dir = temp_dir();
        // 真实文件大小写与 CUE 不一致：Android 上必须能找回。
        std::fs::write(dir.join("Album.WAV"), b"RIFF").unwrap();
        let cue = dir.join("album.cue");
        std::fs::write(
            &cue,
            "FILE \"album.wav\" WAVE\n  TRACK 01 AUDIO\n    INDEX 1 00:00:00\n  TRACK 02 AUDIO\n    INDEX 1 01:00:00\n",
        )
        .unwrap();
        let sheet = parse_cue(&cue).expect("cue 应可解析");
        assert_eq!(sheet.tracks.len(), 2);
        assert_eq!(sheet.tracks[0].audio, dir.join("Album.WAV"));
        assert_eq!(sheet.tracks[1].start_ms, 60_000);

        // 500KB 最小文件限制不能把 CUE 表本身过滤掉，否则整张专辑只会剩一首。
        let options = ScanOptions {
            formats: Vec::new(),
            excludes: Vec::new(),
            include_hidden: false,
            max_depth: 4,
            skip_existing: true,
            min_file_size: 500 * 1024,
            min_duration_ms: 0,
            create_playlists: false,
            parallel: false,
        };
        let mut found = Vec::new();
        collect_audio_files(&dir, &options, 0, &mut found);
        assert!(found.contains(&cue));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cue_position_maps_absolute_to_relative_and_detects_end() {
        let mut tracks = demo_tracks();
        let mut track = tracks.remove(0);
        track.duration_ms = 4000;
        assert_eq!(cue_position(Some(&track), 1500), (1500, false));
        assert_eq!(cue_position(Some(&track), 4000), (4000, true));
        track.cue_start_ms = Some(4000);
        assert_eq!(cue_position(Some(&track), 5000), (1000, false));
        assert_eq!(cue_position(Some(&track), 8000), (4000, true));
        assert_eq!(cue_position(Some(&track), 3000), (0, false));
    }

    #[test]
    fn batch_prefers_cue_tracks_and_skips_referenced_audio() {
        let dir = temp_dir();
        let wav = dir.join("album.wav");
        write_silent_wav(&wav, 10);
        let cue = dir.join("album.cue");
        std::fs::write(
            &cue,
            "PERFORMER \"Artist\"\nTITLE \"Album\"\nFILE \"album.wav\" WAVE\n  TRACK 01 AUDIO\n    TITLE \"One\"\n    INDEX 01 00:00:00\n  TRACK 02 AUDIO\n    TITLE \"Two\"\n    INDEX 01 00:05:00\n",
        )
        .unwrap();
        let (tracks, failed) = expand_media_paths(vec![cue, wav]);
        assert_eq!(failed, 0);
        assert_eq!(tracks.len(), 2, "CUE 逐轨优先，整轨文件不得重复入库");
        assert_eq!(tracks[0].cue_index, Some(1));
        assert_eq!(tracks[1].cue_start_ms, Some(5000));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn expands_cue_into_tracks_with_offsets_and_durations() {
        let dir = temp_dir();
        let wav = dir.join("album.wav");
        write_silent_wav(&wav, 10);
        let cue = dir.join("album.cue");
        std::fs::write(
            &cue,
            "PERFORMER \"Artist\"\nTITLE \"Album\"\nFILE \"album.wav\" WAVE\n  TRACK 01 AUDIO\n    TITLE \"One\"\n    INDEX 01 00:00:00\n  TRACK 02 AUDIO\n    TITLE \"Two\"\n    INDEX 01 00:04:00\n  TRACK 03 AUDIO\n    TITLE \"Three\"\n    INDEX 01 00:08:00\n",
        )
        .unwrap();
        let tracks = expand_cue(&cue).expect("cue 应展开为逐轨");
        assert_eq!(tracks.len(), 3);
        assert_eq!(tracks[0].cue_index, Some(1));
        assert_eq!(tracks[0].cue_start_ms, Some(0));
        assert_eq!(tracks[0].duration_ms, 4000);
        assert_eq!(tracks[1].cue_start_ms, Some(4000));
        assert_eq!(tracks[1].duration_ms, 4000);
        assert_eq!(tracks[2].cue_start_ms, Some(8000));
        assert_eq!(tracks[2].duration_ms, 2000);
        assert_eq!(tracks[0].title, "One");
        assert_eq!(tracks[0].artist, "Artist");
        assert_eq!(tracks[0].album, "Album");
        assert_eq!(
            tracks[0].cue_sheet.as_deref(),
            Some(cue.display().to_string().as_str())
        );
        assert_ne!(tracks[0].id, tracks[1].id);
        let json = tracks[0].to_json();
        assert!(json.contains("\"cue_start_ms\":0"));
        assert!(json.contains("\"cue_sheet\":"));
        let again = expand_cue(&cue).expect("重复展开应稳定");
        assert_eq!(again[0].id, tracks[0].id, "CUE 轨 id 必须可跨重启恢复");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
