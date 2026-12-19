//! 命令下行 + Snapshot 上行。
//!
//! 与《需求设计文档》7.2 / 7.3 / 7.5 节对齐：JSON-RPC 方法名、错误码与
//! 返回值均可直接映射到 Tauri invoke 与 HarmonyOS NAPI 的 `ep_send_command`。
//!
//! 本骨架只解析演示所需的简单参数（数字 / 字符串 / 布尔），不引入 serde，
//! 便于在无网络的 CI 上编译与测试；完整产品应替换为共享 schema 生成。

use entropy_core::{DsdMode, EngineError, ErrorCode, MqaMode, PlayMode};
use entropy_engine::Engine;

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

/// 从参数 JSON 中读取字符串。
fn parse_string(params: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\"");
    let start = params.find(&needle)? + needle.len();
    let rest = &params[start..];
    let colon = rest.find(':')?;
    let rest = rest[colon + 1..].trim_start();
    let rest = rest.strip_prefix('"')?;
    let end = rest.find('"')?;
    Some(rest[..end].to_string())
}

/// 从参数 JSON 中读取单精度数。
fn parse_f32(params: &str, key: &str) -> Option<f32> {
    let needle = format!("\"{key}\"");
    let start = params.find(&needle)? + needle.len();
    let rest = &params[start..];
    let colon = rest.find(':')?;
    let rest = rest[colon + 1..].trim_start();
    let end = rest
        .find(|c: char| c == ',' || c == '}')
        .unwrap_or(rest.len());
    rest[..end].trim().parse::<f32>().ok()
}

/// 从参数 JSON 中读取无符号整数。
fn parse_u64(params: &str, key: &str) -> Option<u64> {
    let needle = format!("\"{key}\"");
    let start = params.find(&needle)? + needle.len();
    let rest = &params[start..];
    let colon = rest.find(':')?;
    let rest = rest[colon + 1..].trim_start();
    let end = rest
        .find(|c: char| c == ',' || c == '}')
        .unwrap_or(rest.len());
    rest[..end].trim().parse::<u64>().ok()
}

/// 从参数 JSON 中读取布尔值。
fn parse_bool(params: &str, key: &str) -> Option<bool> {
    let needle = format!("\"{key}\"");
    let start = params.find(&needle)? + needle.len();
    let rest = &params[start..];
    let colon = rest.find(':')?;
    let rest = rest[colon + 1..].trim_start();
    if rest.starts_with("true") {
        Some(true)
    } else if rest.starts_with("false") {
        Some(false)
    } else {
        None
    }
}

/// 生成携带快照的成功信封。
fn ok(snapshot: &entropy_core::Snapshot) -> String {
    format!(
        "{{\"code\":\"E000\",\"ok\":true,\"snapshot\":{}}}",
        snapshot.to_json()
    )
}

/// 生成携带原始 JSON 的成功信封。
fn ok_value(json: &str) -> String {
    format!("{{\"code\":\"E000\",\"ok\":true,\"data\":{json}}}")
}

/// 生成失败信封。
fn err(error: &EngineError) -> String {
    format!(
        "{{\"code\":{},\"ok\":false,\"message\":{}}}",
        jstr(error.code.code()),
        jstr(&error.message)
    )
}

/// 供 Tauri / NAPI 壳层复用：JSON 字符串转义。
pub fn json_string(value: &str) -> String {
    jstr(value)
}

/// 成功信封：`{"code":"E000","ok":true,"data":...}`。
pub fn ok_data(json: &str) -> String {
    ok_value(json)
}

/// 失败信封：`{"code":"E...","ok":false,"message":"..."}`。
pub fn error_json(error: &EngineError) -> String {
    err(error)
}

/// 读取必填字符串参数。
fn require_string(params: &str, key: &str) -> Result<String, EngineError> {
    parse_string(params, key)
        .ok_or_else(|| EngineError::new(ErrorCode::InvalidArgument, format!("缺少参数 {key}")))
}

/// 分发一条命令，返回统一 JSON 信封。
pub fn dispatch(engine: &mut Engine, method: &str, params: &str) -> String {
    match run(engine, method, params) {
        Ok(json) => json,
        Err(error) => err(&error),
    }
}

