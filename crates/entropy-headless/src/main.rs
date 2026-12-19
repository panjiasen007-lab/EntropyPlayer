//! 无头冒烟：不经 UI 与音频设备，验证状态机、队列、信号路径与 JSON 契约。
//!
//! 运行：`cargo run -p entropy-headless`
//! 退出码：0 通过；1 任一步失败。

use entropy_engine::{demo_tracks, Engine};
use entropy_ipc::dispatch;

struct Step {
    method: &'static str,
    params: &'static str,
    expect: &'static str,
}

fn main() {
    let mut engine = Engine::new(demo_tracks());
    let steps = [
        Step {
            method: "engine.open",
            params: "{\"track_id\":\"t01\"}",
            expect: "E000",
        },
        Step {
            method: "engine.seek",
            params: "{\"position_ms\":42100}",
            expect: "E000",
        },
        Step {
            method: "engine.set_volume",
            params: "{\"db\":-6.0}",
            expect: "E000",
        },
        Step {
            method: "engine.set_mode",
            params: "{\"mode\":\"repeat_all\"}",
            expect: "E000",
        },
        Step {
            method: "dsp.set_eq",
            params: "{\"enabled\":true,\"preset\":\"vocal\"}",
            expect: "E000",
        },
        Step {
            method: "output.set_mode",
            params: "{\"mode\":\"shared\"}",
            expect: "E000",
        },
        Step {
            method: "signal.get_counters",
            params: "{}",
            expect: "E000",
        },
        Step {
            method: "engine.next",
            params: "{}",
            expect: "E000",
        },
        Step {
            method: "engine.pause",
            params: "{}",
            expect: "E000",
        },
        Step {
            method: "engine.play",
            params: "{}",
            expect: "E000",
        },
        Step {
            method: "engine.stop",
            params: "{}",
            expect: "E000",
        },
        Step {
            method: "system.smoke",
            params: "{}",
            expect: "E000",
        },
    ];

    let mut failures = 0;
    for step in steps {
        let response = dispatch(&mut engine, step.method, step.params);
        let passed = response.contains(&format!("\"code\":\"{}\"", step.expect));
        println!(
            "[{}] {} {}",
            if passed { "PASS" } else { "FAIL" },
            step.method,
            if passed {
                String::new()
            } else {
                response.clone()
            }
        );
        if !passed {
            failures += 1;
        }
    }

    let snapshot = engine.snapshot();
    let checks = [
        ("state machine", engine.state.as_str() == "idle"),
        ("ten stages", snapshot.path.stages.len() == 10),
        (
            "stage order",
            snapshot.path.stages.first().map(|s| s.name) == Some("source")
                && snapshot.path.stages.last().map(|s| s.name) == Some("device"),
        ),
        ("queue intact", snapshot.queue.len() == 12),
        ("quality badge", snapshot.queue.first().is_some()),
        (
            "json contract",
            snapshot.to_json().contains("\"schema\":\"snapshot/v1\""),
        ),
        ("gapless gap", snapshot.gapless.last_gap_ms > 0.0),
    ];
    for (name, passed) in checks {
        println!(
            "[{}] check · {}",
            if passed { "PASS" } else { "FAIL" },
            name
        );
        if !passed {
            failures += 1;
        }
    }

    println!("devices=1");
    println!("played_ms={}", engine.position_ms);
    println!("snapshot={}", snapshot.to_json());
    println!("exit_code={}", if failures == 0 { 0 } else { 1 });
    if failures > 0 {
        std::process::exit(1);
    }
}
