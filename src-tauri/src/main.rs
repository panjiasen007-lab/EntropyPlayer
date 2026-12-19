//! 桌面入口：实际逻辑在 `entropy_player_lib::run`，供桌面与 Android/iOS 复用。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    entropy_player_lib::run()
}
