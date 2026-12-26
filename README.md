# Entropy Player · 混沌音乐

**简体中文** | [English](#english)

一款基于 **Tauri 2 + Rust** 的跨平台高保真本地音乐播放器：Rust 负责解码、DSP 与音频输出，TypeScript 负责界面，安卓端配套原生 Kotlin 媒体服务与 USB 直驱。

## 下载

- 最新安装包：[Releases](https://github.com/panjiasen007-lab/EntropyPlayer/releases)
- 当前版本：`EntropyPlayer-v1.1-Android.apk`（arm64-v8a + x86_64，Android 7.0+）

## 功能特性

- **高保真输出**：Android AAudio（Oboe）、自研 USB 直驱等时传输，支持采样率跟随与 DSD → PCM / 原生输出。
- **格式支持**：FLAC / WAV / AIFF / APE / WavPack / DSF / DFF / SACD ISO（逐轨展开）/ CUE / MP3 / AAC / OGG 等，MQA 识别与直通策略。
- **本地曲库**：多目录扫描、SQLite 索引、封面与歌词读取、歌单、最近添加、格式与解码能力探测；扫描页可直接切换内部存储 / SD 卡 / U 盘。
- **局域网多媒体**：自动发现并连接 NAS / 文件服务器（WebDAV、SMB），可添加多台；每台服务器独立浏览与播放队列，支持整目录播放、切歌与拖动进度，与本地曲库互不干扰。
- **DLNA 推送**：搜索同一局域网内的电视 / 音箱 / 功放，把当前歌曲推送到渲染器播放（本机自动暂停）。
- **音频处理**：31 段 EQ、淡入淡出与无缝衔接、音量增益、睡眠定时。
- **播放模式**：顺序 / 列表循环 / 单曲循环 / 随机（洗牌袋 + 播放历史，「上一曲」按实际路径回退）。
- **界面**：横竖版自适应布局、深浅主题、界面透明度（默认 90%）、字号比例、星际动效、实时频谱与逐行歌词。
- **安卓适配**：前台媒体服务 + MediaSession 锁屏 / 通知媒体卡、后台持续播放、通知权限申请、电池优化引导、返回键回桌面保持后台、进程被回收后重进自动接续播放；切歌前自动淡出，避免上一首尾部残留噪声。

## 技术栈

| 层 | 技术 |
| --- | --- |
| 桌面 / 移动壳层 | Tauri 2.13 |
| 音频内核 | Rust（自定义 `entropy-*` crates） |
| 输出后端 | cpal / Oboe（AAudio）/ USB 直驱 |
| 解码 | FFmpeg（内置 ffmpeg / ffprobe）、lofty 标签 |
| 界面 | 原生 TypeScript + Vite 6 + CSS |
| 安卓原生 | Kotlin 插件（媒体会话、屏幕方向、USB、音频路由） |
| 数据 | SQLite（rusqlite） |

## 构建

环境要求：Node.js 18+、Rust stable、JDK 17、Android SDK + NDK 27（仅安卓构建）、Tauri CLI（`npx tauri`）。

```bash
# 安装前端依赖
npm install

# 仅构建前端
npm run build

# 桌面端（Windows / macOS / Linux）
npx tauri build

# 安卓 APK（调试签名，可直接安装）
npx tauri android build --debug --apk --target aarch64 x86_64
```

> 正式发布需要在 `src-tauri/gen/android/app/build.gradle.kts` 中配置自己的签名证书。

## 项目结构

```
src/            前端界面（原生 TS / CSS / 模板）
src-tauri/      Tauri 壳层、Rust 命令、安卓原生工程
  vendor/wry/   修补后的 wry（修复安卓主线程繁忙时的 SendError 崩溃）
crates/         音频内核：core / decoder / dsp / engine / output / ipc / headless
tools/          FFmpeg / FFprobe 与多语言脚本
docs/           设计稿与需求文档
```

## 使用提示（安卓）

- 首次启动请授予「所有文件访问权限」，否则无法扫描本地曲库。
- Android 13+ 请允许通知权限，锁屏 / 通知栏媒体卡依赖前台媒体服务。
- 建议在系统设置中把电池策略设为「无限制」，避免长时间后台播放被系统冻结。

## 第三方组件

FFmpeg、Oboe、cpal、lofty、rusqlite 等第三方组件的许可信息见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。

---

# English

**[简体中文](#entropy-player--混沌音乐)** | English

A cross-platform, high-fidelity local music player built with **Tauri 2 + Rust**. Rust handles decoding, DSP and audio output; TypeScript drives the UI; native Kotlin plugins provide the Android media service and USB direct output.

## Download

- Latest build: [Releases](https://github.com/panjiasen007-lab/EntropyPlayer/releases)
- Current version: `EntropyPlayer-v1.1-Android.apk` (arm64-v8a + x86_64, Android 7.0+)

## Features

- **High-fidelity output**: Android AAudio (Oboe), custom USB direct isochronous transfer, sample-rate following, DSD → PCM / native DSD output.
- **Formats**: FLAC / WAV / AIFF / APE / WavPack / DSF / DFF / SACD ISO (per-track expansion) / CUE / MP3 / AAC / OGG, with MQA detection and passthrough policies.
- **Local library**: multi-folder scanning, SQLite index, covers and lyrics, playlists, recently added, format/capability probing; the scan page can switch between internal storage, SD card and USB drives.
- **LAN media**: connect to NAS / file servers over WebDAV or SMB, add multiple servers, each with its own browser and playback queue; whole-folder play, track switching and seeking work like local files.
- **DLNA casting**: discover TVs / speakers / amplifiers on the same LAN and push the current track to them (local playback pauses automatically).
- **Audio processing**: 31-band EQ, fade in/out and gapless playback, gain, sleep timer.
- **Playback modes**: sequential / repeat all / repeat one / shuffle (shuffle bag + history, so “previous” follows the actual path).
- **Interface**: responsive landscape/portrait layouts, light/dark themes, UI opacity (default 90%), font scale, interstellar motion, real-time spectrum and line-synced lyrics.
- **Android**: foreground media service with MediaSession lock-screen / notification card, continued background playback, notification permission request, battery-optimization guidance, back key returns to home, seamless resume after the activity is reclaimed; tracks fade out before switching to avoid residual noise.

## Tech stack

| Layer | Technology |
| --- | --- |
| Shell | Tauri 2.13 |
| Audio core | Rust (`entropy-*` crates) |
| Output backend | cpal / Oboe (AAudio) / USB direct |
| Decoding | FFmpeg (bundled ffmpeg / ffprobe), lofty tags |
| UI | Vanilla TypeScript + Vite 6 + CSS |
| Android native | Kotlin plugins (media session, screen orientation, USB, audio routing) |
| Storage | SQLite (rusqlite) |

## Build

Requirements: Node.js 18+, Rust stable, JDK 17, Android SDK + NDK 27 (Android only), Tauri CLI (`npx tauri`).

```bash
npm install

# Frontend only
npm run build

# Desktop
npx tauri build

# Android APK (debug-signed, installable)
npx tauri android build --debug --apk --target aarch64 x86_64
```

> For production releases, configure your own signing config in `src-tauri/gen/android/app/build.gradle.kts`.

## Project layout

```
src/            Frontend (vanilla TS / CSS / templates)
src-tauri/      Tauri shell, Rust commands, Android native project
  vendor/wry/   Patched wry (fixes a SendError crash when the Android main thread is busy)
crates/         Audio core: core / decoder / dsp / engine / output / ipc / headless
tools/          FFmpeg / FFprobe and i18n scripts
docs/           Design and requirements documents
```

## Android notes

- Grant “All files access” on first launch so the local library can be scanned.
- Allow notifications on Android 13+; the lock-screen / notification media card depends on the foreground media service.
- Set the battery policy to “Unrestricted” to keep long background playback alive.

## Third-party notices

Licenses for FFmpeg, Oboe, cpal, lofty, rusqlite and others are listed in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
