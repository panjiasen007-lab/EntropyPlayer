# Entropy Player 第三方开源组件许可

本文档列出 Entropy Player 直接使用或随安装包分发的第三方开源组件及其许可。
所有组件均按其原始许可使用，未修改许可声明。

## 运行时组件

| 组件 | 用途 | 许可 |
| --- | --- | --- |
| [Tauri](https://tauri.app/) | 桌面 / Android 应用壳层与 IPC | MIT / Apache-2.0 |
| [Rust 标准库与 crates.io 依赖](https://www.rust-lang.org/) | 播放内核、解码、输出、数据库 | 绝大多数为 MIT / Apache-2.0 |
| [SQLite](https://www.sqlite.org/)（通过 rusqlite bundled） | 本地曲库索引 | Public Domain |
| [rusqlite](https://github.com/rusqlite/rusqlite) | SQLite Rust 绑定 | MIT |
| [serde / serde_json](https://serde.rs/) | 配置与 IPC 序列化 | MIT / Apache-2.0 |
| [lofty](https://github.com/Serial-ATA/lofty-rs) | 音频标签读写（FLAC / MP3 / M4A / WAV / DSF 等） | MIT |
| [cpal](https://github.com/RustAudio/cpal) | 跨平台音频输出 | Apache-2.0 |
| [wasapi](https://github.com/HEnquist/wasapi-rs) | Windows WASAPI 独占输出 | MIT |
| [oboe](https://github.com/google/oboe) | Android 低延迟音频 | Apache-2.0 |
| [scarletbook](https://crates.io/crates/scarletbook) | SACD ISO 解析 | MIT |
| [encoding_rs](https://github.com/hsivonen/encoding_rs) | 标签编码识别（UTF-8 / GBK / Big5） | Apache-2.0 / MIT |
| [ureq](https://github.com/algesten/ureq) | 在线歌词 / 封面 HTTP 请求 | MIT / Apache-2.0 |
| [jni](https://github.com/jni-rs/jni-rs) | Android 原生插件桥接 | MIT / Apache-2.0 |
| [rfd](https://github.com/PolyMeilex/rfd) | 桌面文件选择对话框 | MIT |
| [base64](https://github.com/marshallpierce/rust-base64) | 封面临时数据传输 | MIT / Apache-2.0 |

## 构建与前端工具

| 组件 | 用途 | 许可 |
| --- | --- | --- |
| [TypeScript](https://www.typescriptlang.org/) | 前端类型检查与编译 | Apache-2.0 |
| [Vite](https://vitejs.dev/) | 前端构建 | MIT |
| [@tauri-apps/cli](https://tauri.app/) | Tauri 构建命令行 | MIT / Apache-2.0 |

## 字体

应用不随安装包分发任何字体文件，界面使用系统内置字体
（Android：Roboto / Noto Sans CJK；Windows：Segoe UI；macOS：PingFang SC）。
因此不存在字体商用授权风险，也不会增加安装包体积。

## 说明

- 以上许可信息基于各组件的官方仓库与 crates.io / npm 元数据。
- 完整依赖树可通过 `cargo tree` 与 `npm ls` 查看。
- 若需再分发本应用，请保留本文件及各组件许可声明。
