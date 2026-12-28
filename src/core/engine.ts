import {
  EQ_FREQS,
  EQ_PRESETS,
  TRACKS,
  TRACK_MAP,
  defaultConfig,
  formatHz,
  initialEq,
} from './catalog';
import {
  bridgeAvailable,
  invokeIpc,
  listenIpc,
  mapSnapshot,
  mapTrack,
  parsePayload,
  type RawSnapshot,
  type RawTrack,
} from './tauriBridge';
import type {
  Config,
  EqState,
  LyricLine,
  MqaInfo,
  Playlist,
  PlayMode,
  QueueItem,
  RouteName,
  SignalStage,
  Snapshot,
  StageStatus,
  Track,
  TrackOverride,
  UsbDirectStatus,
} from './types';

export type EngineEvent =
  | { type: 'tick' }
  | { type: 'snapshot' }
  | { type: 'config' }
  | { type: 'toast'; message: string; tone?: 'info' | 'ok' | 'error' }
  | { type: 'scan' }
  | { type: 'probe' }
  | { type: 'lyrics' }
  | { type: 'cover'; trackId?: string }
  | { type: 'ready' };

type Listener = (event: EngineEvent) => void;

const STORE_KEYS = {
  config: 'ep.config.v1',
  eq: 'ep.eq.v1',
  overrides: 'ep.overrides.v1',
  playlists: 'ep.playlists.v1',
  favorites: 'ep.favorites.v1',
  session: 'ep.session.v1',
  library: 'ep.library.paths.v1',
  libraryCache: 'ep.library.tracks.v2',
  added: 'ep.library.added.v1',
  lyrics: 'ep.lyrics.v1',
  embeddedLyrics: 'ep.lyrics.embedded.v1',
};

interface LibraryEnvelope {
  ok: boolean;
  tracks?: RawTrack[];
  added?: number;
  scanned?: number;
  processed?: number;
  failed?: number;
  removed?: number;
  deleted?: number;
  cancelled?: boolean;
  /** 扫描时解析到的 M3U 歌单（仅在开启“根据 m3u 创建歌单”时返回）。 */
  m3u?: { name: string; paths: string[] }[];
  /** 本次操作中被移除的曲目 id（CUE 展开替换整轨记录 / 删除曲目）。 */
  removed_ids?: string[];
  code?: string;
  message?: string;
}

export interface ScanOptions {
  formats: string[];
  excludes: string[];
  includeHidden: boolean;
  maxDepth: number;
  skipExisting: boolean;
  /** 小于该字节数的歌曲跳过（0 = 不限制）。 */
  minFileSize?: number;
  /** 短于该时长的歌曲跳过（0 = 不限制）。 */
  minDurationMs?: number;
  /** 扫描时根据 .m3u 文件创建歌单。 */
  createPlaylists?: boolean;
  /** 并行扫描文件。 */
  parallel?: boolean;
}

/** 从 localStorage 读取并解析 JSON，失败时返回 null。 */
function readJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

/** 把值序列化为 JSON 写入 localStorage，失败时静默保留内存态。 */
function writeJson(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* 存储不可用时保持内存态 */
  }
}

/** 把数值限制在 lo 与 hi 之间。 */
function clamp(v: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, v));
}

/** Windows-1252 中 0x80–0x9F 的可打印字符 ↔ 原始字节。 */
const CP1252_BYTES: Record<string, number> = {
  '€': 0x80, '‚': 0x82, 'ƒ': 0x83, '„': 0x84, '…': 0x85, '†': 0x86, '‡': 0x87,
  'ˆ': 0x88, '‰': 0x89, 'Š': 0x8a, '‹': 0x8b, 'Œ': 0x8c, 'Ž': 0x8e, '‘': 0x91,
  '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97, '˜': 0x98,
  '™': 0x99, 'š': 0x9a, '›': 0x9b, 'œ': 0x9c, 'ž': 0x9e, 'Ÿ': 0x9f,
};

/** 判断并还原「UTF-8 / GBK 字节被当作 Latin-1 解读」产生的乱码。 */
function repairMojibakeText(value: string): string {
  if (!value) return value;
  const chars = Array.from(value);
  let high = 0;
  const bytes = new Uint8Array(chars.length);
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index];
    const code = char.charCodeAt(0);
    if (code <= 0xff) {
      bytes[index] = code;
      if (code >= 0x80) high += 1;
      continue;
    }
    const mapped = CP1252_BYTES[char];
    if (mapped === undefined) return value;
    bytes[index] = mapped;
    high += 1;
  }
  if (high < 2) return value;
  const looksGood = (text: string): boolean =>
    text !== value && /[\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]/.test(text);
  try {
    const utf8 = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (looksGood(utf8)) return utf8;
  } catch {
    /* 不是 UTF-8，继续尝试 GBK */
  }
  try {
    const gbk = new TextDecoder('gbk', { fatal: true }).decode(bytes);
    if (looksGood(gbk)) return gbk;
  } catch {
    /* 无法还原时保留原文 */
  }
  return value;
}

/** 递归合并配置补丁，数组与标量直接覆盖。 */
function deepMerge<T>(base: T, patch: Record<string, unknown>): T {
  const out = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object') {
      out[k] = deepMerge(out[k], v as Record<string, unknown>);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out as T;
}

export interface ScanTask {
  id: string;
  label: string;
  scanned: number;
  total: number;
  status: 'running' | 'paused' | 'done' | 'cancelled';
  startedAt: number;
}

export interface UiState {
  route: RouteName;
  settingsTab: 'output' | 'play' | 'library' | 'lyrics' | 'interface' | 'about';
  libraryView: 'songs' | 'albums' | 'artists' | 'genres' | 'years' | 'folders';
  libraryFilter: string;
  libraryTab: 'all' | 'dsd' | 'hires' | 'recent' | 'sacd' | 'mqa';
  libraryQuery: string;
  selectedTrackId: string | null;
  paletteOpen: boolean;
  mobileSheet: 'queue' | 'more' | 'fx' | 'theme' | null;
  themeMenuOpen: boolean;
  eqTargetTrackId: string | null;
  editingTrackId: string | null;
}

function normalizeEqPreset(key: string): string {
  // 自定义、平直与内置八种预设之外的历史键一律回落到平直曲线。
  if (key === 'custom' || key === 'flat') return key;
  return EQ_PRESETS.some((preset) => preset.key === key) ? key : 'flat';
}

export class PlayerEngine {
  config: Config;
  eq: EqState;
  queue: string[];
  currentIndex: number;
  positionMs: number;
  state: Snapshot['state'];
  mode: PlayMode;
  private listeners = new Set<Listener>();
  private logs: { time: string; level: string; message: string }[] = [];
  private timer: number | null = null;
  private loadingTimer: number | null = null;
  private fadeUntil = 0;
  private lastGapMs = 0;
  private mqaReason: string | null = null;
  private overrides: Record<string, TrackOverride>;
  playlists: Playlist[];
  favorites: Set<string>;
  scanTask: ScanTask | null = null;
  private scanTimer: number | null = null;
  deviceProbe: 'idle' | 'running' | 'done' = 'idle';
  sleepEndsAt: number | null = null;
  ui: UiState;
  private lastPersist = 0;
  private backend = bridgeAvailable();
  private backendSnapshot: Snapshot | null = null;
  private pendingSession: {
    queue: string[];
    currentId: string | null;
    positionMs: number;
    mode: PlayMode;
    volumeDb: number;
  } | null = null;
  private externalTracks = new Map<string, Track>();
  /** 远程队列元数据补全中的防抖标记。 */
  private syncingTracks = false;
  private allTracksCache: Track[] | null = null;
  /** 队列快照缓存：大队列下避免每次 snapshot 重建数万对象。 */
  private queueItemsCache: { version: number; items: QueueItem[] } | null = null;
  private externalLyrics = new Map<string, LyricLine[]>();
  private embeddedLyricsCache = new Map<string, LyricLine[]>();
  private adoptedLyrics: Record<string, LyricLine[]> = readJson<Record<string, LyricLine[]>>(STORE_KEYS.lyrics) ?? {};
  /** 最近读到的内嵌歌词，重启后可直接显示，避免先闪“未找到歌词”。 */
  private embeddedLyricsStore: Record<string, { text: string; at: number }> =
    readJson<Record<string, { text: string; at: number }>>(STORE_KEYS.embeddedLyrics) ?? {};
  private lyricLoadStarted = new Set<string>();
  private lyricsResolved = new Set<string>();
  private lyricsPendingTracks = new Set<string>();
  private localCovers = new Map<string, string>();
  private coverLoadStarted = new Set<string>();
  /** 文件夹级封面缓存：同一专辑目录只解析一次，其余曲目直接复用。 */
  private folderCovers = new Map<string, string | null>();
  /** 正在读取封面的目录：快速滚动时避免同目录多首曲目重复发起 IPC。 */
  private folderLoading = new Set<string>();