/// 执行单条命令并返回结果 JSON。
fn run(engine: &mut Engine, method: &str, params: &str) -> Result<String, EngineError> {
    match method {
        "engine.open" => require_string(params, "track_id")
            .and_then(|id| engine.open(&id))
            .map(|s| ok(&s)),
        "engine.play" => engine.play().map(|s| ok(&s)),
        "engine.pause" => engine.pause().map(|s| ok(&s)),
        "engine.stop" => engine.stop().map(|s| ok(&s)),
        "engine.seek" => {
            let ms = parse_u64(params, "position_ms").unwrap_or(0);
            engine.seek(ms).map(|s| ok(&s))
        }
        "engine.next" => engine.next(false).map(|s| ok(&s)),
        "engine.prev" => engine.prev().map(|s| ok(&s)),
        "engine.set_mode" => {
            let mode = require_string(params, "mode")?;
            match PlayMode::from_str(&mode) {
                Some(mode) => Ok(ok(&engine.set_mode(mode))),
                None => Err(EngineError::new(
                    ErrorCode::InvalidArgument,
                    format!("未知模式：{mode}"),
                )),
            }
        }
        "engine.cycle_mode" => Ok(ok(&engine.cycle_mode())),
        "engine.set_volume" => {
            let db = parse_f32(params, "db")
                .ok_or_else(|| EngineError::new(ErrorCode::InvalidArgument, "缺少参数 db"))?;
            engine.set_volume(db).map(|s| ok(&s))
        }
        "engine.set_gapless" => {
            let enabled = parse_bool(params, "enabled").unwrap_or(true);
            Ok(ok(&engine.set_gapless(enabled)))
        }
        "engine.set_boundaries" => {
            let folder = parse_bool(params, "folder").unwrap_or(true);
            let album = parse_bool(params, "album").unwrap_or(true);
            Ok(ok(&engine.set_track_boundaries(folder, album)))
        }
        "engine.insert_next" => require_string(params, "track_id")
            .and_then(|id| engine.insert_next(&id))
            .map(|s| ok(&s)),
        "engine.remove" => {
            let index = parse_u64(params, "queue_index").unwrap_or(u64::MAX);
            if index == u64::MAX {
                Err(EngineError::new(
                    ErrorCode::InvalidArgument,
                    "缺少参数 queue_index",
                ))
            } else {
                engine.remove_queue_item(index as usize).map(|s| ok(&s))
            }
        }
        "engine.move" => {
            let from = parse_u64(params, "from").unwrap_or(u64::MAX);
            let to = parse_u64(params, "to").unwrap_or(u64::MAX);
            if from == u64::MAX || to == u64::MAX {
                Err(EngineError::new(
                    ErrorCode::InvalidArgument,
                    "缺少参数 from / to",
                ))
            } else {
                engine
                    .move_queue_item(from as usize, to as usize)
                    .map(|s| ok(&s))
            }
        }
        "engine.clear_queue" => Ok(ok(&engine.clear_queue())),
        "dsp.set_eq" => {
            let enabled = parse_bool(params, "enabled").unwrap_or(false);
            let preset = parse_string(params, "preset");
            engine.set_eq(enabled, preset.as_deref()).map(|s| ok(&s))
        }
        "dsp.set_eq_band" => {
            let index = parse_u64(params, "index").unwrap_or(u64::MAX);
            let db = parse_f32(params, "db")
                .ok_or_else(|| EngineError::new(ErrorCode::InvalidArgument, "缺少参数 db"))?;
            if index == u64::MAX {
                Err(EngineError::new(
                    ErrorCode::InvalidArgument,
                    "缺少参数 index",
                ))
            } else {
                engine.set_eq_band(index as usize, db).map(|s| ok(&s))
            }
        }
        "output.set_mode" => {
            let mode = require_string(params, "mode")?;
            match entropy_core::OutputMode::from_str(&mode) {
                Some(mode) => Ok(ok(&engine.set_output_mode(mode))),
                None => Err(EngineError::new(
                    ErrorCode::InvalidArgument,
                    format!("未知输出模式：{mode}"),
                )),
            }
        }
        "output.set_mqa_passthrough" => {
            let mode = require_string(params, "mode")?;
            match MqaMode::from_str(&mode) {
                Some(mode) => engine.set_mqa_mode(mode).map(|s| ok(&s)),
                None => Err(EngineError::new(
                    ErrorCode::InvalidArgument,
                    format!("未知 MQA 模式：{mode}"),
                )),
            }
        }
        "output.set_dsd_mode" => {
            let mode = require_string(params, "mode")?;
            match DsdMode::from_str(&mode) {
                Some(mode) => Ok(ok(&engine.set_dsd_mode(mode))),
                None => Err(EngineError::new(
                    ErrorCode::InvalidArgument,
                    format!("未知 DSD 模式：{mode}"),
                )),
            }
        }
        "output.set_follow_sample_rate" => {
            let enabled = parse_bool(params, "enabled").ok_or_else(|| {
                EngineError::new(ErrorCode::InvalidArgument, "缺少参数 enabled")
            })?;
            Ok(ok(&engine.set_follow_sample_rate(enabled)))
        }
        "output.set_dsd_pcm_rate" => {
            let rate = parse_u64(params, "rate").unwrap_or(0) as u32;
            Ok(ok(&engine.set_dsd_pcm_rate(rate)))
        }
        "output.set_dac_confirmed" => {
            let confirmed = parse_bool(params, "confirmed").ok_or_else(|| {
                EngineError::new(ErrorCode::InvalidArgument, "缺少参数 confirmed")
            })?;
            Ok(ok(&engine.set_dac_confirmed(confirmed)))
        }
        "signal.get_path" => {
            let snapshot = engine.snapshot();
            Ok(ok_value(&format!(
                "{{\"stages\":{},\"counters\":{}}}",
                stages_json(&snapshot),
                counters_json(&snapshot)
            )))
        }
        "signal.get_counters" => {
            let snapshot = engine.snapshot();
            Ok(ok_value(&counters_json(&snapshot)))
        }
        "signal.reset_counters" => {
            let snapshot = engine.reset_counters();
            Ok(ok_value(&counters_json(&snapshot)))
        }
        "system.smoke" => {
            let snapshot = engine.snapshot();
            Ok(ok_value(&format!(
                "{{\"state\":{},\"devices\":1,\"played_ms\":{},\"exit_code\":0}}",
                jstr(snapshot.state.as_str()),
                snapshot.position_ms
            )))
        }
        "system.quit" => Ok(ok_value("{\"ok\":true}")),
        _ => Err(EngineError::new(
            ErrorCode::UnknownCommand,
            format!("未知命令：{method}"),
        )),
    }
}

