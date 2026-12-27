/* ============================================================
   Entropy Player — 领域模型（与需求文档 7.4 Snapshot 契约对齐）
   ============================================================ */

export type PlaybackState = 'idle' | 'loading' | 'playing' | 'paused' | 'error';
export type PlayMode = 'sequential' | 'repeat_all' | 'repeat_one' | 'shuffle';
export type DsdMode = 'auto' | 'native' | 'dop' | 'pcm';
export type QualityTier =
  | 'dsd64' | 'dsd128' | 'dsd256' | 'dsd512' | 'dxd'
  | 'hires' | 'sq' | 'hq' | 'standard' | 'unknown' | 'mqa';
export type StageStatus = 'passthrough' | 'changed' | 'bypassed' | 'fallback' | 'error';
export type OutputMode = 'shared' | 'exclusive' | 'strict_exclusive';
export type Backend = 'wasapi' | 'asio' | 'mme' | 'directsound' | 'aaudio' | 'android_hwa';
export type Transport = 'usb' | 'bluetooth' | 'wired' | 'builtin' | 'virtual' | 'unknown';
export type AndroidOutput = 'auto' | 'shared' | 'hwa';

export type ThemeMode = 'system' | 'dark' | 'light';
export type Direction = 'system' | 'portrait' | 'landscape';
export type LyricFx = 'v5' | 'v6' | 'v7' | 'v1' | 'v2' | 'v3' | 'v4';
export type MqaMode = 'auto' | 'on' | 'off';
export type Language = 'zh-CN' | 'zh-TW' | 'en';

export interface TrackFormat {
  container: string;
  codec: string;
  sampleRate: number;
  bitDepth: number;
  channels: number;
  isDsd: boolean;
  dsdRate: number | null;
  bitrate: number | null;
}

export interface LyricLine {
  time: number;
  text: string;
}

export interface Track {
  id: string;
  path: string;
  cueIndex: number | null;
  cueStartMs: number | null;
  cueSheet: string | null;
  title: string;
  artist: string;
  album: string;
  albumArtist: string;
  year: number | null;
  genre: string;
  durationMs: number;
  format: TrackFormat;
  quality: QualityTier;
  isMqa: boolean;
  mqaFold: number | null;
  addedAt: number;
  favorite: boolean;
  tags?: string[];
  coverUrl?: string;
  lyrics: LyricLine[];
  /** 文件内嵌歌词原文；本地 .lrc 优先，其次使用此值。 */
  embeddedLyrics?: string | null;
  sourceNote?: string;
}

export interface QueueItem {
  index: number;
  trackId: string;
  title: string;
  artist: string;
  durationMs: number;
}

export interface SignalStage {
  name: 'source' | 'decode' | 'format' | 'gain' | 'eq' | 'fade' | 'resample' | 'output' | 'device';
  status: StageStatus;
  detail: string;
}

export interface Counters {
  underrun: number;
  droppedFrames: number;
  resampleCount: number;
  decodeErrors: number;
  gainDb: number;
  lastGapMs: number;
}

export interface SignalPath {
  stages: SignalStage[];
  counters: Counters;
}

export interface MqaInfo {
  detected: boolean;
  passthrough: boolean;
  fold: number | null;
  reason: string | null;
}

export interface DeviceInfo {
  backend: Backend;
  id: string;
  name: string;
  mode: OutputMode;
  transport: Transport;
  codec: string;
  bitrateKbps: number;
  wirelessLossy: boolean;
  sampleRate: number;
  bitDepth: number;
  opened: boolean;
  /** 最近一次输出失败的可读原因；空串表示当前没有错误。 */
  lastError?: string;
  /** 当前是否真的有活跃的输出流（播放中为 false 说明「显示在播却没有声音」）。 */
  streamActive?: boolean;
}

export interface GaplessInfo {
  enabled: boolean;
  targetMs: number;
  fallbackActive: boolean;
  lastGapMs: number;
}

export interface Snapshot {
  schema: 'snapshot/v1';
  state: PlaybackState;
  item: Track | null;
  positionMs: number;
  durationMs: number;
  volumeDb: number;
  mode: PlayMode;
  gapless: GaplessInfo;
  mqa: MqaInfo;
  path: SignalPath;
  queue: QueueItem[];
  queueVersion: number;
  device: DeviceInfo;
}

/* ---------------- 配置 ---------------- */

export interface OutputConfig {
  backend: Backend;
  device: string;
  mode: OutputMode;
  followSampleRate: boolean;
  dsd: DsdMode;
  /** DSD 转 PCM 的输出采样率（Hz）；0 = 按 DSD 倍数自动选择（DSD64→176.4k）。 */
  dsdPcmRate: number;
  mqa: MqaMode;
  integerPath: boolean;
  releaseOnPause: boolean;
  androidOutput: AndroidOutput;
  hwaCodec: string;
  dacConfirmed: boolean;
  /** 自研 UAC 直驱：绕过系统混音，直接向 USB DAC 建立专用输出链路。 */
  usbDirect: boolean;
  /** USB 独占时的音量来源：DAC 硬件音量，或固定 0 dB（由 DAC 面板调节）。 */
  exclusiveVolume: 'hardware' | 'fixed';
  /** 共享输出时的音量来源：系统媒体音量（应用 0 dB）或应用内数字音量。 */
  volumeControl: 'system' | 'digital';
}