  constructor() {
    const storedConfig = readJson<Config>(STORE_KEYS.config);
    this.config = storedConfig
      ? deepMerge(defaultConfig, storedConfig as unknown as Record<string, unknown>)
      : structuredClone(defaultConfig);
    const storedEq = readJson<EqState>(STORE_KEYS.eq);
    this.eq = storedEq ? { ...initialEq(), ...storedEq } : initialEq();
    // 旧版 EQ 预设已全部移除：旧键回落到平直参考，并同步重置对应槽位曲线。
    const normalizedA = normalizeEqPreset(this.eq.presetA);
    if (normalizedA !== this.eq.presetA) this.eq.a = initialEq().a;
    this.eq.presetA = normalizedA;
    const normalizedB = normalizeEqPreset(this.eq.presetB);
    if (normalizedB !== this.eq.presetB) this.eq.b = initialEq().b;
    this.eq.presetB = normalizedB;
    this.overrides = readJson<Record<string, TrackOverride>>(STORE_KEYS.overrides) ?? {};
    this.playlists = readJson<Playlist[]>(STORE_KEYS.playlists) ?? defaultPlaylists();
    this.favorites = new Set(readJson<string[]>(STORE_KEYS.favorites) ?? TRACKS.filter((t) => t.favorite).map((t) => t.id));

    // 曲库索引由后端 SQLite 在启动时直接载入；这里只恢复本地播放会话与配置。

    const session = readJson<{
      queue: string[];
      currentIndex: number;
      positionMs: number;
      mode: PlayMode;
      volumeDb: number;
      sleepEndsAt?: number | null;
      /** 退出时是否正在播放（旧版本没有该字段时按暂停处理）。 */
      playing?: boolean;
    }>(STORE_KEYS.session);

    const resumeOnStart = this.config.play.resumeOnStart !== false;
    this.queue = resumeOnStart && session?.queue?.length ? session.queue.slice() : [];
    this.currentIndex = resumeOnStart && session ? clamp(session.currentIndex, 0, Math.max(0, this.queue.length - 1)) : 0;
    this.positionMs = resumeOnStart ? session?.positionMs ?? 0 : 0;
    this.mode = session?.mode ?? 'sequential';
    this.volume = session?.volumeDb ?? -6;
    if (session?.sleepEndsAt && session.sleepEndsAt > Date.now()) {
      this.sleepEndsAt = session.sleepEndsAt;
    }
    if (resumeOnStart && session?.queue?.length) {
      // 冷启动只恢复队列 / 曲目 / 进度 / 模式，不自动起播：
      // 重新打开软件应停在暂停态，点播放才开始播放。
      this.pendingSession = {
        queue: this.queue.slice(),
        currentId: this.queue[this.currentIndex] ?? null,
        positionMs: this.positionMs,
        mode: this.mode,
        volumeDb: this.volume,
      };
    }
    this.lastGapMs = 3.2;
    this.state = 'paused';

    this.ui = {
      route: 'play',
      settingsTab: 'output',
      libraryView: 'songs',
      libraryFilter: '',
      libraryTab: 'all',
      libraryQuery: '',
      selectedTrackId: null,
      paletteOpen: false,
      mobileSheet: null,
      themeMenuOpen: false,
      eqTargetTrackId: null,
      editingTrackId: null,
    };

    if (!storedConfig) writeJson(STORE_KEYS.config, this.config);
    this.startClock();
    // 退到后台 / 关闭页面前强制落盘，保证“记忆播放”拿到最新进度。
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') this.persistSession(true);
      });
      window.addEventListener('pagehide', () => this.persistSession(true));
    }
    if (this.backend) this.initBackend();
  }

  /* ---------------- 真实内核桥接 ---------------- */

  private async initBackend() {
    try {
      const raw = await invokeIpc<string>('get_snapshot');
      this.applyBackend(JSON.parse(raw) as RawSnapshot);
    } catch {
      this.backend = false;
      this.emit({ type: 'ready' });
      return;
    }
    try {
      await listenIpc('position_tick', (payload) => this.onBackendTick(payload));
      await listenIpc('transport', (payload) => {
        const data = parsePayload<{
          state?: Snapshot['state'];
          position_ms?: number;
          item?: RawTrack | null;
        }>(payload);
        if (!data) return;
        let changed = false;
        if (data.state && data.state !== this.state) {
          this.state = data.state;
          changed = true;
        }
        if (typeof data.position_ms === 'number' && !this.seekPreviewing) {
          this.positionMs = data.position_ms;
          changed = true;
        }
        if (data.item) {
          const track = mapTrack(data.item);
          if (!TRACK_MAP.has(track.id)) {
            const known = this.externalTracks.get(track.id);
            if (!known) {
              this.externalTracks.set(track.id, track);
              this.invalidateTracks();
            } else if (track.embeddedLyrics) {
              // 缓存恢复的曲目没有内嵌歌词，用内核随快照带回的最新标签补齐。
              known.embeddedLyrics = track.embeddedLyrics;
              this.embeddedLyricsCache.delete(track.id);
              this.invalidateTracks();
            }
          }
          // 已在曲库中的曲目也要补读封面 / 同名歌词（启动恢复与切歌都会走到这里）。
          void this.loadLocalLyrics(track);
          void this.loadLocalCover(track);
          let index = this.queue.indexOf(track.id);
          if (index < 0) {
            this.queue.push(track.id);
            this.queueVersion += 1;
            index = this.queue.length - 1;
          }
          if (index !== this.currentIndex) {
            this.currentIndex = index;
            changed = true;
          }
        }
        if (changed) this.emit({ type: 'snapshot' });
        else this.emit({ type: 'tick' });
      });
      await listenIpc('snapshot', (payload) => {
        const raw = parsePayload<RawSnapshot>(payload);
        if (raw) this.applyBackend(raw);
      });
      await listenIpc('scan_progress', (payload) => {
        const progress = parsePayload<{ scanned: number; total: number; added: number }>(payload);
        if (!progress || !this.scanTask || this.scanTask.status === 'cancelled') return;
        this.scanTask.scanned = progress.scanned;
        this.scanTask.total = progress.total || this.scanTask.total;
        if (this.scanTask.status !== 'paused') this.scanTask.status = 'running';
        this.emit({ type: 'scan' });
      });
      // 远程曲目探测完成后刷新队列元数据（时长 / 艺术家等）。
      await listenIpc('tracks_updated', () => {
        const placeholders = this.queue.filter((id) => {
          if (TRACK_MAP.has(id)) return false;
          const known = this.externalTracks.get(id);
          return !!known && known.durationMs === 0;
        });
        if (placeholders.length) void this.syncExternalTracks(placeholders, true);
      });
    } catch {
      /* 事件通道不可用时仍可依赖命令响应中的 snapshot */
    }
    // 活动 / WebView 被系统回收后重新进入时，音频可能仍在同一进程里播放：
    // 此时后端已有队列与当前曲目，直接接管后端状态即可。
    // 再调 restore_session / 重发输出配置都会把内核重置（重建输出流即断音）。
    const live = this.backendSnapshot;
    const backendAlive = !!live && (!!live.item || live.queue.length > 0);
    const livePlaying = backendAlive && live.state === 'playing';
    if (this.pendingSession) {
      const session = this.pendingSession;
      if (!backendAlive) {
        try {
          const raw = await invokeIpc<string>('restore_session', {
            trackIds: session.queue,
            currentId: session.currentId,
            positionMs: Math.max(0, Math.round(session.positionMs)),
            mode: session.mode,
            volumeDb: session.volumeDb,
          });
          this.applyBackend(JSON.parse(raw) as RawSnapshot);
        } catch {
          /* 会话恢复失败时沿用内核默认队列，不阻塞启动 */
        }
      }
      this.pendingSession = null;
      this.persistSession(true);
    }
    // 接管一个正在播放的内核时，绝不重新下发输出 / EQ / 直驱配置：
    // 这些命令会重建输出流，页面一重建就会把正在播的声音掐断。
    if (livePlaying) {
      this.emit({ type: 'ready' });
      void this.restoreLibrary().catch(() => undefined);
      return;
    }
    this.syncEqBackend();
    void invokeIpc('set_fade_ms', {
      ms: Math.round(clamp(this.config.play.fadeMs ?? 300, 0, 3000)),
    }).catch(() => undefined);
    // 把持久化的输出策略同步给 Rust；否则重启后内核始终使用默认 shared。
    this.remoteCall('output.set_mode', { mode: this.config.output.mode });
    this.remoteCall('output.set_dsd_mode', { mode: this.config.output.dsd });
    this.remoteCall('output.set_dsd_pcm_rate', { rate: this.config.output.dsdPcmRate ?? 0 });
    this.remoteCall('output.set_mqa_passthrough', { mode: this.config.output.mqa });
    this.remoteCall('output.set_dac_confirmed', { confirmed: this.config.output.dacConfirmed });
    this.remoteCall('output.set_follow_sample_rate', { enabled: this.config.output.followSampleRate });
    this.remoteCall('engine.set_boundaries', {
      folder: this.config.play.folderSkip,
      album: this.config.play.albumSkip,
    });
    void invokeIpc('usb_direct_set_enabled', {
      enabled: this.config.output.usbDirect === true,
    }).catch(() => undefined);
    this.emit({ type: 'snapshot' });
    this.emit({ type: 'ready' });
    // 首帧先出来，SQLite 曲库索引随后异步恢复：大曲库不再拖住启动画面。
    void this.restoreLibrary().catch(() => undefined);
  }

  /** 是否运行在 Tauri 内核环境（真实文件 / 音频能力可用）。 */
  get backendReady(): boolean {
    return this.backend;
  }

  /** 拉取一次真实开流状态，供设置页 / 信号路径实时刷新输出流、采样率、位深与端口。 */
  async refreshLiveOutput(): Promise<void> {
    if (!this.backend || !this.backendSnapshot) return;
    const device = this.backendSnapshot.device;
    try {
      const raw = await invokeIpc<string>('audio_status');
      const status = JSON.parse(raw) as {
        available?: boolean;
        active?: boolean;
        stream_rate?: number;
        stream_bits?: number;
        exclusive?: boolean;
      };
      device.streamActive = status.active === true;
      if (status.stream_rate) device.sampleRate = status.stream_rate;
      if (status.stream_bits) device.bitDepth = status.stream_bits;
    } catch {
      /* 读取失败时保留上一帧状态 */
    }
    try {
      // 链路诊断直接查询 USB 直驱与系统共享输出的真实状态：
      // 直驱接管后立即把 DAC 名称 / 采样率 / 位深写回快照，信号路径不再停留在旧端口。
      const raw = await invokeIpc<string | {
        shared?: {
          deviceName?: string;
          active?: boolean;
          sampleRate?: number;
          bitDepth?: number;
          exclusive?: boolean;
        };
        direct?: { state?: string; deviceName?: string; rate?: number; bits?: number };
      }>('link_diagnostics');
      const diagnostics = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const direct = diagnostics?.direct;
      if (direct?.state === 'streaming') {
        if (direct.deviceName) device.name = direct.deviceName;
        if (direct.rate) device.sampleRate = direct.rate;
        if (direct.bits) device.bitDepth = direct.bits;
        device.mode = 'exclusive';
        device.transport = 'usb';
        device.streamActive = true;
      } else {
        const shared = diagnostics?.shared;
        if (shared) {
          if (shared.deviceName) device.name = shared.deviceName;
          if (shared.sampleRate) device.sampleRate = shared.sampleRate;
          if (shared.bitDepth) device.bitDepth = shared.bitDepth;
          device.streamActive = shared.active === true;
          if (device.streamActive) {
            device.mode = shared.exclusive
              ? this.config.output.mode === 'strict_exclusive'
                ? 'strict_exclusive'
                : 'exclusive'
              : 'shared';
          }
        }
      }
    } catch {
      /* 直驱诊断不可用时保留上一帧状态 */
    }
  }

  private applyBackend(raw: RawSnapshot) {
    const mapped = mapSnapshot(raw);
    // 启动恢复期间内核队列还是空的：不要用它覆盖本地记忆队列，
    // 否则第二次打开会先闪一下「未在播放」，等 restore_session 后才恢复歌曲。
    if (this.pendingSession && mapped.queue.length === 0 && !mapped.item) {
      return;
    }
    if (mapped.item) {
      if (!TRACK_MAP.has(mapped.item.id)) {
        const known = this.externalTracks.get(mapped.item.id);
        if (!known) {
          this.externalTracks.set(mapped.item.id, mapped.item);
          this.invalidateTracks();
        } else if (mapped.item.embeddedLyrics) {
          known.embeddedLyrics = mapped.item.embeddedLyrics;
          this.embeddedLyricsCache.delete(mapped.item.id);
          this.invalidateTracks();
        }
      }
      // 曲目已在本地索引时同样需要补读内嵌 / 同名封面与歌词。
      void this.loadLocalLyrics(mapped.item);
      void this.loadLocalCover(mapped.item);
    }
    this.backendSnapshot = mapped;
    this.state = mapped.state;
    // 拖动进度条期间保持本地预览位置，松手提交后再跟随内核。
    if (!this.seekPreviewing) this.positionMs = mapped.positionMs;
    this.volume = mapped.volumeDb;
    this.mode = mapped.mode;
    const previousId = this.queue[this.currentIndex];
    this.queue = mapped.queue.map((item) => item.trackId);
    if (mapped.item && !this.queue.includes(mapped.item.id)) {
      this.queue.push(mapped.item.id);
    }
    this.queueVersion = mapped.queueVersion;
    const index = mapped.item ? this.queue.indexOf(mapped.item.id) : -1;
    if (index >= 0) this.currentIndex = index;
    // 远程队列在后端只保留 id：前端按需补齐标题 / 艺术家 / 时长，
    // 否则播放列表里除当前曲目外都会显示「缺失文件」。
    const unknown = this.queue.filter(
      (id) => !TRACK_MAP.has(id) && !this.externalTracks.has(id),
    );
    if (unknown.length) void this.syncExternalTracks(unknown);
    // 随机播放时记录实际播放路径（含内核自动切歌），锁屏「上一曲」才能按历史回退。
    if (this.mode === 'shuffle' && previousId && mapped.item && mapped.item.id !== previousId) {
      if (this.shuffleHistory[this.shuffleHistory.length - 1] !== previousId) {
        this.shuffleHistory.push(previousId);
      }
    }
    this.emit({ type: 'snapshot' });
    // 播放态变化（含内核看门狗自动暂停）立即落盘；纯进度更新走节流写入。
    if (this.pendingSession) return;
    this.persistSession(mapped.state !== 'playing');
  }

  /** 按 id 向后端批量补齐远程曲目元数据（队列里只有 id）。 */
  private async syncExternalTracks(ids: string[], refreshPlaceholders = false): Promise<void> {
    if (!this.backend || this.syncingTracks) return;
    const missing = ids.filter((id) => {
      if (TRACK_MAP.has(id)) return false;
      const known = this.externalTracks.get(id);
      if (!known) return true;
      // 占位曲目（默认时长 0）在探测完成后用真实元数据覆盖。
      return refreshPlaceholders && known.durationMs === 0;
    });
    if (!missing.length) return;
    this.syncingTracks = true;
    try {
      const raw = await invokeIpc<string>('tracks_meta', { trackIds: missing.slice(0, 800) });
      const parsed = JSON.parse(raw) as { ok?: boolean; tracks?: RawTrack[] };
      if (parsed.ok !== true) return;
      for (const rawTrack of parsed.tracks ?? []) {
        const track = mapTrack(rawTrack);
        if (!TRACK_MAP.has(track.id)) this.externalTracks.set(track.id, track);
      }
      this.invalidateTracks();
      this.emit({ type: 'snapshot' });
    } catch {
      /* 取不到元数据时保留占位，播放不受影响 */
    } finally {
      this.syncingTracks = false;
    }
  }

  /* ---------------- 真实曲库（扫描 / 导入） ---------------- */

  private parseLibrary(response: string): LibraryEnvelope | null {
    try {
      const envelope = JSON.parse(response) as LibraryEnvelope;
      return envelope.ok ? envelope : null;
    } catch {
      return null;
    }
  }

  private applyLibrary(rawTracks: RawTrack[], removedIds?: string[]): Track[] {
    const now = Date.now();
    const removedSet = new Set(removedIds ?? []);
    for (const id of removedSet) {
      this.externalTracks.delete(id);
      this.embeddedLyricsCache.delete(id);
      this.localCovers.delete(id);
    }
    // 重新扫描可能移除整轨 / CUE 旧条目：队列里残留的 id 会导致「曲目不存在」，
    // 这里同步清理，避免后端已经没有该曲目、前端队列仍显示并可点击。
    if (removedSet.size) {
      const currentBefore = this.currentTrackId;
      const nextQueue = this.queue.filter((id) => !removedSet.has(id) || TRACK_MAP.has(id));
      if (nextQueue.length !== this.queue.length) {
        this.queue = nextQueue;
        this.queueVersion += 1;
        const currentIndex = currentBefore ? this.queue.indexOf(currentBefore) : -1;
        this.currentIndex = currentIndex >= 0 ? currentIndex : 0;
        if (currentBefore && removedSet.has(currentBefore)) {
          this.positionMs = 0;
          this.state = 'idle';
        }
      }
    }
    const tracks = rawTracks.map((raw) => {
      const track = mapTrack(raw);
      if (TRACK_MAP.has(track.id)) {
        if (!track.addedAt) track.addedAt = now;
        return track;
      }
      if (!track.addedAt) {
        const previous = this.externalTracks.get(track.id);
        track.addedAt = previous?.addedAt ?? now;
      }
      return track;
    });
    tracks.forEach((track) => {
      if (!TRACK_MAP.has(track.id)) this.externalTracks.set(track.id, track);
    });
    this.invalidateTracks();
    this.emit({ type: 'snapshot' });
    return tracks.filter((track) => !TRACK_MAP.has(track.id));
  }

  /** 恢复出厂设置：停止播放、移除全部曲库索引并清空本地配置（不删除源文件）。 */
  async factoryReset(): Promise<void> {
    if (this.backend) {
      try {
        this.remoteCall('engine.stop');
        const ids = [...this.externalTracks.keys()];
        if (ids.length) await this.removeLibraryTracks(ids, false);
      } catch {
        /* 后端不可用时仍然清理前端缓存 */
      }
    }
    this.externalTracks.clear();
    this.invalidateTracks();
    this.queue = [];
    this.currentIndex = 0;
    this.positionMs = 0;
    this.state = 'idle';
    this.playlists = [];
    this.favorites.clear();
    this.overrides = {};
    this.config = structuredClone(defaultConfig);
    this.eq = initialEq();
    Object.keys(localStorage)
      .filter((key) => key.startsWith('ep.'))
      .forEach((key) => localStorage.removeItem(key));
    this.emit({ type: 'config' });
    window.location.reload();
  }

  /** 自动修复常见的 UTF-8/Latin-1 乱码标签（只写本地索引，不改源文件）。 */
  repairMojibake(): number {
    let fixed = 0;
    for (const track of this.allTracks()) {
      const patch: TrackOverride = {};
      const title = repairMojibakeText(track.title);
      const artist = repairMojibakeText(track.artist);
      const album = repairMojibakeText(track.album);
      const albumArtist = repairMojibakeText(track.albumArtist);
      if (title !== track.title) patch.title = title;
      if (artist !== track.artist) patch.artist = artist;
      if (album !== track.album) patch.album = album;
      if (albumArtist !== track.albumArtist) patch.albumArtist = albumArtist;
      if (!Object.keys(patch).length) continue;
      this.overrides[track.id] = { ...(this.overrides[track.id] ?? {}), ...patch };
      fixed += 1;
    }
    if (fixed) {
      this.invalidateTracks();
      writeJson(STORE_KEYS.overrides, this.overrides);
      this.emit({ type: 'snapshot' });
    }
    return fixed;
  }


  async refreshLibrary(): Promise<Track[]> {
    if (!this.backend) return [];
    try {
      const tracks: Track[] = [];
      await this.loadLibraryPages(tracks);
      return tracks;
    } catch {
      return [];
    }
  }

  /** 从曲库移除曲目；deleteFiles 为真时同时删除源文件。 */
  async removeLibraryTracks(
    ids: string[],
    deleteFiles: boolean,
  ): Promise<{ removed: number; deleted: number; failed: number }> {
    if (!this.backend || !ids.length) return { removed: 0, deleted: 0, failed: 0 };
    try {
      const response = await invokeIpc<string>('remove_library_entries', { ids, deleteFiles });
      const envelope = this.parseLibrary(response);
      if (!envelope?.tracks) {
        this.emit({ type: 'toast', message: '删除失败', tone: 'error' });
        return { removed: 0, deleted: 0, failed: 0 };
      }
      // 后端只回传本次被删除的 id：本地移除即可，不再整库重建。
      const removedSet = new Set([...(envelope.removed_ids ?? []), ...ids]);
      for (const id of removedSet) {
        this.externalTracks.delete(id);
        this.embeddedLyricsCache.delete(id);
        this.localCovers.delete(id);
      }
      this.invalidateTracks();
      const currentId = this.currentTrackId;
      const currentRemoved = !!currentId && removedSet.has(currentId);
      if (currentRemoved) {
        // 正在播放的曲目被移出曲库：队列一并清空，播放条回到待机空状态。
        this.queue = [];
        this.currentIndex = 0;
        this.state = 'idle';
        this.positionMs = 0;
        this.remoteCall('engine.stop');
      } else {
        this.queue = this.queue.filter((id) => !removedSet.has(id) || TRACK_MAP.has(id));
        const index = currentId ? this.queue.indexOf(currentId) : -1;
        this.currentIndex = index >= 0 ? index : 0;
      }
      this.queueVersion += 1;
      this.emit({ type: 'snapshot' });
      return {
        removed: envelope.removed ?? ids.length,
        deleted: envelope.deleted ?? 0,
        failed: envelope.failed ?? 0,
      };
    } catch (error) {
      this.emit({ type: 'toast', message: `删除失败 · ${(error as Error).message}`, tone: 'error' });
      return { removed: 0, deleted: 0, failed: 0 };
    }
  }

  /* ---------------- 系统音量（Android） ---------------- */

  /** 读取系统媒体音量；非安卓或桥不可用时返回 null。 */
  async systemVolume(): Promise<{ level: number; max: number } | null> {
    if (!this.backend) return null;
    try {
      const raw = await invokeIpc<string | { level?: number; max?: number }>('system_volume_get');
      const parsed = typeof raw === 'string' ? (JSON.parse(raw) as { level?: number; max?: number }) : raw;
      if (typeof parsed.level !== 'number' || typeof parsed.max !== 'number' || parsed.max <= 0) {
        return null;
      }
      return { level: parsed.level, max: parsed.max };
    } catch {
      return null;
    }
  }

  /** 设置系统媒体音量（0..max）。 */
  async setSystemVolume(level: number): Promise<{ level: number; max: number } | null> {
    if (!this.backend) return null;
    try {
      const raw = await invokeIpc<string | { level?: number; max?: number }>('system_volume_set', {
        level: Math.round(level),
      });
      const parsed = typeof raw === 'string' ? (JSON.parse(raw) as { level?: number; max?: number }) : raw;
      if (typeof parsed.level !== 'number' || typeof parsed.max !== 'number' || parsed.max <= 0) {
        return null;
      }
      return { level: parsed.level, max: parsed.max };
    } catch {
      return null;
    }
  }

  /** 同步锁屏 / 通知栏媒体信息（仅安卓原生插件可用，桌面静默忽略）。 */
  async updateMediaSession(payload: {
    title: string;
    artist: string;
    album: string;
    durationMs: number;
    positionMs: number;
    playing: boolean;
    coverDataUrl?: string;
  }): Promise<void> {
    if (!this.backend) return;
    try {
      await invokeIpc('media_session_update', { payload });
    } catch {
      /* 平台不支持时保持静默 */
    }
  }

  /** 关闭锁屏媒体会话（停止前台服务）。 */
  async clearMediaSession(): Promise<void> {
    if (!this.backend) return;
    try {
      await invokeIpc('media_session_clear');
    } catch {
      /* 忽略 */
    }
  }

  /** 打开系统多选对话框并探测文件（只识别，不写索引）。 */
  async pickLibraryFiles(): Promise<Track[] | null> {
    if (!this.backend) {
      this.emit({ type: 'toast', message: '文件选择器仅在桌面应用可用', tone: 'info' });
      return null;
    }
    try {
      const response = await invokeIpc<string>('pick_library_files');
      const envelope = this.parseLibrary(response);
      if (!envelope) {
        this.emit({ type: 'toast', message: 'E300 · 文件探测失败', tone: 'error' });
        return null;
      }
      if (envelope.cancelled) return null;
      const tracks = (envelope.tracks ?? []).map(mapTrack).filter((track) => !TRACK_MAP.has(track.id));
      const failed = envelope.failed ?? 0;
      this.emit({
        type: 'toast',
        message: `已识别 ${tracks.length} 个文件${failed ? ` · 失败 ${failed}` : ''}（未写入索引）`,
        tone: failed ? 'info' : 'ok',
      });
      return tracks;
    } catch (error) {
      this.emit({ type: 'toast', message: `IPC 失败 · ${(error as Error).message}`, tone: 'error' });
      return null;
    }
  }

  /** 探测拖入的真实文件路径（只识别，不写索引）。 */
  async probePaths(paths: string[]): Promise<Track[]> {
    if (!this.backend || !paths.length) return [];
    try {
      const response = await invokeIpc<string>('probe_media_paths', { paths });
      const envelope = this.parseLibrary(response);
      if (!envelope?.tracks) {
        this.emit({ type: 'toast', message: 'E300 · 拖入文件不可读', tone: 'error' });
        return [];
      }
      return envelope.tracks.map(mapTrack).filter((track) => !TRACK_MAP.has(track.id));
    } catch (error) {
      this.emit({ type: 'toast', message: `IPC 失败 · ${(error as Error).message}`, tone: 'error' });
      return [];
    }
  }

  /** 把已识别的文件写入索引（FFmpeg 探测由内核完成）。 */
  async registerLibrary(paths: string[]): Promise<Track[]> {
    if (!this.backend || !paths.length) return [];
    try {
      const response = await invokeIpc<string>('register_media_paths', { paths });
      const envelope = this.parseLibrary(response);
      if (!envelope?.tracks) {
        this.emit({ type: 'toast', message: '写入索引失败', tone: 'error' });
        return [];
      }
      const tracks = this.applyLibrary(envelope.tracks ?? [], envelope.removed_ids);
      this.emit({
        type: 'toast',
        message: `已加入曲库 · ${envelope.added ?? paths.length} 首（源文件只读）`,
        tone: 'ok',
      });
      return tracks;
    } catch (error) {
      this.emit({ type: 'toast', message: `IPC 失败 · ${(error as Error).message}`, tone: 'error' });
      return [];
    }
  }

  /** 真实递归扫描目录并写入索引。 */
  async scanFolder(
    root: string,
    options?: ScanOptions,
  ): Promise<{
    tracks: Track[];
    added: number;
    scanned: number;
    m3u?: { name: string; paths: string[] }[];
  } | null> {
    if (!this.backend) return null;
    const optionsJson = JSON.stringify(
      options ?? {
        formats: [],
        excludes: [],
        includeHidden: false,
        maxDepth: 8,
        skipExisting: true,
      },
    );
    if (this.scanTimer !== null) window.clearInterval(this.scanTimer);
    const taskId = `scan-${Date.now()}`;
    this.scanTask = { id: taskId, label: '目录扫描', scanned: 0, total: 0, status: 'running', startedAt: Date.now() };
    this.emit({ type: 'scan' });
    try {
      const response = await invokeIpc<string>('scan_library', { root, optionsJson });
      const envelope = this.parseLibrary(response);
      if (!envelope?.tracks) {
        if (this.scanTask?.id === taskId) this.scanTask.status = 'cancelled';
        this.emit({ type: 'scan' });
        this.emit({ type: 'toast', message: 'E300 · 目录不存在或不可读', tone: 'error' });
        return null;
      }
      const tracks = this.applyLibrary(envelope.tracks ?? [], envelope.removed_ids);
      const cancelled = !!envelope.cancelled || this.scanTask?.status === 'cancelled';
      if (this.scanTask?.id === taskId) {
        this.scanTask.status = cancelled ? 'cancelled' : 'done';
        this.scanTask.scanned = cancelled
          ? envelope.processed ?? this.scanTask.scanned
          : envelope.scanned ?? this.scanTask.scanned;
        this.scanTask.total = envelope.scanned ?? this.scanTask.total;
        this.emit({ type: 'scan' });
      }
      this.emit({
        type: 'toast',
        message: cancelled
          ? `扫描已中断 · 新增 ${envelope.added ?? 0} 首（已入库保留）`
          : `扫描完成 · 共 ${envelope.scanned ?? 0} 个音频文件 · 新增 ${envelope.added ?? 0} 首`,
        tone: cancelled ? 'info' : 'ok',
      });
      return {
        tracks,
        added: envelope.added ?? 0,
        scanned: envelope.scanned ?? 0,
        m3u: Array.isArray(envelope.m3u) ? envelope.m3u : undefined,
      };
    } catch (error) {
      if (this.scanTask?.id === taskId) {
        this.scanTask.status = 'cancelled';
        this.emit({ type: 'scan' });
      }
      this.emit({ type: 'toast', message: `IPC 失败 · ${(error as Error).message}`, tone: 'error' });
      return null;
    }
  }

  async pickDirectory(): Promise<string | null> {
    if (!this.backend) {
      this.emit({ type: 'toast', message: '目录选择器仅在桌面应用可用', tone: 'info' });
      return null;
    }
    try {
      return await invokeIpc<string | null>('pick_directory');
    } catch {
      return null;
    }
  }

  private async restoreLibrary(): Promise<void> {
    // 曲库索引已由后端 SQLite 持久化，启动直接读取。
    // 5 万级曲库按页拉取：整库 JSON 一次性传输 / 解析会让启动卡住数十秒。
    if (this.backend) {
      try {
        if (await this.loadLibraryPages()) return;
      } catch {
        /* SQLite 不可用时继续走旧版缓存迁移 */
      }
    }
    // 旧版本升级迁移：仅在 SQLite 为空时读取一次旧缓存，由后端写入 SQLite 后即弃用。
    const cached = readJson<RawTrack[]>(STORE_KEYS.libraryCache) ?? [];
    const usable = cached.filter((track) => (track.duration_ms ?? 0) > 0);
    if (usable.length) {
      let applied = false;
      try {
        const response = await invokeIpc<string>('restore_library_cache', { tracks: usable });
        const envelope = this.parseLibrary(response);
        // 只有拿到带真实时长的曲目才覆盖缓存；否则回退到逐文件探测。
        if (envelope?.tracks && envelope.tracks.some((track) => track.duration_ms > 0)) {
          this.applyLibrary(envelope.tracks);
          applied = true;
        }
      } catch {
        /* 缓存不可用时回退真实文件探测 */
      }
      if (applied) return;
    }
    const paths = readJson<string[]>(STORE_KEYS.library) ?? [];
    if (!paths.length) return;
    try {
      const response = await invokeIpc<string>('register_media_paths', { paths });
      const envelope = this.parseLibrary(response);
      if (envelope?.tracks) this.applyLibrary(envelope.tracks);
    } catch {
      /* 文件被移动时保持空库，不阻塞启动 */
    }
  }

  /** 曲库分页大小：每页独立传输 / 解析，5 万首也不会出现超大 IPC 负载。 */
  private static readonly LIBRARY_PAGE_SIZE = 2500;

  /**
   * 分页读取曲库并逐页合并。
   * 返回是否读到外部曲目（仅内置示例曲目时返回 false，走旧版迁移逻辑）。
   */
  private async loadLibraryPages(collect?: Track[]): Promise<boolean> {
    let offset = 0;
    let applied = false;
    for (;;) {
      const response = await invokeIpc<string>('list_library_page', {
        offset,
        limit: PlayerEngine.LIBRARY_PAGE_SIZE,
      });
      const envelope = this.parseLibrary(response);
      if (!envelope?.tracks?.length) break;
      if (envelope.tracks.some((track) => !TRACK_MAP.has(track.id))) {
        const added = this.applyLibrary(envelope.tracks);
        collect?.push(...added);
        applied = true;
      }
      offset += envelope.tracks.length;
      if (envelope.tracks.length < PlayerEngine.LIBRARY_PAGE_SIZE) break;
    }
    return applied;
  }

  private onBackendTick(payload: unknown) {
    const tick = parsePayload<{ position_ms?: number; state?: Snapshot['state'] }>(payload);
    if (!tick) return;
    // 拖动进度条期间忽略后端位置，防止进度条被旧位置拉回；松手提交后恢复跟随。
    if (typeof tick.position_ms === 'number' && !this.seekPreviewing) this.positionMs = tick.position_ms;
    if (tick.state) {
      if (this.state !== tick.state) {
        this.state = tick.state;
        this.emit({ type: 'snapshot' });
        return;
      }
    }
    this.emit({ type: 'tick' });
  }

  /** 把命令分流到 Rust 内核；返回 false 表示当前是 mock 模式。 */
  private remoteCall(
    method: string,
    params: Record<string, unknown> = {},
    onError?: (code: string, message: string) => void,
  ): boolean {
    if (!this.backend) return false;
    void (async () => {
      try {
        const response = await invokeIpc<string>('send_command', {
          method,
          params: JSON.stringify(params),
        });
        const envelope = JSON.parse(response) as {
          ok: boolean;
          code?: string;
          message?: string;
          snapshot?: RawSnapshot;
        };
        if (envelope.ok && envelope.snapshot) {
          this.applyBackend(envelope.snapshot);
        } else if (!envelope.ok) {
          onError?.(envelope.code ?? 'E000', envelope.message ?? '命令失败');
          this.emit({
            type: 'toast',
            message: `${envelope.code ?? 'E000'} · ${envelope.message ?? '命令失败'}`,
            tone: 'error',
          });
        }
      } catch (error) {
        onError?.('EIPC', (error as Error).message);
        this.emit({
          type: 'toast',
          message: `IPC 失败 · ${(error as Error).message}`,
          tone: 'error',
        });
      }
    })();
    return true;
  }

  /** 唤起系统文件选择器并用 FFmpeg 探测；仅 Tauri 环境可用。 */
  async pickAndOpen() {
    if (!this.backend) {
      this.emit({ type: 'toast', message: '系统文件选择器（演示）', tone: 'info' });
      return;
    }
    try {
      const response = await invokeIpc<string | null>('pick_and_open');
      if (!response) return;
      const envelope = JSON.parse(response) as {
        ok: boolean;
        code?: string;
        message?: string;
        snapshot?: RawSnapshot;
      };
      if (envelope.ok && envelope.snapshot) {
        this.applyBackend(envelope.snapshot);
        this.emit({ type: 'toast', message: '已载入文件 · FFmpeg 探测完成', tone: 'ok' });
      } else {
        this.emit({
          type: 'toast',
          message: `${envelope.code ?? 'E000'} · ${envelope.message ?? '无法打开文件'}`,
          tone: 'error',
        });
      }
    } catch (error) {
      this.emit({
        type: 'toast',
        message: `IPC 失败 · ${(error as Error).message}`,
        tone: 'error',
      });
    }
  }

  private enrichBackendTrack(track: Track): Track {
    const base = this.effectiveTrack(track.id);
    if (!base) return track;
    return {
      ...base,
      path: track.path,
      durationMs: track.durationMs,
      format: track.format,
      quality: track.quality,
      isMqa: track.isMqa,
      mqaFold: track.mqaFold,
    };
  }

  /* ---------------- 订阅 ---------------- */

  subscribe(fn: Listener) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(e: EngineEvent) {
    if (e.type === 'toast') this.log(e.message, e.tone ?? 'info');
    this.listeners.forEach((fn) => fn(e));
  }

  log(message: string, level = 'info'): void {
    this.logs.unshift({
      time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
      level,
      message,
    });
    if (this.logs.length > 50) this.logs.length = 50;
  }

  recentLogs() {
    return this.logs.slice();
  }

  subscribeTick(fn: () => void) {
    return this.subscribe((e) => {
      if (e.type === 'tick') fn();
    });
  }

  /* ---------------- 快照 ---------------- */

  get currentTrackId(): string | null {
    return this.queue[this.currentIndex] ?? null;
  }

  currentTrack(): Track | null {
    const id = this.currentTrackId;
    return id ? this.effectiveTrack(id) : null;
  }

  effectiveTrack(id: string): Track | null {
    const base = TRACK_MAP.get(id) ?? this.externalTracks.get(id);
    if (!base) return null;
    const ov = this.overrides[id];
    // 本地读取的封面 / 在线采用封面即使没有标签覆盖也要合并进返回对象。
    const coverUrl = ov?.coverUrl ?? this.localCovers.get(id) ?? base.coverUrl;
    if (!ov) return coverUrl === base.coverUrl ? base : { ...base, coverUrl };
    return {
      ...base,
      title: ov.title ?? base.title,
      artist: ov.artist ?? base.artist,
      album: ov.album ?? base.album,
      albumArtist: ov.albumArtist ?? base.albumArtist,
      year: ov.year !== undefined ? ov.year : base.year,
      genre: ov.genre ?? base.genre,
      tags: ov.tags ?? base.tags,
      coverUrl,
    };
  }

  allTracks(): Track[] {
    // 大曲库下 effectiveTrack（合并标签覆盖 / 封面）成本不低，缓存到曲库变更。
    if (this.allTracksCache) return this.allTracksCache;
    this.allTracksCache = [
      ...TRACKS.map((t) => this.effectiveTrack(t.id) ?? t),
      // 外部曲目同样要合并标签覆盖与已读取的封面，否则切换视图重绘后封面会退回占位图。
      ...[...this.externalTracks.values()].map((t) => this.effectiveTrack(t.id) ?? t),
    ];
    return this.allTracksCache;
  }

  private invalidateTracks(): void {
    this.allTracksCache = null;
    this.queueItemsCache = null;
  }

  /** 曲库曲目数：扫描进度等高频路径使用，避免反复构建整份曲目数组。 */
  libraryCount(): number {
    return TRACKS.length + this.externalTracks.size;
  }

  hasOverrides(id: string): boolean {
    return !!this.overrides[id];
  }

  queueItems(): QueueItem[] {
    // 5 万级队列下 snapshot 会被高频调用：按队列版本缓存，避免反复构建数万对象。
    if (this.queueItemsCache?.version === this.queueVersion) return this.queueItemsCache.items;
    const items = this.queue.map((id, index) => {
      const t = this.effectiveTrack(id);
      return { index, trackId: id, title: t?.title ?? '缺失文件', artist: t?.artist ?? '', durationMs: t?.durationMs ?? 0 };
    });
    this.queueItemsCache = { version: this.queueVersion, items };
    return items;
  }

  private deviceRates(): { sampleRate: number; bitDepth: number } {
    const track = this.currentTrack();
    const src = track?.format.sampleRate ?? 96000;
    const bit = track?.format.bitDepth ?? 24;
    if (this.config.output.mode === 'shared') return { sampleRate: 48000, bitDepth: 16 };
    return { sampleRate: src, bitDepth: bit };
  }

  private mqaGuard(track: Track | null): MqaInfo {
    if (!track || !track.isMqa) {
      return { detected: false, passthrough: false, fold: null, reason: null };
    }
    const detected = true;
    const reasons: string[] = [];
    if (this.config.output.mqa === 'off') reasons.push('mode_off');
    if (this.config.output.mode === 'shared') reasons.push('shared_resample');
    if (track.format.bitDepth < 16) reasons.push('bit_depth');
    if (this.volumeDb !== 0) reasons.push('gain_not_zero');
    if (this.eq.enabled && !this.eq.bypassed) reasons.push('eq_enabled');
    if (!this.config.output.dacConfirmed) reasons.push('dac_unconfirmed');
    if (track.format.sampleRate !== this.deviceRates().sampleRate) reasons.push('resample');
    if (this.config.play.gapless) reasons.push('gapless_active');
    const passthrough = reasons.length === 0;
    this.mqaReason = passthrough ? null : reasons[0];
    return { detected, passthrough, fold: track.mqaFold, reason: this.mqaReason };
  }

  private buildPath(track: Track | null, mqa: MqaInfo): SignalStage[] {
    const f = track?.format;
    const dev = this.deviceRates();
    const vol = this.volumeDb;
    const fading = performance.now() < this.fadeUntil;
    const shared = this.config.output.mode === 'shared';
    const isMqaPass = mqa.passthrough;
    const gainStatus: StageStatus = vol === 0 ? 'bypassed' : 'changed';
    const eqStatus: StageStatus = this.eq.enabled && !this.eq.bypassed ? 'changed' : 'bypassed';
    const eqPreset = this.eq.slot === 'A' ? this.eq.presetA : this.eq.presetB;
    const resampleChanged = !!f && f.sampleRate !== dev.sampleRate;
    const dsdCarrier =
      this.config.output.dsd === 'pcm'
        ? null
        : this.config.output.dsd === 'native'
          ? 'Native'
          : 'DoP';

    // 回退路径（无后端）也要显示真实配置的设备名，而不是固定占位。
    const routeName = this.config.output.device?.trim() || (this.config.output.backend === 'android_hwa' ? '蓝牙音频设备' : '本机扬声器');
    const outputDetail =
      this.config.output.backend === 'android_hwa'
        ? `${routeName} · LHDC 无线（有损）· ${this.config.output.hwaCodec}`
        : this.config.output.backend === 'aaudio'
          ? `${routeName} · AAudio 共享（系统重采样）`
          : `WASAPI ${this.config.output.mode === 'shared' ? 'shared' : this.config.output.mode === 'strict_exclusive' ? 'strict exclusive' : 'exclusive'}`;

    const stages: SignalStage[] = [
      {
        name: 'source',
        status: 'passthrough',
        detail: f
          ? `${f.container} · ${f.isDsd ? `DSD${f.dsdRate}` : `${f.bitDepth}/${f.sampleRate / 1000}`}${f.bitrate ? ` · ${f.bitrate} kbps` : ''}${isMqaPass ? ' · MQA 未展开' : ''}`
          : 'idle',
      },
      {
        name: 'decode',
        status: f?.isDsd && !dsdCarrier ? 'changed' : 'passthrough',
        detail: f
          ? f.isDsd
            ? dsdCarrier
              ? `dsd${f.dsdRate} · ${dsdCarrier}${isMqaPass ? ' · 折叠数据保留' : ''}`
              : `dsd${f.dsdRate} → pcm ${dev.sampleRate / 1000} kHz`
            : `pcm ${f.bitDepth}/${f.sampleRate / 1000} · ${f.channels} ch`
          : '—',
      },
      {
        name: 'format',
        status: f?.isDsd && !dsdCarrier ? 'changed' : 'passthrough',
        detail: f
          ? f.isDsd
            ? dsdCarrier === 'Native'
              ? '1-bit 原生位流'
              : dsdCarrier === 'DoP'
                ? 'DoP · 24-bit 帧'
                : 'dsd → pcm 转换'
            : this.config.output.integerPath
              ? `int${f.bitDepth} · 整数通路`
              : `int${f.bitDepth}`
          : '—',
      },
      {
        name: 'gain',
        status: isMqaPass ? 'bypassed' : gainStatus,
        detail: isMqaPass ? '0 dB（MQA 守卫）' : `${vol > 0 ? '+' : ''}${vol.toFixed(1)} dB${vol === 0 ? ' · 已旁路' : ''}`,
      },
      {
        name: 'eq',
        status: isMqaPass ? 'bypassed' : eqStatus,
        detail: isMqaPass ? 'MQA 守卫 · 强制旁路' : eqStatus === 'changed' ? `${eqPreset} · 31 段` : 'flat · 默认旁路',
      },
      {
        name: 'fade',
        status: isMqaPass ? 'bypassed' : fading ? 'changed' : 'bypassed',
        detail: isMqaPass ? 'MQA 守卫 · 关闭' : fading ? '5 ms 斜坡' : 'none · 稳态',
      },
      {
        name: 'resample',
        status: isMqaPass ? 'passthrough' : resampleChanged ? (shared ? 'fallback' : 'changed') : 'passthrough',
        detail: isMqaPass ? 'none' : resampleChanged ? `${f?.sampleRate ?? 0} → ${dev.sampleRate} Hz${shared ? ' · 系统重采样' : ''}` : 'none',
      },
      {
        name: 'output',
        status: 'passthrough',
        detail: outputDetail,
      },
      {
        name: 'device',
        status: resampleChanged && !isMqaPass ? 'fallback' : 'passthrough',
        detail: `${dev.sampleRate} Hz · ${dev.bitDepth} bit · ${this.config.output.device || '本机扬声器'}`,
      },
    ];
    return stages;
  }

  get volumeDb(): number {
    return this.volume;
  }

  private volume = -6;

  /** 立即把当前队列、曲目、进度与播放状态写入本地会话（切后台 / 页面隐藏时调用）。 */
  persistNow(): void {
    this.persistSession(true);
  }

  snapshot(): Snapshot {
    if (this.backendSnapshot) {
      const base = this.backendSnapshot;
      // 本地刚点了新曲目、内核快照还没回来时，播放页先显示本地当前曲目：
      // 大曲库 / 慢设备上开流需要时间，界面不应停留在上一首或“未在播放”。
      const localTrack = this.currentTrack();
      const backendItem = base.item ? this.enrichBackendTrack(base.item) : null;
      const item = localTrack && localTrack.id !== backendItem?.id ? localTrack : backendItem;
      return {
        ...base,
        state: this.state,
        positionMs: Math.min(this.positionMs, item?.durationMs || this.positionMs),
        durationMs: item?.durationMs ?? base.durationMs,
        volumeDb: this.volume,
        mode: this.mode,
        item,
        // 队列 UI 一律用本地队列：点“播放全部”后立即完整显示，
        // 不必等后端 set_queue 的大请求返回。
        queue: this.queueItems(),
      };
    }
    const track = this.currentTrack();
    const dev = this.deviceRates();
    const mqa = this.mqaGuard(track);
    const stages = this.buildPath(track, mqa);
    return {
      schema: 'snapshot/v1',
      state: this.state,
      item: track,
      positionMs: Math.min(this.positionMs, track?.durationMs ?? 0),
      durationMs: track?.durationMs ?? 0,
      volumeDb: this.volume,
      mode: this.mode,
      gapless: {
        enabled: this.config.play.gapless,
        targetMs: this.config.play.targetMs,
        fallbackActive: !!this.config.play.fallback && this.lastGapMs > this.config.play.targetMs && this.lastGapMs > 0,
        lastGapMs: this.lastGapMs,
      },
      mqa,
      path: {
        stages,
        counters: {
          underrun: 0,
          droppedFrames: 0,
          resampleCount: this.config.output.mode === 'shared' && track && track.format.sampleRate !== 48000 ? 1 : 0,
          decodeErrors: 0,
          gainDb: this.volume,
          lastGapMs: this.lastGapMs,
        },
      },
      queue: this.queueItems(),
      queueVersion: this.queueVersion,
      device: {
        backend: this.config.output.backend,
        id: 'local-output',
        name: this.config.output.device || '本机扬声器',
        mode: this.config.output.mode,
        transport: this.config.output.backend === 'android_hwa' ? 'bluetooth' : 'builtin',
        codec: '',
        bitrateKbps: 0,
        wirelessLossy: false,
        sampleRate: dev.sampleRate,
        bitDepth: dev.bitDepth,
        opened: true,
      },
    };
  }

  private queueVersion = 1;

  /* ---------------- 播放控制 ---------------- */

  private startClock() {
    if (this.timer !== null) return;
    this.timer = window.setInterval(() => this.tick(), 100);
  }

  private tick() {
    // 拖动进度条的兜底：若 pointerup / pointercancel 丢失，预览态最多保持 6 秒，
    // 之后恢复跟随内核位置，避免进度条永久停在拖动位置。
    if (this.seekPreviewing && Date.now() - this.seekPreviewAt > 6000) {
      this.seekPreviewing = false;
    }
    // 播放中每 2.5 秒保存进度；异常退出也能恢复到接近当前位置。
    if (this.state === 'playing' && Date.now() - this.lastPersist > 2500) {
      this.persistSession(true);
    }
    if (!this.backend && this.state === 'playing') {
      this.positionMs += 100;
      const duration = this.currentTrack()?.durationMs ?? 0;
      if (duration > 0 && this.positionMs >= duration) {
        this.positionMs = duration;
        this.handleTrackEnd();
        return;
      }
      this.emit({ type: 'tick' });
    }
    if (this.sleepEndsAt && Date.now() >= this.sleepEndsAt) {
      this.sleepEndsAt = null;
      this.config = deepMerge(this.config, { play: { sleepTimerMin: 0 } });
      writeJson(STORE_KEYS.config, this.config);
      this.pause();
      this.persistSession(true);
      this.emit({ type: 'toast', message: '睡眠定时到点 · 已暂停', tone: 'info' });
    }
  }

  private handleTrackEnd() {
    if (this.mode === 'repeat_one') {
      this.positionMs = 0;
      this.emit({ type: 'snapshot' });
      return;
    }
    if (this.mode === 'sequential' && this.currentIndex >= this.queue.length - 1) {
      this.state = 'idle';
      this.positionMs = 0;
      this.emit({ type: 'snapshot' });
      // 队列播完属于终态：立即落盘，重新打开时不应自动续播。
      this.persistSession(true);
      return;
    }
    this.next(true);
  }

  /** 命令被内核拒绝后回拉一次真实快照，撤回本地乐观状态，避免界面 / 锁屏与真实播放不一致。 */
  private async resyncSnapshot(): Promise<void> {
    if (!this.backend) return;
    try {
      const raw = await invokeIpc<string>('get_snapshot');
      this.applyBackend(JSON.parse(raw) as RawSnapshot);
    } catch {
      /* 回拉失败时保持当前状态，等待下一次快照 */
    }
  }

  open(trackId: string, autoPlay = true) {
    if (
      this.remoteCall(
        'engine.open',
        { track_id: trackId, auto_play: autoPlay },
        () => void this.resyncSnapshot(),
      )
    ) {
      // 与内核一致：曲目不在队列时追加到末尾并立即成为当前曲目。
      // 否则播放页标题要等后端快照回来才切换（大曲库下会有明显延迟）。
      let index = this.queue.indexOf(trackId);
      if (index < 0) {
        this.queue.push(trackId);
        this.queueVersion += 1;
        index = this.queue.length - 1;
      }
      this.currentIndex = index;
      this.positionMs = 0;
      this.state = 'loading';
      this.fadeUntil = performance.now() + 280;
      this.emit({ type: 'snapshot' });
      this.persistSession(true);
      return;
    }
    if (!TRACK_MAP.has(trackId) && !this.externalTracks.has(trackId)) {
      this.emit({ type: 'toast', message: 'E300 · 路径不存在或不可读', tone: 'error' });
      return;
    }
    let index = this.queue.indexOf(trackId);
    if (index < 0) {
      this.queue.push(trackId);
      index = this.queue.length - 1;
      this.queueVersion += 1;
    }
    this.currentIndex = index;
    this.positionMs = 0;
    this.state = 'loading';
    this.fadeUntil = performance.now() + 280;
    this.emit({ type: 'snapshot' });
    if (this.loadingTimer !== null) window.clearTimeout(this.loadingTimer);
    this.loadingTimer = window.setTimeout(() => {
      if (this.currentIndex !== index) return;
      this.state = autoPlay ? 'playing' : 'paused';
      this.lastGapMs = 0;
      this.emit({ type: 'snapshot' });
      this.persistSession();
    }, 220);
  }

  toggle() {
    if (this.state === 'playing') this.pause();
    else this.play();
  }

  play() {
    if (this.state === 'playing') return;
    const currentId = this.currentTrackId;
    // 没有当前曲目：优先从播放列表第一首开始；列表也为空时给出明确提示。
    if (!currentId) {
      if (!this.queue.length) {
        this.emit({ type: 'toast', message: '播放列表没有歌曲', tone: 'info' });
        return;
      }
      this.currentIndex = 0;
      this.open(this.queue[0]);
      return;
    }
    if (this.backend) {
      this.state = 'playing';
      this.fadeUntil = performance.now() + 160;
      this.emit({ type: 'snapshot' });
      // 后端拒绝起播（曲目不可用 / 输出打不开）时撤回乐观状态：
      // 否则界面与锁屏会停在「正在播放」，实际没有声音。
      this.remoteCall('engine.play', {}, () => void this.resyncSnapshot());
      this.persistSession(true);
      return;
    }
    if (this.state === 'error' || this.state === 'idle') {
      this.open(currentId);
      return;
    }
    this.state = 'playing';
    this.fadeUntil = performance.now() + 160;
    this.emit({ type: 'snapshot' });
  }

  pause() {
    if (this.state !== 'playing') return;
    if (this.remoteCall('engine.pause')) {
      this.state = 'paused';
      this.fadeUntil = 0;
      this.emit({ type: 'snapshot' });
      // 暂停必须立即落盘：否则会话里仍是 playing=true，进程被回收后重新打开会自动续播。
      this.persistSession(true);
      return;
    }
    this.state = 'paused';
    this.fadeUntil = 0;
    this.emit({ type: 'snapshot' });
    if (this.config.output.releaseOnPause && this.config.output.mode !== 'shared') {
      this.emit({ type: 'toast', message: '独占输出已释放 · 播放位置已保留', tone: 'info' });
    }
    this.persistSession(true);
  }

  stop() {
    if (this.remoteCall('engine.stop')) {
      this.state = 'idle';
      this.positionMs = 0;
      this.emit({ type: 'snapshot' });
      this.emit({ type: 'toast', message: '已停止', tone: 'info' });
      this.persistSession(true);
      return;
    }
    this.state = 'idle';
    this.positionMs = 0;
    this.emit({ type: 'snapshot' });
    this.emit({ type: 'toast', message: '已停止', tone: 'info' });
    this.persistSession(true);
  }

  /** 拖动进度条期间为 true：忽略后端回传的位置，避免拖动时指针被旧位置拉回。 */
  private seekPreviewing = false;
  /** 最近一次拖动预览时间：pointerup 丢失时用于自动恢复。 */
  private seekPreviewAt = 0;

  /**
   * 拖动进度条的 UI 预览：只更新本地播放位置并重绘进度，
   * 不写会话、不通知内核，保证手指拖动跟手。
   */
  seekPreview(ms: number) {
    const track = this.currentTrack();
    if (!track) return;
    this.seekPreviewing = true;
    this.seekPreviewAt = Date.now();
    this.positionMs = clamp(Math.round(ms), 0, track.durationMs);
    this.emit({ type: 'tick' });
  }

  /**
   * 提交拖动结果：松手时一次性下发 seek 并保存会话，
   * 避免拖动过程中反复触发内核重启解码与磁盘写入。
   */
  commitSeek(ms?: number) {
    const track = this.currentTrack();
    if (!track) return;
    if (typeof ms === 'number') this.positionMs = clamp(Math.round(ms), 0, track.durationMs);
    this.seekPreviewing = false;
    const target = this.positionMs;
    this.emit({ type: 'tick' });
    this.emit({ type: 'snapshot' });
    this.persistSession(true);
    if (!this.backend) return;
    this.remoteCall('engine.seek', { position_ms: target });
  }

  seek(ms: number) {
    this.commitSeek(ms);
  }

  seekBy(seconds: number) {
    this.seek(this.positionMs + seconds * 1000);
  }

  next(auto = false) {
    if (!this.queue.length) return;
    let target = this.currentIndex;
    if (auto && this.mode === 'repeat_one') {
      this.seek(0);
      return;
    }
    if (this.mode === 'shuffle') {
      if (this.queue.length === 1) {
        target = 0;
      } else {
        // 一轮内不重复：洗牌袋用完后再重新装填
        const currentId = this.queue[this.currentIndex];
        let bag = this.shuffleBag.filter((id) => id !== currentId && this.queue.includes(id));
        if (!bag.length) {
          this.shuffleBag = this.queue.filter((id) => id !== currentId);
          bag = this.shuffleBag.slice();
        }
        const pick = bag[Math.floor(Math.random() * bag.length)];
        target = this.queue.indexOf(pick);
        this.shuffleBag = this.shuffleBag.filter((id) => id !== pick);
        // 记录随机播放走过的曲目：锁屏 / 媒体岛的「上一曲」要按随机历史回退。
        const leaving = this.queue[this.currentIndex];
        if (leaving) this.shuffleHistory.push(leaving);
      }
    } else if (this.currentIndex < this.queue.length - 1) {
      target = this.currentIndex + 1;
    } else if (this.mode === 'repeat_all') {
      target = 0;
    } else {
      if (auto) {
        this.state = 'idle';
        this.positionMs = 0;
        this.emit({ type: 'snapshot' });
        return;
      }
      target = 0;
    }
    if (!auto) {
      // 手动切歌：本地立即切到目标曲目并通知内核开流，
      // 不等后端快照返回，界面与标题即时响应。
      this.open(this.queue[target]);
      return;
    }
    const sameRate =
      TRACK_MAP.get(this.queue[this.currentIndex] ?? '')?.format.sampleRate ===
      TRACK_MAP.get(this.queue[target] ?? '')?.format.sampleRate;
    this.currentIndex = target;
    this.positionMs = 0;
    this.lastGapMs = this.config.play.gapless && sameRate ? 3.2 : this.config.play.fallback ? 48 : 120;
    this.fadeUntil = performance.now() + 220;
    const gaplessNow = this.config.play.gapless && sameRate;
    this.state = gaplessNow ? 'playing' : 'loading';
    this.emit({ type: 'snapshot' });
    if (!gaplessNow) {
      if (this.loadingTimer !== null) window.clearTimeout(this.loadingTimer);
      const expected = target;
      this.loadingTimer = window.setTimeout(() => {
        if (this.currentIndex !== expected) return;
        this.state = 'playing';
        this.emit({ type: 'snapshot' });
      }, 180);
    }
    this.persistSession();
  }

  prev() {
    if (!this.queue.length) return;
    if (this.positionMs > 8000) {
      this.seek(0);
      return;
    }
    // 随机播放：优先按实际播放过的历史回退，与「下一曲」的随机顺序一致。
    if (this.mode === 'shuffle') {
      const previousId = this.shuffleHistory.pop();
      if (previousId) {
        const index = this.queue.indexOf(previousId);
        if (index >= 0) {
          this.open(this.queue[index]);
          return;
        }
      }
    }
    let target = this.currentIndex - 1;
    if (target < 0) target = this.mode === 'repeat_all' ? this.queue.length - 1 : 0;
    // 手动切歌同样本地先行，避免等待后端快照造成“点了没反应”。
    this.open(this.queue[target]);
  }

  cycleMode() {
    const order: PlayMode[] = ['sequential', 'repeat_all', 'repeat_one', 'shuffle'];
    this.mode = order[(order.indexOf(this.mode) + 1) % order.length];
    if (this.mode === 'shuffle') {
      this.shuffleBag = this.queue.slice();
      this.shuffleHistory = [];
    }
    this.emit({ type: 'snapshot' });
    this.remoteCall('engine.cycle_mode');
  }

  setMode(mode: PlayMode) {
    this.mode = mode;
    if (mode === 'shuffle') {
      this.shuffleBag = this.queue.slice();
      this.shuffleHistory = [];
    }
    this.emit({ type: 'snapshot' });
    this.remoteCall('engine.set_mode', { mode });
  }

  private shuffleBag: string[] = [];
  /** 随机播放已走过的曲目，供「上一曲」回退。 */
  private shuffleHistory: string[] = [];

  setVolume(db: number, announce = false) {
    this.volume = clamp(Math.round(db * 2) / 2, -60, 0);
    this.emit({ type: 'snapshot' });
    this.remoteCall('engine.set_volume', { db: this.volume });
    if (announce) {
      this.emit({
        type: 'toast',
        message: this.volume === 0 ? '音量 0.0 dB · 已旁路' : this.volume <= -60 ? '静音' : `音量 ${this.volume.toFixed(1)} dB`,
        tone: 'info',
      });
    }
    this.persistSession();
  }

  /* ---------------- 队列 ---------------- */

  playQueueItem(index: number) {
    const id = this.queue[index];
    if (id) this.open(id);
  }

  removeQueueItem(index: number) {
    if (index < 0 || index >= this.queue.length) return;
    if (this.remoteCall('engine.remove', { queue_index: index })) {
      this.emit({ type: 'toast', message: '已移除 · 队列自动补位', tone: 'info' });
      return;
    }
    const wasCurrent = index === this.currentIndex;
    this.queue.splice(index, 1);
    this.queueVersion += 1;
    if (index < this.currentIndex) this.currentIndex -= 1;
    if (wasCurrent) {
      this.currentIndex = Math.min(this.currentIndex, this.queue.length - 1);
      this.positionMs = 0;
      if (!this.queue.length) this.state = 'idle';
    }
    this.emit({ type: 'snapshot' });
    this.emit({ type: 'toast', message: '已移除 · 队列自动补位', tone: 'info' });
  }

  moveQueueItem(index: number, dir: -1 | 1) {
    this.moveQueueItemTo(index, index + dir);
  }

  moveQueueItemTo(from: number, to: number) {
    if (from < 0 || to < 0 || from >= this.queue.length || to >= this.queue.length || from === to) return;
    if (this.remoteCall('engine.move', { from, to })) return;
    const currentId = this.queue[this.currentIndex];
    const [moved] = this.queue.splice(from, 1);
    this.queue.splice(to, 0, moved);
    this.currentIndex = this.queue.indexOf(currentId);
    this.queueVersion += 1;
    this.emit({ type: 'snapshot' });
  }

  insertNext(trackId: string) {
    if (!TRACK_MAP.has(trackId) && !this.externalTracks.has(trackId)) return;
    if (this.remoteCall('engine.insert_next', { track_id: trackId })) {
      this.emit({ type: 'toast', message: '已插播到下一首', tone: 'ok' });
      return;
    }
    const existing = this.queue.indexOf(trackId);
    if (existing >= 0) this.queue.splice(existing, 1);
    const insertAt = Math.max(0, this.currentIndex + 1);
    this.queue.splice(insertAt, 0, trackId);
    this.queueVersion += 1;
    this.emit({ type: 'snapshot' });
    this.emit({ type: 'toast', message: '已插播到下一首', tone: 'ok' });
  }

  clearQueue() {
    if (this.remoteCall('engine.clear_queue')) {
      this.emit({ type: 'toast', message: '播放队列已清空', tone: 'info' });
      return;
    }
    // 本地模式同样清空全部歌曲并回到无曲目状态。
    this.queue = [];
    this.currentIndex = 0;
    this.positionMs = 0;
    this.state = 'idle';
    this.queueVersion += 1;
    this.emit({ type: 'snapshot' });
    this.emit({ type: 'toast', message: '播放队列已清空', tone: 'info' });
  }

  saveQueueAsPlaylist(name: string) {
    if (!this.queue.length) {
      this.emit({ type: 'toast', message: '播放队列为空 · 无法保存为歌单', tone: 'info' });
      return;
    }
    const id = `pl-${Date.now()}`;
    const label = name || `队列快照 ${this.playlists.length + 1}`;
    this.playlists.push({ id, name: label, trackIds: this.queue.slice(), createdAt: Date.now() });
    this.persistPlaylists();
    this.emit({ type: 'snapshot' });
    this.emit({ type: 'toast', message: `已保存为歌单 · ${label}（${this.queue.length} 首）`, tone: 'ok' });
  }

  /* ---------------- 曲库 ---------------- */

  toggleFavorite(trackId: string) {
    if (this.favorites.has(trackId)) this.favorites.delete(trackId);
    else this.favorites.add(trackId);
    writeJson(STORE_KEYS.favorites, [...this.favorites]);
    this.emit({ type: 'snapshot' });
  }

  updateTrackOverrides(trackId: string, patch: TrackOverride, silent = false) {
    if (!TRACK_MAP.has(trackId) && !this.externalTracks.has(trackId)) return;
    this.overrides[trackId] = { ...(this.overrides[trackId] ?? {}), ...patch };
    this.invalidateTracks();
    writeJson(STORE_KEYS.overrides, this.overrides);
    this.emit({ type: 'snapshot' });
    if (!silent) {
      this.emit({ type: 'toast', message: '已写入本地索引（源文件未改动）', tone: 'ok' });
    }
  }

  resetTrackOverrides(trackId: string) {
    delete this.overrides[trackId];
    this.invalidateTracks();
    writeJson(STORE_KEYS.overrides, this.overrides);
    this.emit({ type: 'snapshot' });
    this.emit({ type: 'toast', message: '已回退到文件标签', tone: 'info' });
  }

  /**
   * 把歌曲标签修改写入源文件（FLAC / MP3 / M4A / WAV / AIFF 等）。
   *
   * 只提交前端实际修改且源文件支持的字段；写入成功后同步本地索引。
   * CUE 分轨与 mock 模式会回退到本地索引，避免破坏整轨文件。
   */
  async saveTrackTags(trackId: string, patch: TrackOverride): Promise<boolean> {
    const track = this.effectiveTrack(trackId);
    if (!track) return false;
    const filePatch: TrackOverride = {};
    if (patch.title !== undefined) filePatch.title = patch.title;
    if (patch.artist !== undefined) filePatch.artist = patch.artist;
    if (patch.album !== undefined) filePatch.album = patch.album;
    if (patch.year !== undefined) filePatch.year = patch.year;
    if (patch.genre !== undefined) filePatch.genre = patch.genre;
    // 只改封面 / 歌词 / 专辑艺术家时没有可写回文件的标签，继续使用本地覆盖。
    if (!this.backend || !Object.keys(filePatch).length) {
      this.updateTrackOverrides(trackId, patch, true);
      this.emit({ type: 'toast', message: '已写入本地索引（源文件未改动）', tone: 'ok' });
      return true;
    }
    try {
      const response = await invokeIpc<string>('write_track_tags', {
        trackId,
        title: filePatch.title ?? null,
        artist: filePatch.artist ?? null,
        album: filePatch.album ?? null,
        year: filePatch.year ?? null,
        genre: filePatch.genre ?? null,
      });
      const envelope = this.parseLibrary(response);
      if (envelope?.tracks?.length) this.applyLibrary(envelope.tracks);
      // 清除本地覆盖中已成功写入文件的字段，避免旧值继续遮盖新标签。
      const override = this.overrides[trackId];
      if (override) {
        for (const key of Object.keys(filePatch) as (keyof TrackOverride)[]) delete override[key];
        if (!Object.keys(override).length) delete this.overrides[trackId];
        writeJson(STORE_KEYS.overrides, this.overrides);
        this.invalidateTracks();
      }
      this.emit({ type: 'snapshot' });
      return true;
    } catch (error) {
      this.emit({
        type: 'toast',
        message: `写入源文件失败 · ${error instanceof Error ? error.message : String(error)}`,
        tone: 'error',
      });
      return false;
    }
  }

  /**
   * 乱码修复：扫描曲库并把修正后的标签写回源文件。
   *
   * 扫描阶段已用原生解码器重新读取标签，可修复此前被
   * `from_utf8_lossy` 破坏成 U+FFFD 的 GBK 标签。
   */
  async repairMojibakeInFiles(): Promise<{ fixed: number; scanned: number; failed: number }> {
    if (!this.backend) {
      return { fixed: this.repairMojibake(), scanned: 0, failed: 0 };
    }
    const response = await invokeIpc<string>('repair_mojibake_tags');
    const envelope = this.parseLibrary(response);
    if (envelope?.tracks?.length) this.applyLibrary(envelope.tracks);
    return {
      fixed: envelope?.tracks?.length ?? 0,
      scanned: envelope?.scanned ?? 0,
      failed: envelope?.failed ?? 0,
    };
  }

  createPlaylist(name: string) {
    const pl: Playlist = { id: `pl-${Date.now()}`, name: name || `新歌单 ${this.playlists.length + 1}`, trackIds: [], createdAt: Date.now() };
    this.playlists.push(pl);
    this.persistPlaylists();
    this.emit({ type: 'snapshot' });
    this.emit({ type: 'toast', message: `已创建歌单 · ${pl.name}`, tone: 'ok' });
    return pl;
  }

  /** 扫描时从 M3U 批量导入歌单（一次持久化，避免逐首写入）。 */
  importPlaylist(name: string, trackIds: string[]): Playlist {
    const pl: Playlist = {
      id: `pl-${Date.now()}-${this.playlists.length}`,
      name: name || `导入歌单 ${this.playlists.length + 1}`,
      trackIds: Array.from(new Set(trackIds)),
      createdAt: Date.now(),
    };
    this.playlists.push(pl);
    this.persistPlaylists();
    this.emit({ type: 'snapshot' });
    return pl;
  }

  deletePlaylist(id: string) {
    this.playlists = this.playlists.filter((p) => p.id !== id);
    this.persistPlaylists();
    this.emit({ type: 'snapshot' });
  }

  pinPlaylist(id: string) {
    const index = this.playlists.findIndex((p) => p.id === id);
    if (index <= 0) return;
    const [playlist] = this.playlists.splice(index, 1);
    this.playlists.unshift(playlist);
    this.persistPlaylists();
    this.emit({ type: 'snapshot' });
    this.emit({ type: 'toast', message: `已置顶歌单 · ${playlist.name}`, tone: 'ok' });
  }

  renamePlaylist(id: string, name: string) {
    const pl = this.playlists.find((p) => p.id === id);
    if (!pl) return;
    pl.name = name.trim() || pl.name;
    this.persistPlaylists();
    this.emit({ type: 'snapshot' });
    this.emit({ type: 'toast', message: `歌单已重命名 · ${pl.name}`, tone: 'ok' });
  }

  removePlaylistTrack(id: string, trackId: string) {
    const pl = this.playlists.find((p) => p.id === id);
    if (!pl) return;
    pl.trackIds = pl.trackIds.filter((t) => t !== trackId);
    this.persistPlaylists();
    this.emit({ type: 'snapshot' });
    this.emit({ type: 'toast', message: `已从歌单移除 · ${pl.name}`, tone: 'info' });
  }

  clearPlaylist(id: string) {
    const pl = this.playlists.find((p) => p.id === id);
    if (!pl) return;
    pl.trackIds = [];
    this.persistPlaylists();
    this.emit({ type: 'snapshot' });
    this.emit({ type: 'toast', message: `歌单已清空 · ${pl.name}`, tone: 'info' });
  }

  addToPlaylist(playlistId: string, trackId: string) {
    const pl = this.playlists.find((p) => p.id === playlistId);
    if (!pl) return;
    if (!pl.trackIds.includes(trackId)) pl.trackIds.push(trackId);
    this.persistPlaylists();
    this.emit({ type: 'snapshot' });
    this.emit({ type: 'toast', message: `已加入歌单 · ${pl.name}`, tone: 'ok' });
  }

  playPlaylist(id: string) {
    const pl = this.playlists.find((p) => p.id === id);
    if (!pl || !pl.trackIds.length) {
      this.emit({ type: 'toast', message: '歌单为空', tone: 'error' });
      return;
    }
    const queue = pl.trackIds.filter((id2) => TRACK_MAP.has(id2) || this.externalTracks.has(id2));
    if (!queue.length) {
      this.emit({ type: 'toast', message: '歌单中没有可用曲目', tone: 'error' });
      return;
    }
    this.startQueueAndPlay(queue, 0);
  }

  /**
   * 用指定曲目替换队列并立即起播第一首。
   *
   * 关键顺序：先本地建队列并 open 第一首，让声音立刻出来；再把完整队列异步写入内核。
   * 旧实现先 set_queue 再 open，大目录 / 大歌单要等整队快照序列化完才出声。
   */
  private startQueueAndPlay(queue: string[], start: number): void {
    this.queue = queue;
    this.currentIndex = start;
    this.queueVersion += 1;
    const first = queue[start];
    this.open(first);
    if (this.backend) {
      void invokeIpc<string>('replace_queue', { trackIds: queue, currentId: first }).catch(() => {
        /* 补全队列失败时保留本地队列；下一次快照会校正内核状态 */
      });
    }
  }

  /** 用指定曲目替换队列并播放第一首（随机专辑 / 每日推荐）。 */
  playTracks(trackIds: string[], startId?: string): void {
    const queue = trackIds.filter((id) => TRACK_MAP.has(id) || this.externalTracks.has(id));
    if (!queue.length) {
      this.emit({ type: 'toast', message: '没有可用曲目', tone: 'error' });
      return;
    }
    const start = startId && queue.includes(startId) ? queue.indexOf(startId) : 0;
    this.startQueueAndPlay(queue, start);
  }

  /** 把曲目追加到队列尾部，返回实际加入数量。 */
  appendToQueue(trackIds: string[]): number {
    const extra = trackIds.filter(
      (id) => (TRACK_MAP.has(id) || this.externalTracks.has(id)) && !this.queue.includes(id),
    );
    if (!extra.length) return 0;
    this.queue.push(...extra);
    this.queueVersion += 1;
    if (this.backend) {
      // 追加队列必须保持当前播放状态：旧实现用 set_queue 会把内核改成暂停，
      // 声音还在输出但进度条与锁屏状态会停止（“播放条不动但还在放歌”）。
      void invokeIpc<string>('append_queue', { trackIds: extra })
        .then((raw) => this.applyBackend(JSON.parse(raw) as RawSnapshot))
        .catch(() => void this.resyncSnapshot());
    }
    this.emit({ type: 'snapshot' });
    return extra.length;
  }

  private persistPlaylists() {
    writeJson(STORE_KEYS.playlists, this.playlists);
  }

  /* ---------------- EQ ---------------- */

  private currentEqBands() {
    return this.eq.slot === 'A' ? this.eq.a : this.eq.b;
  }

  setEqBand(index: number, db: number) {
    const bands = this.currentEqBands();
    bands[index] = clamp(Math.round(db * 2) / 2, -12, 12);
    if (this.eq.slot === 'A') this.eq.presetA = 'custom';
    else this.eq.presetB = 'custom';
    this.eq.enabled = true;
    this.eq.bypassed = false;
    this.persistEq();
    this.syncEqBackend();
    this.emit({ type: 'snapshot' });
  }

  setEqPreset(key: string) {
    const preset = EQ_PRESETS.find((p) => p.key === key);
    if (!preset) return;
    if (this.eq.slot === 'A') {
      this.eq.a = preset.gains.slice();
      this.eq.presetA = key;
    } else {
      this.eq.b = preset.gains.slice();
      this.eq.presetB = key;
    }
    this.eq.enabled = true;
    this.eq.bypassed = false;
    this.persistEq();
    this.syncEqBackend();
    this.emit({ type: 'snapshot' });
    this.emit({ type: 'toast', message: `EQ 预设 · ${preset.name}`, tone: 'ok' });
  }

  /** 把当前槽位重置为平直曲线（全部 0 dB），不改动内置预设本身。 */
  resetEq() {
    const flat = EQ_FREQS.map(() => 0);
    if (this.eq.slot === 'A') {
      this.eq.a = flat;
      this.eq.presetA = 'flat';
    } else {
      this.eq.b = flat;
      this.eq.presetB = 'flat';
    }
    this.persistEq();
    this.syncEqBackend();
    this.emit({ type: 'snapshot' });
  }

  applyEqGains(name: string, gains: number[]) {
    const bands = gains.slice(0, 31).map((gain) => clamp(Math.round(gain * 2) / 2, -12, 12));
    while (bands.length < 31) bands.push(0);
    if (this.eq.slot === 'A') {
      this.eq.a = bands;
      this.eq.presetA = 'custom';
    } else {
      this.eq.b = bands;
      this.eq.presetB = 'custom';
    }
    this.eq.enabled = true;
    this.eq.bypassed = false;
    this.persistEq();
    this.syncEqBackend();
    this.emit({ type: 'snapshot' });
    this.emit({ type: 'toast', message: `EQ 自定义预设 · ${name}`, tone: 'ok' });
  }

  setEqEnabled(enabled: boolean) {
    this.eq.enabled = enabled;
    if (enabled) this.eq.bypassed = false;
    this.persistEq();
    this.syncEqBackend();
    this.emit({ type: 'snapshot' });
  }

  setEqBypass(bypassed: boolean) {
    this.eq.bypassed = bypassed;
    if (!bypassed) this.eq.enabled = true;
    this.persistEq();
    this.syncEqBackend();
    this.emit({ type: 'snapshot' });
    this.emit({ type: 'toast', message: bypassed ? 'EQ 已旁路' : 'EQ 已启用', tone: 'info' });
  }

  private syncEqBackend(): void {
    if (!this.backend) return;
    const bands = this.eq.slot === 'A' ? this.eq.a : this.eq.b;
    void invokeIpc<string>('set_eq', {
      enabled: this.eq.enabled && !this.eq.bypassed && !this.config.output.integerPath,
      bands,
      preset: this.eqPresetParam() ?? null,
    }).catch(() => undefined);
  }

  private eqPresetParam(): string | undefined {
    const key = this.eq.slot === 'A' ? this.eq.presetA : this.eq.presetB;
    return key === 'custom' ? undefined : key;
  }

  setEqSlot(slot: 'A' | 'B') {
    this.eq.slot = slot;
    this.persistEq();
    this.syncEqBackend();
    this.emit({ type: 'snapshot' });
  }

  private persistEq() {
    writeJson(STORE_KEYS.eq, this.eq);
  }

  /* ---------------- 配置 ---------------- */

  patchConfig(patch: Record<string, unknown>) {
    this.config = deepMerge(this.config, patch);
    writeJson(STORE_KEYS.config, this.config);
    const play = patch.play as Record<string, unknown> | undefined;
    if (play && typeof play.gapless === 'boolean') {
      this.remoteCall('engine.set_gapless', { enabled: play.gapless });
    }
    if (play && typeof play.fadeMs === 'number') {
      void invokeIpc('set_fade_ms', {
        ms: Math.round(clamp(play.fadeMs, 0, 3000)),
      }).catch(() => undefined);
    }
    if (
      play &&
      (typeof play.folderSkip === 'boolean' || typeof play.albumSkip === 'boolean')
    ) {
      this.remoteCall('engine.set_boundaries', {
        folder: this.config.play.folderSkip,
        album: this.config.play.albumSkip,
      });
    }
    const output = patch.output as Record<string, unknown> | undefined;
    if (output && typeof output.mode === 'string') {
      this.remoteCall('output.set_mode', { mode: output.mode });
    }
    if (output && typeof output.mqa === 'string') {
      this.remoteCall('output.set_mqa_passthrough', { mode: output.mqa });
    }
    if (output && typeof output.dsd === 'string') {
      this.remoteCall('output.set_dsd_mode', { mode: output.dsd });
    }
    if (output && typeof output.dsdPcmRate === 'number') {
      this.remoteCall('output.set_dsd_pcm_rate', { rate: output.dsdPcmRate });
    }
    if (output && typeof output.dacConfirmed === 'boolean') {
      this.remoteCall('output.set_dac_confirmed', { confirmed: output.dacConfirmed });
    }
    this.emit({ type: 'config' });
  }

  resetConfig() {
    this.config = structuredClone(defaultConfig);
    writeJson(STORE_KEYS.config, this.config);
    this.remoteCall('output.set_mode', { mode: this.config.output.mode });
    this.remoteCall('engine.set_gapless', { enabled: this.config.play.gapless });
    this.remoteCall('output.set_mqa_passthrough', { mode: this.config.output.mqa });
    this.remoteCall('output.set_dsd_mode', { mode: this.config.output.dsd });
    this.remoteCall('output.set_dsd_pcm_rate', { rate: this.config.output.dsdPcmRate ?? 0 });
    this.remoteCall('output.set_dac_confirmed', { confirmed: this.config.output.dacConfirmed });
    this.remoteCall('engine.set_boundaries', {
      folder: this.config.play.folderSkip,
      album: this.config.play.albumSkip,
    });
    this.emit({ type: 'config' });
    this.emit({ type: 'toast', message: '已恢复默认配置', tone: 'info' });
  }

  setInterface(patch: Partial<Config['interface']>) {
    this.patchConfig({ interface: patch });
  }

  setOutput(patch: Partial<Config['output']>) {
    // 过滤后的「系统默认输出」不是真实 cpal 名称，按空设备（跟随系统默认）保存。
    if (patch.device === '系统默认输出') patch = { ...patch, device: '' };
    this.patchConfig({ output: patch });
    if (patch.integerPath !== undefined) this.syncEqBackend();
    if (patch.followSampleRate !== undefined) {
      this.remoteCall('output.set_follow_sample_rate', { enabled: patch.followSampleRate });
    }
    if (patch.mode) {
      this.emit({
        type: 'toast',
        message:
          patch.mode === 'exclusive' || patch.mode === 'strict_exclusive'
            ? '系统音量失效，请用播放器音量'
            : '已切换共享输出',
        tone: 'info',
      });
    }
  }

  setMqaMode(mode: Config['output']['mqa']) {
    const track = this.currentTrack();
    if (mode === 'on' && track?.isMqa) {
      const previous = this.config.output.mqa;
      this.config.output.mqa = 'auto';
      const mqa = this.mqaGuard(track);
      this.config.output.mqa = previous;
      if (!mqa.passthrough) {
        this.emit({ type: 'toast', message: `E106 · MQA 直通条件不满足（${mqa.reason ?? 'unknown'}）`, tone: 'error' });
        return;
      }
    }
    this.patchConfig({ output: { mqa: mode } });
  }

  setSleepTimer(min: number) {
    this.sleepEndsAt = min > 0 ? Date.now() + min * 60000 : null;
    this.patchConfig({ play: { sleepTimerMin: min } });
    this.persistSession(true);
    if (min > 0) this.emit({ type: 'toast', message: `睡眠定时 ${min} 分钟`, tone: 'info' });
  }

  /* ---------------- 扫描与探测 ---------------- */

  startScan(label = '扫描文件夹', total = 10248) {
    if (this.scanTask && this.scanTask.status === 'running') return;
    this.scanTask = { id: `scan-${Date.now()}`, label, scanned: 0, total, status: 'running', startedAt: Date.now() };
    this.emit({ type: 'scan' });
    if (this.scanTimer !== null) window.clearInterval(this.scanTimer);
    this.scanTimer = window.setInterval(() => {
      if (!this.scanTask || this.scanTask.status === 'done' || this.scanTask.status === 'cancelled') {
        if (this.scanTimer !== null) window.clearInterval(this.scanTimer);
        return;
      }
      if (this.scanTask.status === 'paused') return;
      this.scanTask.scanned = Math.min(this.scanTask.total, this.scanTask.scanned + Math.ceil(this.scanTask.total / 42));
      this.emit({ type: 'scan' });
      if (this.scanTask.scanned >= this.scanTask.total) {
        this.scanTask.status = 'done';
        this.emit({ type: 'scan' });
        this.emit({ type: 'toast', message: `扫描完成 · ${this.scanTask.total.toLocaleString()} 首`, tone: 'ok' });
        if (this.scanTimer !== null) window.clearInterval(this.scanTimer);
      }
    }, 220);
  }

  pauseScan() {
    if (!this.scanTask) return;
    if (this.scanTask.status === 'running' || this.scanTask.status === 'paused') {
      const paused = this.scanTask.status === 'running';
      this.scanTask.status = paused ? 'paused' : 'running';
      if (this.backend) {
        void invokeIpc('pause_library_scan', { paused }).catch(() => undefined);
      }
      this.emit({ type: 'scan' });
      this.emit({
        type: 'toast',
        message: paused ? '扫描已暂停 · 已完成条目保留' : '扫描已继续',
        tone: 'info',
      });
    }
  }

  cancelScan() {
    if (!this.scanTask || this.scanTask.status === 'done' || this.scanTask.status === 'cancelled') return;
    this.scanTask.status = 'cancelled';
    if (this.scanTimer !== null) window.clearInterval(this.scanTimer);
    if (this.backend) void invokeIpc('cancel_library_scan').catch(() => undefined);
    this.emit({ type: 'scan' });
    this.emit({ type: 'toast', message: '扫描已中断，已完成条目保留', tone: 'info' });
  }

  resetCounters() {
    this.lastGapMs = 0;
    this.remoteCall('signal.reset_counters');
    this.emit({ type: 'snapshot' });
    this.emit({ type: 'toast', message: '计数器已清零', tone: 'info' });
  }

  async listAudioDevices(): Promise<string[]> {
    if (!this.backend) return [];
    try {
      const raw = await invokeIpc<string>('list_audio_devices');
      const names = JSON.parse(raw) as string[];
      if (!Array.isArray(names)) return [];
      return this.filterNoiseDevices(names);
    } catch {
      return [];
    }
  }

  /** Android 的 cpal 会把手机型号 / 内置扬声器列为“可用设备”，这里过滤掉无意义项。 */
  private filterNoiseDevices(names: string[]): string[] {
    if (typeof navigator === 'undefined' || !/Android/i.test(navigator.userAgent)) return names;
    const model = (navigator.userAgent.match(/Android[^;]*;\s*([^;)]+?)(?:\s+Build)?[;)]/) ?? [])[1]?.trim() ?? '';
    const cleaned = names.filter((name) => {
      const value = name.trim();
      if (!value) return false;
      if (model && value.toLowerCase() === model.toLowerCase()) return false;
      if (/^(speaker|earpiece|built[-_ ]?in(\s*speaker)?|handset|听筒|扬声器)$/i.test(value)) return false;
      // 23116PN5BC 这类机型代号：纯数字开头、无音频关键字的短名称。
      if (/^[0-9]{4,}[A-Z0-9_-]*$/i.test(value)) return false;
      return true;
    });
    return cleaned.length ? cleaned : ['系统默认输出'];
  }

  /** 实时频谱：24 段 0..1 能量，来自 Rust 输出回调。 */
  async spectrumBars(): Promise<number[]> {
    if (!this.backend) return [];
    try {
      const raw = await invokeIpc<string>('spectrum_bars');
      const parsed = JSON.parse(raw) as { bars?: number[] };
      return Array.isArray(parsed.bars) ? parsed.bars : [];
    } catch {
      return [];
    }
  }

  /** 目录浏览：供手机端选择扫描文件夹。 */
  async listDirectories(
    path?: string,
  ): Promise<{ path: string; parent: string | null; dirs: { name: string; path: string }[] } | null> {
    if (!this.backend) return null;
    try {
      const raw = await invokeIpc<string>('list_directories', { path: path ?? null });
      const parsed = JSON.parse(raw) as {
        ok?: boolean;
        path?: string;
        parent?: string | null;
        dirs?: { name: string; path: string }[];
        message?: string;
      };
      if (!parsed.ok || !parsed.path) {
        this.emit({ type: 'toast', message: parsed.message ?? '目录不可读', tone: 'error' });
        return null;
      }
      return { path: parsed.path, parent: parsed.parent ?? null, dirs: parsed.dirs ?? [] };
    } catch (error) {
      this.emit({ type: 'toast', message: `IPC 失败 · ${(error as Error).message}`, tone: 'error' });
      return null;
    }
  }

  /** 可用存储卷：手机端用于快速跳到 SD 卡 / U 盘。 */
  async storageVolumes(): Promise<{ name: string; path: string; removable: boolean }[]> {
    if (!this.backend) return [];
    try {
      const raw = await invokeIpc<string>('storage_volumes');
      const parsed = JSON.parse(raw) as {
        ok?: boolean;
        volumes?: { name: string; path: string; removable?: boolean }[];
      };
      if (!parsed.ok || !Array.isArray(parsed.volumes)) return [];
      return parsed.volumes.map((item) => ({
        name: item.name,
        path: item.path,
        removable: item.removable === true,
      }));
    } catch {
      return [];
    }
  }

  /* ---------------- 局域网媒体（NAS / WebDAV / SMB） ---------------- */

  /** 已保存的局域网服务器列表（不含密码）。 */
  async lanServers(): Promise<
    { id: string; name: string; protocol: string; host: string; port: number; path: string; username: string; hasPassword: boolean }[]
  > {
    if (!this.backend) return [];
    try {
      const raw = await invokeIpc<string>('lan_servers');
      const parsed = JSON.parse(raw) as {
        ok?: boolean;
        servers?: {
          id: string;
          name: string;
          protocol: string;
          host: string;
          port: number;
          path: string;
          username?: string;
          hasPassword?: boolean;
        }[];
      };
      return Array.isArray(parsed.servers)
        ? parsed.servers.map((server) => ({
            id: server.id,
            name: server.name,
            protocol: server.protocol,
            host: server.host,
            port: server.port,
            path: server.path ?? '',
            username: server.username ?? '',
            hasPassword: server.hasPassword === true,
          }))
        : [];
    } catch {
      return [];
    }
  }

  /** 新增或更新一台服务器；成功返回 id，失败返回错误信息。 */
  async lanAddServer(payload: {
    id?: string;
    name: string;
    protocol: string;
    host: string;
    port: number;
    path: string;
    username: string;
    password: string;
  }): Promise<{ ok: boolean; id?: string; message?: string }> {
    if (!this.backend) return { ok: false, message: '当前环境不支持局域网媒体' };
    try {
      const raw = await invokeIpc<string>('lan_add_server', { payload: JSON.stringify(payload) });
      const parsed = JSON.parse(raw) as { ok?: boolean; id?: string; message?: string };
      return { ok: parsed.ok === true, id: parsed.id, message: parsed.message };
    } catch (error) {
      return { ok: false, message: (error as Error).message };
    }
  }

  async lanRemoveServer(id: string): Promise<boolean> {
    if (!this.backend) return false;
    try {
      const raw = await invokeIpc<string>('lan_remove_server', { id });
      const parsed = JSON.parse(raw) as { ok?: boolean };
      return parsed.ok === true;
    } catch {
      return false;
    }
  }

  /** 开始扫描局域网 SMB 服务器（后台进行，进度通过 lanDiscoverStatus 轮询）。 */
  async lanDiscoverStart(): Promise<{ ok: boolean; message?: string }> {
    if (!this.backend) return { ok: false, message: '当前环境不支持局域网媒体' };
    try {
      const raw = await invokeIpc<string>('lan_discover_start');
      const parsed = JSON.parse(raw) as { ok?: boolean; message?: string };
      return { ok: parsed.ok === true, message: parsed.message };
    } catch (error) {
      return { ok: false, message: (error as Error).message };
    }
  }

  /** 局域网扫描进度与已发现的主机。 */
  async lanDiscoverStatus(): Promise<{
    running: boolean;
    scanned: number;
    total: number;
    subnet: string;
    local: string;
    found: { host: string; protocol: string }[];
    error: string;
  }> {
    const empty = { running: false, scanned: 0, total: 0, subnet: '', local: '', found: [] as { host: string; protocol: string }[], error: '' };
    if (!this.backend) return empty;
    try {
      const raw = await invokeIpc<string>('lan_discover_status');
      const parsed = JSON.parse(raw) as {
        running?: boolean;
        scanned?: number;
        total?: number;
        subnet?: string;
        local?: string;
        found?: { host: string; protocol: string }[];
        error?: string;
      };
      return {
        running: parsed.running === true,
        scanned: Number(parsed.scanned) || 0,
        total: Number(parsed.total) || 0,
        subnet: parsed.subnet ?? '',
        local: parsed.local ?? '',
        found: Array.isArray(parsed.found) ? parsed.found : [],
        error: parsed.error ?? '',
      };
    } catch {
      return empty;
    }
  }

  /** 列出某台 SMB 主机上的共享（匿名 / guest，无需密码）。 */
  async lanSmbShares(
    host: string,
    port = 445,
  ): Promise<{ ok: boolean; shares?: { name: string; comment: string }[]; message?: string }> {
    if (!this.backend) return { ok: false, message: '当前环境不支持局域网媒体' };
    try {
      const raw = await invokeIpc<string>('lan_smb_shares', { host, port });
      const parsed = JSON.parse(raw) as {
        ok?: boolean;
        shares?: { name: string; comment: string }[];
        message?: string;
      };
      return { ok: parsed.ok === true, shares: parsed.shares, message: parsed.message };
    } catch (error) {
      return { ok: false, message: (error as Error).message };
    }
  }

  /** 浏览服务器目录（路径相对服务器根）。 */
  async lanList(
    serverId: string,
    path: string,
  ): Promise<{ ok: boolean; entries?: { name: string; path: string; isDir: boolean; size: number }[]; message?: string }> {
    if (!this.backend) return { ok: false, message: '当前环境不支持局域网媒体' };
    try {
      const raw = await invokeIpc<string>('lan_list', { serverId, path });
      const parsed = JSON.parse(raw) as {
        ok?: boolean;
        entries?: { name: string; path: string; isDir: boolean; size: number }[];
        message?: string;
      };
      return { ok: parsed.ok === true, entries: parsed.entries, message: parsed.message };
    } catch (error) {
      return { ok: false, message: (error as Error).message };
    }
  }

  /**
   * 播放局域网目录中的一首歌。
   *
   * `paths` 为整目录的音频相对路径，`start` 为当前点击项：
   * 内核会把它们登记为一个独立队列，顺序 / 随机 / 上一首 / 下一首与本地曲库一致。
   */
  async lanPlay(serverId: string, paths: string[], start: number): Promise<boolean> {
    if (!this.backend) return false;
    try {
      const raw = await invokeIpc<string>('lan_play', { serverId, paths, start });
      const parsed = JSON.parse(raw) as { ok?: boolean; message?: string; snapshot?: RawSnapshot };
      if (parsed.ok !== true) {
        this.emit({ type: 'toast', message: parsed.message ?? '远程播放失败', tone: 'error' });
        return false;
      }
      // 远程起播的返回值里带着完整快照：必须应用到前端引擎，
      // 否则播放页会一直显示「未在播放」，播放队列也不会出现这些远程曲目。
      if (parsed.snapshot) this.applyBackend(parsed.snapshot);
      return true;
    } catch (error) {
      this.emit({ type: 'toast', message: `远程播放失败 · ${(error as Error).message}`, tone: 'error' });
      return false;
    }
  }

  /** 快速添加：识别主机可用的 SMB 共享 / WebDAV 根，免填端口与路径。 */
  async lanProbe(
    address: string,
    username = '',
    password = '',
  ): Promise<{
    ok: boolean;
    message?: string;
    candidates?: { protocol: string; host: string; port: number; path: string; shares: string[]; note: string }[];
  }> {
    if (!this.backend) return { ok: false, message: '当前环境不支持局域网媒体' };
    try {
      const raw = await invokeIpc<string>('lan_probe', {
        payload: JSON.stringify({ address, username, password }),
      });
      const parsed = JSON.parse(raw) as {
        ok?: boolean;
        message?: string;
        candidates?: { protocol: string; host: string; port: number; path: string; shares: string[]; note: string }[];
      };
      return { ok: parsed.ok === true, message: parsed.message, candidates: parsed.candidates };
    } catch (error) {
      return { ok: false, message: (error as Error).message };
    }
  }

  /** 主机连通性诊断（路由 / 关键端口），添加服务器失败时用于提示。 */
  async lanDiagnose(host: string): Promise<{ ok: boolean; lines: { label: string; ok: boolean; detail: string }[] }> {
    const empty = { ok: false, lines: [] as { label: string; ok: boolean; detail: string }[] };
    if (!this.backend) return empty;
    try {
      const raw = await invokeIpc<string>('lan_diagnose', { host });
      const parsed = JSON.parse(raw) as {
        ok?: boolean;
        lines?: { label: string; ok: boolean; detail: string }[];
      };
      return { ok: parsed.ok === true, lines: parsed.lines ?? [] };
    } catch {
      return empty;
    }
  }

  /** 递归收集远程目录下的音频文件（播放全部 / 加入队列）。 */
  async lanCollect(serverId: string, path: string): Promise<{ ok: boolean; paths?: string[]; message?: string }> {
    if (!this.backend) return { ok: false, message: '当前环境不支持局域网媒体' };
    try {
      const raw = await invokeIpc<string>('lan_collect', { serverId, path });
      const parsed = JSON.parse(raw) as { ok?: boolean; paths?: string[]; message?: string };
      return { ok: parsed.ok === true, paths: parsed.paths, message: parsed.message };
    } catch (error) {
      return { ok: false, message: (error as Error).message };
    }
  }

  /** 把远程曲目加入当前播放队列。 */
  async lanEnqueue(serverId: string, paths: string[]): Promise<{ ok: boolean; added?: number; message?: string }> {
    if (!this.backend) return { ok: false, message: '当前环境不支持局域网媒体' };
    try {
      const raw = await invokeIpc<string>('lan_enqueue', { serverId, paths });
      const parsed = JSON.parse(raw) as { ok?: boolean; added?: number; message?: string };
      return { ok: parsed.ok === true, added: parsed.added, message: parsed.message };
    } catch (error) {
      return { ok: false, message: (error as Error).message };
    }
  }

  /** 手动添加 DLNA 设备：输入 IP 或设备描述地址。 */
  async dlnaProbe(target: string): Promise<{ ok: boolean; devices?: { name: string; controlUrl: string }[]; message?: string }> {
    if (!this.backend) return { ok: false, message: '当前环境不支持 DLNA' };
    try {
      const raw = await invokeIpc<string>('dlna_probe', { target });
      const parsed = JSON.parse(raw) as {
        ok?: boolean;
        devices?: { name: string; controlUrl: string }[];
        message?: string;
      };
      return { ok: parsed.ok === true, devices: parsed.devices, message: parsed.message };
    } catch (error) {
      return { ok: false, message: (error as Error).message };
    }
  }

  async selectAudioDevice(name: string): Promise<boolean> {
    if (!this.backend) {
      this.setOutput({ device: name });
      return true;
    }
    try {
      const raw = await invokeIpc<string>('select_audio_device', { name });
      const envelope = JSON.parse(raw) as { ok: boolean; code?: string; message?: string };
      if (!envelope.ok) {
        this.emit({
          type: 'toast',
          message: `${envelope.code ?? 'E000'} · ${envelope.message ?? '设备开流失败'}`,
          tone: 'error',
        });
        return false;
      }
      this.setOutput({ device: name });
      return true;
    } catch (error) {
      this.emit({ type: 'toast', message: `IPC 失败 · ${(error as Error).message}`, tone: 'error' });
      return false;
    }
  }

  /** 系统音频路由变化后重建输出流；Android 传空设备名，由系统选择蓝牙 / 扬声器。 */
  async rebuildAudioOutput(): Promise<boolean> {
    if (!this.backend) return false;
    // 蓝牙切换需要时间：首次重建若还没载入当前曲目，间隔重试两次。
    const hasTrack = !!this.currentTrack();
    const attempts = hasTrack ? 3 : 1;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        const raw = await invokeIpc<string>('rebuild_audio_output');
        const envelope = JSON.parse(raw) as {
          ok?: boolean;
          loaded?: boolean;
          code?: string;
          message?: string;
        };
        if (envelope.ok === false) {
          this.emit({
            type: 'toast',
            message: `${envelope.code ?? 'E000'} · ${envelope.message ?? '音频路由切换失败'}`,
            tone: 'error',
          });
          return false;
        }
        if (!hasTrack || envelope.loaded) return true;
      } catch (error) {
        this.emit({ type: 'toast', message: `音频路由切换失败 · ${(error as Error).message}`, tone: 'error' });
        return false;
      }
      await new Promise((resolve) => window.setTimeout(resolve, 700));
    }
    this.emit({ type: 'toast', message: '音频路由切换失败 · 旧设备可能仍被占用', tone: 'error' });
    return false;
  }

  /** 查询省电策略是否已设为「无限制」（忽略电池优化）。 */
  async batteryOptimizationStatus(): Promise<boolean | null> {
    if (!this.backend) return null;
    try {
      const result = await invokeIpc<{ ignoring?: boolean }>('battery_optimization_status');
      return result?.ignoring === true;
    } catch {
      return null;
    }
  }

  /** 申请「无限制」省电策略；返回申请后是否已豁免。 */
  async requestBatteryUnrestricted(): Promise<boolean | null> {
    if (!this.backend) return null;
    try {
      const result = await invokeIpc<{ ignoring?: boolean }>(
        'request_battery_unrestricted',
      );
      return result?.ignoring === true;
    } catch {
      return null;
    }
  }

  /** USB 直驱：查询 DAC 能力、授权与当前状态。 */
  async usbDirectStatus(): Promise<UsbDirectStatus | null> {
    if (!this.backend) return null;
    try {
      return await invokeIpc<UsbDirectStatus>('usb_direct_status');
    } catch {
      return null;
    }
  }

  /** 清空连续失败熔断并立即重试 USB 直驱。 */
  async usbDirectRetry(): Promise<UsbDirectStatus | null> {
    if (!this.backend) return null;
    try {
      return await invokeIpc<UsbDirectStatus>('usb_direct_retry');
    } catch {
      return null;
    }
  }

  /** 请求 USB 设备授权（直驱前置条件）。 */
  async usbDirectRequestPermission(): Promise<boolean> {    if (!this.backend) return false;
    try {
      const result = await invokeIpc<{ granted?: boolean }>('usb_direct_request_permission');
      return result?.granted === true;
    } catch (error) {
      this.emit({
        type: 'toast',
        message: `USB 授权失败 · ${(error as Error).message}`,
        tone: 'error',
      });
      return false;
    }
  }

  /** 开关 USB 直驱；播放中由后端立即重开或回退共享。 */
  async setUsbDirect(enabled: boolean): Promise<UsbDirectStatus | null> {
    this.patchConfig({ output: { usbDirect: enabled } });
    if (!this.backend) return null;
    try {
      return await invokeIpc<UsbDirectStatus>('usb_direct_set_enabled', { enabled });
    } catch (error) {
      this.emit({
        type: 'toast',
        message: `USB 直驱切换失败 · ${(error as Error).message}`,
        tone: 'error',
      });
      return null;
    }
  }

  /** 重新检测真实系统输出设备。 */
  async probeDevices(): Promise<void> {
    if (this.deviceProbe === 'running') return;
    this.deviceProbe = 'running';
    this.emit({ type: 'probe' });
    const names = await this.listAudioDevices();
    const count = names.length;
    this.deviceProbe = 'done';
    this.emit({ type: 'probe' });
    this.emit({
      type: 'toast',
      message: count > 0 ? `检测完成 · ${count} 台输出设备` : '检测完成 · 未发现可用输出设备',
      tone: count > 0 ? 'ok' : 'info',
    });
  }

  /* ---------------- 资源 ---------------- */

  private parseLrc(text: string): LyricLine[] {
    const lines: LyricLine[] = [];
    text.split(/\r?\n/).forEach((raw) => {
      const stamps = Array.from(raw.matchAll(/\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g));
      if (!stamps.length) return;
      const content = raw.replace(/\[[^\]]*\]/g, '').trim();
      if (!content) return;
      stamps.forEach((stamp) => {
        const minutes = Number(stamp[1]);
        const seconds = Number(stamp[2]);
        const fraction = stamp[3] ? Number(`0.${stamp[3]}`) : 0;
        lines.push({ time: Math.round((minutes * 60 + seconds + fraction) * 1000), text: content });
      });
    });
    return lines.sort((a, b) => a.time - b.time);
  }

  /** 曲库行进入可视区时按需读取封面（文件夹图 / 内嵌封面）。 */
  ensureTrackCover(trackId: string): void {
    this.ensureTrackCovers([trackId]);
  }

  /**
   * 批量读取可见曲目封面：一次 IPC 取回一屏封面。
   * 文件夹级缓存命中时直接复用，不再为同专辑的每首歌重复请求。
   */
  ensureTrackCovers(trackIds: string[]): void {
    if (!this.backend) return;
    const batch: { track: Track; folder: string }[] = [];
    const seenFolders = new Set<string>();
    for (const trackId of trackIds) {
      const track = this.effectiveTrack(trackId);
      if (!track || track.coverUrl || this.localCovers.has(trackId)) continue;
      if (this.coverLoadStarted.has(trackId) || this.overrides[trackId]?.coverUrl) continue;
      const folder = track.path.replace(/[\\/][^\\/]+$/, '');
      const cached = this.folderCovers.get(folder);
      if (cached) {
        this.localCovers.set(trackId, cached);
        this.invalidateTracks();
        this.emit({ type: 'cover', trackId });
        continue;
      }
      if (cached === null || this.folderLoading.has(folder) || seenFolders.has(folder)) continue;
      seenFolders.add(folder);
      this.coverLoadStarted.add(trackId);
      this.folderLoading.add(folder);
      batch.push({ track, folder });
    }
    if (!batch.length) return;
    void invokeIpc<Array<string | null>>('local_covers', {
      paths: batch.map((item) => item.track.path),
    })
      .then((results) => {
        batch.forEach((item, index) => {
          this.folderLoading.delete(item.folder);
          const raw = Array.isArray(results) ? results[index] : null;
          if (!raw) {
            this.folderCovers.set(item.folder, null);
            return;
          }
          let url = raw;
          let scope = 'embedded';
          try {
            const parsed = JSON.parse(raw) as { url?: string; scope?: string };
            if (parsed.url) {
              url = parsed.url;
              scope = parsed.scope ?? 'embedded';
            }
          } catch {
            /* 兼容旧版直接返回 dataUrl 的行为 */
          }
          if (scope === 'folder') this.folderCovers.set(item.folder, url);
          this.localCovers.set(item.track.id, url);
          this.invalidateTracks();
          this.emit({ type: 'cover', trackId: item.track.id });
        });
      })
      .catch(() => {
        batch.forEach((item) => this.folderLoading.delete(item.folder));
      });
  }

  private async loadLocalCover(track: Track): Promise<void> {
    if (!this.backend || TRACK_MAP.has(track.id) || this.localCovers.has(track.id)) return;
    if (this.coverLoadStarted.has(track.id) || this.overrides[track.id]?.coverUrl) return;
    // 同目录已解析出文件夹封面时直接复用，避免整张专辑重复走 IPC。
    const folder = track.path.replace(/[\\/][^\\/]+$/, '');
    const cached = this.folderCovers.get(folder);
    if (cached) {
      this.localCovers.set(track.id, cached);
      this.invalidateTracks();
      this.emit({ type: 'cover', trackId: track.id });
      return;
    }
    if (cached === null || this.folderLoading.has(folder)) return;
    this.coverLoadStarted.add(track.id);
    this.folderLoading.add(folder);
    try {
      const raw = await invokeIpc<string | null>('local_cover', { path: track.path });
      if (!raw) {
        this.folderCovers.set(folder, null);
        return;
      }
      // 后端返回 JSON：{"url": dataUrl, "scope": "folder" | "embedded"}。
      let url = raw;
      let scope = 'embedded';
      try {
        const parsed = JSON.parse(raw) as { url?: string; scope?: string };
        if (parsed.url) {
          url = parsed.url;
          scope = parsed.scope ?? 'embedded';
        }
      } catch {
        /* 兼容旧版直接返回 dataUrl 的行为 */
      }
      if (scope === 'folder') this.folderCovers.set(folder, url);
      this.localCovers.set(track.id, url);
      this.invalidateTracks();
      this.emit({ type: 'cover', trackId: track.id });
    } catch {
      /* folder.jpg / cover.jpg 不存在时保持内置封面 */
    } finally {
      this.folderLoading.delete(folder);
    }
  }

  private async loadLocalLyrics(track: Track): Promise<void> {
    if (!this.backend || TRACK_MAP.has(track.id) || this.externalLyrics.has(track.id)) return;
    if (this.lyricLoadStarted.has(track.id)) return;
    this.lyricLoadStarted.add(track.id);
    const known = this.externalTracks.get(track.id);
    if (track.embeddedLyrics) {
      if (known && known.embeddedLyrics !== track.embeddedLyrics) {
        known.embeddedLyrics = track.embeddedLyrics;
        this.embeddedLyricsCache.delete(track.id);
        this.invalidateTracks();
      }
      this.rememberEmbeddedLyrics(track.id, track.embeddedLyrics);
      this.lyricsResolved.add(track.id);
    }
    // 同名 .lrc 优先于内嵌标签。
    const lrc = track.path.replace(/\.[^./\\]+$/, '.lrc');
    try {
      const text = await invokeIpc<string | null>('read_text_file', { path: lrc });
      if (text) {
        const lines = this.parseLrc(text);
        if (lines.length) {
          this.externalLyrics.set(track.id, lines);
          this.lyricsResolved.add(track.id);
          this.lyricsPendingTracks.delete(track.id);
          if (this.currentTrackId === track.id) this.emit({ type: 'lyrics' });
          return;
        }
      }
    } catch {
      /* 同名 .lrc 不存在时继续尝试内嵌标签 */
    }
    const target = this.externalTracks.get(track.id) ?? track;
    if (target.embeddedLyrics || this.embeddedLyricsStore[track.id]?.text) {
      this.lyricsResolved.add(track.id);
      this.lyricsPendingTracks.delete(track.id);
      return;
    }
    // 曲库缓存只存索引不存歌词：播放时按需补探内嵌标签。
    this.lyricsPendingTracks.add(track.id);
    void this.probeEmbeddedLyrics(target);
  }

  /** 当前曲目歌词是否仍在读取中：读取期间留空，避免先闪“未找到歌词”。 */
  lyricsPending(): boolean {
    const id = this.currentTrackId;
    if (!id || !this.backend || TRACK_MAP.has(id)) return false;
    if (this.adoptedLyrics[id] || this.externalLyrics.has(id)) return false;
    if (this.lyricsResolved.has(id)) return false;
    const track = this.externalTracks.get(id);
    if (!track) return false;
    if (track.embeddedLyrics || this.embeddedLyricsStore[id]?.text) return false;
    if (!this.lyricLoadStarted.has(id)) {
      this.lyricsPendingTracks.add(id);
      void this.loadLocalLyrics(track);
    }
    return this.lyricsPendingTracks.has(id) || !this.lyricsResolved.has(id);
  }

  /** 单曲补探内嵌歌词，解决重启后曲库缓存丢失歌词导致不显示的问题。 */
  private async probeEmbeddedLyrics(track: Track): Promise<void> {
    try {
      const raw = await invokeIpc<string>('read_embedded_lyrics', { path: track.path });
      const envelope = JSON.parse(raw) as { lyrics?: string | null };
      const text = envelope.lyrics;
      if (text) {
        const known = this.externalTracks.get(track.id) ?? track;
        known.embeddedLyrics = text;
        this.embeddedLyricsCache.delete(track.id);
        this.invalidateTracks();
        this.rememberEmbeddedLyrics(track.id, text);
      }
      this.lyricsResolved.add(track.id);
      this.lyricsPendingTracks.delete(track.id);
      if (this.currentTrackId === track.id) this.emit({ type: 'lyrics' });
    } catch {
      // 探测失败也结束读取态，避免歌词区一直空白；下次播放会重新探测。
      this.lyricsResolved.add(track.id);
      this.lyricsPendingTracks.delete(track.id);
      if (this.currentTrackId === track.id) this.emit({ type: 'lyrics' });
    }
  }

  /** 只缓存最近 12 首内嵌歌词，重启后播放可立即显示。 */
  private rememberEmbeddedLyrics(trackId: string, text: string): void {
    const previous = this.embeddedLyricsStore[trackId];
    if (previous?.text === text) previous.at = Date.now();
    else this.embeddedLyricsStore[trackId] = { text, at: Date.now() };
    const entries = Object.entries(this.embeddedLyricsStore).sort((a, b) => b[1].at - a[1].at);
    entries.slice(12).forEach(([id]) => delete this.embeddedLyricsStore[id]);
    writeJson(STORE_KEYS.embeddedLyrics, this.embeddedLyricsStore);
  }

  adoptLyrics(trackId: string, payload: { synced?: string; plain?: string; durationMs: number }): number {
    let lines = payload.synced ? this.parseLrc(payload.synced) : [];
    if (!lines.length && payload.plain) {
      const raw = payload.plain
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const start = 12000;
      const end = Math.max(start + 20000, payload.durationMs - 18000);
      const step = raw.length > 1 ? (end - start) / raw.length : 0;
      lines = raw.map((text, index) => ({ time: Math.round(start + index * step), text }));
    }
    if (!lines.length) return 0;
    this.adoptedLyrics[trackId] = lines;
    writeJson(STORE_KEYS.lyrics, this.adoptedLyrics);
    if (this.currentTrackId === trackId) this.emit({ type: 'lyrics' });
    this.emit({ type: 'toast', message: `已采用歌词 · ${lines.length} 行（只写本地缓存）`, tone: 'ok' });
    return lines.length;
  }

  /** 内嵌歌词标签：有时间轴按 LRC 解析，否则按曲长均分（与采用在线纯文本一致）。 */
  private embeddedLyricsFor(track: Track): LyricLine[] | null {
    const text = track.embeddedLyrics ?? this.embeddedLyricsStore[track.id]?.text ?? null;
    if (!text) return null;
    const cached = this.embeddedLyricsCache.get(track.id);
    if (cached) return cached.length ? cached : null;
    const timed = this.parseLrc(text);
    if (timed.length) {
      this.embeddedLyricsCache.set(track.id, timed);
      return timed;
    }
    const raw = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (!raw.length) {
      this.embeddedLyricsCache.set(track.id, []);
      return null;
    }
    const start = 12000;
    const end = Math.max(start + 20000, track.durationMs - 18000);
    const step = raw.length > 1 ? (end - start) / raw.length : 0;
    const lines = raw.map((text, index) => ({ time: Math.round(start + index * step), text }));
    this.embeddedLyricsCache.set(track.id, lines);
    return lines;
  }

  lyrics(): LyricLine[] {
    const track = this.currentTrack();
    if (!track) return [];
    return (
      this.adoptedLyrics[track.id] ??
      this.externalLyrics.get(track.id) ??
      this.embeddedLyricsFor(track) ??
      track.lyrics ??
      []
    );
  }

  sleepRemaining(): number | null {
    return this.sleepEndsAt ? Math.max(0, this.sleepEndsAt - Date.now()) : null;
  }

  sessionInfo() {
    return { savedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }), queue: this.queue.length };
  }

  private persistSession(force = false) {
    const now = Date.now();
    if (!force && now - this.lastPersist < 800) return;
    this.lastPersist = now;
    writeJson(STORE_KEYS.session, {
      queue: this.queue,
      currentIndex: this.currentIndex,
      positionMs: this.positionMs,
      mode: this.mode,
      volumeDb: this.volume,
      sleepEndsAt: this.sleepEndsAt,
    });
  }
}

/** 生成默认示例歌单（安卓发布包不内置）。 */
function defaultPlaylists(): Playlist[] {
  // 安卓发布包不带测试歌单。
  if (/Android/i.test(navigator.userAgent)) return [];
  return [
    { id: 'pl-hifi', name: 'Hi-Res 试听', trackIds: ['t02', 't05', 't10', 't01'], createdAt: Date.now() - 86400000 * 6 },
    { id: 'pl-cn', name: '华语慢慢听', trackIds: ['t01', 't03', 't04', 't09', 't12', 't06'], createdAt: Date.now() - 86400000 * 3 },
    { id: 'pl-dsd', name: 'DSD / SACD', trackIds: ['t08', 't11'], createdAt: Date.now() - 86400000 },
  ];
}

export const engine = new PlayerEngine();

/** 把毫秒格式化为 m:ss 时长文本。 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0:00';
  const total = Math.floor(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

/** 把增益分贝格式化为可读文本（含静音）。 */
export function dbLabel(db: number): string {
  if (db <= -60) return '静音';
  if (db === 0) return '0.0 dB';
  return `${db.toFixed(1)} dB`;
}

export { EQ_FREQS, formatHz };