/// 序列化信号路径各级状态。
fn stages_json(snapshot: &entropy_core::Snapshot) -> String {
    snapshot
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
        .join(",")
}

/// 序列化信号路径计数器。
fn counters_json(snapshot: &entropy_core::Snapshot) -> String {
    let c = snapshot.path.counters;
    format!(
        "{{\"underrun\":{},\"dropped_frames\":{},\"resample_count\":{},\"decode_errors\":{},\"gain_db\":{:.1},\"last_gap_ms\":{:.1}}}",
        c.underrun, c.dropped_frames, c.resample_count, c.decode_errors, c.gain_db, c.last_gap_ms
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use entropy_engine::demo_tracks;

    fn engine() -> Engine {
        Engine::new(demo_tracks())
    }

    #[test]
    fn unknown_command_maps_to_e002() {
        let mut e = engine();
        let response = dispatch(&mut e, "engine.does_not_exist", "{}");
        assert!(response.contains("\"code\":\"E002\""));
        assert!(response.contains("\"ok\":false"));
    }

    #[test]
    fn open_returns_snapshot_and_e000() {
        let mut e = engine();
        let response = dispatch(&mut e, "engine.open", "{\"track_id\":\"t01\"}");
        assert!(response.contains("\"code\":\"E000\""));
        assert!(response.contains("\"schema\":\"snapshot/v1\""));
        assert!(response.contains("\"title\":\"曲终人散\""));
    }

    #[test]
    fn invalid_volume_is_rejected() {
        let mut e = engine();
        let response = dispatch(&mut e, "engine.set_volume", "{\"db\":12}");
        assert!(response.contains("\"code\":\"E001\""));
    }

    #[test]
    fn state_conflict_is_reported() {
        let mut e = engine();
        let response = dispatch(&mut e, "engine.pause", "{}");
        assert!(response.contains("\"code\":\"E003\""));
    }

    #[test]
    fn string_parser_handles_unicode() {
        assert_eq!(
            parse_string("{\"track_id\":\"t07\"}", "track_id").as_deref(),
            Some("t07")
        );
        assert_eq!(
            parse_string("{\"x\":\"青花瓷\"}", "x").as_deref(),
            Some("青花瓷")
        );
    }

    #[test]
    fn move_command_reorders_queue() {
        let mut e = engine();
        e.open("t01").unwrap();
        let response = dispatch(&mut e, "engine.move", "{\"from\":0,\"to\":2}");
        assert!(response.contains("\"code\":\"E000\""));
        assert_eq!(e.queue[0], "t02");
        assert_eq!(e.queue[2], "t01");
    }

    #[test]
    fn eq_band_command_updates_preset() {
        let mut e = engine();
        let response = dispatch(&mut e, "dsp.set_eq_band", "{\"index\":3,\"db\":4.5}");
        assert!(response.contains("\"code\":\"E000\""));
        assert!(e.eq_enabled);
        assert_eq!(e.eq_preset, "custom");
    }
}