/** USB 直驱能力与状态（来自 Rust / Kotlin 控制面）。 */
export interface UsbDirectStatus {
  available: boolean;
  permission: boolean;
  deviceName?: string;
  vid?: number;
  pid?: number;
  protocol?: string;
  rates?: number[];
  bits?: number[];
  reason?: string;
  enabled?: boolean;
  active?: boolean;
  ready?: boolean;
  lastError?: string;
}

export interface PlayConfig {
  gapless: boolean;
  targetMs: number;
  fallback: boolean;
  sleepTimerMin: number;
  seekStep: number;
  /** 启动时恢复上次曲目与播放进度。 */
  resumeOnStart: boolean;
  /** 播放 / 暂停 / 起播时的淡入淡出时长（毫秒，0 = 仅保留 3 ms 防爆音）。 */
  fadeMs: number;
  /** 插入耳机或蓝牙耳机时自动继续播放。 */
  autoPlayOnHeadset: boolean;
  /** 播放页左右滑动切歌。 */
  swipeToSkip: boolean;
  /** 跨文件夹自动继续播放（关闭时播放到文件夹末尾停止）。 */
  folderSkip: boolean;
  /** 跨专辑自动继续播放（关闭时播放到专辑末尾停止）。 */
  albumSkip: boolean;
  /** 曲目没有歌词时自动在线匹配并采用最佳结果。 */
  autoFetchLyrics: boolean;
  /** 曲目没有封面时自动在线匹配并采用最佳结果。 */
  autoFetchCovers: boolean;
}

export interface LibraryConfig {
  roots: string[];
  incremental: boolean;
  preferredView: 'songs' | 'albums' | 'artists' | 'genres' | 'years' | 'folders';
  recentLimit: number;
}

export interface LyricsConfig {
  source: 'auto' | 'netease' | 'qq' | 'lrclib';
  offset: number;
  preferLocal: boolean;
}

export interface InterfaceConfig {
  theme: ThemeMode;
  accent: 'ice' | 'violet' | 'magenta' | 'amber' | 'mint' | 'sky' | 'coral' | 'rose';
  language: Language;
  direction: Direction;
  /** 背景动效：off 静止 / reduce 舒缓 / system 标准 / full 快速。 */
  reducedMotion: 'off' | 'system' | 'reduce' | 'full';
  lyricsEffect: LyricFx;
  /** 全站字号比例（百分比）：80 / 100 / 120 / 140，独立于系统字体设置。 */
  fontScale: number;
  /** 界面透明度（百分比）：10–100，越低背景越透出来。 */
  uiOpacity: number;
  /** 界面边框：有线框保留卡片描边，无边框更干净。 */
  frame: 'bordered' | 'borderless';
}

export interface NetworkConfig {
  proxy: string;
  timeoutMs: number;
  rateLimit: boolean;
  lmsEnabled: boolean;
  lmsHost: string;
}

export interface Config {
  version: number;
  output: OutputConfig;
  play: PlayConfig;
  library: LibraryConfig;
  lyrics: LyricsConfig;
  interface: InterfaceConfig;
  network: NetworkConfig;
  portable: boolean;
}

export interface EqState {
  enabled: boolean;
  bypassed: boolean;
  slot: 'A' | 'B';
  a: number[];
  b: number[];
  presetA: string;
  presetB: string;
}

export interface Playlist {
  id: string;
  name: string;
  trackIds: string[];
  createdAt: number;
}

export interface TrackOverride {
  title?: string;
  artist?: string;
  album?: string;
  albumArtist?: string;
  year?: number | null;
  genre?: string;
  tags?: string[];
  coverUrl?: string;
}

export type RouteName =
  | 'play' | 'library' | 'path' | 'eq' | 'settings' | 'sacd' | 'mqa' | 'mini'
  | 'queue' | 'playlists' | 'mode-sleep' | 'recent' | 'formats' | 'devices' | 'lock'
  | 'interface' | 'shortcuts' | 'network' | 'diagnostics' | 'songinfo' | 'link'
  | 'scan' | 'scan-custom' | 'add-folder' | 'add-files' | 'media'
  | 'lyrics-online' | 'covers-online' | 'metadata' | 'tasks';

/** 共享输出链路的真实状态（来自 Rust 音频后端）。 */
export interface SharedLinkDiagnostics {
  deviceName: string;
  active: boolean;
  sampleRate: number;
  bitDepth: number;
  exclusive: boolean;
  underruns: number;
  positionMs: number;
  loadedPath: string;
  lastError: string;
}

/** USB 直驱链路状态；直驱未接入时只有 state / reason。 */
export interface DirectLinkDiagnostics {
  state: string;
  reason?: string;
  deviceName?: string;
  [key: string]: unknown;
}

export interface LinkDiagnostics {
  shared: SharedLinkDiagnostics;
  direct: DirectLinkDiagnostics;
}
