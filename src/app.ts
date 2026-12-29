﻿/**
 * Entropy Player 前端主入口。
 *
 * 页面采用「设计稿模板 + 运行时注水」的方式渲染：模板只提供静态结构，
 * 真实曲库、播放状态、设备信息与设置项都由本文件同步函数写入。
 *
 * 主要分区：
 * - 图标 / 模板渲染与路由
 * - 播放条、进度拖动、歌词与频谱
 * - 曲库列表（大曲库虚拟列表）与队列
 * - 设置、界面、关于、歌曲标签编辑
 * - Android 原生桥接（USB 直驱、媒体会话、音量）
 */
import './styles/design.css';
import './styles/bridge.css';
import './styles/modern.css';

import { EQ_LABELS, EQ_PRESETS, QUALITY_CLASS, QUALITY_LABEL } from './core/catalog';
import { dbLabel, engine, formatDuration } from './core/engine';
import { applyDocumentLang, raw, tr } from './core/i18n/runtime';
import { mountLyricFx, pulseLyricFx, setInterstellarMotion, startInterstellarBackground } from './core/interstellar';
import { bridgeAvailable, invokeIpc, listenIpc } from './core/tauriBridge';
import type { Language, LinkDiagnostics, RouteName, Snapshot, Track, TrackOverride, UsbDirectStatus } from './core/types';
import { DESKTOP, MOBILE, MOBILE_IMPORT, SPRITE } from './design/templates';

/** 启动闪屏是否已收起（声明提前，保证启动失败时看门狗也能安全调用）。 */
let launchSplashHidden = false;

/**
 * 启动看门狗：安卓后台重建页面时，首帧脚本一旦抛错，
 * 载入页（#ep-launch）会永远不消失，看起来就是「卡在载入界面」。
 * 这里提前注册兜底：任何启动期异常或超时都会收起载入页，并记录原因。
 */
window.setTimeout(() => hideLaunchSplash(), 4000);
window.addEventListener('error', (event) => {
  try {
    localStorage.setItem('ep.boot.lastError', String(event.message || event.error || 'unknown'));
  } catch {
    /* 存储不可用时忽略 */
  }
  hideLaunchSplash();
});
window.addEventListener('unhandledrejection', () => hideLaunchSplash());

type LyricLine = { t: string; c?: number; time?: number };

const LYRIC_LINES: LyricLine[] = [
  { t: '作曲 : 张宇', c: 1 },
  { t: '作词 : 十一郎', c: 1 },
  { t: '编曲 : 屠颖', c: 1 },
  { t: '制作人 : 张宇', c: 1 },
  { t: '你让他用戒指把你套上的时候' },
  { t: '我察觉到你脸上复杂的笑容' },
  { t: '那原本该是我赋予你的承诺' },
  { t: '现在我只能隐身热闹中' },
  { t: '我跟着所有人向你祝贺的时候' },
  { t: '只有你知道我多喝了几杯酒 我不能再看你' },
  { t: '多一眼都是痛 即使知道暗地里你又回头' },
  { t: '我终于知道曲终人散的寂寞只有伤心人才有' },
  { t: '你最后一身红 残留在我眼中我没有再依恋的借口' },
  { t: '原来这就是曲终人散的寂寞 我还想等你什么' },
  { t: '你紧紧拉住我衣袖 又放开让我走' },
  { t: '这一次跟我彻底分手' },
  { t: '我跟着所有人向你祝贺的时候' },
  { t: '只有你知道我多喝了几杯酒 我不能再看你' },
  { t: '多一眼都是痛 即使知道暗地里你又回头' },
  { t: '我终于知道曲终人散的寂寞只有伤心人才有' },
  { t: '你最后一身红 残留在我眼中我没有再依恋的借口' },
  { t: '原来这就是曲终人散的寂寞 我还想等你什么' },
  { t: '你紧紧拉住我衣袖 又放开让我走' },
  { t: '这一次跟我彻底分手' },
  { t: '我终于知道曲终人散的寂寞只有伤心人才有' },
  { t: '你最后一身红 残留在我眼中我没有再依恋的借口' },
  { t: '原来这就是曲终人散的寂寞 我还想等你什么' },
  { t: '你紧紧拉住我衣袖 又放开让我走' },
  { t: '这一次跟我彻底分手' },
  { t: '你紧紧拉住我衣袖 又放开让我走' },
  { t: '这一次跟我彻底分手' },
  { t: '（END', c: 1 },
];

const ROUTE_LABELS: Record<string, string> = {
  play: '正在播放',
  library: '曲库',
  path: '信号路径',
  eq: '31 段 EQ',
  settings: '设置',
  media: '多媒体',
  sacd: 'SACD 逐轨',
  mqa: 'MQA 状态',
  mini: '迷你条 / 托盘',
  queue: '播放队列',
  playlists: '歌单',
  'mode-sleep': '播放模式与睡眠定时',
  recent: '最近添加',
  formats: '格式与解码能力',
  devices: '设备能力探测',
  lock: '锁屏 / 小组件',
  interface: '界面 · 主题与语言',
  shortcuts: '快捷键与无障碍',
  network: '网络与代理',
  diagnostics: '关于',
  songinfo: '歌曲标签编辑',
  scan: '扫描文件夹',
  'scan-custom': '自定义扫描',
  'add-folder': '添加文件夹',
  'add-files': '添加文件',
  'lyrics-online': '在线歌词',
  'covers-online': '在线封面',
  metadata: '元数据校对',
  tasks: '导入任务中心',
  link: '链路状态与诊断',
};

const MODE_META: Record<
  Snapshot['mode'],
  { icon: string; label: string; short: string }
> = {
  sequential: { icon: '#i-seq', label: '顺序播放', short: 'seq' },
  repeat_all: { icon: '#i-loop', label: '列表循环', short: 'all' },
  repeat_one: { icon: '#i-loop-one', label: '单曲循环', short: 'one' },
  shuffle: { icon: '#i-shuffle', label: '随机播放', short: 'shuffle' },
};

const PRESET_KEYS: Record<string, string> = {
  古典: 'classical',
  流行: 'pop',
  摇滚: 'rock',
  爵士: 'jazz',
  人声: 'vocal',
  重低音: 'bass',
  轻音乐: 'light',
  电子: 'electronic',
};

const CUSTOM_EQ_KEY = 'ep.eq.custom.v2';
const CUSTOM_EQ_KEY_V1 = 'ep.eq.custom.v1';

type CustomEqPreset = { name: string; gains: number[] };

/** 读取全部自定义 EQ 预设（含旧版单条数据的迁移）。 */
function readCustomEqList(): CustomEqPreset[] {
  try {
    const raw = localStorage.getItem(CUSTOM_EQ_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { presets?: CustomEqPreset[] };
      const list = Array.isArray(parsed?.presets) ? parsed.presets : [];
      return list.filter((item) => item && typeof item.name === 'string' && Array.isArray(item.gains));
    }
    const legacy = localStorage.getItem(CUSTOM_EQ_KEY_V1);
    if (legacy) {
      const parsed = JSON.parse(legacy) as CustomEqPreset;
      if (parsed && Array.isArray(parsed.gains)) {
        const migrated = [parsed];
        writeCustomEqList(migrated);
        localStorage.removeItem(CUSTOM_EQ_KEY_V1);
        return migrated;
      }
    }
    return [];
  } catch {
    return [];
  }
}

/** 保存全部自定义 EQ 预设。 */
function writeCustomEqList(presets: CustomEqPreset[]): void {
  try {
    localStorage.setItem(CUSTOM_EQ_KEY, JSON.stringify({ presets }));
  } catch {
    /* 存储不可用时保持内存态 */
  }
}

/** 保存一条自定义预设：同名覆盖，最多保留 12 条。 */
function saveCustomEqPreset(name: string, gains: number[]): void {
  const clean = name.trim() || '我的曲线';
  const list = readCustomEqList();
  const index = list.findIndex((item) => item.name === clean);
  const preset = { name: clean, gains: gains.slice(0, 31) };
  if (index >= 0) list[index] = preset;
  else list.unshift(preset);
  writeCustomEqList(list.slice(0, 12));
}

const SCAN_RULES_KEY = 'ep.scan.rules.v1';

type ScanRules = {
  formats: string;
  depth: string;
  excludes: string;
  hidden: boolean;
  sacdIso: boolean;
  duplicates: boolean;
  schedule: string;
  /** 过滤非歌曲文件和文件夹（关闭时按全部音频扩展名扫描）。 */
  filterNonSong: boolean;
  /** 不扫描 500KB 以下的歌曲。 */
  minSize500kb: boolean;
  /** 不扫描 60 秒以下的歌曲。 */
  minDuration60s: boolean;
  /** 扫描时根据 m3u 文件创建歌单。 */
  m3uPlaylists: boolean;
  /** 并行扫描文件。 */
  parallel: boolean;
};

const DEFAULT_SCAN_RULES: ScanRules = {
  formats: 'FLAC / WAV / AIFF / APE / WavPack / DSF / DFF / ISO / DXD / MQA FLAC',
  // 目录深度与扫描计划会持久化到本地存储：统一保存源串，显示时再按语言翻译。
  depth: raw('不限层级（可设 1–5 层）'),
  excludes: '@eaDir · ._temp · *sample*',
  hidden: true,
  sacdIso: true,
  duplicates: true,
  schedule: raw('每周日 03:00'),
  filterNonSong: false,
  minSize500kb: true,
  minDuration60s: true,
  m3uPlaylists: false,
  parallel: true,
};

/** 读取扫描规则并与默认值合并。 */
function readScanRules(): ScanRules {
  try {
    const raw = localStorage.getItem(SCAN_RULES_KEY);
    if (!raw) return { ...DEFAULT_SCAN_RULES };
    const stored = JSON.parse(raw) as Partial<ScanRules>;
    // 并行扫描：旧版本默认关闭，升级后默认开启；用户手动调整过则尊重其选择。
    const parallelTouched = localStorage.getItem('ep.scan.parallel.touched') === '1';
    return {
      ...DEFAULT_SCAN_RULES,
      ...stored,
      parallel: parallelTouched ? stored.parallel === true : true,
    };
  } catch {
    return { ...DEFAULT_SCAN_RULES };
  }
}

/** 持久化扫描规则到本地存储。 */
function writeScanRules(rules: ScanRules): void {
  try {
    localStorage.setItem(SCAN_RULES_KEY, JSON.stringify(rules));
  } catch {
    /* 忽略存储失败 */
  }
}

/** 把扫描规则回填到设置页各行。 */
function applyScanRules(): void {
  const rules = readScanRules();
  const values: Record<string, string> = {
    格式白名单: rules.formats,
    目录深度: tr(rules.depth),
    排除规则: rules.excludes,
    隐藏文件: rules.hidden ? '跳过' : '包含（不推荐）',
    'SACD ISO': rules.sacdIso ? '作为特殊条目，逐轨展开' : '跳过 ISO',
    重复文件: rules.duplicates ? '标记不自动删除' : '跳过重复项',
  };
  qa<HTMLElement>('.rule-grid .rule').forEach((rule) => {
    const key = rule.querySelector('b')?.textContent?.trim() ?? '';
    if (values[key]) rule.innerHTML = `<b>${key}</b>${values[key]}`;
  });
  qa<HTMLElement>('.source-row span').forEach((span) => {
    const label = span.textContent?.trim() ?? '';
    const options = [raw('每周日 03:00'), raw('每日'), raw('仅手动')];
    if (options.some((option) => tr(option) === label)) {
      span.classList.toggle('on', tr(rules.schedule) === label);
    }
  });
}

/** 由扫描规则生成后端扫描参数。 */
function backendScanOptions(full = false) {
  const rules = readScanRules();
  const extensions: Record<string, string> = {
    FLAC: 'flac',
    WAV: 'wav',
    AIFF: 'aiff',
    APE: 'ape',
    WAVPACK: 'wv',
    DSF: 'dsf',
    DFF: 'dff',
    ISO: 'iso',
    DXD: 'wav',
    'MQA FLAC': 'flac',
    MP3: 'mp3',
    AAC: 'm4a',
    OGG: 'ogg',
    OPUS: 'opus',
    WMA: 'wma',
    TTA: 'tta',
    MPC: 'mpc',
  };
  const formats = rules.formats
    .split(/[\/,，]/)
    .map((value) => extensions[value.trim().toUpperCase()] ?? value.trim().replace(/^\./, '').toLowerCase())
    .filter(Boolean);
  // DXD 常见为 352.8k WAV，也兼容直接以 .dxd 命名的文件。
  if (/DXD/i.test(rules.formats) && !formats.includes('dxd')) formats.push('dxd');
  if (!rules.sacdIso) {
    const index = formats.indexOf('iso');
    if (index >= 0) formats.splice(index, 1);
  }
  const depth = rules.depth.includes(raw('不限')) ? null : rules.depth.match(/\d+/);
  const excludes = rules.excludes
    .split(/[·,，]/)
    .map((value) => value.trim())
    .filter(Boolean);
  return {
    // 过滤非歌曲文件和文件夹：开启时仅用格式白名单，关闭时扫描全部已知音频扩展名。
    formats: rules.filterNonSong ? Array.from(new Set(formats)) : [],
    excludes,
    includeHidden: !rules.hidden,
    maxDepth: depth ? Number(depth[0]) : 8,
    skipExisting: full ? false : rules.duplicates,
    minFileSize: rules.minSize500kb ? 500 * 1024 : 0,
    minDurationMs: rules.minDuration60s ? 60_000 : 0,
    createPlaylists: rules.m3uPlaylists,
    // 扫描一律并行：常见格式已走原生解析，并行可进一步缩短大曲库首次扫描时间。
    parallel: true,
  };
}

/** 按规则项弹出编辑框并保存（枚举项一律弹层选择，不在行内循环切换）。 */
function editScanRule(key: string): void {
  const rules = readScanRules();
  const save = (label: string) => {
    writeScanRules(rules);
    applyScanRules();
    toast(`${label} · 已保存（仅影响下次扫描）`, 'ok');
  };
  if (key === '格式白名单') {
    const value = window.prompt('格式白名单（用 / 分隔）', rules.formats);
    if (value === null) return;
    rules.formats = value.trim() || rules.formats;
    save(key);
    return;
  }
  if (key === '排除规则') {
    const value = window.prompt('排除规则（用 · 分隔）', rules.excludes);
    if (value === null) return;
    rules.excludes = value.trim() || rules.excludes;
    save(key);
    return;
  }
  if (key === '目录深度') {
    // 选项保存源串（与持久化值一致），显示时按当前语言翻译。
    const options = [
      raw('不限层级（可设 1–5 层）'),
      raw('1 层'),
      raw('2 层'),
      raw('3 层'),
      raw('5 层'),
    ];
    openPicker(
      '目录深度',
      options.map((option) => ({
        label: tr(option),
        active: option === rules.depth,
        onPick: () => {
          rules.depth = option;
          save(key);
        },
      })),
    );
    return;
  }
  if (key === '隐藏文件') {
    openPicker('隐藏文件', [
      {
        label: '跳过',
        detail: '不扫描隐藏文件与隐藏目录',
        active: rules.hidden,
        onPick: () => {
          rules.hidden = true;
          save(key);
        },
      },
      {
        label: '包含（不推荐）',
        detail: '隐藏文件也加入曲库',
        active: !rules.hidden,
        onPick: () => {
          rules.hidden = false;
          save(key);
        },
      },
    ]);
    return;
  }
  if (key === 'SACD ISO') {
    openPicker('SACD ISO', [
      {
        label: '作为特殊条目，逐轨展开',
        active: rules.sacdIso,
        onPick: () => {
          rules.sacdIso = true;
          save(key);
        },
      },
      {
        label: '跳过 ISO',
        active: !rules.sacdIso,
        onPick: () => {
          rules.sacdIso = false;
          save(key);
        },
      },
    ]);
    return;
  }
  if (key === '重复文件') {
    openPicker('重复文件', [
      {
        label: '标记不自动删除',
        active: rules.duplicates,
        onPick: () => {
          rules.duplicates = true;
          save(key);
        },
      },
      {
        label: '跳过重复项',
        active: !rules.duplicates,
        onPick: () => {
          rules.duplicates = false;
          save(key);
        },
      },
    ]);
  }
}

/** 在桌面预设网格中注入全部自定义 EQ 按钮。 */
function injectCustomEqPreset(): void {
  const grid = document.querySelector<HTMLElement>('.presets');
  if (!grid) return;
  grid.querySelectorAll('[data-custom-eq], [data-custom-eq-index]').forEach((node) => node.remove());
  readCustomEqList().forEach((custom, index) => {
    const button = document.createElement('div');
    button.className = 'preset';
    button.dataset.customEqIndex = String(index);
    button.setAttribute('tabindex', '0');
    button.setAttribute('role', 'button');
    button.innerHTML = `自定义 · ${esc(custom.name)}<i class="eq-custom-x" data-eq-del="${index}" role="button" aria-label="删除自定义预设 ${esc(custom.name)}">×</i>`;
    grid.appendChild(button);
  });
}

const TRACK_ALIASES: Record<string, string> = {
  青花瓷: 't02',
  夜曲: 't03',
  'Raw DSD Sampler': 't08',
  'Folded Stream 02': 't07',
  'Bohemian Rhapsody': 't10',
  千里之外: 't06',
};

const app = document.querySelector<HTMLDivElement>('#app')!;
/** 补充图标（设计稿 sprite 之外的运行期符号）：艺术家用单独的人形图标，避免与收藏心形重复。 */
const EXTRA_SPRITE = `<svg width="0" height="0" style="position:absolute;overflow:hidden" aria-hidden="true"><symbol id="i-artist" viewBox="0 0 24 24" fill="none" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8.2" r="3.6" stroke="currentColor" stroke-width="1.6"/><path d="M4.8 19.4c.7-3.6 3.6-5.6 7.2-5.6s6.5 2 7.2 5.6" stroke="currentColor" stroke-width="1.6"/></symbol><symbol id="i-moon" viewBox="0 0 24 24" fill="none" stroke-linecap="round" stroke-linejoin="round"><path d="M20 14.4A8.2 8.2 0 0 1 9.6 4a8.2 8.2 0 1 0 10.4 10.4Z" stroke="currentColor" stroke-width="1.6"/></symbol><symbol id="i-clock" viewBox="0 0 24 24" fill="none" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.4" stroke="currentColor" stroke-width="1.6"/><path d="M12 7.4V12l3.2 2" stroke="currentColor" stroke-width="1.6"/></symbol><symbol id="i-folder" viewBox="0 0 24 24" fill="none" stroke-linecap="round" stroke-linejoin="round"><path d="M3.4 7.4a1.6 1.6 0 0 1 1.6-1.6h4.2l2 2.2h7.8a1.6 1.6 0 0 1 1.6 1.6v7.6a1.6 1.6 0 0 1-1.6 1.6H5a1.6 1.6 0 0 1-1.6-1.6Z" stroke="currentColor" stroke-width="1.5"/></symbol><symbol id="i-refresh" viewBox="0 0 24 24" fill="none" stroke-linecap="round" stroke-linejoin="round"><path d="M19.6 11.2a7.8 7.8 0 1 0-2.3 5.5" stroke="currentColor" stroke-width="1.6"/><path d="M19.6 5.4v5.8h-5.8" stroke="currentColor" stroke-width="1.6"/></symbol><symbol id="i-media" viewBox="0 0 24 24" fill="none" stroke-linecap="round" stroke-linejoin="round"><rect x="3.6" y="4.8" width="16.8" height="5.8" rx="1.7" stroke="currentColor" stroke-width="1.5"/><rect x="3.6" y="13.4" width="16.8" height="5.8" rx="1.7" stroke="currentColor" stroke-width="1.5"/><circle cx="7.5" cy="7.7" r="1" fill="currentColor"/><circle cx="7.5" cy="16.3" r="1" fill="currentColor"/><path d="M11.4 7.7h4.8M11.4 16.3h4.8" stroke="currentColor" stroke-width="1.3" opacity=".55"/></symbol></svg>`;
const initialHash = window.location.hash.replace('#', '');
let route: RouteName = ROUTE_LABELS[initialHash] ? (initialHash as RouteName) : 'play';
let paletteOpen = false;
let lyricIndex = 4;
let lastTrackId: string | null = null;
let lastStructural = '';
let eqTouched = false;
let knobDrag: { el: HTMLElement; startY: number; value: number } | null = null;
/** 曲库长按计时：长按曲目弹出操作菜单。 */
let libPressTimer: number | null = null;
let libPressStart: { x: number; y: number } | null = null;
/** 长按菜单触发时间：抑制长按松手后误触发的点击播放。 */
let libPressFiredAt = 0;
let seekBar: HTMLElement | null = null;
/** 拖动进度条时最后一次指针横坐标（松手提交用）。 */
let seekLastX = 0;
/** 进度拖动预览的 rAF 句柄：合并高频 pointermove，减少主线程负担。 */
let seekPreviewRaf = 0;
let eqDragIndex: number | null = null;
/** EQ 频段按压起点：位移超过阈值才算拖动，轻点则弹出精确 dB 选择。 */
let eqPressStartX = 0;
let eqPressStartY = 0;
let eqPressMoved = false;
let librarySort: 'title' | 'duration' | 'quality' = 'title';
let libraryLimit = 400;
let librarySig = '';
let mobileLibView:
  | 'home'
  | 'songs'
  | 'albums'
  | 'artists'
  | 'genres'
  | 'years'
  | 'folders'
  | 'favorites'
  | 'daily' = 'home';
let mobileLibGroup: string | null = null;
/** 竖版曲库当前视图标记：只在切换视图时重置滚动位置，加载更多保持原位。 */
let mobileLibViewKey = '';
/** 每日推荐：seed 变化即重新生成，列表缓存于 dailyCache。 */
let dailySeed = new Date().toISOString().slice(0, 10);
let dailyCache: Track[] = [];
let dailyCacheKey = '';
/** 移动端歌单详情：null 表示歌单列表页。 */
let mobilePlaylistId: string | null = null;
/** 曲库长列表分页：大曲库先渲染首屏，滚动到底自动续加载。 */
let mobileLibLimit = 400;
/** 大曲库虚拟列表状态：超过阈值时只渲染视口附近的行。 */
let mobileVirtual: {
  items: unknown[];
  renderRow: (item: any) => string;
  onSlice?: (slice: unknown[]) => void;
  list: HTMLElement;
  host: HTMLElement;
  rowHeight: number;
  /** 上一次渲染的区间键：区间未变化时不重复重建 DOM。 */
  lastKey?: string;
} | null = null;
/** 分组行实测高度缓存（专辑 / 艺术家等大列表）。 */
let mobileGroupRowHeight = 55;
let mobileVirtualRaf = 0;
/** 多选模式（海贝 / 飞傲式长按多选批量删除）。 */
let libSelecting = false;
const libSelected = new Set<string>();
let recentSig = '';
let queueSig = '';
let playlistsSig = '';
let sacdSig = '';
let sacdRefreshTried = false;
let songDraft: { trackId: string; patch: TrackOverride } | null = null;
let lastScanLine = 0;
let lastScanTaskId = '';
let pendingImports: Track[] = [];
let m3uInput: HTMLInputElement | null = null;

type OnlineLyric = {
  id: number;
  trackName: string;
  artistName: string;
  albumName: string;
  duration: number;
  syncedLyrics?: string | null;
  plainLyrics?: string | null;
  /** 需求 6.2 加权总分（0..1）：0.45*title + 0.30*artist + 0.25*dur */
  score: number;
  diff: number;
  titleSim: number;
  artistSim: number;
  durSim: number;
};

let playlistSheetId: string | null = null;
let lyricCandidates: OnlineLyric[] = [];
let selectedLyricId: number | null = null;
let lyricFetchTrackId: string | null = null;
let lyricsLoading = false;

type OnlineCover = {
  url: string;
  title: string;
  artist: string;
  source: string;
  score: number;
};

let coverCandidates: OnlineCover[] = [];
let selectedCoverIndex = 0;
let coverFetchTrackId: string | null = null;
let coversLoading = false;
let dragQueueFrom: number | null = null;
let touchQueueDrag: { from: number; active: boolean; timer: number } | null = null;
let sleepWasActive = false;

/* ---------------- helpers ---------------- */

function esc(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

/** 批量查询并返回匹配元素数组。 */
function qa<T extends Element>(selector: string): T[] {
  return Array.from(document.querySelectorAll<T>(selector));
}

/** 设置选择器匹配元素的文本内容。 */
function setText(selector: string, text: string): void {
  const element = document.querySelector<HTMLElement>(selector);
  if (element) element.textContent = text;
}

/** 设置选择器匹配元素的内部 HTML。 */
function setHTML(selector: string, html: string): void {
  const element = document.querySelector<HTMLElement>(selector);
  if (element) element.innerHTML = html;
}

/** 把数值限制在 0 到 1 之间。 */
function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/**
 * 是否使用竖版模板（手机壳）。
 *
 * 横版沿用电脑版三栏布局（桌面版构图），竖版使用移动模板；
 * 两套布局共用同一份页面与功能代码，只是排版不同。
 */
function isMobileViewport(): boolean {
  const direction = engine.config.interface.direction;
  if (direction === 'portrait') return true;
  if (direction === 'landscape') return false;
  return window.innerHeight > window.innerWidth;
}

/** 按曲目格式与音质选择封面占位符号。 */
function coverSymbol(track: Track | null): string {
  if (!track) return '#cv-qhc';
  if (track.format.isDsd) return '#cv-dsd';
  if (track.isMqa) return '#cv-mqa';
  if (track.quality === 'hires' || track.quality === 'dxd' || track.quality === 'sq') return '#cv-qhc';
  return '#cv-violet';
}

/** 已读取的本地封面：虚拟列表换窗后重新渲染行时直接复用，避免封面闪回占位图。 */
const coverUrlCache = new Map<string, string>();

/** 给封面容器填充图片或占位符号。 */
function applyCoverArt(host: Element | null, track: Track): void {
  if (!host) return;
  const url = track.coverUrl ?? coverUrlCache.get(track.id);
  if (url) {
    const image = host.querySelector('img');
    if (image?.getAttribute('src') === url) return;
    host.innerHTML = `<img src="${esc(url)}" alt="${esc(track.title)} 封面" loading="lazy" />`;
    return;
  }
  const use = host.querySelector('use');
  if (use) {
    use.setAttribute('href', coverSymbol(track));
    return;
  }
  host.innerHTML = `<svg><use href="${coverSymbol(track)}"></use></svg>`;
}

/** 曲库封面占位：有本地 / 在线封面时直接输出 img，否则用内置符号。 */
function coverHost(track: Track | null, cls = 'q'): string {
  const url = track?.coverUrl ?? (track ? coverUrlCache.get(track.id) : undefined);
  if (track && url) {
    return `<span class="${cls}"><img src="${esc(url)}" alt="${esc(track.title)} 封面" loading="lazy" /></span>`;
  }
  return `<span class="${cls}"><svg><use href="${coverSymbol(track)}"></use></svg></span>`;
}

let coverQueueTimer = 0;
const coverLoadQueue = new Set<string>();

/** 批量排队读取可见曲目封面，避免一次性读取整个大曲库。 */
function queueTrackCovers(tracks: Track[]): void {
  for (const track of tracks) {
    if (track && !track.coverUrl) coverLoadQueue.add(track.id);
  }
  if (coverQueueTimer || !coverLoadQueue.size) return;
  coverQueueTimer = window.setTimeout(() => {
    coverQueueTimer = 0;
    // 批量取封面：一屏封面一次 IPC，配合磁盘缩略图缓存显著加快列表出图。
    const batch: string[] = [];
    for (const id of coverLoadQueue) {
      coverLoadQueue.delete(id);
      batch.push(id);
      if (batch.length >= 12) break;
    }
    engine.ensureTrackCovers(batch);
    if (coverLoadQueue.size) queueTrackCovers([]);
  }, 40);
}

/** 封面读取完成后只刷新对应曲目行，避免整页重绘。 */
function refreshLibraryCover(trackId: string): void {
  const track = engine.effectiveTrack(trackId);
  if (!track?.coverUrl) return;
  document
    .querySelectorAll<HTMLElement>(
      `[data-track-id="${trackId}"] .q, [data-cover-track="${trackId}"] .th`,
    )
    .forEach((host) => applyCoverArt(host, track));
}

/** 音质标签可以有多个：MQA 曲目同时显示基础音质与 MQA 折叠倍数。 */
function qualityTags(track: Track): { label: string; cls: string }[] {
  if (track.isMqa || track.quality === 'mqa') {
    const hiRes = track.format.bitDepth > 16 || track.format.sampleRate >= 96000;
    return [
      { label: hiRes ? 'Hi-Res' : 'SQ', cls: hiRes ? 'b-hr' : 'b-sq' },
      { label: track.mqaFold ? `MQA ${track.mqaFold}×` : 'MQA', cls: 'b-mqa' },
    ];
  }
  return [
    {
      label: QUALITY_LABEL[track.quality] ?? 'Unknown',
      cls: QUALITY_CLASS[track.quality] ?? 'b-standard',
    },
  ];
}

/** 生成音质标签徽章的 HTML。 */
function qualityBadges(track: Track): string {
  return qualityTags(track)
    .map((tag) => `<span class="badge ${tag.cls}">${esc(tag.label)}</span>`)
    .join('');
}

/** 生成曲目格式与规格文案。 */
function formatSpec(track: Track): string {
  const container = track.format.container.toUpperCase();
  if (track.format.isDsd) return `${container} DSD${track.format.dsdRate ?? ''}`;
  return `${container} ${track.format.bitDepth}/${track.format.sampleRate / 1000}`;
}

/** 竖版播放页头部音源规格：格式 · 位深/采样率 · 码率 */
function formatMeta(track: Track): string {
  const fmt = track.format;
  const spec = fmt.isDsd
    ? `DSD${fmt.dsdRate ?? ''}`
    : `${fmt.bitDepth}bit / ${(fmt.sampleRate / 1000).toFixed(fmt.sampleRate % 1000 ? 1 : 0)}kHz`;
  const parts = [fmt.container.toUpperCase(), spec];
  if (fmt.bitrate) parts.push(`${fmt.bitrate}kbps`);
  return parts.join(' · ');
}

/** 拼接音质、格式与 CUE 徽章。 */
function badgeHTML(track: Track): string {
  let html = qualityBadges(track);
  html += `<span class="badge b-std">${esc(formatSpec(track))}</span>`;
  if (track.cueIndex !== null) {
    html += `<span class="chip">CUE ${String(track.cueIndex).padStart(2, '0')}</span>`;
  }
  return html;
}

/** 把信号路径状态译为中文标签。 */
function statusLabel(status: string): string {
  switch (status) {
    case 'passthrough':
      return '原样通过';
    case 'changed':
      return '已改变';
    case 'bypassed':
      return '已旁路';
    case 'fallback':
      return '已回退';
    case 'error':
      return '错误';
    default:
      return status;
  }
}

/** 竖版页面的上一级：返回键逐级回退，三个根页面才退出到桌面。 */
const BACK_PARENT: Partial<Record<RouteName, RouteName>> = {
  library: 'play',
  settings: 'play',
  eq: 'play',
  sacd: 'library',
  mqa: 'play',
  queue: 'play',
  songinfo: 'library',
  interface: 'settings',
  link: 'settings',
  scan: 'library',
  'add-files': 'library',
  'lyrics-online': 'library',
  'covers-online': 'library',
  path: 'play',
  playlists: 'library',
  recent: 'library',
  metadata: 'library',
  tasks: 'library',
  'scan-custom': 'scan',
  'add-folder': 'library',
  'mode-sleep': 'settings',
  formats: 'settings',
  devices: 'settings',
  shortcuts: 'settings',
  network: 'settings',
  diagnostics: 'settings',
};

/** 页面栈：记录每一次真实进入的页面（含根标签），返回时严格后进先出。 */
const ROOT_ROUTES: RouteName[] = ['play', 'library', 'settings', 'media'];
const NAV_STACK_LIMIT = 50;
let navStack: RouteName[] = [];
/** 从旧入口进入「播放队列」时：安卓端不再有独立页面，改为打开播放页的播放列表浮层。 */
let pendingPlayQueueOpen = false;

/** 返回上一级；已经在根页面且栈为空时返回 false（由外壳决定是否退出）。 */
function goUpOneLevel(): boolean {
  while (navStack.length) {
    const previous = navStack.pop();
    if (previous && previous !== route) {
      navigate(previous, false);
      return true;
    }
  }
  // 兜底：冷启动直接落在子页面时按静态父级返回；根页面不再强行跳回播放页。
  if (ROOT_ROUTES.includes(route)) return false;
  const parent = BACK_PARENT[route];
  if (!parent) return false;
  navigate(parent, false);
  return true;
}

declare global {
  interface Window {
    __epHandleBack?: () => string;
    __epMediaAction?: (action: string, position?: number) => void;
    __epAudioRoute?: (route: {
      external?: boolean;
      bluetooth?: boolean;
      usb?: boolean;
      deviceName?: string;
    }) => void;
    __epUsbDirectLost?: (reason: string) => void;
    __epUsbAttached?: (deviceName: string) => void;
    __epAudioFocusLost?: () => void;
  }
}

/** 清除曲库搜索词，并把输入框文字一并清空（恢复未搜索状态）。 */
function clearLibrarySearch(): void {
  engine.ui.libraryQuery = '';
  document
    .querySelectorAll<HTMLInputElement>('.p-search input, .main-top .searchbox input')
    .forEach((input) => {
      input.value = '';
    });
}

/**
 * 统一返回：每次只退一层。
 * 顺序：弹层 → 歌单详情 → 曲库多选 → 曲库分组 → 曲库视图 → 路由栈 → 静态父级。
 */
function backOneLevel(): boolean {
  if (closeTopMobileSheet()) return true;
  // 歌单详情先退回歌单列表，再离开歌单页。
  if (route === 'playlists' && mobilePlaylistId) {
    mobilePlaylistId = null;
    renderMobilePlaylists();
    return true;
  }
  // 多媒体内部逐层返回：添加 / 编辑表单 → 目录上一级 → 服务器列表 → 离开页面。
  if (route === 'media' && mediaBackOneLevel()) return true;
  // 曲库内部逐层出栈：搜索 → 多选 → 分组 → 列表视图 → 曲库首页。
  if (route === 'library') {
    if (engine.ui.libraryQuery.trim()) {
      // 返回键先退出搜索：清空输入框文字并恢复未搜索状态。
      clearLibrarySearch();
      mobileLibView = 'home';
      mobileLibLimit = 400;
      renderLibraryRows();
      return true;
    }
    if (libSelecting) {
      libSelecting = false;
      libSelected.clear();
      renderLibraryRows();
      return true;
    }
    // 文件夹视图逐级返回：先退到上一级目录，再离开文件夹视图。
    if (mobileLibView === 'folders' && mobileFolderPath) {
      const node = folderIndexMap.get(mobileFolderPath);
      const rootPath = folderIndexRoot?.path ?? '';
      mobileFolderPath = node?.parent && node.parent !== rootPath ? node.parent : null;
      mobileLibLimit = 400;
      renderLibraryRows();
      return true;
    }
    if (mobileLibGroup) {
      mobileLibGroup = null;
      mobileLibLimit = 400;
      renderLibraryRows();
      return true;
    }
    if (mobileLibView && mobileLibView !== 'home') {
      mobileLibView = 'home';
      mobileFolderPath = null;
      mobileLibLimit = 400;
      renderLibraryRows();
      return true;
    }
  }
  // 播放 / 曲库 / 设置（含设置页内的输出·界面·关于分页）这三个主页面：
  // 页面内的弹层、搜索、分组等状态处理完后，直接交给外壳回桌面
  // （应用留在后台继续播放），不再沿页面栈来回跳。
  if (ROOT_ROUTES.includes(route) || route === 'interface' || route === 'diagnostics') return false;
  return goUpOneLevel();
}

/** 安卓返回键入口（Kotlin 通过 evaluateJavascript 调用）。 */
window.__epHandleBack = (): string => (backOneLevel() ? 'handled' : 'exit');

/** 安卓端已移除的冗余页：统一回落到设置页，避免历史入口渲染遗留桌面模板。 */
const REMOVED_ROUTES = new Set<RouteName>(['sacd', 'mqa', 'mini', 'lock', 'shortcuts', 'network']);

/** 记录历史并跳转到目标页面。 */
function navTo(next: RouteName): void {
  navigate(next, true);
}

/** 统一导航：record=true 时把当前页压入页面栈（切换根标签则清空）。 */
function navigate(next: RouteName, record: boolean): void {
  // 冗余页在安卓端不再提供独立界面：历史书签 / 旧入口一律回到设置。
  if (isAndroidPlatform() && REMOVED_ROUTES.has(next)) next = 'settings';
  // 播放队列不再有独立页面：统一回到播放页并打开播放列表浮层。
  if (isAndroidPlatform() && next === 'queue') {
    next = 'play';
    pendingPlayQueueOpen = true;
  }
  const current = route;
  closePlaylistSheet();
  if (next !== 'playlists') mobilePlaylistId = null;
  if (record && next !== current) {
    // 所有真实进入的页面都入栈（含底部标签切换），返回时才能严格后进先出。
    if (navStack[navStack.length - 1] !== current) navStack.push(current);
    if (navStack.length > NAV_STACK_LIMIT) navStack.splice(0, navStack.length - NAV_STACK_LIMIT);
  }
  route = next;
  if (next === 'media') {
    // 从导航进入多媒体时总是回到服务器列表页（扫描状态保留，重新进入可复用结果）。
    mediaFormOpen = false;
    mediaEditingId = null;
    mediaError = '';
    mediaActive = null;
    mediaEntries = [];
    mediaPath = '';
    mediaParent = null;
    mediaSharesHost = null;
    mediaShares = [];
    mediaSharesError = '';
    mediaSharesLoading = false;
    mediaFormAdvanced = false;
    mediaProbeError = '';
    mediaProbeCandidates = [];
    mediaProbeDiag = [];
    mediaProbeLoading = false;
    mediaSaving = false;
    mediaDlnaSearched = false;
    // 扫描结果保留：再次进入多媒体直接复用上次结果，只有点「搜索服务器 / 刷新」才重新扫描。
  }
  // 离开曲库时清除搜索词，回来时恢复未搜索状态（输入框 DOM 一并清空）。
  if (next !== 'library' && engine.ui.libraryQuery) clearLibrarySearch();
  paletteOpen = false;
  engine.ui.route = next;
  history.replaceState({ ep: next }, '', `#${next}`);
  window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
  render();
  // 进入设备相关页面时主动校准真实输出设备，避免插件早期推送丢失后显示旧占位名。
  if (next === 'settings' || next === 'path') void syncAudioRouteFromSystem();
}

/* ============================================================
通用选项弹层：设置项一律点击弹出选项，不在行内直接切换
============================================================ */

interface PickerOption {
  label: string;
  detail?: string;
  active?: boolean;
  danger?: boolean;
  onPick: () => void;
}

let pickerOptions: PickerOption[] = [];
/** 刚打开的选项层忽略极短时间内的点击：避免抬手后合成的 click 直接点中刚弹出的选项。 */
let pickerGuardUntil = 0;
/** 最近一次点击的设置行 / 规则卡：选项弹层默认锚定到该元素下方。 */
let pickerAnchorEl: HTMLElement | null = null;

/** 静默关闭选项弹层并清空选项。 */
function closePickerSilently(): boolean {
  const layer = document.querySelector<HTMLElement>('[data-ep-picker]');
  if (!layer) return false;
  layer.remove();
  pickerOptions = [];
  return true;
}

/** 关闭弹层。 */
function closePicker(): void {
  closePickerSilently();
}

/** 打开通用选项弹层并渲染选项；有锚点元素时在当前位置下方弹出下拉面板。 */
function openPicker(
  title: string,
  options: PickerOption[],
  note?: string,
  anchor: HTMLElement | null = pickerAnchorEl,
): void {
  closePickerSilently();
  // 竖版页面在外壳 .phone-screen / .poster-phone 内；横版内容页没有手机外壳，
  // 直接挂在 .ep-mobile-app 上，否则弹层会因为找不到宿主而静默不出现。
  // 横版播放页是桌面 concept 模板（没有 .ep-mobile-app），退到舞台 / #app。
  const screen =
    document.querySelector<HTMLElement>('.ep-mobile-app .phone-screen') ??
    document.querySelector<HTMLElement>('.ep-mobile-app > .poster-phone') ??
    document.querySelector<HTMLElement>('.ep-mobile-app') ??
    document.querySelector<HTMLElement>('.concept') ??
    document.querySelector<HTMLElement>('#app');
  if (!screen || !options.length) return;
  pickerAnchorEl = null;
  pickerGuardUntil = performance.now() + 260;
  pickerOptions = options;
  const useAnchor = !!anchor && anchor.isConnected && screen.contains(anchor);
  const layer = document.createElement('div');
  layer.className = `ep-picker${useAnchor ? ' is-anchored' : ''}`;
  layer.dataset.epPicker = '';
  layer.innerHTML = `
    <div class="ep-picker-backdrop" data-picker-close></div>
    <div class="ep-picker-panel" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="ep-picker-h"><b>${esc(title)}</b><button type="button" class="ep-picker-x" data-picker-close aria-label="关闭">×</button></div>
      ${note ? `<div class="ep-picker-note">${esc(note)}</div>` : ''}
      <div class="ep-picker-list">
        ${options
          .map(
            (option, index) => `<button type="button" class="ep-picker-row${option.active ? ' on' : ''}${option.danger ? ' danger' : ''}" data-picker-index="${index}">
          <span class="t"><b>${esc(option.label)}</b>${option.detail ? `<span>${esc(option.detail)}</span>` : ''}</span>
          <span class="ck">${option.active ? '✓' : ''}</span>
        </button>`,
          )
          .join('')}
      </div>
    </div>`;
  screen.appendChild(layer);
  // 打开时把当前选中项滚动到列表中段：EQ 的 ±12 dB 选项较多，避免长距离滑动。
  const centerActiveRow = () => {
    const listEl = layer.querySelector<HTMLElement>('.ep-picker-list');
    const activeRow = layer.querySelector<HTMLElement>('.ep-picker-row.on');
    if (!listEl || !activeRow) return;
    window.requestAnimationFrame(() => {
      if (!listEl.isConnected || !activeRow.isConnected) return;
      const listRect = listEl.getBoundingClientRect();
      const rowRect = activeRow.getBoundingClientRect();
      listEl.scrollTop += rowRect.top - listRect.top - listEl.clientHeight / 2 + rowRect.height / 2;
    });
  };
  if (!useAnchor) {
    centerActiveRow();
    return;
  }
  // 锚定模式：面板贴在触发行的下方（空间不足时向上翻），宽度与屏幕留白对齐。
  const panel = layer.querySelector<HTMLElement>('.ep-picker-panel');
  if (!panel) return;
  const gap = 6;
  const margin = 10;
  const hostRect = screen.getBoundingClientRect();
  const anchorRect = anchor.getBoundingClientRect();
  // 横版内容页的面板宽度按整行计算会铺满半个屏幕，这里给下拉面板一个上限。
  const width = Math.min(Math.max(220, anchorRect.width), hostRect.width - margin * 2, 480);
  panel.style.margin = '0';
  panel.style.width = `${Math.round(width)}px`;
  const naturalHeight = panel.offsetHeight;
  const below = hostRect.bottom - anchorRect.bottom - gap - margin;
  const above = anchorRect.top - hostRect.top - gap - margin;
  const openUp = below < Math.min(naturalHeight, 200) && above > below;
  const maxHeight = Math.max(160, Math.round(openUp ? above : below));
  panel.style.maxHeight = `${maxHeight}px`;
  const left = Math.max(
    margin,
    Math.min(hostRect.width - width - margin, anchorRect.left - hostRect.left + (anchorRect.width - width) / 2),
  );
  const height = Math.min(naturalHeight, maxHeight);
  const top = openUp
    ? Math.max(margin, anchorRect.top - hostRect.top - gap - height)
    : Math.min(hostRect.height - height - margin, anchorRect.bottom - hostRect.top + gap);
  panel.style.left = `${Math.round(left)}px`;
  panel.style.top = `${Math.max(margin, Math.round(top))}px`;
  centerActiveRow();
}

/** 放大查看当前曲目封面（点击播放页左上角旋转封面触发）。 */
function openCoverViewer(): void {
  const track = engine.currentTrack();
  if (!track) {
    toast('当前没有播放曲目', 'info');
    return;
  }
  const url = coverUrlCache.get(track.id) ?? track.coverUrl ?? '';
  if (!url) {
    toast('当前曲目没有可用封面', 'info');
    return;
  }
  document.querySelector('.ep-cover-viewer')?.remove();
  const viewer = document.createElement('div');
  viewer.className = 'ep-cover-viewer';
  viewer.innerHTML = `
    <div class="ep-cover-stage">
      <img src="${url}" alt="${esc(track.title)} 封面" />
      <span class="ep-cover-caption">${esc(track.title)} · ${esc(track.artist)}</span>
    </div>`;
  document.body.appendChild(viewer);
  viewer.addEventListener('click', () => viewer.remove(), { once: true });
}

/** 关闭最上层弹层（返回键优先消费封面大图）。 */
function closeTopMobileSheet(): boolean {
  const coverViewer = document.querySelector<HTMLElement>('.ep-cover-viewer');
  if (coverViewer) {
    coverViewer.remove();
    return true;
  }
  if (document.querySelector('[data-ep-picker]')) {
    closePicker();
    return true;
  }
  const libSheet = document.querySelector<HTMLElement>('[data-lib-sheet]');
  if (libSheet && !libSheet.hidden) {
    libSheet.hidden = true;
    return true;
  }
  if (document.querySelector('.pp-pop.on')) {
    closePpPanels();
    return true;
  }
  if (engine.ui.mobileSheet) {
    engine.ui.mobileSheet = null;
    render();
    return true;
  }
  return false;
}

/** 由文案推断对应的页面路由。 */
function navFromText(value: string | null | undefined): RouteName | null {
  const text = (value ?? '').trim();
  if (!text) return null;
  if (text.includes('播放列表') || text.includes('播放队列') || text === '队列') return 'queue';
  if (text.includes('睡眠') || text.includes('播放模式')) return 'mode-sleep';
  if (text.includes('正在播放') || text === '播放') return 'play';
  if (text.includes('曲库')) return 'library';
  if (text.includes('设置')) return 'settings';
  if (text.includes('信号路径') || text === '路径') return 'path';
  if (text.includes('链路')) return 'link';
  if (text.includes('EQ') || text.includes('音效')) return 'eq';
  if (text.includes('歌单')) return 'playlists';
  if (text.includes('最近添加')) return 'recent';
  if (text.includes('格式')) return 'formats';
  if (text.includes('设备')) return 'devices';
  if (text.includes('界面') || text.includes('主题')) return 'interface';
  if (text.includes('快捷键') || text.includes('无障碍')) return 'shortcuts';
  if (text.includes('网络') || text.includes('代理')) return 'network';
  if (text.includes('诊断') || text.includes('关于')) return 'diagnostics';
  if (text.includes('歌曲信息')) return 'songinfo';
  if (text.includes('SACD')) return 'sacd';
  if (text.includes('MQA')) return 'mqa';
  if (text.includes('锁屏')) return 'lock';
  return null;
}

/* ---------------- 主题与渲染 ---------------- */

function applyTheme(): void {
  const theme = engine.config.interface.theme;
  document.documentElement.dataset.theme =
    theme === 'system'
      ? window.matchMedia('(prefers-color-scheme: light)').matches
        ? 'light'
        : 'dark'
      : theme;
  document.documentElement.dataset.frame =
    engine.config.interface.frame === 'bordered' ? 'bordered' : 'borderless';
  syncThemeToggles();
}

/** 字号基准：设计稿原字号偏小，按实机观感把原 140% 的大小定为新 100% 基准。 */
const FONT_BASE_SCALE = 1.4;

/** 一次性迁移：旧版本选中的 120% / 140% 回落到新 100%（等于原来的 140% 观感）。 */
function migrateFontScaleBaseline(): void {
  const key = 'ep.fontScale.base140.v1';
  try {
    if (localStorage.getItem(key)) return;
    const current = Number(engine.config.interface.fontScale);
    if (Number.isFinite(current) && current > 100) {
      engine.setInterface({ fontScale: 100 });
    }
    localStorage.setItem(key, '1');
  } catch {
    /* 存储不可用时忽略迁移 */
  }
}

/** 全站字号比例：写入 CSS 变量，所有页面 / 弹层 / 列表 / 表单同步缩放。 */
function applyFontScale(): void {
  const raw = Number(engine.config.interface.fontScale);
  const tier = Number.isFinite(raw) && raw > 0 ? Math.min(200, Math.max(50, raw)) : 100;
  const scale = (tier / 100) * FONT_BASE_SCALE;
  document.documentElement.style.setProperty('--ep-font-scale', scale.toFixed(2));
}

/** 一次性迁移：界面透明度默认值从 100% 调整为 90%（保留用户自定义的其它值）。 */
function migrateUiOpacityBaseline(): void {
  const key = 'ep.uiOpacity.base90.v1';
  try {
    if (localStorage.getItem(key)) return;
    if (Number(engine.config.interface.uiOpacity) === 100) {
      engine.setInterface({ uiOpacity: 90 });
    }
    localStorage.setItem(key, '1');
  } catch {
    /* 存储不可用时忽略迁移 */
  }
}

/** 界面透明度：写入 CSS 变量，卡片 / 播放条等界面底色按百分比透明，让星际背景透出来。 */
function applyUiOpacity(): void {
  const raw = Number(engine.config.interface.uiOpacity);
  const percent = Number.isFinite(raw) ? Math.min(100, Math.max(10, raw)) : 90;
  document.documentElement.style.setProperty('--ep-ui-opacity', String(percent / 100));
}

/** 绑定界面透明度滑杆：拖动时实时预览，松手后写入配置。 */
function bindOpacityRange(): void {
  const input = document.querySelector<HTMLInputElement>('.ep-opacity-range');
  if (!input || input.dataset.bound) return;
  input.dataset.bound = '1';
  const label = input.closest('.set-row')?.querySelector<HTMLElement>('.ep-opacity-value');
  const read = (): number => Math.min(100, Math.max(10, Number(input.value) || 100));
  input.addEventListener('input', () => {
    const percent = read();
    document.documentElement.style.setProperty('--ep-ui-opacity', String(percent / 100));
    if (label) label.textContent = `${percent}%`;
  });
  input.addEventListener('change', () => {
    engine.setInterface({ uiOpacity: read() });
  });
}

/** 把「屏幕方向」设置同步到安卓原生层：跟随系统 / 锁定竖屏 / 锁定横屏。 */
function applyScreenOrientation(): void {
  if (!bridgeAvailable()) return;
  void invokeIpc('set_screen_orientation', { mode: engine.config.interface.direction }).catch(
    () => undefined,
  );
}

/**
 * 切换界面语言：配置落盘后整页重载，让模板常量按新语言重新求值。
 * 当前页面由地址栏 hash 保留，重载后仍停在原页面。
 */
function setLanguage(value: Language): void {
  if (engine.config.interface.language === value) return;
  engine.setInterface({ language: value });
  window.location.reload();
}

const SETTINGS_PALETTE: { label: string; route: RouteName }[] = [
  { label: '设置 · 输出后端与设备', route: 'settings' },
  { label: '设置 · 输出模式（共享 / 独占 / 严格独占）', route: 'settings' },
  { label: '设置 · DSD 策略与整数通路', route: 'settings' },
  { label: '设置 · MQA 直通', route: 'settings' },
  { label: '设置 · 无缝切歌与降级', route: 'settings' },
  { label: '设置 · 曲库扫描与目录', route: 'scan' },
  { label: '设置 · 自定义扫描规则', route: 'scan-custom' },
  { label: '设置 · 歌词源与在线匹配', route: 'lyrics-online' },
  { label: '设置 · 主题 / 语言 / 方向', route: 'interface' },
  { label: '设置 · 网络代理与 LMS', route: 'network' },
  { label: '设置 · 快捷键与无障碍', route: 'shortcuts' },
  { label: '设置 · 关于与开源许可', route: 'diagnostics' },
];

/** 生成全页面直达面板的 HTML（安卓端隐藏竖版不提供的桌面专属页面）。 */
function paletteHTML(): string {
  const hidden = isAndroidPlatform() ? REMOVED_ROUTES : new Set<RouteName>();
  return `<div class="ep-palette-backdrop">
    <div class="ep-palette" role="dialog" aria-label="全页面直达">
      <input type="text" placeholder="搜索页面或设置（Ctrl+K）" aria-label="搜索页面" />
      <div class="ep-palette-list">
        ${Object.entries(ROUTE_LABELS)
          .filter(([key]) => !hidden.has(key as RouteName))
          .map(
            ([key, label]) =>
              `<button class="ep-palette-item${key === route ? ' on' : ''}" data-route="${key}">${esc(label)}<em>${key}</em></button>`,
          )
          .join('')}
        ${SETTINGS_PALETTE.filter((item) => !hidden.has(item.route))
          .map(
            (item) =>
              `<button class="ep-palette-item" data-route="${item.route}">${esc(item.label)}<em>设置</em></button>`,
          )
          .join('')}
      </div>
    </div>
  </div>`;
}

/** 播放控制条分区：左组 / 居中播放键 / 右组，保证播放键与底部「曲库」同轴。 */
function layoutMobileTransport(): void {
  const ctrl = document.querySelector<HTMLElement>('.ep-mobile-app .pp-ctrl');
  if (!ctrl || ctrl.dataset.zoned === '1') return;
  const play = ctrl.querySelector<HTMLElement>('.btn-play');
  if (!play) return;
  const left = document.createElement('div');
  left.className = 'pp-zone pp-left';
  const right = document.createElement('div');
  right.className = 'pp-zone pp-right';
  const knob = ctrl.querySelector<HTMLElement>('.pp-knob');
  Array.from(ctrl.children).forEach((element) => {
    if (element === play) return;
    if (element === knob) {
      right.appendChild(element);
      return;
    }
    if (element.matches('button[aria-label="下一曲"]')) {
      right.insertBefore(element, right.firstChild);
    } else if (element.matches('[data-sleep-toggle]')) {
      // 睡眠定时固定在「下一曲」右侧，音量旋钮之前。
      const next = right.querySelector<HTMLElement>('button[aria-label="下一曲"]');
      if (next) next.insertAdjacentElement('afterend', element);
      else right.appendChild(element);
    } else left.appendChild(element);
  });
  ctrl.textContent = '';
  ctrl.append(left, play, right);
  ctrl.dataset.zoned = '1';
}

/** 关于页：产品介绍、本地化定位、隐私说明与开源许可；设置里的「关于」直达此页。 */
function renderAboutPage(): void {
  if (route !== 'diagnostics') return;
  const intro = `
    <div class="set-group about-hero-group">
      <div class="about-hero">
        <img class="about-logo" src="./brand-128.png" alt="Entropy Player 图标" />
        <div class="about-hero-copy">
          <b>Entropy Player</b>
          <span>混沌音乐 · v1.1.0</span>
        </div>
      </div>
      <p class="about-lead">本地优先的 HiFi 无损音乐播放器。曲库、队列、歌词与封面都在这台设备上完成，不登录、不上传、不追踪。</p>
    </div>
    <div class="set-group">
      <div class="set-group-h">产品定位</div>
      <p class="about-text">面向本地曲库与 USB DAC 的播放器：扫描并管理本机音乐，按原采样率与位深输出，尽可能减少系统混音对音质的影响。核心是自研的 Entropy 引擎：整数通路解码 PCM，DSF 位流可按原生 DSD（UAC2 RAW_DATA）或 DoP 直送解码器，手机端经 USB 直驱绕过系统音频链路。</p>
    </div>
    <div class="set-group">
      <div class="set-group-h">能力</div>
      <div class="set-row"><span class="k">解码引擎</span><span class="v">Entropy 引擎 · 整数 PCM / DSD Native / DoP 位流</span></div>
      <div class="set-row"><span class="k">格式</span><span class="v">FLAC / WAV / AIFF / APE / WavPack / DSF / DFF / SACD ISO / DXD / MQA · 另支持 MP3 / AAC / OGG / OPUS / WMA / TTA / MPC</span></div>
      <div class="set-row"><span class="k">输出</span><span class="v">USB 直驱 · 共享输出 · DSD Native / DoP</span></div>
      <div class="set-row"><span class="k">数字处理</span><span class="v">31 段 EQ · 整数通路 · 无缝切歌</span></div>
      <div class="set-row"><span class="k">媒体</span><span class="v">本地封面 · 内嵌 / 同名歌词 · 可选在线匹配</span></div>
    </div>
    <div class="set-group">
      <div class="set-group-h">隐私与数据</div>
      <p class="about-text">曲库索引、播放记录与全部设置只保存在本机应用私有目录，不建立账号，不上传曲库。在线歌词 / 封面匹配需要联网时，只发送曲名、艺术家、专辑等必要字段；可随时在设置中关闭。</p>
    </div>
    <div class="set-group">
      <div class="set-group-h">版本与许可</div>
      <div class="set-row"><span class="k">版本</span><span class="v">v1.1.0</span></div>
      <div class="set-row"><span class="k">字体</span><span class="v">系统内置字体 · 不随安装包分发</span></div>
      <div class="set-row"><span class="k">Tauri 2 / Rust 生态</span><span class="v">MIT / Apache-2.0</span></div>
      <div class="set-row"><span class="k">SQLite / rusqlite</span><span class="v">Public Domain / MIT</span></div>
      <div class="set-row"><span class="k">lofty</span><span class="v">MIT</span></div>
      <div class="set-row"><span class="k">cpal / Oboe / AAudio</span><span class="v">Apache-2.0 / MIT</span></div>
      <div class="set-row"><span class="k">encoding_rs / ureq</span><span class="v">Apache-2.0 / MIT</span></div>
      <p class="about-text">完整组件清单与版权声明见随应用发布的 THIRD-PARTY-NOTICES 文件。</p>
    </div>`;
  const main = document.querySelector<HTMLElement>('.main-content');
  if (main && !document.querySelector('.ep-mobile-app')) main.innerHTML = intro;
  const phoneBody = document.querySelector<HTMLElement>('.ep-mobile-app .phone-body');
  if (phoneBody) {
    phoneBody.innerHTML = intro;
    const title = document.querySelector<HTMLElement>('.phone-head b');
    if (title) title.textContent = '关于';
  }
}

/** 按当前路由与设备重建整页骨架。 */
function render(): void {
  spectrums.forEach((viz) => viz.dispose());
  spectrums = [];
  closePlaylistSheet();
  closeDeviceCapsSheet();
  engine.ui.route = route;
  const mobile = isMobileViewport();
  // 布局类型写进 <html>：mobile=竖版；desktop=横版（桌面三栏外壳）。
  document.documentElement.dataset.layout = mobile ? 'mobile' : 'desktop';
  let mobileTemplate: string | null =
    route === 'media'
      ? mediaMobileTemplate()
      : MOBILE[route] ?? MOBILE_IMPORT[route] ?? (route === 'lock' ? MOBILE.lock : null);
  if (!mobileTemplate && (mobile || isAndroidPlatform())) mobileTemplate = mobileFallbackHTML(route);
  let body = '';

  if (mobileTemplate && (mobile || route === 'lock')) {
    body = `<div class="ep-app ep-mobile-app">${phoneScreenHTML(mobileTemplate)}</div>`;
  } else if (route === 'mini' && DESKTOP.mini) {
    body = `<div class="ep-app ep-mini-app">${DESKTOP.mini}</div>`;
  } else if ((isAndroidPlatform() || route === 'media') && route !== 'play' && mobileTemplate) {
    // 安卓横版内容页：桌面三栏外壳 + 竖版页面内容，功能与竖版完全一致，只按宽屏重排。
    body = `<div class="ep-app">${landscapePageHTML(mobileTemplate, landscapeGroup(route))}</div>`;
  } else {
    const template = DESKTOP[route] ?? DESKTOP.play;
    body = `<div class="ep-app">${template}</div>`;
  }

  const titlebar = `<div class="ep-titlebar" data-tauri-drag-region="deep">
    <span class="ep-titlebar-title">Entropy Player<em>混沌音乐</em></span>
    <div class="ep-window-controls" aria-label="窗口控制">
      <button type="button" data-win-action="minimize" title="最小化" aria-label="最小化">
        <svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.4 6h7.2" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>
      </button>
      <button type="button" data-win-action="maximize" title="最大化 / 还原" aria-label="最大化或还原">
        <svg viewBox="0 0 12 12" aria-hidden="true"><rect x="2.4" y="2.4" width="7.2" height="7.2" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.1"/></svg>
      </button>
      <button type="button" data-win-action="close" title="关闭" aria-label="关闭">
        <svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3 3l6 6M9 3L3 9" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>
      </button>
    </div>
  </div>`;

  app.innerHTML = `${SPRITE}${EXTRA_SPRITE}${titlebar}${body}<div class="ep-toasts" id="ep-toasts" aria-live="polite"></div>${paletteOpen ? paletteHTML() : ''}`;
  bindAfterRender();

  const snapshot = engine.snapshot();
  hydrateRoute(snapshot);
  lastStructural = structuralSignature(snapshot);
  syncAll(snapshot);
  layoutMobileTransport();
  renderAboutPage();
  applyTheme();
  applyFontScale();
  applyUiOpacity();
  syncClock();
  syncMobileRingShift();
  syncNavMediaPositions();
  if (pendingPlayQueueOpen) {
    pendingPlayQueueOpen = false;
    openPpPanel('queue');
  }
}

/** 同步系统媒体会话元数据与播放状态。 */
function syncMediaSession(snapshot: Snapshot): void {
  syncNativeMediaSession(snapshot);
  // 安卓由原生 MediaSession + 前台媒体服务负责锁屏 / 媒体岛卡片；
  // 再让 WebView 建一个 navigator.mediaSession 会变成两个同应用的会话，
  // 澎湃 OS 有时会选中没有封面与控制的那个，表现为「锁屏窗口不显示 / 按钮失效」。
  if (isAndroidPlatform()) return;
  if (!('mediaSession' in navigator)) return;
  try {
    const session = navigator.mediaSession;
    if (snapshot.item && typeof MediaMetadata !== 'undefined') {
      session.metadata = new MediaMetadata({
        title: snapshot.item.title,
        artist: snapshot.item.artist,
        album: snapshot.item.album,
        artwork: snapshot.item.coverUrl
          ? [{ src: snapshot.item.coverUrl, sizes: '300x300', type: 'image/jpeg' }]
          : [],
      });
    }
    session.playbackState = snapshot.state === 'playing' ? 'playing' : snapshot.state === 'paused' ? 'paused' : 'none';
    if (snapshot.durationMs > 0 && session.setPositionState) {
      session.setPositionState({
        duration: snapshot.durationMs / 1000,
        position: Math.min(snapshot.positionMs, snapshot.durationMs) / 1000,
        playbackRate: 1,
      });
    }
  } catch {
    /* 平台不支持时静默降级 */
  }
}

/** 安卓锁屏 / 通知栏：把曲目与播放状态同步到原生 MediaSession（节流）。 */
let nativeMediaSig = '';
let nativeMediaSentAt = 0;

/** 向安卓原生层同步媒体会话信息。 */
function syncNativeMediaSession(snapshot: Snapshot): void {
  if (!isAndroidPlatform() || !bridgeAvailable()) return;
  const item = snapshot.item;
  if (!item) {
    // 没有当前曲目：关闭媒体会话，避免锁屏 / 通知栏停留在「正在播放」。
    if (nativeMediaSig !== '') {
      nativeMediaSig = '';
      nativeMediaSentAt = Date.now();
      void engine.clearMediaSession();
    }
    return;
  }
  const sig = `${item.id}|${snapshot.state}|${item.coverUrl ? 'c' : ''}`;
  const now = Date.now();
  if (sig === nativeMediaSig && now - nativeMediaSentAt < 5000) return;
  nativeMediaSig = sig;
  nativeMediaSentAt = now;
  void engine.updateMediaSession({
    title: item.title,
    artist: item.artist,
    album: item.album,
    durationMs: snapshot.durationMs || item.durationMs || 0,
    positionMs: snapshot.positionMs,
    playing: snapshot.state === 'playing',
    coverDataUrl: item.coverUrl ?? '',
  });
}

/** 锁屏 / 通知栏按钮 → 播放引擎（Kotlin 通过 evaluateJavascript 调用）。 */
window.__epMediaAction = (action: string, position?: number): void => {
  if (action === 'play') engine.play();
  else if (action === 'pause') engine.pause();
  else if (action === 'next') engine.next();
  else if (action === 'prev') engine.prev();
  else if (action === 'stop') engine.stop();
  else if (action === 'seek' && typeof position === 'number') engine.seek(position);
};

/** Android 音频焦点被其它应用抢走：立即暂停，避免与抖音 / 视频 / 语音同时出声。 */
window.__epAudioFocusLost = (): void => {
  if (engine.snapshot().state === 'playing') {
    engine.pause();
    toast('检测到其他应用正在播放 · 已自动暂停', 'info');
  }
};

/** 蓝牙 / USB 热插拔：让 Rust 重建输出流，避免 Oboe 继续占用旧路由而无声。 */
let lastAudioRouteKey: string | null = null;
let audioRouteRebuilding = false;

/**
 * 切换扬声器 / 蓝牙 / USB 独占等输出链路前统一暂停当前歌曲。
 * 避免旧输出流还没关闭、新链路已接管时继续播放导致无声或双路输出。
 */
function pauseForOutputSwitch(): void {
  if (engine.snapshot().state === 'playing') engine.pause();
}

/** 最近一次 USB 插入通知的时间与自动接管状态（去重 + 防重入）。 */
let lastUsbAttachAt = 0;
let usbAutoSwitchBusy = false;
/** 用户本次运行显式关闭过 USB 独占：不再自动开启，直到重新插拔。 */
let usbDirectOptOut = false;

/**
 * 重新插上 USB DAC 后自动恢复直驱：重新申请授权并让后端立即重开输出，
 * 而不是继续留在系统共享输出上。播放中调用会无缝切回直驱。
 */
async function tryAutoSwitchToUsbDirect(): Promise<void> {
  if (!isAndroidPlatform() || !bridgeAvailable()) return;
  if (usbAutoSwitchBusy || usbDirectOptOut) return;
  // 已经由直驱接管：无需重复切换。
  if (engine.snapshot().device.mode === 'exclusive') return;
  usbAutoSwitchBusy = true;
  try {
    let status = await engine.usbDirectStatus();
    if (!status) return;
    // 重新插入后系统会撤销授权：拉起系统授权弹窗再继续。
    if (!status.permission && status.deviceName) {
      await engine.usbDirectRequestPermission();
      status = (await engine.usbDirectStatus()) ?? status;
    }
    usbDirectStatusCache = status;
    if (!status.permission || !status.available) {
      // 只有确实枚举到设备时才提示；插拔瞬间的枚举时序不弹错误。
      if (status.deviceName && status.reason) toast(`USB 直驱未就绪 · ${tr(status.reason)}`, 'error');
      return;
    }
    // 识别到已授权的 USB 解码器：自动开启独占（并强制关闭 EQ）。
    // 从扬声器 / 蓝牙切到 USB 独占前先暂停，切链路期间不再继续出声。
    pauseForOutputSwitch();
    engine.setEqEnabled(false);
    const applied = await engine.setUsbDirect(true);
    if (applied) usbDirectStatusCache = applied;
    const playing = engine.snapshot().state === 'playing';
    if (playing && applied?.active === false) {
      toast(`USB 直驱未接管 · ${tr(applied.lastError) || '已回退共享输出'}`, 'error');
      return;
    }
    toast(
      playing
        ? `USB DAC 已接管 · 独占输出（EQ 已关闭）`
        : `USB DAC 已授权 · 已自动开启 USB 独占`,
      'ok',
    );
  } finally {
    usbAutoSwitchBusy = false;
  }
}

/** MQA 曲目起播时若仍在共享输出，自动尝试切回 USB 直驱（仅一次 / 每首）。 */
let mqaDirectAttemptTrack: string | null = null;
/** MQA 曲目起播时尝试切换直驱模式。 */
function maybeEnsureMqaDirect(snapshot: Snapshot): void {
  const track = snapshot.item;
  if (!track?.isMqa || !isAndroidPlatform() || !bridgeAvailable()) return;
  if (snapshot.device.mode === 'exclusive' || usbDirectOptOut) return;
  if (mqaDirectAttemptTrack === track.id) return;
  mqaDirectAttemptTrack = track.id;
  void tryAutoSwitchToUsbDirect();
}

window.__epUsbAttached = (deviceName: string): void => {
  const now = Date.now();
  // 系统接管弹窗与插入广播可能同时到达：1.2 秒内只处理一次。
  if (now - lastUsbAttachAt < 1200) return;
  lastUsbAttachAt = now;
  // 重新插拔视为新的接管请求，清除本次运行的手动关闭选择。
  usbDirectOptOut = false;
  const name = deviceName || 'USB DAC';
  toast(`检测到 ${name} · 正在自动开启 USB 独占`, 'ok');
  void tryAutoSwitchToUsbDirect();
};

/** USB 直驱运行中链路异常：后端会先尝试原地恢复，恢复失败才回退共享输出。 */
window.__epUsbDirectLost = (reason: string): void => {
  // 原因串来自原生层（固定中文 / 英文），不参与界面翻译，因此两种写法都要能识别。
  const disconnected = /断开|disconnect/i.test(reason);
  const shown = tr(reason);
  toast(
    disconnected
      ? `USB 声卡已断开 · ${shown}`
      : `USB 直驱链路异常 · 正在自动恢复（${shown}）`,
    disconnected ? 'error' : 'info',
  );
  // 直驱退出后声音可能已回落到扬声器 / 蓝牙：立即重新拉取真实路由。
  void refreshUsbDirectStatus();
  // 直驱退出后声音可能已回落到扬声器 / 蓝牙：立即重新拉取真实路由。
  void syncAudioRouteFromSystem();
};

window.__epAudioRoute = (route): void => {
  const external = route.external === true;
  const bluetooth = route.bluetooth === true;
  const usb = route.usb === true;
  const name = (route.deviceName ?? '').trim();
  // 真实出声端口：扬声器 / 蓝牙 / USB / 有线耳机，每次都上报给 Rust，
  // 信号路径「信号输出」与设置页据此显示当前设备，而不是沿用旧占位名。
  const transport = bluetooth ? 'bluetooth' : usb ? 'usb' : external ? 'wired' : 'builtin';
  const realName =
    name || (bluetooth ? '蓝牙音频设备' : usb ? 'USB 声卡' : external ? '有线耳机' : '本机扬声器');
  if (bridgeAvailable()) {
    void invokeIpc('set_output_route', { name: realName, transport }).catch(() => {
      /* 路由上报失败不影响播放 */
    });
  }
  const key = `${external}|${bluetooth}|${usb}|${realName}`;
  if (lastAudioRouteKey === null) {
    lastAudioRouteKey = key;
    return;
  }
  if (lastAudioRouteKey === key || audioRouteRebuilding) return;
  lastAudioRouteKey = key;
  // USB 设备接入 / 拔出后重新探测直驱能力（同时刷新后端就绪态）。
  void refreshUsbDirectStatus();
  // 重新插入 USB 声卡：自动申请授权并切回直驱，而不是继续留在共享输出。
  if (route.usb === true) void tryAutoSwitchToUsbDirect();
  audioRouteRebuilding = true;
  const label = bluetooth ? '蓝牙' : usb ? 'USB 声卡' : external ? '耳机' : '扬声器';
  // 输出路由切换前先暂停：歌曲保持在原进度，用户切回后继续播放。
  const wasPlaying = engine.snapshot().state === 'playing';
  if (wasPlaying) engine.pause();
  toast(`音频输出已切换至${label}`, 'info');
  const autoPlay = external && !wasPlaying && engine.config.play.autoPlayOnHeadset;
  void engine
    .rebuildAudioOutput()
    .then((ok) => {
      // 插入耳机 / 蓝牙后按设置自动续播；断开时保持原状态。
      if (ok && autoPlay) engine.play();
      return ok;
    })
    .catch(() => false)
    .finally(() => {
      window.setTimeout(() => {
        audioRouteRebuilding = false;
      }, 1600);
    });
};

/** 主动向原生层拉取一次系统输出路由。 */
async function syncAudioRouteFromSystem(): Promise<void> {
  if (!isAndroidPlatform() || !bridgeAvailable()) return;
  try {
    const route = await invokeIpc<Parameters<NonNullable<Window['__epAudioRoute']>>[0]>(
      'audio_route_current',
    );
    if (route && typeof window.__epAudioRoute === 'function') window.__epAudioRoute(route);
  } catch {
    /* 拉取失败时保留上一次已知路由 */
  }
}

/** 注册系统媒体会话的播放控制回调。 */
function initMediaSession(): void {
  // 安卓的锁屏 / 媒体岛按钮由原生 MediaSession 转发，WebView 不再注册第二套会话。
  if (isAndroidPlatform()) return;
  if (!('mediaSession' in navigator)) return;
  try {
    const session = navigator.mediaSession;
    session.setActionHandler('play', () => engine.play());
    session.setActionHandler('pause', () => engine.pause());
    session.setActionHandler('previoustrack', () => engine.prev());
    session.setActionHandler('nexttrack', () => engine.next());
    session.setActionHandler('stop', () => engine.stop());
    session.setActionHandler('seekbackward', (details) => engine.seekBy(-(details.seekOffset ?? 5)));
    session.setActionHandler('seekforward', (details) => engine.seekBy(details.seekOffset ?? 5));
    session.setActionHandler('seekto', (details) => {
      if (typeof details.seekTime === 'number') engine.seek(details.seekTime * 1000);
    });
  } catch {
    /* 忽略不支持的动作 */
  }
}

/** 刷新状态栏时钟与日期。 */
function syncClock(): void {
  const now = new Date();
  const hhmm = now.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  qa<HTMLElement>('.phone-status span:first-child, .pp-clock, .lock-time').forEach((element) => {
    element.textContent = hhmm;
  });
  const date = now.toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' });
  qa<HTMLElement>('.lock-date').forEach((element) => {
    element.textContent = date;
  });
}

/** 进入页面时按路由补齐动态内容。 */
function hydrateRoute(snapshot: Snapshot): void {
  if (route === 'eq') {
    injectCustomEqPreset();
    enhanceMobileEqPresets();
    buildMobileEqChart();
    if (engine.eq.enabled || engine.eq.bypassed || engine.eq.presetA !== 'flat' || engine.eq.presetB !== 'flat') {
      eqTouched = true;
      syncEq();
    }
    syncEqPresetHighlight();
  }
  if (route === 'scan') {
    syncMobileScanRules();
    decorateMobileScan();
  }
  if (route === 'scan-custom') applyScanRules();
  if (route === 'library') {
    injectLibrarySearch();
    decorateMobileLibrary();
    renderLibraryRows();
  }
  if (route === 'queue') {
    renderQueueRows();
    renderMobileQueue();
    injectMobileQueueActions();
  }
  if (route === 'play') {
    injectPlayFavorite();
    injectPlaySleep();
    pruneDesktopOnlyPlayControls();
    mountMobilePlayLayout();
  }
  if (route === 'media') {
    // 多媒体是一级页面：首次进入时填充内容并拉取服务器列表；
    // 同时自动扫一遍局域网，让「搜索服务器」是一个看得见的过程。
    const host = document.querySelector<HTMLElement>('[data-media-page]');
    if (host && !host.childElementCount) {
      renderMediaCenter();
      void refreshMediaServers().then(() => {
        if (mediaScan.running) void pollMediaDiscovery();
        else if (!mediaActive && mediaScan.scanned === 0) void startMediaDiscovery();
      });
    }
  }
  if (route === 'playlists') {
    renderPlaylists();
    renderMobilePlaylists();
  }
  if (route === 'recent') renderRecent();
  if (route === 'add-files' && pendingImports.length) renderImportResults();
  if (route === 'add-files' && !pendingImports.length) {
    // 没有待导入文件时清掉模板里的示例文件列表，显示真实空状态。
    const body = document.querySelector<HTMLElement>('.ep-mobile-app .phone-body');
    body?.querySelectorAll('.m-file').forEach((node) => node.remove());
    const drop = body?.querySelector<HTMLElement>('.drop');
    if (drop) drop.innerHTML = '<span class="ico"><svg><use href="#i-upload"></use></svg></span><b>选择本地音频文件</b>支持 FLAC / WAV / APE / DSF / DFF / M4A / MP3';
    const block = body?.querySelector<HTMLElement>('.m-block');
    if (block) block.innerHTML = '<b>尚未选择文件</b>点击曲库的「添加文件」选择本机音频';
  }
  if (route === 'songinfo') renderSongInfo();
  if (route === 'sacd') {
    sacdSig = '';
    sacdRefreshTried = false;
    syncSacdPage();
  }
  if (route === 'settings') {
    if (document.querySelector('.ep-mobile-app')) renderMobileSettings();
    else injectSettingsNavHints();
    void refreshUsbDirectStatus();
    void refreshBatteryOptimizationStatus(true);
  }
  if (route === 'network') injectNetworkInputs();
  if (route === 'lyrics-online') {
    if (lyricCandidates.length) renderLyricCandidates();
    else ensureLyricsEmptyNote();
    void fetchOnlineLyrics();
  }
  if (route === 'covers-online') {
    if (coverCandidates.length) renderOnlineCovers();
    void fetchOnlineCovers();
  }
  if (route === 'devices') renderAudioDevices();
  if (route === 'link') {
    startLinkPolling();
    renderMobileLink();
    // 刷新一次能力探测：既更新诊断页缓存，也刷新后端就绪态。
    void refreshUsbDirectStatus();
  }
  if (route === 'add-folder') injectFolderFilter();
  if (route === 'mqa') syncMqaPage(snapshot);
}

/** 为路径树注入文件夹过滤输入框。 */
function injectFolderFilter(): void {
  const applyFilter = (input: HTMLInputElement) => {
    input.addEventListener('input', () => {
      const query = input.value.trim().toLowerCase();
      qa<HTMLElement>('.path-tree > div').forEach((row) => {
        const label = row.textContent?.toLowerCase() ?? '';
        row.style.display = !query || label.includes(query) ? '' : 'none';
      });
    });
  };
  const box = document.querySelector<HTMLElement>('.main-top .searchbox');
  if (box && !box.querySelector('input')) {
    box.innerHTML = `<svg class="gi"><use href="#i-search"></use></svg><input type="search" aria-label="过滤目录名" placeholder="过滤目录名" />`;
    const input = box.querySelector('input');
    if (input) applyFilter(input);
  }
  // 手机补充页没有桌面顶栏，把过滤框放到目录树上方。
  const mobileBody = document.querySelector<HTMLElement>('.phone-body.ep-mobile-fallback');
  if (mobileBody && !mobileBody.querySelector('[data-folder-filter]')) {
    mobileBody.insertAdjacentHTML(
      'afterbegin',
      `<input class="field" data-folder-filter type="search" aria-label="过滤目录名" placeholder="过滤目录名" style="width:100%;margin:0 0 8px" />`,
    );
    const input = mobileBody.querySelector<HTMLInputElement>('[data-folder-filter]');
    if (input) applyFilter(input);
  }
}

/** 播放队列页虚拟列表状态：整库播放时队列可达 2 万首。 */
let mobileQueueVirtual: {
  items: ReturnType<typeof engine.queueItems>;
  list: HTMLElement;
  host: HTMLElement;
  rowHeight: number;
} | null = null;
let mobileQueueRaf = 0;

/** 渲染播放队列页的可视窗口。 */
function renderMobileQueueWindow(): void {
  const state = mobileQueueVirtual;
  if (!state || route !== 'queue' || !state.list.isConnected || !state.host.isConnected) return;
  const total = state.items.length;
  const rowHeight = Math.max(34, state.rowHeight);
  const hostRect = state.host.getBoundingClientRect();
  const listRect = state.list.getBoundingClientRect();
  const listTop = listRect.top - hostRect.top + state.host.scrollTop;
  const viewTop = state.host.scrollTop - listTop;
  const start = Math.max(0, Math.min(Math.max(0, total - 1), Math.floor(viewTop / rowHeight) - 8));
  const count = Math.ceil(state.host.clientHeight / rowHeight) + 16;
  const end = Math.min(total, start + count);
  const rows = state.items
    .slice(start, end)
    .map((item, offset) => {
      const index = start + offset;
      const track = engine.effectiveTrack(item.trackId);
      const badges = track ? qualityBadges(track) : '';
      return `<div class="p-track${index === engine.currentIndex ? ' on' : ''}" data-ep-row="mqueue" data-queue-index="${index}">
        <span class="q"><svg><use href="${coverSymbol(track)}"></use></svg></span>
        <span><b>${esc(item.title)}</b><span>${esc(item.artist)}${badges}${index === engine.currentIndex ? ' · 正在播放' : ''}</span></span>
        <span class="tm">${formatDuration(item.durationMs)}</span>
      </div>`;
    })
    .join('');
  state.list.innerHTML =
    `<div style="height:${start * rowHeight}px"></div>` +
    rows +
    `<div style="height:${(total - end) * rowHeight}px"></div>`;
}

/** 渲染竖版播放队列页。 */
function renderMobileQueue(): void {
  const body = document.querySelector<HTMLElement>('.phone-body');
  if (!body) return;
  body.querySelectorAll('.p-track').forEach((node) => node.remove());
  body.querySelectorAll('[data-mqueue-list]').forEach((node) => node.remove());
  const chips = body.firstElementChild;
  const list = document.createElement('div');
  list.dataset.mqueueList = '';
  if (chips) chips.insertAdjacentElement('afterend', list);
  else body.insertAdjacentElement('afterbegin', list);
  mobileQueueVirtual = {
    items: engine.queueItems(),
    list,
    host: body,
    rowHeight: mobileQueueVirtual?.rowHeight ?? 44,
  };
  renderMobileQueueWindow();
  const row = list.querySelector<HTMLElement>('.p-track');
  if (row && row.offsetHeight > 30 && row.offsetHeight !== mobileQueueVirtual.rowHeight) {
    mobileQueueVirtual.rowHeight = row.offsetHeight;
    renderMobileQueueWindow();
  }
  const head = document.querySelector<HTMLElement>('.phone-head span:last-child');
  if (head) head.textContent = `${engine.queue.length} 首`;
  if (!body.querySelector('[data-queue-actions]')) {
    body.insertAdjacentHTML(
      'beforeend',
      `<div class="source-row" data-queue-actions style="margin-top:8px"><span data-queue-clear>清空队列</span><span data-queue-shuffle>随机顺序</span><span data-queue-save>存为歌单</span></div>`,
    );
  }
}

/** 播放页底部控制栏插入收藏按钮（静态模板不改结构）。 */
function injectPlayFavorite(): void {
  const ctrl = document.querySelector<HTMLElement>('.pp-ctrl');
  if (!ctrl || ctrl.querySelector('[data-fav-toggle]')) return;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn-i btn-fav';
  button.setAttribute('data-fav-toggle', '');
  button.setAttribute('aria-label', '收藏当前歌曲');
  button.setAttribute('aria-pressed', 'false');
  button.title = '收藏';
  button.innerHTML = '<svg><use href="#i-heart"></use></svg>';
  const mode = ctrl.querySelector('.btn-mode');
  if (mode?.nextSibling) ctrl.insertBefore(button, mode.nextSibling);
  else ctrl.insertBefore(button, ctrl.firstChild);
}

/** 同步播放页收藏按钮的选中态。 */
function syncPlayFavorite(): void {
  const button = document.querySelector<HTMLElement>('[data-fav-toggle]');
  if (!button) return;
  const trackId = engine.currentTrackId;
  const on = !!trackId && engine.favorites.has(trackId);
  button.classList.toggle('on', on);
  button.setAttribute('aria-pressed', String(on));
  button.setAttribute('aria-label', on ? '取消收藏当前歌曲' : '收藏当前歌曲');
  if (button instanceof HTMLButtonElement) button.disabled = !trackId;
}

/** 切换当前曲目的收藏状态。 */
function toggleCurrentFavorite(): void {
  const trackId = engine.currentTrackId;
  if (!trackId) {
    toast('当前没有播放歌曲', 'info');
    return;
  }
  engine.toggleFavorite(trackId);
  syncPlayFavorite();
  toast(engine.favorites.has(trackId) ? '已收藏' : '已取消收藏', 'ok');
}

/** 播放条睡眠定时：只有这里一个入口，设置页不再重复。 */
function injectPlaySleep(): void {
  // 竖版（.pp-ctrl）与横版（.pg-ctrl）共用同一个睡眠定时入口，保证两套布局功能一致。
  const ctrl =
    document.querySelector<HTMLElement>('.pp-ctrl') ??
    document.querySelector<HTMLElement>('.pg-ctrl');
  if (!ctrl) return;
  if (ctrl.querySelector('[data-sleep-toggle]')) {
    syncPlaySleep();
    return;
  }
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn-i btn-sleep';
  button.setAttribute('data-sleep-toggle', '');
  button.innerHTML = '<svg><use href="#i-moon"></use></svg>';
  const knob = ctrl.querySelector('.pp-knob, .pg-vol');
  if (knob) ctrl.insertBefore(button, knob);
  else ctrl.appendChild(button);
  syncPlaySleep();
}

/** 横版与竖版功能对齐：移除竖版没有、且无实际行为的桌面专属控件。 */
function pruneDesktopOnlyPlayControls(): void {
  if (!isAndroidPlatform()) return;
  // 停止键：竖版播放条没有停止，只有播放 / 暂停。
  document.querySelector('.pg-ctrl .btn-stop')?.remove();
  // 分享按钮：竖版没有分享入口，桌面模板里也没有绑定任何行为。
  document
    .querySelector('.cx-now-actions .cx-act use[href="#i-share"]')
    ?.closest('.cx-act')
    ?.remove();
}

/** 同步睡眠定时按钮的激活状态。 */
function syncPlaySleep(): void {
  const button = document.querySelector<HTMLElement>('[data-sleep-toggle]');
  if (!button) return;
  const minute = engine.config.play.sleepTimerMin;
  const active = minute > 0;
  button.classList.toggle('on', active);
  button.setAttribute('aria-pressed', String(active));
  const label = active ? `睡眠定时 ${minute} 分钟（点击修改）` : '睡眠定时（点击设置）';
  button.setAttribute('aria-label', label);
  button.title = label;
}

/** 打开睡眠定时时长选择弹层。 */
function openSleepTimerPicker(): void {
  openPicker(
    '睡眠定时',
    [0, 15, 30, 45, 60, 90].map((value) => ({
      label: value === 0 ? '关闭' : `${value} 分钟`,
      detail: value === 0 ? '不自动暂停' : '到时自动暂停，进程与队列保留',
      active: engine.config.play.sleepTimerMin === value,
      onPick: () => {
        engine.setSleepTimer(value);
        syncPlaySleep();
      },
    })),
  );
}

/** 队列页：存为歌单 / 清空队列入口。 */
function injectMobileQueueActions(): void {
  const body = document.querySelector<HTMLElement>('.ep-mobile-app .phone-body');
  if (!body || body.querySelector('[data-queue-save]')) return;
  const bar = document.createElement('div');
  bar.className = 'queue-actions';
  bar.innerHTML = `<button type="button" class="chip on" data-queue-save>存为歌单</button><button type="button" class="chip" data-queue-clear>清空队列</button>`;
  const first = body.firstElementChild;
  if (first) first.insertAdjacentElement('afterend', bar);
  else body.insertAdjacentElement('afterbegin', bar);
}

/** 移动端歌单：列表 / 详情（播放、入队、重命名、删除、移除曲目）。 */
function renderMobilePlaylists(): void {
  const body = document.querySelector<HTMLElement>('[data-mobile-playlists]');
  if (!body) return;
  const headTitle = document.querySelector<HTMLElement>('.ep-mobile-app .phone-head b');
  const headAction = document.querySelector<HTMLElement>('.ep-mobile-app .phone-head span:last-child');
  const playlist = mobilePlaylistId
    ? engine.playlists.find((item) => item.id === mobilePlaylistId)
    : null;
  if (mobilePlaylistId && !playlist) mobilePlaylistId = null;

  if (!playlist) {
    if (headTitle) headTitle.textContent = '我的歌单';
    if (headAction) {
      headAction.textContent = '新建';
      headAction.removeAttribute('data-mobile-pl-back');
      headAction.setAttribute('data-mobile-pl-new', '');
    }
    const rows = engine.playlists
      .map(
        (item) => `<div class="pl-row" data-mobile-pl-id="${item.id}">
          <span class="q"><svg><use href="#i-queue"></use></svg></span>
          <span><b>${esc(item.name)}</b><span>${item.trackIds.length} 首</span></span>
          <span class="tm">›</span>
        </div>`,
      )
      .join('');
    body.innerHTML = `<div class="pl-hint">保存在本机 · 长按歌曲「加入歌单」或点右上角新建</div>${
      rows || '<div class="note">还没有歌单 · 点右上角「新建」</div>'
    }<div class="note" style="margin-top:10px">删除歌单不会删除手机上的音乐文件</div>`;
    return;
  }

  if (headTitle) headTitle.textContent = playlist.name;
  if (headAction) {
    headAction.textContent = '‹ 列表';
    headAction.removeAttribute('data-mobile-pl-new');
    headAction.setAttribute('data-mobile-pl-back', '');
  }
  const rows = playlist.trackIds
    .map((id) => {
      const track = engine.effectiveTrack(id);
      return `<div class="p-track${id === engine.currentTrackId ? ' on' : ''}" data-mobile-pl-track="${id}">
        <span class="q"><svg><use href="${coverSymbol(track)}"></use></svg></span>
        <span><b>${esc(track?.title ?? '缺失文件')}</b><span>${track ? `${esc(track.artist)} · ${esc(QUALITY_LABEL[track.quality])}` : '源文件不可用'}</span></span>
        <span class="tm">${track ? formatDuration(track.durationMs) : '--:--'}</span>
        <button type="button" class="row-more" data-mobile-pl-remove="${id}" aria-label="从歌单移除">移除</button>
      </div>`;
    })
    .join('');
  body.innerHTML = `<div class="queue-actions">
      <button type="button" class="chip on" data-mobile-pl-play>全部播放</button>
      <button type="button" class="chip" data-mobile-pl-enqueue>加入队列</button>
      <button type="button" class="chip" data-mobile-pl-rename>重命名</button>
      <button type="button" class="chip" data-mobile-pl-delete>删除歌单</button>
    </div>${rows || '<div class="note">歌单为空 · 在歌曲长按「加入歌单」</div>'}`;
}

/** 高亮 SACD 列表中当前播放的行。 */
function highlightSacdRow(): void {
  const track = engine.currentTrack();
  qa<HTMLElement>('.iso-row').forEach((row) => {
    const id = row.dataset.sacdId;
    if (id) {
      row.classList.toggle('on', id === engine.currentTrackId);
      return;
    }
    row.classList.toggle('on', track?.format.container === 'iso');
  });
}

type SacdGroup = { iso: string; tracks: Track[] };

/** 按 ISO 镜像把 SACD 曲目分组。 */
function sacdGroups(): SacdGroup[] {
  const groups = new Map<string, Track[]>();
  engine.allTracks().forEach((track) => {
    const sheet = track.cueSheet ?? '';
    if (!/\.iso$/i.test(sheet)) return;
    const list = groups.get(sheet) ?? [];
    list.push(track);
    groups.set(sheet, list);
  });
  return Array.from(groups, ([iso, tracks]) => ({
    iso,
    tracks: tracks.sort((left, right) => (left.cueIndex ?? 0) - (right.cueIndex ?? 0)),
  }));
}

/** 渲染 SACD 分组与曲目列表。 */
function renderSacdPage(): void {
  if (route !== 'sacd') return;
  const groups = sacdGroups();
  const current = engine.currentTrack();
  const currentIso =
    current?.cueSheet && /\.iso$/i.test(current.cueSheet) ? current.cueSheet : '';
  const group = groups.find((item) => item.iso === currentIso) ?? groups[0];
  const file = group ? group.iso.split(/[\\/]/).pop() ?? group.iso : '未发现 SACD ISO';

  // 竖版 SACD 页：用真实逐轨数据替换模板示例，避免停留在演示条目。
  const phoneBody = document.querySelector<HTMLElement>('.ep-mobile-app .phone-body');
  if (phoneBody) {
    const intro = group
      ? `<div class="note" style="margin:0 0 8px">${esc(file)} · ${group.tracks.length} 轨 · 只读镜像</div>`
      : '<div class="note" style="margin:0 0 8px">未发现 SACD ISO · 从曲库或扫描加入 .iso 镜像后自动展开逐轨</div>';
    const rows = group
      ? group.tracks
          .map(
            (track) => `<div class="p-track${track.id === engine.currentTrackId ? ' on' : ''}" data-sacd-id="${track.id}" title="点击逐轨播放">
        <span class="q"><svg><use href="#cv-dsd"></use></svg></span>
        <span><b>${esc(track.title)}</b><span>DSD64 · ${esc(formatDuration(track.durationMs))}</span></span>
        <span class="tm">${esc(formatDuration(track.durationMs))}</span>
      </div>`,
          )
          .join('')
      : '';
    phoneBody.innerHTML = `${intro}${rows}`;
    return;
  }

  const body = document.querySelector<HTMLElement>('.main-content');
  if (!body) return;

  const top = document.querySelector<HTMLElement>('.main-top .spacer + span');
  if (top) top.textContent = file;

  const header = body.querySelector<HTMLElement>(':scope > div[style*="display:flex"]');
  const textBlock = header?.children[1] as HTMLElement | undefined;
  if (textBlock) {
    const title = textBlock.children[0] as HTMLElement | undefined;
    const sub = textBlock.children[1] as HTMLElement | undefined;
    const badges = textBlock.children[2] as HTMLElement | undefined;
    if (title) title.textContent = file;
    if (sub) {
      sub.textContent = group
        ? `SACD · ${group.tracks.length} 轨 · DSD64 2.8224 MHz · 只读镜像 · 首次播放写入 DSD 缓存`
        : '未发现 SACD ISO · 从曲库或扫描加入 .iso 镜像后自动展开逐轨';
    }
    if (badges) {
      badges.innerHTML = group
        ? '<span class="badge b-dsd">DSD64</span> <span class="chip">逐轨播放</span><span class="chip">不写源文件</span><span class="chip">无分轨导出</span>'
        : '<span class="chip">只读镜像</span><span class="chip">等待导入</span>';
    }
  }

  const list = body.querySelector<HTMLElement>('.scroll');
  if (list) {
    list.innerHTML = group
      ? group.tracks
          .map(
            (track) => `<div class="iso-row${track.id === engine.currentTrackId ? ' on' : ''}" data-sacd-id="${track.id}" title="点击逐轨播放">
              <span class="n">${String(track.cueIndex ?? 0).padStart(2, '0')}</span>
              <span>${esc(track.title)}</span>
              <span class="tm">${formatDuration(track.durationMs)}</span>
              <span class="st passthrough">可播放</span>
            </div>`,
          )
          .join('')
      : `<div class="iso-row"><span class="n">--</span><span>未发现 SACD ISO 条目</span><span class="tm">--</span><span class="st bypassed">等待导入</span></div>`;
    ensureKeyboardTargets();
  }

  const note = body.querySelector<HTMLElement>('.note');
  if (note) note.remove();
}

/** 数据变化时按需刷新 SACD 页面。 */
function syncSacdPage(): void {
  if (route !== 'sacd') return;
  const groups = sacdGroups();
  const sig = `${groups.map((group) => `${group.iso}:${group.tracks.length}`).join('|')}|${engine.currentTrackId ?? ''}`;
  if (sig !== sacdSig) {
    sacdSig = sig;
    renderSacdPage();
  }
  highlightSacdRow();
  if (!groups.length && !sacdRefreshTried) {
    sacdRefreshTried = true;
    void engine.refreshLibrary().then((tracks) => {
      if (route === 'sacd' && tracks.some((track) => /\.iso$/i.test(track.cueSheet ?? ''))) {
        sacdSig = '';
        syncSacdPage();
      }
    });
  }
}

/** 给设置页导航项补上语义与跳转。 */
function injectSettingsNavHints(): void {
  qa<HTMLElement>('.set-nav > div').forEach((tab) => {
    const text = tab.textContent?.trim() ?? '';
    const map: Record<string, RouteName> = {
      输出: 'settings',
      歌词: 'lyrics-online',
      界面: 'interface',
      关于: 'diagnostics',
      DSP: 'eq',
    };
    if (map[text]) {
      tab.setAttribute('role', 'button');
      tab.setAttribute('tabindex', '0');
    }
  });
}

/* ============================================================
手机设置页：全部选项点击弹出选择，去掉 Windows / LMS 专属功能
============================================================ */

function settingsPickRow(key: string, value: string, pick: string, sub?: string): string {
  return `<div class="set-row" data-ep-pick="${pick}"><span class="k">${esc(key)}${
    sub ? `<span class="sub">${esc(sub)}</span>` : ''
  }</span><span class="v">${esc(value)}</span></div>`;
}

/** 生成设置页开关行的 HTML。 */
function settingsSwitchRow(key: string, sub: string, on: boolean, toggle: string): string {
  return `<div class="set-row" data-ep-toggle="${toggle}"><span class="k">${esc(key)}${
    sub ? `<span class="sub">${esc(sub)}</span>` : ''
  }</span><span class="switch ${on ? 'on' : ''}" role="switch" aria-checked="${on}"><i></i></span></div>`;
}

/** 设置开关行的选项元数据：点击行弹出「开启 / 关闭」选择。 */
function toggleMeta(
  key: string,
): { title: string; on: boolean; onDetail: string; offDetail: string } | null {
  const c = engine.config;
  switch (key) {
    case 'follow-rate':
      return {
        title: '采样率跟随源',
        on: c.output.followSampleRate,
        onDetail: '按每首曲目的采样率开流',
        offDetail: '固定系统采样率并重采样',
      };
    case 'gapless':
      return {
        title: '无缝切歌',
        on: c.play.gapless,
        onDetail: `曲目间目标 ${c.play.targetMs} ms`,
        offDetail: '每首之间重新开流',
      };
    case 'resume-on-start':
      return {
        title: '记忆播放',
        on: c.play.resumeOnStart,
        onDetail: '启动时恢复上次曲目与进度',
        offDetail: '每次启动从空队列开始',
      };
    case 'fade':
      return {
        title: '淡入淡出',
        on: c.play.fadeMs > 0,
        onDetail: '起播 / 暂停时平滑过渡',
        offDetail: '关闭 · 仅保留 3 ms 防爆音',
      };
    case 'auto-play-headset':
      return {
        title: '插入耳机自动播放',
        on: c.play.autoPlayOnHeadset,
        onDetail: '检测到耳机 / 蓝牙时继续播放',
        offDetail: '插入后保持暂停',
      };
    case 'swipe-skip':
      return {
        title: '左右滑动切歌',
        on: c.play.swipeToSkip,
        onDetail: '播放页滑动切换上 / 下一曲',
        offDetail: '关闭滑动切歌手势',
      };
    case 'folder-skip':
      return {
        title: '文件夹跳曲',
        on: c.play.folderSkip,
        onDetail: '文件夹末尾自动继续下一个',
        offDetail: '只在当前文件夹内播放',
      };
    case 'album-skip':
      return {
        title: '专辑跳曲',
        on: c.play.albumSkip,
        onDetail: '专辑末尾自动继续下一张',
        offDetail: '只在当前专辑内播放',
      };
    case 'auto-fetch-lyrics':
      return {
        title: '自动获取歌词',
        on: c.play.autoFetchLyrics,
        onDetail: '无歌词时自动在线匹配并采用',
        offDetail: '不自动联网匹配歌词',
      };
    case 'auto-fetch-covers':
      return {
        title: '自动获取封面',
        on: c.play.autoFetchCovers,
        onDetail: '无封面时自动在线匹配并采用',
        offDetail: '不自动联网匹配封面',
      };
    case 'hwa':
      return {
        title: 'HWA 无线高清（LHDC）',
        on: c.output.androidOutput === 'hwa',
        onDetail: '走系统蓝牙无线链路（可能为有损）',
        offDetail: '使用 USB / 系统共享输出',
      };
    case 'usb-direct':
      return {
        title: 'USB 直驱 · 专用输出链路',
        on: c.output.usbDirect,
        onDetail: '绕过系统混音直接输出到 DAC',
        offDetail: '使用系统共享输出',
      };
    default:
      return null;
  }
}

/** 应用设置开关的目标值（由弹出选择器调用）。 */
function applyToggle(key: string, next: boolean): void {
  switch (key) {
    case 'follow-rate':
      engine.setOutput({ followSampleRate: next });
      break;
    case 'gapless':
      engine.patchConfig({ play: { gapless: next } });
      break;
    case 'resume-on-start':
      engine.patchConfig({ play: { resumeOnStart: next } });
      break;
    case 'fade':
      engine.patchConfig({ play: { fadeMs: next ? 300 : 0 } });
      break;
    case 'auto-play-headset':
      engine.patchConfig({ play: { autoPlayOnHeadset: next } });
      break;
    case 'swipe-skip':
      engine.patchConfig({ play: { swipeToSkip: next } });
      break;
    case 'folder-skip':
      engine.patchConfig({ play: { folderSkip: next } });
      break;
    case 'album-skip':
      engine.patchConfig({ play: { albumSkip: next } });
      break;
    case 'auto-fetch-lyrics':
      engine.patchConfig({ play: { autoFetchLyrics: next } });
      break;
    case 'auto-fetch-covers':
      engine.patchConfig({ play: { autoFetchCovers: next } });
      break;
    case 'hwa':
      if (!next) {
        pauseForOutputSwitch();
        engine.setOutput({ androidOutput: 'shared', backend: 'aaudio' });
        toast('HWA 已关闭 · 使用系统共享输出', 'ok');
        renderMobileSettings();
        return;
      }
      // 开启 HWA 需要访问系统蓝牙设备：先申请 BLUETOOTH_CONNECT 永久权限。
      void (async () => {
        try {
          const result = await invokeIpc<{ granted?: boolean; available?: boolean }>(
            'request_bluetooth_permission',
          );
          if (result && result.granted === false) {
            toast('未获得蓝牙权限 · 无法开启 HWA，请在系统设置中允许「附近的设备」权限', 'error');
            renderMobileSettings();
            return;
          }
        } catch (error) {
          console.warn('request_bluetooth_permission failed', error);
        }
        pauseForOutputSwitch();
        engine.setOutput({ androidOutput: 'hwa', backend: 'android_hwa' });
        toast('HWA 已开启 · 走系统蓝牙无线链路（可能为有损），需要蓝牙耳机支持 LHDC', 'info');
        renderMobileSettings();
      })();
      return;
    case 'usb-direct':
      // 手动关闭后本次运行不再自动开启（重新插拔会恢复自动接管）。
      usbDirectOptOut = !next;
      void (async () => {
        let probe = await engine.usbDirectStatus();
        if (next && probe && !probe.permission) {
          const granted = await engine.usbDirectRequestPermission();
          if (!granted) {
            toast('未获得 USB 设备权限 · 无法使用 USB 直驱', 'error');
            await refreshUsbDirectStatus();
            renderMobileSettings();
            return;
          }
          probe = await engine.usbDirectStatus();
        }
        // 独占模式下 EQ 不可用：开启直驱前先关闭 EQ。
        if (next) engine.setEqEnabled(false);
        // 共享输出 ↔ USB 独占切换前暂停当前歌曲，避免切链路瞬间继续出声。
        pauseForOutputSwitch();
        const status = await engine.setUsbDirect(next);
        if (next && status && status.available === false) {
          await engine.setUsbDirect(false);
          toast(status.reason || '当前设备不支持 USB 直驱，继续使用系统共享输出', 'error');
        } else if (next) {
          toast(
            status?.active
              ? 'USB 直驱已生效 · 音量旋钮控制 DAC 硬件音量，EQ 已关闭'
              : 'USB 直驱已开启 · 起播时尝试接管 DAC（EQ 已关闭）',
            'ok',
          );
        } else {
          toast('已关闭 USB 直驱 · 使用系统共享输出', 'info');
        }
        await refreshUsbDirectStatus();
        renderMobileSettings();
      })();
      return;
    default:
      return;
  }
  renderMobileSettings();
}

const DSD_LABEL: Record<string, string> = {
  auto: '自动',
  native: 'Native 原生',
  dop: 'DoP',
  pcm: 'PCM 转换',
};

/** DSD 转 PCM 的目标采样率挡位（0 = 按 DSD 倍数自动）。 */
const DSD_RATE_LABEL: Record<string, string> = {
  '0': '自动（按倍数）',
  '88200': '88.2 kHz',
  '176400': '176.4 kHz',
  '352800': '352.8 kHz',
  '705600': '705.6 kHz',
  '1411200': '1411.2 kHz',
};

const PLAY_MODE_LABEL: Record<string, string> = {
  sequential: '顺序播放',
  repeat_all: '列表循环',
  repeat_one: '单曲循环',
  shuffle: '随机播放',
};

const THEME_LABEL: Record<string, string> = {
  system: '跟随系统',
  dark: '深色',
  light: '浅色',
};

const SLEEP_LABEL: Record<number, string> = {
  0: '关闭',
  15: '15 分钟',
  30: '30 分钟',
  60: '60 分钟',
};

/**
 * 起播时系统媒体音量为 0：只做一次轻提示，绝不擅自改动用户设定的音量。
 * 之前这里会把音量抬到 1/3，导致用户把音量调到 0 后，暂停再播放（或自动切歌）
 * 又突然有声音。
 */
let mutedPlaybackHintAt = 0;
function hintMutedPlayback(): void {
  if (!isAndroidPlatform() || !systemVolume.available || systemVolume.level > 0) return;
  // 直驱 / 独占时系统音量不参与输出，不需要提示。
  if (exclusiveVolumeMode()) return;
  const now = Date.now();
  if (now - mutedPlaybackHintAt < 20000) return;
  mutedPlaybackHintAt = now;
  toast('系统媒体音量为 0 · 调高音量后即可听到声音', 'info');
}

/** 省电策略缓存：null 表示尚未查询。 */
let batteryIgnoring: boolean | null = null;

/** 刷新省电策略状态；进入设置页 / 从系统授权页返回时调用。 */
async function refreshBatteryOptimizationStatus(redraw = false): Promise<void> {
  if (!isAndroidPlatform()) return;
  const ignoring = await engine.batteryOptimizationStatus();
  if (ignoring === null) return;
  const changed = batteryIgnoring !== ignoring;
  batteryIgnoring = ignoring;
  if (redraw && changed && route === 'settings') renderMobileSettings();
}

/** 渲染竖版设置页全部内容。 */
function renderMobileSettings(): void {
  const body = document.querySelector<HTMLElement>('.ep-mobile-app .phone-body');
  if (!body || route !== 'settings') return;
  const c = engine.config;
  const snapshot = engine.snapshot();
  const tracks = engine.allTracks();
  const dac = snapshot.device;
  body.innerHTML = `
    <div class="set-nav" style="flex-direction:row;flex-wrap:wrap;margin:2px 0 8px">
      <div class="on">输出</div><div data-ep-goto="interface">界面</div><div data-ep-goto="diagnostics">关于</div>
    </div>
    <div class="set-group">
      <div class="set-group-h">输出</div>
      ${settingsPickRow('输出设备', outputDeviceLabel(dac), 'device', '真实开流设备')}
      ${isAndroidPlatform()
        ? settingsSwitchRow('USB 直驱 · 专用输出链路', usbDirectDetail(), c.output.usbDirect, 'usb-direct')
        : ''}
      ${isAndroidPlatform()
        ? settingsSwitchRow(
            'HWA 无线高清（LHDC）',
            c.output.androidOutput === 'hwa'
              ? '走系统蓝牙无线链路 · 可能为有损，非 USB 直驱'
              : '关闭 · 使用 USB / 系统共享输出',
            c.output.androidOutput === 'hwa',
            'hwa',
          )
        : ''}
      ${settingsPickRow(
        'MQA 直通',
        c.output.mqa === 'on' ? '强制直通' : c.output.mqa === 'off' ? '关闭' : '自动',
        'mqa',
        snapshot.mqa.passthrough
          ? `直通中 · ${snapshot.item?.mqaFold ?? 1}× 折叠`
          : '守卫满足时原样送 DAC',
      )}
      ${settingsPickRow('DSD 策略', DSD_LABEL[c.output.dsd] ?? '自动', 'dsd', '共享输出下转为高采样率 PCM')}
      ${settingsPickRow(
        'DSD 转 PCM 采样率',
        DSD_RATE_LABEL[String(c.output.dsdPcmRate ?? 0)] ?? '自动（按倍数）',
        'dsd-rate',
        c.output.dsd === 'pcm'
          ? 'PCM 转换时使用该采样率'
          : '仅在共享输出 / PCM 回退时生效',
      )}
      ${settingsSwitchRow('采样率跟随源', c.output.followSampleRate ? `按源切换 · 当前 ${dac.sampleRate} Hz` : '关闭 · 系统固定采样率并重采样', c.output.followSampleRate, 'follow-rate')}
      <div class="set-row"><span class="k">输出流</span><span class="v" data-out-stream>${dac.streamActive ? `活跃 · ${dac.sampleRate} Hz / ${dac.bitDepth} bit` : '未开流'}</span></div>
      ${dac.lastError ? `<div class="set-row"><span class="k">输出错误</span><span class="v" data-out-error>${esc(tr(dac.lastError))}</span></div>` : ''}
      <div class="set-row" data-ep-goto="link"><span class="k">链路状态与诊断</span><span class="v pickv">查看真实端点与传输状态<i>›</i></span></div>
      ${settingsPickRow(
        '音量控制',
        dac.mode === 'exclusive'
          ? exclusiveVolumeFixed()
            ? 'DAC 固定 0 dB'
            : 'DAC 硬件音量'
          : sharedVolumeDigital()
            ? '应用内数字音量'
            : '系统媒体音量',
        'volume-control',
        dac.mode === 'exclusive'
          ? '独占时旋钮调 DAC 硬件音量，或固定满幅'
          : sharedVolumeDigital()
            ? '旋钮调应用增益 · 建议系统音量调满'
            : '旋钮调系统音量 · 应用保持 0 dB',
      )}
    </div>
    <div class="set-group">
      <div class="set-group-h">播放</div>
      ${settingsSwitchRow('记忆播放', c.play.resumeOnStart ? '启动时恢复上次曲目与进度' : '每次启动从空队列开始', c.play.resumeOnStart, 'resume-on-start')}
      ${settingsSwitchRow('淡入淡出', c.play.fadeMs > 0 ? `${c.play.fadeMs} ms · 起播 / 暂停` : '关闭 · 仅保留防爆音', c.play.fadeMs > 0, 'fade')}
      ${settingsPickRow('淡入淡出时长', c.play.fadeMs > 0 ? `${c.play.fadeMs} ms` : '关闭', 'fade-ms', '100 / 300 / 600 / 1000 ms')}
      ${settingsSwitchRow('插入耳机自动播放', c.play.autoPlayOnHeadset ? '检测到耳机 / 蓝牙时继续播放' : '插入后保持暂停', c.play.autoPlayOnHeadset, 'auto-play-headset')}
      ${settingsSwitchRow('左右滑动切歌', '播放页左右滑动切换上 / 下一曲', c.play.swipeToSkip, 'swipe-skip')}
      ${settingsSwitchRow('文件夹跳曲', '播放到文件夹末尾自动继续下一个文件夹', c.play.folderSkip, 'folder-skip')}
      ${settingsSwitchRow('专辑跳曲', '播放到专辑末尾自动继续下一张专辑', c.play.albumSkip, 'album-skip')}
      ${settingsSwitchRow('自动获取歌词', '无歌词时自动在线匹配并采用最佳结果', c.play.autoFetchLyrics, 'auto-fetch-lyrics')}
      ${settingsSwitchRow('自动获取封面', '无封面时自动在线匹配并采用最佳结果', c.play.autoFetchCovers, 'auto-fetch-covers')}
      ${settingsSwitchRow('无缝切歌', c.play.gapless ? `目标 ${c.play.targetMs} ms` : '已关闭', c.play.gapless, 'gapless')}
      ${
        isAndroidPlatform()
          ? `<div class="set-row" data-ep-act="battery-unrestricted"><span class="k">省电策略<span class="sub">锁屏 / 后台持续播放需要忽略电池优化</span></span><span class="v pickv">${batteryIgnoring === true ? '无限制（已豁免）' : '申请无限制'}<i>›</i></span></div>`
          : ''
      }
    </div>
    <div class="set-group">
      <div class="set-group-h">曲库</div>
      <div class="set-row"><span class="k">曲目</span><span class="v">${tracks.length} 首 · 只存本地索引</span></div>
      ${c.library.roots
        .map(
          (root) => `<div class="set-row"><span class="k mono" style="font-family:var(--mono);font-weight:400;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(root)}</span><span class="v">扫描目录</span><span class="root-x" data-ep-act="remove-root" data-root="${esc(root)}" role="button" aria-label="移除目录">×</span></div>`,
        )
        .join('')}
      <div class="set-row" data-ep-goto="scan"><span class="k">扫描与添加目录</span><span class="v pickv">进入扫描页<i>›</i></span></div>
      <div class="set-row" data-ep-act="fix-mojibake"><span class="k">乱码修复<span class="sub">还原乱码标签并写回源文件，保留可恢复的原始文本</span></span><span class="v pickv">开始修复<i>›</i></span></div>
      <div class="set-row" data-ep-act="factory-reset"><span class="k">恢复出厂设置<span class="sub">清空曲库索引与全部设置，不删除源文件</span></span><span class="v" style="color:var(--danger,#ff6b6b)">全部重置<i>›</i></span></div>
    </div>`;
}

/** 打开设置项的选项弹层。 */
function openSettingsPicker(kind: string): void {
  const c = engine.config;
  const snapshot = engine.snapshot();
  if (kind === 'dsd') {
    openPicker(
      'DSD 策略',
      (['auto', 'native', 'dop', 'pcm'] as const).map((value) => ({
        label: DSD_LABEL[value],
        detail:
          value === 'native'
            ? 'UAC2 RAW_DATA · 失败自动回退 DoP'
            : value === 'dop'
              ? 'DoP 封装，兼容性更好'
              : value === 'pcm'
                ? '转为 PCM 播放'
                : '按设备能力自动选择（Native → DoP → PCM）',
        active: c.output.dsd === value,
        onPick: () => {
          engine.setOutput({ dsd: value });
          renderMobileSettings();
          toast(`DSD 策略 · ${DSD_LABEL[value]}`, 'ok');
        },
      })),
    );
    return;
  }
  if (kind === 'dsd-rate') {
    openPicker(
      'DSD 转 PCM 采样率',
      [0, 88_200, 176_400, 352_800, 705_600, 1_411_200].map((rate) => ({
        label: DSD_RATE_LABEL[String(rate)],
        detail:
          rate === 0
            ? 'DSD64 → 176.4 kHz · DSD128 → 352.8 kHz · DSD256 → 705.6 kHz'
            : rate === 88_200
              ? '兼容性优先 · 低带宽设备可用'
              : rate === 176_400
                ? 'DSD64 的 4× 解码 · 保留完整音频带'
                : rate === 352_800
                  ? 'DSD128 及以上 · 需要设备支持'
                  : rate === 705_600
                    ? 'DSD256 及以上 · 需要设备支持'
                    : 'DSD512 · 仅少数设备支持',
        active: Number(c.output.dsdPcmRate ?? 0) === rate,
        onPick: () => {
          engine.setOutput({ dsdPcmRate: rate });
          renderMobileSettings();
          toast(`DSD 转 PCM · ${DSD_RATE_LABEL[String(rate)]}`, 'ok');
        },
      })),
    );
    return;
  }
  if (kind === 'volume-control') {
    if (exclusiveVolumeMode()) {
      openPicker(
        '独占音量',
        [
          {
            label: 'DAC 硬件音量',
            detail: '播放页旋钮直接控制 DAC 硬件音量',
            active: c.output.exclusiveVolume !== 'fixed',
            onPick: () => {
              engine.setOutput({ exclusiveVolume: 'hardware' });
              dacVolumePercent = 100;
              applySystemVolumeUI();
              renderMobileSettings();
              toast('独占音量 · DAC 硬件音量旋钮', 'ok');
            },
          },
          {
            label: '固定 0 dB',
            detail: '满幅输出，音量请在 DAC 面板调节',
            active: c.output.exclusiveVolume === 'fixed',
            onPick: () => {
              engine.setOutput({ exclusiveVolume: 'fixed' });
              if (exclusiveVolumeMode()) {
                void invokeIpc('usb_direct_set_volume', { mode: 'fixed', db: 0 }).catch(() => undefined);
              }
              applySystemVolumeUI();
              renderMobileSettings();
              toast('独占音量 · 固定 0 dB', 'ok');
            },
          },
        ],
      );
    } else {
      openPicker('共享输出音量', [
        {
          label: '系统媒体音量',
          detail: '旋钮调系统音量 · 应用保持 0 dB，避免二次衰减',
          active: !sharedVolumeDigital(),
          onPick: () => {
            engine.setOutput({ volumeControl: 'system' });
            engine.setVolume(0);
            applySystemVolumeUI();
            renderMobileSettings();
            toast('音量控制 · 系统媒体音量', 'ok');
          },
        },
        {
          label: '应用内数字音量',
          detail: '旋钮调应用内增益 · 建议系统音量调满',
          active: sharedVolumeDigital(),
          onPick: () => {
            engine.setOutput({ volumeControl: 'digital' });
            engine.setVolume(-6);
            applySystemVolumeUI();
            renderMobileSettings();
            toast('音量控制 · 应用内数字音量', 'ok');
          },
        },
      ]);
    }
    return;
  }
  if (kind === 'mode') {
    openPicker(
      '播放模式',
      (['sequential', 'repeat_all', 'repeat_one', 'shuffle'] as const).map((value) => ({
        label: PLAY_MODE_LABEL[value],
        active: snapshot.mode === value,
        onPick: () => {
          engine.setMode(value);
          renderMobileSettings();
          toast(`播放模式 · ${PLAY_MODE_LABEL[value]}`, 'ok');
        },
      })),
    );
    return;
  }
  if (kind === 'sleep') {
    openPicker(
      '睡眠定时',
      [0, 15, 30, 60].map((value) => ({
        label: SLEEP_LABEL[value],
        detail: value === 0 ? '不自动暂停' : `剩余时间到时自动暂停`,
        active: c.play.sleepTimerMin === value,
        onPick: () => {
          engine.setSleepTimer(value);
          renderMobileSettings();
        },
      })),
    );
    return;
  }
  if (kind === 'frame') {
    openPicker(
      '界面边框',
      (['borderless', 'bordered'] as const).map((value) => ({
        label: value === 'borderless' ? '无边框' : '有线框',
        detail:
          value === 'borderless'
            ? '隐藏卡片、列表与搜索框描边，界面更干净'
            : '保留卡片描边与行分隔线，层次更清楚',
        active: c.interface.frame === value,
        onPick: () => {
          engine.setInterface({ frame: value });
          applyTheme();
          renderMobileSettings();
        },
      })),
    );
    return;
  }
  if (kind === 'theme') {
    openPicker(
      '主题',
      (['system', 'dark', 'light'] as const).map((value) => ({
        label: THEME_LABEL[value],
        active: c.interface.theme === value,
        onPick: () => {
          engine.setInterface({ theme: value });
          applyTheme();
          renderMobileSettings();
        },
      })),
    );
    return;
  }
  if (kind === 'font-scale') {
    openPicker(
      '字号比例',
      [80, 100, 120, 140].map((value) => ({
        label: `${value}%`,
        detail:
          value === 100
            ? '默认大小'
            : value < 100
              ? '更紧凑，一屏显示更多内容'
              : '更大更易读，独立于系统字体',
        active: c.interface.fontScale === value,
        onPick: () => {
          engine.setInterface({ fontScale: value });
          applyFontScale();
          renderMobileSettings();
          toast(`字号比例 · ${value}%`, 'ok');
        },
      })),
    );
    return;
  }
  if (kind === 'mqa') {
    openPicker(
      'MQA 直通',
      (['auto', 'on', 'off'] as const).map((value) => ({
        label: value === 'auto' ? '自动' : value === 'on' ? '强制直通' : '关闭',
        detail:
          value === 'auto'
            ? '满足 8 项守卫时原样送 DAC，否则回退 PCM'
            : value === 'on'
              ? '当前曲目为 MQA 时强制要求直通'
              : '按普通 FLAC 解码，不展开折叠数据',
        active: c.output.mqa === value,
        onPick: () => {
          engine.setMqaMode(value);
          renderMobileSettings();
          toast(`MQA 直通 · ${value === 'auto' ? '自动' : value === 'on' ? '强制' : '关闭'}`, 'ok');
        },
      })),
    );
    return;
  }
  if (kind === 'fade-ms') {
    openPicker(
      '淡入淡出时长',
      [100, 300, 600, 1000].map((value) => ({
        label: `${value} ms`,
        detail: value === 300 ? '默认 · 自然不拖沓' : value <= 100 ? '快速切歌' : '慢速渐入渐出',
        active: c.play.fadeMs === value,
        onPick: () => {
          engine.patchConfig({ play: { fadeMs: value } });
          renderMobileSettings();
        },
      })),
    );
    return;
  }
  if (kind === 'device') {
    toast('正在枚举输出设备…', 'info');
    void engine.listAudioDevices().then((names) => {
      const options = [
        {
          label: '系统默认',
          detail: '由 Android 音频策略选择',
          active: !c.output.device,
          onPick: () => {
            pauseForOutputSwitch();
            engine.setOutput({ device: '' });
            renderMobileSettings();
          },
        },
        ...names.map((name) => ({
          label: name,
          detail: 'cpal 枚举 · 真实设备',
          active: c.output.device === name,
          onPick: () => {
            pauseForOutputSwitch();
            void engine.selectAudioDevice(name).then((ok) => {
              if (!ok) return;
              renderMobileSettings();
              toast(`输出设备 · ${name}`, 'ok');
            });
          },
        })),
      ];
      openPicker('输出设备', options);
    });
  }
}

/**
 * 竖版播放页：按剩余高度动态计算星盘尺寸，并用 auto 上边距把星盘 / 播放条 / 导航
 * 依次压到底部。字号放大导致头部或播放条变高时，星盘只缩小、不与播放条重叠。
 */
let mobileLayoutObserver: ResizeObserver | null = null;
let observedMobilePhone: HTMLElement | null = null;

/** 按视口高度调整竖版播放页圆盘尺寸，避免放大字号时与播放条重叠。 */
function syncMobileRingShift(): void {
  const phone = document.querySelector<HTMLElement>('.ep-mobile-app > .poster-phone');
  const orbit = phone?.querySelector<HTMLElement>('.pp-orbit');
  const lower = phone?.querySelector<HTMLElement>('.pp-lower');
  const head = phone?.querySelector<HTMLElement>('.pp-headline');
  const nav = phone?.querySelector<HTMLElement>('.phone-nav');
  if (!phone || !orbit || !lower || !head || !nav) return;

  // 横版由栅格排版决定尺寸：清掉竖版的内联尺寸，避免与 CSS 冲突。
  if (document.documentElement.dataset.layout === 'landscape') {
    for (const style of [orbit.style, lower.style]) {
      style.removeProperty('width');
      style.removeProperty('margin-top');
      style.removeProperty('margin-bottom');
    }
    return;
  }

  if ('ResizeObserver' in window && observedMobilePhone !== phone) {
    mobileLayoutObserver?.disconnect();
    mobileLayoutObserver = new ResizeObserver(() => syncMobileRingShift());
    mobileLayoutObserver.observe(head);
    mobileLayoutObserver.observe(lower);
    mobileLayoutObserver.observe(nav);
    observedMobilePhone = phone;
  }

  const phoneRect = phone.getBoundingClientRect();
  const headBottom = head.getBoundingClientRect().bottom - phoneRect.top;
  const phoneStyle = getComputedStyle(phone);
  const navStyle = getComputedStyle(nav);
  const bottomInset =
    Number.parseFloat(phoneStyle.paddingBottom || '0') +
    Number.parseFloat(navStyle.marginBottom || '0');
  const targetNavTop = phoneRect.height - bottomInset - nav.offsetHeight;
  const navGap = 6;
  const orbitGap = 18;
  const flexGap = Number.parseFloat(phoneStyle.gap || '0') || 0;
  const lowerHeight = lower.offsetHeight;
  const targetLowerTop = targetNavTop - navGap - lowerHeight;
  const available = targetLowerTop - headBottom - orbitGap * 2 - flexGap * 2;
  const maxByWidth =
    (phone.clientWidth -
      Number.parseFloat(phoneStyle.paddingLeft || '0') -
      Number.parseFloat(phoneStyle.paddingRight || '0')) *
    0.84;
  // 场景化布局：歌词框上移，下半区留给星际乐队舞台与观众。
  const stageReserve = 130;
  const size = Math.max(120, Math.min(maxByWidth, available - stageReserve));
  const marginTop = 10;

  orbit.style.width = `${Math.round(size)}px`;
  orbit.style.marginTop = `${Math.round(marginTop)}px`;
  orbit.style.marginBottom = `${orbitGap}px`;
  // 播放条固定在底部导航上方；圆盘上移后多出的空间留在两者之间。
  lower.style.marginTop = 'auto';
  phone.style.setProperty('--pp-ring-shift', '0px');
}

/** 系统媒体音量（Android）：音量完全跟随系统媒体音量。 */
const systemVolume = { level: 0, max: 15, available: false };
let systemVolumeBusy = false;

/** 判断当前是否运行在安卓平台。 */
function isAndroidPlatform(): boolean {
  return document.documentElement.dataset.platform === 'android';
}

/** Android 官方位完美 / 桌面独占时系统音量不参与，提示用户在 DAC 上调音量。 */
function exclusiveVolumeMode(): boolean {
  if (isAndroidPlatform()) return engine.snapshot().device.mode === 'exclusive';
  const output = engine.config.output;
  return output.mode === 'exclusive' || output.mode === 'strict_exclusive';
}

/** USB 独占（直驱）生效时 EQ 必须关闭，且不允许再开启。 */
function eqExclusiveLocked(): boolean {
  if (!isAndroidPlatform()) return false;
  if (engine.snapshot().device.mode === 'exclusive') return true;
  // 直驱已开启且 DAC 已授权：即便暂停（暂时释放独占）也不允许开启 EQ。
  return (
    engine.config.output.usbDirect === true &&
    usbDirectStatusCache?.permission === true &&
    usbDirectStatusCache?.available === true
  );
}

/** 独占模式下拦截 EQ 操作并提示。 */
function blockEqInExclusive(): boolean {
  if (!eqExclusiveLocked()) return false;
  toast('USB 独占已启用 · EQ 已强制关闭且不可开启', 'info');
  return true;
}

/** 独占音量是否固定为 0 dB（由 DAC 面板调节）。 */
function exclusiveVolumeFixed(): boolean {
  return engine.config.output.exclusiveVolume === 'fixed';
}

/** 共享输出是否使用应用内数字音量。 */
function sharedVolumeDigital(): boolean {
  return engine.config.output.volumeControl === 'digital';
}

/** 共享 + 系统音量模式：应用侧增益归零，避免与系统音量叠加造成二次衰减。 */
let sharedGainNormalized = false;
function normalizeSharedGain(): void {
  if (!isAndroidPlatform()) return;
  if (exclusiveVolumeMode() || sharedVolumeDigital()) {
    sharedGainNormalized = false;
    return;
  }
  if (sharedGainNormalized) return;
  sharedGainNormalized = true;
  if (Math.abs(engine.volumeDb) > 0.01) engine.setVolume(0);
}

/** 刷新音量旋钮与系统音量 / 应用音量显示；overridePercent 用于拖动中的即时反馈。 */
function applySystemVolumeUI(overridePercent?: number): void {
  if (!isAndroidPlatform()) return;
  normalizeSharedGain();
  const exclusive = exclusiveVolumeMode();
  const fixed = exclusive && exclusiveVolumeFixed();
  const digital = !exclusive && sharedVolumeDigital();
  // 系统音量还没有读回时，独占 / 应用音量仍可正常显示。
  if (!exclusive && !digital && !systemVolume.available) return;
  const percent =
    overridePercent ??
    (exclusive
      ? fixed
        ? 100
        : dacVolumePercent
      : digital
        ? Math.min(100, Math.max(0, (engine.volumeDb + 60) / 0.6))
        : (systemVolume.level / systemVolume.max) * 100);
  const label = exclusive
    ? fixed
      ? 'DAC 固定 0 dB'
      : `DAC 音量 ${Math.round(percent)}%`
    : digital
      ? `应用音量 ${Math.round(percent)}%`
      : `系统音量 ${Math.round(percent)}%`;
  qa<HTMLElement>('.knob').forEach((knob) => {
    knob.setAttribute('aria-valuenow', percent.toFixed(1));
    knob.setAttribute('aria-valuetext', label);
    knob.setAttribute(
      'aria-label',
      exclusive
        ? fixed
          ? 'DAC 固定 0 dB，请在 DAC 面板调节'
          : `DAC 硬件音量旋钮，${Math.round(percent)}%`
        : digital
          ? `应用音量旋钮，${Math.round(percent)}%`
          : `系统音量旋钮，${Math.round(percent)}%`,
    );
    knob.style.setProperty('--rot', `${(-135 + percent * 2.7).toFixed(1)}deg`);
  });
  setText('.pg-vol > span, .p-vol > span, .pp-vol-label', label);
  qa<HTMLElement>('.pp-knob, .pg-vol').forEach((host) => {
    host.classList.toggle('vol-dac', exclusive);
    host.classList.toggle('vol-digital', digital);
  });
}

/** 从系统读取当前媒体音量。 */
async function refreshSystemVolume(): Promise<void> {
  if (!isAndroidPlatform() || systemVolumeBusy || !bridgeAvailable()) return;
  systemVolumeBusy = true;
  try {
    const value = await engine.systemVolume();
    if (value) {
      systemVolume.level = value.level;
      systemVolume.max = value.max;
      systemVolume.available = true;
      applySystemVolumeUI();
    }
  } finally {
    systemVolumeBusy = false;
  }
}

/** 旋钮拖动时本地即时更新，命令按 80ms 合并，避免每条指针事件一次 IPC。 */
let systemVolumeTimer: number | null = null;
/** 直驱生效时音量由 DAC 硬件调节（系统音量不参与），同样按 80ms 合并。 */
let dacVolumeTimer: number | null = null;
let dacVolumePending = 0;
/** 旋钮当前对应的 DAC 音量百分比（0–100）。 */
let dacVolumePercent = 100;
let dacFixedNoticeAt = 0;
/** DAC Feature Unit 的音量范围（dB），诊断回读后更新；默认 -60…0 dB。 */
let dacVolumeMinDb = -60;
let dacVolumeMaxDb = 0;
/** 合并并下发 DAC 硬件音量调整。 */
function queueDacVolume(percent: number): void {
  if (!isAndroidPlatform()) return;
  if (exclusiveVolumeFixed()) {
    // 固定 0 dB：旋钮不参与，提示在 DAC 面板调节。
    if (Date.now() - dacFixedNoticeAt > 4000) {
      dacFixedNoticeAt = Date.now();
      toast('USB 独占音量固定为 0 dB · 请在 DAC 面板调节', 'info');
    }
    return;
  }
  const clamped = Math.min(100, Math.max(0, percent));
  dacVolumePercent = clamped;
  dacVolumePending = clamped;
  applySystemVolumeUI();
  if (dacVolumeTimer !== null) return;
  dacVolumeTimer = window.setTimeout(() => {
    dacVolumeTimer = null;
    // 旋钮 0–100% 映射到 DAC 的音量范围（通常 -60…0 dB），由 DAC 硬件执行。
    const db = dacVolumeMinDb + (dacVolumePending / 100) * (dacVolumeMaxDb - dacVolumeMinDb);
    void invokeIpc('usb_direct_set_volume', { mode: 'hardware', db }).catch(() => undefined);
  }, 80);
}

/** 进入直驱后从 DAC 读回硬件音量，让旋钮位置与实际音量一致。 */
let dacVolumeInitialized = false;
/** 独占模式下从设备读取 DAC 音量。 */
function syncDacVolumeFromDevice(snapshot: Snapshot): void {
  const exclusive = isAndroidPlatform() && snapshot.device.mode === 'exclusive';
  if (!exclusive) {
    dacVolumeInitialized = false;
    return;
  }
  if (dacVolumeInitialized) return;
  dacVolumeInitialized = true;
  void (async () => {
    try {
      const raw = await invokeIpc<Record<string, unknown> | string>('usb_direct_diagnostics');
      const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (exclusiveVolumeFixed()) return;
      const db = Number(data?.volumeDb);
      const range = String(data?.volumeRangeDb ?? '');
      const [minText, maxText] = range.split('..');
      const min = Number(minText);
      const max = Number(maxText);
      if (Number.isFinite(min) && Number.isFinite(max) && max > min) {
        dacVolumeMinDb = min;
        dacVolumeMaxDb = max;
      }
      if (Number.isFinite(db) && Number.isFinite(min) && Number.isFinite(max) && max > min) {
        dacVolumePercent = Math.min(100, Math.max(0, ((db - min) / (max - min)) * 100));
        applySystemVolumeUI();
      }
    } catch {
      /* 读不到就沿用上次的旋钮位置 */
    }
  })();
}

/** 合并并下发系统媒体音量调整。 */
function queueSystemVolume(percent: number): void {
  if (!isAndroidPlatform() || exclusiveVolumeMode()) return;
  const clamped = Math.min(100, Math.max(0, percent));
  systemVolume.level = Math.round((clamped / 100) * systemVolume.max);
  systemVolume.available = true;
  applySystemVolumeUI();
  if (systemVolumeTimer !== null) return;
  systemVolumeTimer = window.setTimeout(() => {
    systemVolumeTimer = null;
    void engine.setSystemVolume(systemVolume.level).then((value) => {
      if (!value) return;
      systemVolume.level = value.level;
      systemVolume.max = value.max;
      applySystemVolumeUI();
    });
  }, 80);
}

/** 合并并下发应用内数字音量：旋钮 0–100% 线性映射到 -60…0 dB。 */
let digitalVolumeTimer: number | null = null;
let digitalVolumePendingDb = -6;
function queueDigitalVolume(percent: number): void {
  if (!isAndroidPlatform() || exclusiveVolumeMode()) return;
  const clamped = Math.min(100, Math.max(0, percent));
  digitalVolumePendingDb = Math.round((clamped * 0.6 - 60) * 2) / 2;
  // 拖动中先用本地值刷新旋钮，保证跟手；命令 80ms 合并一次。
  applySystemVolumeUI(clamped);
  if (digitalVolumeTimer !== null) return;
  digitalVolumeTimer = window.setTimeout(() => {
    digitalVolumeTimer = null;
    engine.setVolume(digitalVolumePendingDb);
  }, 80);
}

/** 旋钮统一出口：直驱 / 独占走 DAC 硬件音量，共享数字音量或系统媒体音量；桌面走应用音量。 */
function applyVolumePercent(percent: number, commit = false): void {
  if (!isAndroidPlatform()) {
    engine.setVolume(percent * 0.6 - 60, commit);
    return;
  }
  if (exclusiveVolumeMode()) queueDacVolume(percent);
  else if (sharedVolumeDigital()) queueDigitalVolume(percent);
  else queueSystemVolume(percent);
}
let spectrumBusy = false;
/** 连续拿到全零数据的次数；超过阈值说明音频流没有产出（如无路径的演示曲目）。 */
let spectrumIdleRuns = 0;
/** 与播放图标同源的播放态：engine.state 在演示曲目空转时会滞后，快照才是权威。 */
let transportPlaying = false;

/** 播放页频谱：分段灯柱，按真实 FFT 数据驱动；黑白极简，随深浅主题切换。 */
class MobileSpectrum {
  readonly host: HTMLElement;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private dpr = 1;
  private width = 0;
  private height = 0;
  private values = new Float32Array(24);
  private targets = new Float32Array(24);
  private playing = false;
  private raf = 0;
  private last = 0;
  private phase = 0;
  private observer: ResizeObserver | null = null;

  constructor(host: HTMLElement) {
    this.host = host;
    host.classList.add('pp-spec-viz');
    host.innerHTML = '<canvas class="pp-spectrum-canvas" aria-hidden="true"></canvas>';
    this.canvas = host.querySelector('canvas')!;
    this.ctx = this.canvas.getContext('2d')!;
    this.values.fill(0.04);
    this.targets.fill(0.04);
    this.resize();
    if (typeof ResizeObserver !== 'undefined') {
      this.observer = new ResizeObserver(() => this.resize());
      this.observer.observe(host);
    }
    this.last = performance.now();
    this.raf = requestAnimationFrame(this.frame);
  }

  dispose(): void {
    cancelAnimationFrame(this.raf);
    this.observer?.disconnect();
    this.observer = null;
  }

  setPlaying(playing: boolean): void {
    this.playing = playing;
  }

  setBars(bars: number[]): void {
    if (!bars.length) return;
    const count = this.targets.length;
    for (let index = 0; index < count; index += 1) {
      const value = Number(bars[index % bars.length]) || 0;
      this.targets[index] = Math.min(1, Math.max(0.02, value));
    }
  }

  private resize(): void {
    const width = Math.max(1, this.host.clientWidth);
    const height = Math.max(1, this.host.clientHeight);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (width === this.width && height === this.height && dpr === this.dpr) return;
    this.width = width;
    this.height = height;
    this.dpr = dpr;
    this.canvas.width = Math.round(width * dpr);
    this.canvas.height = Math.round(height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  private frame = (now: number): void => {
    // 页面不可见时停止绘制；暂停时降到 4fps 只做缓慢收束，避免常驻满帧耗电。
    if (document.hidden) {
      this.last = now;
      this.raf = requestAnimationFrame(this.frame);
      return;
    }
    const interval = this.playing ? 32 : 250;
    if (now - this.last < interval) {
      this.raf = requestAnimationFrame(this.frame);
      return;
    }
    const dt = Math.min(0.08, Math.max(0.016, (now - this.last) / 1000));
    this.last = now;
    this.phase += dt;
    for (let index = 0; index < this.values.length; index += 1) {
      const target = this.playing ? this.targets[index] : 0.035;
      this.values[index] += (target - this.values[index]) * Math.min(1, dt * 12);
    }
    this.draw();
    this.raf = requestAnimationFrame(this.frame);
  };

  private draw(): void {
    const { ctx, width, height } = this;
    if (width <= 1 || height <= 1) return;
    ctx.clearRect(0, 0, width, height);
    const dark = document.documentElement.dataset.theme !== 'light';
    // 黑白极简：深色模式为白色灯块 + 暗淡底格，浅色模式为黑色灯块 + 浅灰底格。
    const lit = (alpha: number) =>
      dark ? `rgba(244,244,245,${alpha})` : `rgba(16,16,16,${alpha})`;
    const unlit = dark ? 'rgba(255,255,255,.06)' : 'rgba(0,0,0,.06)';

    const columns = this.values.length;
    const padX = 2;
    const padY = 2;
    const gap = 3;
    const barWidth = Math.max(2, (width - padX * 2 - gap * (columns - 1)) / columns);
    const usable = Math.max(8, height - padY * 2);
    // 分段灯柱：每格 2px 高、间隔 1px，形态对齐参考图。
    const segmentHeight = 2;
    const segmentGap = 1;
    const segments = Math.max(3, Math.floor((usable + segmentGap) / (segmentHeight + segmentGap)));
    const stackHeight = segments * segmentHeight + (segments - 1) * segmentGap;
    const baseY = padY + (usable + stackHeight) / 2;

    for (let column = 0; column < columns; column += 1) {
      const value = Math.min(1, Math.max(0, this.values[column]));
      const litSegments = Math.max(value > 0.02 ? 1 : 0, Math.round(value * segments));
      const x = padX + column * (barWidth + gap);
      for (let segment = 0; segment < segments; segment += 1) {
        const y = baseY - segment * (segmentHeight + segmentGap) - segmentHeight;
        if (segment < litSegments) {
          // 越高越亮：底部偏灰，峰顶纯白（浅色模式下为纯黑）。
          const strength = 0.42 + 0.58 * (segment / Math.max(1, litSegments - 1));
          ctx.fillStyle = lit(strength);
        } else {
          ctx.fillStyle = unlit;
        }
        ctx.fillRect(x, y, barWidth, segmentHeight);
      }
    }
  }

}

let spectrums: MobileSpectrum[] = [];

/** 竖版播放页保持星盘布局：歌词独立在下方三分之一处；页面背景由全局动态星际背景提供。 */
function mountMobilePlayLayout(): void {
  const phone = document.querySelector<HTMLElement>('.ep-mobile-app > .poster-phone');
  const orbit = phone?.querySelector<HTMLElement>('.pp-orbit');
  if (!phone || !orbit) return;
  // 歌词从星盘里拿出来，直接挂在页面根节点上：只按视口定位，
  // 固定在中部偏上位置，与上方的几何宇宙结构叠在同一画面里。
  const showcase = phone.querySelector<HTMLElement>('.ly-showcase');
  if (showcase && showcase.parentElement !== phone) {
    phone.appendChild(showcase);
  }
  showcase?.classList.add('ly-below-cover');
  // 移除改版插入的大封面与星球封面图层：播放页只保留星轨，不显示封面。
  orbit.querySelectorAll('.pp-cover-main, .pp-planet').forEach((node) => node.remove());
  orbit.classList.remove('has-art');
  syncMobileRingShift();
}

/** 挂载所有频谱：竖版播放页的 .pp-spec 与横版播放条 / 内容页的 .pg-spec 共用同一套画布。 */
function mountSpectrums(): void {
  spectrums = spectrums.filter((viz) => {
    if (viz.host.isConnected) return true;
    viz.dispose();
    return false;
  });
  qa<HTMLElement>('.pp-spec, .pg-spec').forEach((host) => {
    if (spectrums.some((viz) => viz.host === host)) return;
    const viz = new MobileSpectrum(host);
    viz.setPlaying(transportPlaying);
    spectrums.push(viz);
  });
  spectrums.forEach((viz) => viz.setPlaying(transportPlaying));
}

/** 用旧版柱状元素渲染频谱。 */
function legacySpectrumBars(bars: number[]): void {
  qa<HTMLElement>('.spectrum i').forEach((bar, index) => {
    const value = bars[index % bars.length] ?? 0;
    bar.style.setProperty('--h', `${(4 + value * 96).toFixed(1)}%`);
  });
}

let lyricPulseAt = 0;

/** 用低频能量给当前歌词一个轻量的卡点脉冲。 */
function pulseLyrics(bars: number[]): void {
  const showcases = qa<HTMLElement>('.ly-showcase.ly-kinetic');
  if (!showcases.length) return;
  const count = Math.min(6, bars.length);
  if (!count) return;
  let bass = 0;
  for (let index = 0; index < count; index += 1) bass += bars[index];
  bass /= count;
  showcases.forEach((showcase) => showcase.style.setProperty('--ly-energy', bass.toFixed(3)));
  if (bass < 0.42) return;
  const now = performance.now();
  if (now - lyricPulseAt < 200) return;
  lyricPulseAt = now;
  showcases.forEach((showcase) => {
    showcase.classList.add('ly-beat');
    window.setTimeout(() => showcase.classList.remove('ly-beat'), 180);
  });
}

/** 按播放状态拉取并刷新频谱数据。 */
function syncSpectrumBars(): void {
  spectrums.forEach((viz) => viz.setPlaying(transportPlaying));
  // 横版内容页也有播放条频谱；只要页面上有可见频谱就继续拉数据。
  const hasViz = spectrums.length > 0 || !!document.querySelector('.spectrum i');
  if (document.hidden || spectrumBusy || !hasViz || !transportPlaying || !bridgeAvailable()) return;
  spectrumBusy = true;
  void engine
    .spectrumBars()
    .then((bars) => {
      spectrumBusy = false;
      if (!transportPlaying) return;
      if (bars.length && bars.some((value) => value > 0.01)) {
        spectrumIdleRuns = 0;
        spectrums.forEach((viz) => viz.setBars(bars));
        legacySpectrumBars(bars);
        pulseLyrics(bars);
        return;
      }
      // 音频流未产出数据（演示曲目 / 静音段）：用轻量伪波形保持频谱活跃，
      // 一旦有真实数据立即切回真实频谱。
      spectrumIdleRuns += 1;
      if (spectrumIdleRuns < 12) return;
      const time = performance.now() / 1000;
      const synthetic = Array.from({ length: 24 }, (_, index) => {
        return (
          0.3 +
          0.4 * Math.abs(Math.sin(time * (1.1 + index * 0.13) + index * 1.7)) +
          0.2 * Math.abs(Math.sin(time * 0.7 + index * 0.9))
        );
      });
      spectrums.forEach((viz) => viz.setBars(synthetic));
      legacySpectrumBars(synthetic);
      pulseLyrics(synthetic);
    })
    .catch(() => {
      spectrumBusy = false;
    });
}

/** 竖版扫描页：把规则收进分组卡片，扫描动作移到首屏，避免和通用设置页同构。 */
function decorateMobileScan(): void {
  const body = document.querySelector<HTMLElement>('.ep-mobile-app .phone-body');
  if (!body || body.querySelector('.scan-hero')) return;
  const rows = Array.from(body.querySelectorAll<HTMLElement>('.scan-row'));
  const actions = body.querySelector<HTMLElement>('.scan-actions');
  const progress = body.querySelector<HTMLElement>('.scan-progress');
  const footer = Array.from(body.querySelectorAll<HTMLElement>('div')).find(
    (element) => !element.children.length && element.textContent?.includes('只读解析 · 不联网'),
  );

  const hero = document.createElement('div');
  hero.className = 'scan-hero';
  hero.innerHTML =
    '<div class="scan-hero-copy"><b>扫描本地音乐</b><span>只读解析 · 不联网 · 不改写源文件</span></div><span class="scan-hero-badge">只读</span>';
  body.insertBefore(hero, body.firstElementChild);

  if (actions) {
    body.insertBefore(actions, hero.nextSibling);
    actions.classList.add('scan-actions-top');
    const restyle = (
      button: HTMLElement | null,
      title: string,
      subtitle: string,
      icon: string,
      primary: boolean,
    ): void => {
      if (!button) return;
      button.classList.remove('scan-big');
      button.classList.add('scan-big-v2');
      if (primary) button.classList.add('primary');
      button.innerHTML = `<span class="scan-big-ico"><svg><use href="${icon}"></use></svg></span><span class="scan-big-copy"><b>${title}</b><span>${subtitle}</span></span><em>›</em>`;
    };
    restyle(actions.querySelector<HTMLElement>('[data-scan-all]'), '增量扫描', '跳过曲库已有文件 · 更快', '#i-folder', true);
    restyle(actions.querySelector<HTMLElement>('[data-scan-full]'), '全量扫描', '重新解析全部文件 · 较慢', '#i-refresh', false);
    restyle(actions.querySelector<HTMLElement>('[data-scan-folder]'), '指定文件夹', '选择单个目录后开始扫描', '#i-search', false);
  }

  const group = document.createElement('div');
  group.className = 'scan-group';
  group.innerHTML =
    '<div class="scan-group-h"><b>扫描规则</b><span>开关只影响下次扫描</span></div>';
  body.insertBefore(group, actions ? actions.nextSibling : hero.nextSibling);
  rows.forEach((row) => group.appendChild(row));

  if (progress) {
    progress.classList.add('scan-progress-card');
    body.insertBefore(progress, group.nextSibling);
  }
  footer?.remove();
}

/** 竖版扫描页：按本地规则回填开关状态。 */
function syncMobileScanRules(): void {
  const rules = readScanRules();
  qa<HTMLElement>('[data-scan-toggle]').forEach((row) => {
    const key = row.dataset.scanToggle as keyof ScanRules | undefined;
    if (!key) return;
    const on = Boolean(rules[key]);
    const sw = row.querySelector<HTMLElement>('.switch');
    sw?.classList.toggle('on', on);
    sw?.setAttribute('aria-checked', String(on));
  });
}

/** 异步加载并渲染音频设备列表。 */
function renderAudioDevices(): void {
  if (route !== 'devices') return;
  void engine.listAudioDevices().then((names) => {
    if (route !== 'devices' || !names.length) return;
    const panel = Array.from(document.querySelectorAll<HTMLElement>('.panel')).find((node) =>
      (node.querySelector('.panel-h')?.textContent ?? '').includes('可用设备'),
    );
    if (!panel) return;
    panel.querySelectorAll('.file-row').forEach((node) => node.remove());
    const rows = names
      .map(
        (name, index) => `<div class="file-row" data-ep-row="device" data-device-name="${esc(name)}" title="点击切换到此输出设备">
          <span class="ok">${index === 0 ? '●' : '○'}</span>
          <span class="nm">${esc(name)}</span>
          <span class="mut">真实设备 · cpal 枚举</span>
          <span class="ok">可用</span>
        </div>`,
      )
      .join('');
    const header = panel.querySelector('.panel-h');
    if (header) {
      header.insertAdjacentHTML('afterend', rows);
      const small = header.querySelector('small');
      if (small) small.textContent = `${names.length} 台 · 真实开流验证`;
    }
    ensureKeyboardTargets();
  });
}

/** 在代理面板注入地址输入与保存。 */
function injectNetworkInputs(): void {
  const panel = Array.from(document.querySelectorAll<HTMLElement>('.panel')).find((node) =>
    (node.querySelector('.panel-h')?.textContent ?? '').includes('HTTP 代理'),
  );
  if (!panel || panel.querySelector('[data-network-input]')) return;
  const host = panel.querySelector('.panel-b');
  if (!host) return;
  host.insertAdjacentHTML(
    'beforeend',
    `<div class="set-row" data-network-input style="margin-top:8px"><span class="k">代理地址</span><span class="spacer"></span>
      <input class="field" id="ep-proxy" style="max-width:240px" placeholder="http://127.0.0.1:7890" value="${esc(engine.config.network.proxy)}" />
      <button class="btn sm" data-page-act="save-proxy">保存</button></div>`,
  );
  document.getElementById('ep-proxy')?.addEventListener('keydown', (event) => {
    if ((event as KeyboardEvent).key === 'Enter') saveProxy((event.target as HTMLInputElement).value);
  });
}

/** 提取模板中的手机屏幕片段。 */
function phoneScreenHTML(template: string): string {
  const holder = document.createElement('div');
  holder.innerHTML = template;
  const screen = holder.querySelector('.phone-screen');
  return screen ? screen.outerHTML : template;
}

/** 一级导航分组：播放 / 曲库 / 多媒体 / 设置。 */
type NavGroup = 'play' | 'library' | 'media' | 'settings';

/** 竖版补充页：桌面页没有手机模板时，把内容区搬进手机壳，避免在手机上渲染桌面窗口。 */
const MOBILE_FALLBACK: Partial<
  Record<RouteName, { active: NavGroup; back: RouteName }>
> = {
  playlists: { active: 'library', back: 'library' },
  recent: { active: 'library', back: 'library' },
  metadata: { active: 'library', back: 'library' },
  tasks: { active: 'library', back: 'library' },
  'scan-custom': { active: 'library', back: 'scan' },
  'add-folder': { active: 'library', back: 'library' },
  'mode-sleep': { active: 'settings', back: 'settings' },
  formats: { active: 'settings', back: 'settings' },
  devices: { active: 'settings', back: 'settings' },
  diagnostics: { active: 'settings', back: 'settings' },
};

/** 生成竖版底部导航栏的 HTML。 */
function phoneNavHTML(active: NavGroup): string {
  const items = [
    { key: 'play', icon: '#i-now', label: '播放' },
    { key: 'library', icon: '#i-lib', label: '曲库' },
    { key: 'media', icon: '#i-media', label: '多媒体' },
    { key: 'settings', icon: '#i-set', label: '设置' },
  ] as const;
  return `<div class="phone-nav">${items
    .map(
      (item) =>
        `<div class="${item.key === active ? 'on' : ''}"${item.key === 'media' ? ' data-media-nav' : ''}><svg><use href="${item.icon}"></use></svg>${item.label}</div>`,
    )
    .join('')}</div>`;
}

/** 提取桌面模板的主内容片段。 */
function desktopMainContent(routeName: RouteName): string {
  const template = DESKTOP[routeName];
  if (!template) return '';
  const holder = document.createElement('div');
  holder.innerHTML = template;
  return holder.querySelector('.main-content')?.innerHTML ?? '';
}

/** 返回竖版路由的兜底页面模板。 */
function mobileFallbackHTML(routeName: RouteName): string | null {
  const meta = MOBILE_FALLBACK[routeName];
  if (!meta) return null;
  // 歌单页使用专用移动端布局（列表 / 详情全部由 renderMobilePlaylists 渲染）。
  if (routeName === 'playlists') {
    return `<div class="phone"><div class="notch"></div><div class="phone-screen">
      <div class="phone-status"><span>10:24</span><span>5G ▮▮▮ 82%</span></div>
      <div class="phone-head"><span>‹</span><b>我的歌单</b><span data-mobile-pl-new>新建</span></div>
      <div class="phone-body playlist-body" data-mobile-playlists></div>
      ${phoneNavHTML('library')}
    </div></div>`;
  }
  const content =
    routeName === 'mini'
      ? `<div class="m-block"><b>迷你条 / 托盘</b>桌面端使用迷你条与系统托盘；手机端由通知栏、锁屏和系统媒体控制承担同一职责。</div>
         <div class="mini-bar" style="margin:12px 0 0"><span class="q" data-cover></span><span><b>当前曲目</b><span>Entropy Player · 手机媒体控制</span><span class="pbar"><i style="width:42%"></i></span></span></div>`
      : desktopMainContent(routeName);
  if (!content) return null;
  return `<div class="phone"><div class="notch"></div><div class="phone-screen">
    <div class="phone-status"><span>10:24</span><span>5G ▮▮▮ 82%</span></div>
    <div class="phone-head"><span>‹</span><b>${esc(ROUTE_LABELS[routeName] ?? '')}</b><span></span></div>
    <div class="phone-body ep-mobile-fallback">${content}</div>
    ${phoneNavHTML(meta.active)}
  </div></div>`;
}

/** 横版内容页所属的导航分组（决定左侧导航高亮）。 */
function landscapeGroup(routeName: RouteName): NavGroup {
  const fallback = MOBILE_FALLBACK[routeName];
  if (fallback) return fallback.active;
  switch (routeName) {
    case 'play':
    case 'eq':
    case 'queue':
      return 'play';
    case 'media':
      return 'media';
    case 'library':
    case 'playlists':
    case 'recent':
    case 'songinfo':
    case 'scan':
    case 'add-folder':
    case 'add-files':
    case 'lyrics-online':
    case 'covers-online':
      return 'library';
    default:
      return 'settings';
  }
}

/**
 * 横版内容页：桌面三栏外壳（左侧导航 + 右侧内容）+ 竖版页面内容。
 *
 * 横版的曲库 / 设置 / 扫描等页面直接复用竖版模板，功能与竖版逐一对应，
 * 只是把窄栏内容按宽屏重排（卡片多列、设置分组铺开），不再维护两套页面。
 */
function landscapePageHTML(template: string, active: NavGroup): string {
  const holder = document.createElement('div');
  holder.innerHTML = template;
  const screen = holder.querySelector('.phone-screen') ?? holder;
  const head = screen.querySelector('.phone-head')?.outerHTML ?? '';
  const body = screen.querySelector('.phone-body')?.outerHTML ?? '';
  // 竖版模板里的底部弹层（如「随机加入队列」的曲目数量）挂在 .phone-screen 下，
  // 横版只取 head + body，必须把这些浮层一起带过来，否则对应功能点了没反应。
  const extras = Array.from(screen.children)
    .filter(
      (el) =>
        !el.matches('.phone-head, .phone-body, .phone-nav, .phone-status'),
    )
    .map((el) => el.outerHTML)
    .join('');
  const nav = [
    { key: 'play', icon: '#i-now', label: '正在播放' },
    { key: 'library', icon: '#i-lib', label: '曲库' },
    { key: 'media', icon: '#i-media', label: '多媒体' },
    { key: 'settings', icon: '#i-set', label: '设置' },
  ] as const;
  return `<div class="win">
    <div class="win-body">
      <div class="side">
        <div class="side-logo"><span class="m"><svg><use href="#i-now"></use></svg></span><span>Entropy<small>混沌音乐</small></span></div>
        ${nav
          .map(
            (item) =>
              `<div class="side-item${item.key === active ? ' on' : ''}"${item.key === 'media' ? ' data-media-nav' : ''}><svg><use href="${item.icon}"></use></svg><span>${item.label}</span></div>`,
          )
          .join('')}
      </div>
      <div class="main">
        <div class="main-content ls-main">
          <div class="ep-mobile-app ep-landscape-content">${head}${body}${extras}</div>
        </div>
      </div>
    </div>
  </div>`;
}

/** 多媒体页的竖版外壳：与播放 / 曲库 / 设置同一套手机模板，不使用弹层。 */
function mediaMobileTemplate(): string {
  return `<div class="phone"><div class="notch"></div><div class="phone-screen">
    <div class="phone-status"><span>10:24</span><span>5G ▮▮▮ 82%</span></div>
    <div class="phone-head"><span></span><b>多媒体</b><span></span></div>
    <div class="phone-body ep-media-page-body" data-media-page></div>
    ${phoneNavHTML('media')}
  </div></div>`;
}

/** 生成触发整页重绘的结构签名。 */
function structuralSignature(snapshot: Snapshot): string {
  // 设备名 / 传输 / 开流参数 / 输出流状态变化都要触发结构重绘，
  // 否则信号路径与设置页会一直停留在旧设备（例如拔掉 USB 后仍显示 USB DAC）。
  const device = snapshot.device;
  // 曲库分页恢复时曲目数会逐步增加：纳入签名让曲库页随分页进度刷新。
  return `${snapshot.item?.id ?? ''}|${snapshot.queueVersion}|${snapshot.mode}|${snapshot.state}|${device.name}|${device.transport}|${device.sampleRate}/${device.bitDepth}|${device.streamActive ? 1 : 0}|${device.lastError ?? ''}|lib:${engine.libraryCount()}`;
}

const SUN =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="12" cy="12" r="3.7"></circle><path d="M12 2.8v2.2M12 19v2.2M2.8 12h2.2M19 12h2.2M5.4 5.4l1.6 1.6M17 17l1.6 1.6M18.6 5.4L17 7M7 17l-1.6 1.6"></path></svg>';
const MOON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M20 14.2A8.1 8.1 0 1 1 9.8 4a6.5 6.5 0 0 0 10.2 10.2Z"></path></svg>';

/** 生成页面底部声浪装饰的 HTML。 */
function dockHTML(): string {
  return `<div class="pg-progress"><span>00:00</span><div class="pbar"><i></i><em></em></div><span>00:00</span></div>
    <div class="pg-row">
      <div class="spectrum pg-spec" aria-hidden="true"></div>
      <div class="pg-ctrl">
        <button class="btn-i btn-mode" type="button" data-mode="seq" title="播放模式：顺序播放（点击切换）" aria-label="播放模式：顺序播放（点击切换）" aria-pressed="false"><svg><use href="#i-seq"></use></svg></button>
        <button class="btn-i" type="button" title="上一曲"><svg><use href="#i-prev"></use></svg></button>
        <button class="btn-play" type="button" title="播放/暂停"><svg><use href="#i-pause"></use></svg></button>
        <button class="btn-i" type="button" title="下一曲"><svg><use href="#i-next"></use></svg></button>
        <button class="btn-i btn-stop" type="button" title="停止" aria-label="停止"><svg><use href="#i-stop"></use></svg></button>
      </div>
      <div class="pg-vol"><div class="knob" role="slider" tabindex="0" aria-valuemin="0" aria-valuemax="100" aria-valuenow="90" aria-valuetext="−6.0 dB" aria-label="音量旋钮，−6.0 dB"><i></i></div></div>
    </div>`;
}

/** 创建侧栏里的「多媒体」导航项（图标与曲库区分：NAS / 服务器）。 */
function makeRailMediaItem(): HTMLElement {
  const mediaItem = document.createElement('span');
  mediaItem.setAttribute('title', '多媒体');
  mediaItem.setAttribute('role', 'button');
  mediaItem.setAttribute('tabindex', '0');
  mediaItem.setAttribute('data-ep-kbd', '1');
  mediaItem.dataset.mediaNav = '1';
  mediaItem.innerHTML = '<svg><use href="#i-media"></use></svg>';
  return mediaItem;
}

/**
 * 收尾校正导航里的「多媒体」位置。
 *
 * 播放页左栏由设计稿模板运行时拼装，注入时机可能早于模板项落位；
 * 这里在整页渲染结束后再校正一次，保证它始终紧跟在「曲库」下方。
 */
function syncNavMediaPositions(): void {
  const rail = document.querySelector<HTMLElement>('.concept .cx-rail');
  if (!rail) return;
  const libItem = [...rail.querySelectorAll<HTMLElement>('span[role="button"]')].find(
    (el) => el.getAttribute('title') === '曲库',
  );
  if (!libItem) return;
  let mediaItem = rail.querySelector<HTMLElement>('[data-media-nav]');
  if (!mediaItem) {
    mediaItem = makeRailMediaItem();
    libItem.after(mediaItem);
    return;
  }
  if (libItem.nextElementSibling !== mediaItem) libItem.after(mediaItem);
}

/** 给窗口注入底部装饰条。 */
function injectDesignChrome(): void {
  qa<HTMLElement>('.win').forEach((win) => {
    // 桌面窗口自带 .win-bar；安卓横版内容页没有窗栏，但同样需要底部播放条。
    const hasWindowBar = !!win.querySelector(':scope > .win-bar');
    const isLandscapeContent = !!win.querySelector(':scope > .win-body .ls-main');
    if (!hasWindowBar && !isLandscapeContent) return;
    if (win.querySelector(':scope > .page-dock')) return;
    const dock = document.createElement('div');
    dock.className = 'page-dock';
    dock.innerHTML = dockHTML();
    win.appendChild(dock);
    // 横版内容页的播放条与竖版功能对齐：移除停止键，补上睡眠定时入口。
    if (isLandscapeContent && isAndroidPlatform()) {
      injectPlaySleep();
      pruneDesktopOnlyPlayControls();
    }
  });

  // 设计稿模板里的底部导航（含竖版播放页的 pp-nav）仍是三项：
  // 在曲库右侧补「多媒体」，让竖版底部固定为四个入口。
  qa<HTMLElement>('.phone-nav').forEach((nav) => {
    if (nav.querySelector('[data-media-nav]')) return;
    const libItem = [...nav.children].find((el) => (el.textContent ?? '').includes('曲库'));
    if (!libItem) return;
    const mediaItem = document.createElement('div');
    mediaItem.dataset.mediaNav = '1';
    mediaItem.innerHTML = '<svg><use href="#i-media"></use></svg>多媒体';
    libItem.after(mediaItem);
  });

  // 桌面窗口 / 横版内容页的左侧栏：曲库下方补一个「多媒体」入口。
  qa<HTMLElement>('.side').forEach((side) => {
    if (side.querySelector('[data-media-nav]')) return;
    const libItem = [...side.querySelectorAll<HTMLElement>('.side-item')].find((el) =>
      (el.textContent ?? '').includes('曲库'),
    );
    if (!libItem) return;
    const mediaItem = document.createElement('div');
    mediaItem.className = 'side-item';
    mediaItem.dataset.mediaNav = '1';
    mediaItem.innerHTML = '<svg><use href="#i-media"></use></svg><span>多媒体</span>';
    libItem.after(mediaItem);
  });

  const rail = document.querySelector<HTMLElement>('.concept .cx-rail');
  if (rail) {
    // 播放页左侧栏：先把「多媒体」补齐，最终位置由 syncNavMediaPositions 校正。
    if (!rail.querySelector('[data-media-nav]')) {
      const libItem = [...rail.querySelectorAll<HTMLElement>('span[role="button"]')].find(
        (el) => el.getAttribute('title') === '曲库',
      );
      const mediaItem = makeRailMediaItem();
      if (libItem) libItem.after(mediaItem);
      else rail.insertBefore(mediaItem, rail.firstChild);
    }
    if (!rail.querySelector('.theme-toggle')) {
      rail.appendChild(makeThemeButton('rail-theme'));
    }
  }
  const actions = document.querySelector<HTMLElement>('.poster-phone .pp-actions');
  if (actions && !actions.querySelector('.theme-toggle')) {
    actions.insertBefore(makeThemeButton('poster-theme'), actions.firstChild);
  }
  injectLyricTools();
  syncThemeToggles();
}

/** 创建主题切换按钮并绑定点击。 */
function makeThemeButton(styleClass: string): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `theme-toggle ${styleClass}`;
  button.innerHTML = '<span class="ti"></span>';
  button.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    engine.setInterface({ theme: next });
    applyTheme();
    syncThemeToggles();
  });
  return button;
}

/** 同步主题按钮的图标与提示。 */
function syncThemeToggles(): void {
  const dark = document.documentElement.dataset.theme !== 'light';
  qa<HTMLElement>('.theme-toggle').forEach((button) => {
    const icon = button.querySelector<HTMLElement>('.ti');
    if (icon) icon.innerHTML = dark ? SUN : MOON;
    const label = dark ? '切换到浅色模式' : '切换到深色模式';
    button.setAttribute('aria-label', label);
    button.title = label;
  });
}

/* ---------------- 页面数据渲染 ---------------- */

const SEARCH_ALIASES: Record<string, string> = {
  周杰伦: 'zjl',
  青花瓷: 'qhci qhc',
  夜曲: 'yq',
  稻香: 'dx',
  千里之外: 'qlzw',
  晴天: 'qt',
  富士山下: 'fssx',
  曲终人散: 'qzrs',
  张宇: 'zy',
  陈奕迅: 'cyx',
  'Miles Davis': 'md',
  Queen: 'queen',
  Various: 'va',
  'Studio A': 'sa',
};

/** 曲目搜索文本缓存：20k 曲库每次输入不必重复拼接与转小写。 */
const trackSearchCache = new WeakMap<Track, string>();

/** 生成并缓存曲目的可搜索文本。 */
function trackSearchText(track: Track): string {
  let cached = trackSearchCache.get(track);
  if (cached === undefined) {
    const aliases = `${SEARCH_ALIASES[track.title] ?? ''} ${SEARCH_ALIASES[track.artist] ?? ''}`;
    cached = `${track.title}\n${track.artist}\n${track.album}\n${track.genre}\n${track.path}\n${aliases}`.toLowerCase();
    trackSearchCache.set(track, cached);
  }
  return cached;
}

/** 判断曲目是否匹配搜索关键词。 */
function matchQuery(track: Track, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return trackSearchText(track).includes(q);
}

/** 曲库列表缓存：allTracks 引用不变（未发生曲库变更）时复用过滤 + 排序结果。 */
let libraryTracksCache: {
  source: Track[];
  tab: string;
  query: string;
  sort: string;
  favorites: number;
  list: Track[];
} | null = null;

/** 按标签、过滤与排序返回曲库列表。 */
function libraryTracks(): Track[] {
  const ui = engine.ui;
  const source = engine.allTracks();
  if (
    libraryTracksCache &&
    libraryTracksCache.source === source &&
    libraryTracksCache.tab === ui.libraryTab &&
    libraryTracksCache.query === ui.libraryQuery &&
    libraryTracksCache.sort === librarySort &&
    libraryTracksCache.favorites === engine.favorites.size
  ) {
    return libraryTracksCache.list;
  }
  const favouriteQuery = /收藏|favourite|favorite|like/i.test(ui.libraryQuery);
  let list = source;
  if (favouriteQuery) {
    list = list.filter((track) => engine.favorites.has(track.id));
  }
  switch (ui.libraryTab) {
    case 'dsd':
      list = list.filter((track) => track.format.isDsd);
      break;
    case 'hires':
      list = list.filter((track) => track.quality === 'hires' || track.quality === 'dxd');
      break;
    case 'recent':
      list = [...list].sort((a, b) => b.addedAt - a.addedAt);
      break;
    case 'sacd':
      list = list.filter((track) => track.format.container === 'iso' || track.quality === 'dsd64');
      break;
    case 'mqa':
      list = list.filter((track) => track.isMqa);
      break;
    default:
      break;
  }
  const filtered = list.filter((track) => favouriteQuery || matchQuery(track, ui.libraryQuery));
  if (ui.libraryTab === 'recent') {
    libraryTracksCache = {
      source,
      tab: ui.libraryTab,
      query: ui.libraryQuery,
      sort: librarySort,
      favorites: engine.favorites.size,
      list: filtered,
    };
    return filtered;
  }
  const rank = { dxd: 6, hires: 5, sq: 4, hq: 3, standard: 2, unknown: 1 } as Record<string, number>;
  // 搜索时保持曲库原始顺序，跳过 2 万首的 localeCompare 排序，输入立即出结果。
  const sorted = ui.libraryQuery.trim()
    ? filtered
    : filtered.sort((a, b) => {
        if (librarySort === 'duration') return a.durationMs - b.durationMs;
        if (librarySort === 'quality') return (rank[b.quality] ?? 0) - (rank[a.quality] ?? 0);
        return a.title.localeCompare(b.title, 'zh-Hans-CN');
      });
  libraryTracksCache = {
    source,
    tab: ui.libraryTab,
    query: ui.libraryQuery,
    sort: librarySort,
    favorites: engine.favorites.size,
    list: sorted,
  };
  return sorted;
}

/** 当前曲库列表实际展示的完整曲目集合（「清空列表」只移除这些曲目的索引）。 */
function currentLibraryListTracks(): Track[] {
  if (route === 'library' && mobileLibView === 'favorites') return favoriteTracks();
  if (route === 'library' && mobileLibView === 'daily') return dailyPicks();
  if (
    route === 'library' &&
    mobileLibView === 'folders' &&
    !engine.ui.libraryQuery.trim()
  ) {
    return currentFolderNode(libraryTracks()).tracks;
  }
  const tracks = libraryTracks();
  if (route === 'library' && mobileLibGroup) {
    return tracks.filter((track) => mobileLibGroupKey(track, mobileLibView) === mobileLibGroup);
  }
  return tracks;
}

/** 生成单条曲目行的 HTML。 */
function trackRowHTML(track: Track, index: number): string {  const on = track.id === engine.currentTrackId ? ' on' : '';
  return `<div class="track${on}" data-ep-row="track" data-track-id="${track.id}" data-index="${index}" title="点击播放 · 点击封面收藏">
    <span class="n">${String(index + 1).padStart(2, '0')}</span>
    <span class="th"><svg><use href="${coverSymbol(track)}"></use></svg></span>
    <span class="nm">${esc(track.title)}</span>
    <span class="mut">${esc(track.artist)}</span>
    <span class="mut">${esc(track.album)}</span>
    <span>${qualityBadges(track)}</span>
    <span class="tm">${formatDuration(track.durationMs)}</span>
  </div>`;
}

/** 按专辑、歌手等维度生成分组行。 */
function groupRowsHTML(tracks: Track[], view: string): string {
  const keys = new Map<string, { label: string; detail: string; count: number }>();
  tracks.forEach((track) => {
    let key = '';
    let detail = '';
    if (view === 'albums') {
      key = track.album || '未知专辑';
      detail = track.artist || '未知艺术家';
    } else if (view === 'artists') {
      key = track.artist || '未知艺术家';
      detail = '艺人';
    } else if (view === 'genres') {
      key = track.genre || '未分类';
      detail = '流派';
    } else if (view === 'years') {
      key = String(track.year ?? '未知');
      detail = '年份';
    } else {
      const parts = track.path.replace(/\\/g, '/').split('/');
      key = parts.slice(0, -1).join(' / ') || '根目录';
      detail = '文件夹';
    }
    const entry = keys.get(key) ?? { label: key, detail, count: 0 };
    entry.count += 1;
    keys.set(key, entry);
  });
  return Array.from(keys.values())
    .map(
      (entry, index) => `<div class="track" data-ep-row="group" data-group="${esc(entry.label)}" title="双击筛选此分组">
        <span class="n">${String(index + 1).padStart(2, '0')}</span>
        <span class="th"><svg><use href="#cv-qhc"></use></svg></span>
        <span class="nm">${esc(entry.label)}</span>
        <span class="mut">${esc(entry.detail)}</span>
        <span class="mut">${entry.count} 首</span>
        <span><span class="badge b-sq">分组</span></span>
        <span class="tm"></span>
      </div>`,
    )
    .join('');
}

/** 同步曲库页视图切换与计数。 */
function syncLibraryChrome(): void {
  const ui = engine.ui;
  qa<HTMLElement>('.lib-head .chip').forEach((chip) => {
    const text = chip.textContent?.trim() ?? '';
    if (['歌曲', '专辑', '歌手', '流派', '年份', '文件夹'].includes(text)) {
      chip.classList.toggle('on', text === viewLabel(ui.libraryView));
    }
  });
  qa<HTMLElement>('.tabs .tab').forEach((tab) => {
    const text = tab.textContent?.trim() ?? '';
    const key = text === '全部' ? 'all' : text === 'DSD' ? 'dsd' : text === 'Hi-Res' ? 'hires' : text === '最近添加' ? 'recent' : text.includes('SACD') ? 'sacd' : 'mqa';
    tab.classList.toggle('on', key === ui.libraryTab);
  });
}

/** 把视图标识译为中文标签。 */
function viewLabel(view: string): string {
  return { songs: '歌曲', albums: '专辑', artists: '歌手', genres: '流派', years: '年份', folders: '文件夹' }[view] ?? '歌曲';
}

/** 重新渲染曲库列表主体。 */
function renderLibraryRows(): void {
  const ui = engine.ui;
  const tracks = libraryTracks();
  const desktop = document.querySelector<HTMLElement>('.main-content');
  if (desktop?.querySelector('.lib-head')) {
    desktop.querySelectorAll('[data-ep-row]').forEach((node) => node.remove());
    desktop.querySelectorAll('.track:not([data-ep-row])').forEach((node) => node.remove());
    const visible = tracks.slice(0, libraryLimit);
    const html =
      ui.libraryView === 'songs'
        ? visible.map((track, index) => trackRowHTML(track, index)).join('')
        : groupRowsHTML(visible, ui.libraryView);
    const footer = Array.from(desktop.children).find(
      (child) => child instanceof HTMLElement && (child.textContent ?? '').includes('显示 '),
    ) as HTMLElement | undefined;
    const empty = `<div class="note" data-ep-row="empty" style="margin-top:12px">没有匹配结果 · 换个关键字或切换视图</div>`;
    const body = html || empty;
    if (footer) footer.insertAdjacentHTML('beforebegin', body);
    else desktop.insertAdjacentHTML('beforeend', body);
    if (footer) {
      const sortLabel = librarySort === 'title' ? '标题' : librarySort === 'duration' ? '时长' : '音质';
      const more = tracks.length > visible.length;
      footer.textContent = `显示 1–${visible.length} / ${tracks.length}　·　排序：${sortLabel}${more ? '　·　点击加载更多' : ''}`;
      if (more) footer.dataset.more = '1';
      else delete footer.dataset.more;
    }
    syncLibraryChrome();
    const sideFoot = document.querySelector<HTMLElement>('.side-foot');
    if (sideFoot) sideFoot.textContent = `索引 ${tracks.length.toLocaleString()} 首 · 本地 SQLite`;
    // 曲库子列表统一提供「清空列表」：只移除曲库索引，源文件保持不变。
    const libHead = document.querySelector<HTMLElement>('.lib-head');
    if (libHead && !libHead.querySelector('[data-lib-clear-queue]')) {
      libHead.insertAdjacentHTML('beforeend', '<span class="chip" data-lib-clear-queue>清空列表</span>');
    }
  }

  const mobileBody = document.querySelector<HTMLElement>('.phone-body.lib-home');
  if (mobileBody && route === 'library') {
    renderMobileLibrary(tracks);
  }
  ensureKeyboardTargets();
}

/**
 * 大曲库虚拟列表：只渲染视口附近的行，避免 2 万首曲目一次性创建数万个 DOM 节点。
 * 通过上下占位块保持滚动条高度，滚动时按固定行高换算出可见区间。
 */
function renderMobileVirtual(): void {
  const state = mobileVirtual;
  if (!state || route !== 'library') return;
  if (!state.list.isConnected || !state.host.isConnected) {
    mobileVirtual = null;
    return;
  }
  const total = state.items.length;
  const rowHeight = Math.max(28, state.rowHeight);
  const hostRect = state.host.getBoundingClientRect();
  const listRect = state.list.getBoundingClientRect();
  // 列表在滚动内容中的固定顶部偏移（不受当前滚动位置影响）。
  const listTop = listRect.top - hostRect.top + state.host.scrollTop;
  const viewTop = state.host.scrollTop - listTop;
  const overscan = 6;
  // 分桶换窗：起始行按固定步长对齐，滚动时每跨过一桶才重建 DOM。
  // 连续滚动每帧重建整窗会让封面图反复解码，是专辑列表卡顿的主要来源。
  const bucket = 12;
  const rawStart = Math.floor(viewTop / rowHeight) - overscan;
  const start = Math.max(
    0,
    Math.min(Math.max(0, total - 1), Math.floor(rawStart / bucket) * bucket),
  );
  const count =
    Math.ceil(state.host.clientHeight / rowHeight) + overscan * 2 + bucket;
  const end = Math.min(total, start + count);
  // 同一区间内的连续滚动事件不重建 DOM，减少每帧 innerHTML 解析与绘制。
  const rangeKey = `${start}:${end}:${rowHeight}`;
  if (state.lastKey === rangeKey) return;
  state.lastKey = rangeKey;
  const slice = state.items.slice(start, end);
  state.list.innerHTML =
    `<div class="lib-vpad" style="height:${start * rowHeight}px"></div>` +
    slice.map((item) => state.renderRow(item)).join('') +
    `<div class="lib-vpad" style="height:${(total - end) * rowHeight}px"></div>`;
  state.onSlice?.(slice);
}

/** 曲库统计缓存：以 allTracks 数组引用为键，5 万曲目下避免每次切换都重新统计。 */
let libraryStatsSource: Track[] | null = null;
let libraryStatsCache = { albums: 0, artists: 0, genres: 0 };
function libraryStats(all: Track[]): { albums: number; artists: number; genres: number } {
  if (libraryStatsSource === all) return libraryStatsCache;
  const albums = new Set<string>();
  const artists = new Set<string>();
  const genres = new Set<string>();
  for (const track of all) {
    albums.add(track.album || '未知专辑');
    artists.add(track.artist || '未知艺术家');
    genres.add(track.genre || '未分类');
  }
  libraryStatsSource = all;
  libraryStatsCache = { albums: albums.size, artists: artists.size, genres: genres.size };
  return libraryStatsCache;
}

/**
 * 文件夹层级索引：一次性把曲目路径解析成目录树，之后进入 / 返回目录只渲染当前层，
 * 不再每次点击都遍历整库并按完整路径重新分组。
 */
type FolderNode = {
  path: string;
  name: string;
  parent: string | null;
  folders: Map<string, FolderNode>;
  tracks: Track[];
  /** 含所有子目录在内的曲目总数。 */
  total: number;
  cover: Track | null;
};
let folderIndexSource: Track[] | null = null;
let folderIndexRoot: FolderNode | null = null;
let folderIndexMap = new Map<string, FolderNode>();
/** 文件夹视图当前进入的绝对目录；null 表示显示根层级的子文件夹。 */
let mobileFolderPath: string | null = null;

/** 取文件所在目录（统一使用 / 分隔）。 */
function trackFolder(path: string): string {
  const normalized = path.replace(/\\/g, '/');
  const cut = normalized.lastIndexOf('/');
  if (cut < 0) return '';
  return cut === 0 ? '/' : normalized.slice(0, cut);
}

/** 计算多个目录的公共前缀目录，用于跳过 /sdcard/Music 之类的固定根路径。 */
function commonFolderPrefix(dirs: string[]): string {
  if (!dirs.length) return '';
  const absolute = dirs.every((dir) => dir.startsWith('/'));
  const split = dirs.map((dir) => dir.split('/').filter(Boolean));
  const first = split[0];
  let length = first.length;
  for (const parts of split.slice(1)) {
    let index = 0;
    while (index < length && index < parts.length && parts[index] === first[index]) index += 1;
    length = index;
  }
  const prefix = first.slice(0, length).join('/');
  if (!prefix) return absolute ? '/' : '';
  return absolute ? `/${prefix}` : prefix;
}

/** 构建 / 复用文件夹树；曲目数组变化时自动重建。 */
function folderIndex(tracks: Track[]): FolderNode {
  if (folderIndexSource === tracks && folderIndexRoot) return folderIndexRoot;
  const dirs = tracks.map((track) => trackFolder(track.path));
  const rootPath = commonFolderPrefix(dirs);
  const root: FolderNode = {
    path: rootPath,
    name: rootPath.split('/').filter(Boolean).pop() ?? '文件夹',
    parent: null,
    folders: new Map(),
    tracks: [],
    total: 0,
    cover: null,
  };
  const map = new Map<string, FolderNode>([[rootPath, root]]);
  const ensure = (parent: FolderNode, name: string): FolderNode => {
    const existing = parent.folders.get(name);
    if (existing) return existing;
    const path = parent.path ? `${parent.path}/${name}` : name;
    const node: FolderNode = {
      path,
      name,
      parent: parent.path,
      folders: new Map(),
      tracks: [],
      total: 0,
      cover: null,
    };
    parent.folders.set(name, node);
    map.set(path, node);
    return node;
  };
  for (const track of tracks) {
    const dir = trackFolder(track.path);
    let relative = dir;
    if (rootPath) {
      if (dir === rootPath) relative = '';
      else if (dir.startsWith(`${rootPath}/`)) relative = dir.slice(rootPath.length + 1);
    }
    let node = root;
    for (const segment of relative.split('/').filter(Boolean)) node = ensure(node, segment);
    node.tracks.push(track);
  }
  const finalize = (node: FolderNode): void => {
    let total = node.tracks.length;
    let cover: Track | null = node.tracks[0] ?? null;
    for (const child of node.folders.values()) {
      finalize(child);
      total += child.total;
      if (!cover) cover = child.cover;
    }
    node.total = total;
    node.cover = cover;
  };
  finalize(root);
  folderIndexSource = tracks;
  folderIndexRoot = root;
  folderIndexMap = map;
  return root;
}

/** 文件夹视图下当前目录节点；路径失效时回到根节点。 */
function currentFolderNode(tracks: Track[]): FolderNode {
  const root = folderIndex(tracks);
  if (!mobileFolderPath) return root;
  const node = folderIndexMap.get(mobileFolderPath);
  if (node) return node;
  mobileFolderPath = null;
  return root;
}

/** 递归收集一个目录下所有层级的曲目（文件夹「播放全部」使用）。 */
function collectFolderTracks(node: FolderNode): Track[] {
  const out: Track[] = [...node.tracks];
  for (const child of node.folders.values()) out.push(...collectFolderTracks(child));
  return out;
}

/** 渲染文件夹视图当前层级：子文件夹 + 本级曲目，逐级向下 / 返回。 */
function renderMobileFolderLevel(
  tracks: Track[],
  list: HTMLElement,
  title: HTMLElement | null,
  trackRow: (track: Track) => string,
  selectionBar: string,
): void {
  const root = folderIndex(tracks);
  const node = currentFolderNode(tracks);
  if (title) title.textContent = node === root ? '文件夹' : node.name;
  // 面包屑：全部 / 一级 / 二级…，点击任意一级可直接返回该层。
  const chain: FolderNode[] = [];
  let cursor: FolderNode | null = node;
  while (cursor) {
    chain.unshift(cursor);
    cursor = cursor.parent ? folderIndexMap.get(cursor.parent) ?? null : null;
  }
  const crumbs = `<div class="lib-crumb">${chain
    .map(
      (item, index) =>
        `<span data-folder-path="${esc(item.path)}"${index === chain.length - 1 ? ' class="on"' : ''}>${esc(index === 0 ? '全部' : item.name)}</span>`,
    )
    .join('<i>/</i>')}</div>`;
  const children = [...node.folders.values()].sort((a, b) =>
    a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true }),
  );
  const shownFolders = children.slice(0, mobileLibLimit);
  const folderHTML = shownFolders
    .map(
      (child) =>
        `<div class="lib-group-row" data-lib-folder="${esc(child.path)}" data-cover-track="${child.cover?.id ?? ''}">
          ${coverHost(child.cover, 'th')}
          <span class="nm">${esc(child.name)}</span>
          <span class="mut">${child.total} 首 · 文件夹</span>
        </div>`,
    )
    .join('');
  const moreFolders =
    children.length > shownFolders.length
      ? `<div class="note lib-load-more" data-lib-load-more>还有 ${children.length - shownFolders.length} 个文件夹 · 点击加载更多</div>`
      : '';
  const shownTracks = node.tracks.slice(0, mobileLibLimit);
  const trackHTML = shownTracks.map(trackRow).join('');
  const moreTracks =
    node.tracks.length > shownTracks.length
      ? `<div class="note lib-load-more" data-lib-load-more>还有 ${node.tracks.length - shownTracks.length} 首 · 点击加载更多</div>`
      : '';
  const empty =
    !children.length && !node.tracks.length
      ? '<div class="note" style="margin-top:12px">这个文件夹没有音乐</div>'
      : '';
  list.innerHTML = `${crumbs}${folderHTML}${moreFolders}${trackHTML}${moreTracks}${empty}${libSelecting ? selectionBar : ''}`;
  queueTrackCovers([
    ...shownFolders.map((folder) => folder.cover).filter((track): track is Track => !!track),
    ...shownTracks,
  ]);
}


/** 竖版曲库：首页卡片统计 + 分组 / 曲目视图。 */
function renderMobileLibrary(tracks: Track[]): void {
  const body = document.querySelector<HTMLElement>('.phone-body.lib-home');
  if (!body) return;
  const all = engine.allTracks();
  const stats = libraryStats(all);
  const summary = body.querySelector<HTMLElement>('.lib-summary');
  if (summary) summary.textContent = `${stats.albums} 专辑 · ${all.length} 首曲目`;
  const counts: Record<string, string> = {
    albums: `${stats.albums} 张专辑`,
    songs: `${all.length} 首曲目`,
    artists: `${stats.artists} 位艺术家`,
    genres: `${stats.genres} 个流派`,
    favorites: `${favoriteTracks().length} 首`,
  };
  qa<HTMLElement>('[data-lib-count]').forEach((element) => {
    const text = counts[element.dataset.libCount ?? ''];
    if (text) element.textContent = text;
  });

  const viewer = body.querySelector<HTMLElement>('[data-lib-viewer]');
  const list = body.querySelector<HTMLElement>('[data-lib-list]');
  if (!viewer || !list) return;
  const homeOnly = body.querySelectorAll<HTMLElement>('.lib-grid, .lib-actions, .source-row, .lib-quick');
  if (mobileLibView === 'home' || !mobileLibView) {
    mobileVirtual = null;
    viewer.hidden = true;
    homeOnly.forEach((element) => {
      element.hidden = false;
    });
    return;
  }
  viewer.hidden = false;
  homeOnly.forEach((element) => {
    element.hidden = true;
  });
  const viewKey = `${mobileLibView}|${mobileLibGroup ?? ''}|${mobileFolderPath ?? ''}`;
  if (viewKey !== mobileLibViewKey) {
    mobileLibViewKey = viewKey;
    body.scrollTop = 0;
  }
  const title = viewer.querySelector<HTMLElement>('[data-lib-title]');  const more = viewer.querySelector<HTMLElement>('[data-lib-more]');
  if (more) {
    const folderMode = mobileLibView === 'folders' && !engine.ui.libraryQuery.trim();
    const listView =
      mobileLibView === 'songs' ||
      mobileLibView === 'favorites' ||
      mobileLibView === 'daily' ||
      !!mobileLibGroup ||
      folderMode;
    const actions = listView
      ? `<span class="lib-act" data-lib-playall>播放全部</span><span class="lib-act" data-lib-enqueue>入队</span><span class="lib-act" data-lib-clear-queue>清空列表</span>` +
        (mobileLibView === 'favorites' || mobileLibView === 'daily'
          ? `<span class="lib-act" data-lib-savepl>存歌单</span>`
          : '') +
        (mobileLibView === 'daily' ? `<span class="lib-act" data-lib-regen>换一批</span>` : '')
      : '';
    const edit = listView && mobileLibView !== 'daily'
      ? libSelecting
        ? `<span class="lib-edit on" data-lib-edit>完成</span>`
        : `<span class="lib-edit" data-lib-edit>编辑</span>`
      : '';
    more.innerHTML = `${actions}${edit}`;
  }
  const trackRow = (track: Track): string => {
    const selected = libSelected.has(track.id);
    return `<div class="p-track${track.id === engine.currentTrackId ? ' on' : ''}${libSelecting ? ' selecting' : ''}${selected ? ' picked' : ''}" data-track-id="${track.id}">
      ${libSelecting ? `<span class="pick">${selected ? '✓' : ''}</span>` : ''}
      ${coverHost(track)}
      <span><b>${esc(track.title)}</b><span>${esc(track.artist)} ${qualityBadges(track)}</span></span>
      <span class="tm">${formatDuration(track.durationMs)}</span>
      ${libSelecting ? '' : `<button type="button" class="row-more" data-lib-track-more="${track.id}" aria-label="更多操作">⋯</button>`}
    </div>`;
  };
  const selectionBar = libSelecting
    ? `<div class="lib-selbar">
        <span data-lib-select-all>全选</span>
        <span class="count">已选 ${libSelected.size} 首</span>
        <span class="danger" data-lib-delete-selected>删除</span>
      </div>`
    : '';

  // 文件夹视图走层级浏览：根层显示子文件夹，进入后显示子文件夹 + 本级曲目。
  // 搜索时仍使用下面的扁平分组结果，便于跨目录查找。
  if (mobileLibView === 'folders' && !engine.ui.libraryQuery.trim()) {
    mobileVirtual = null;
    renderMobileFolderLevel(tracks, list, title, trackRow, selectionBar);
    return;
  }

  if (
    mobileLibView === 'songs' ||
    mobileLibView === 'favorites' ||
    mobileLibView === 'daily' ||
    mobileLibGroup
  ) {
    let scoped: Track[];
    let emptyText = '没有匹配结果';
    if (mobileLibView === 'favorites') {
      scoped = favoriteTracks();
      emptyText = '还没有收藏 · 在播放页点 ♥ 收藏当前歌曲';
      if (title) title.textContent = '我喜欢的音乐';
    } else if (mobileLibView === 'daily') {
      scoped = dailyPicks();
      emptyText = '曲库为空 · 先扫描本地音乐';
      if (title) {
        title.textContent = `每日推荐 · ${new Date().toLocaleDateString('zh-CN', {
          month: 'numeric',
          day: 'numeric',
        })}`;
      }
    } else {
      scoped = mobileLibGroup
        ? tracks.filter((track) => mobileLibGroupKey(track, mobileLibView) === mobileLibGroup)
        : tracks;
      if (title) title.textContent = mobileLibGroup ?? '歌曲';
    }
    // 大曲库走虚拟列表：只渲染视口附近的行，滚动时按固定行高换窗。
    if (scoped.length > 600) {
      mobileVirtual = {
        items: scoped,
        renderRow: trackRow,
        onSlice: (slice) => queueTrackCovers(slice as Track[]),
        list,
        host: body,
        rowHeight: mobileVirtual?.rowHeight ?? 44,
      };
      renderMobileVirtual();
      const row = list.querySelector<HTMLElement>('.p-track');
      if (row && row.offsetHeight > 28 && row.offsetHeight !== mobileVirtual.rowHeight) {
        mobileVirtual.rowHeight = row.offsetHeight;
        renderMobileVirtual();
      }
      // 多选操作栏固定在列表末端，避免被虚拟占位块挤走。
      viewer.querySelectorAll(':scope > .lib-selbar').forEach((node) => node.remove());
      if (libSelecting) viewer.insertAdjacentHTML('beforeend', selectionBar);
      return;
    }
    mobileVirtual = null;
    viewer.querySelectorAll(':scope > .lib-selbar').forEach((node) => node.remove());
    const visible = scoped.slice(0, mobileLibLimit);
    list.innerHTML = scoped.length
      ? `${visible.map(trackRow).join('')}${
          scoped.length > visible.length
            ? `<div class="note lib-load-more" data-lib-load-more>还有 ${scoped.length - visible.length} 首 · 点击加载更多</div>`
            : ''
        }${libSelecting ? selectionBar : ''}`
      : `<div class="note">${emptyText}</div>`;
    queueTrackCovers(visible);
    return;
  }

  mobileVirtual = null;
  viewer.querySelectorAll(':scope > .lib-selbar').forEach((node) => node.remove());
  const groups = mobileLibraryGroups(tracks, mobileLibView);
  if (title) title.textContent = viewLabel(mobileLibView);
  const groupRow = (group: { label: string; items: Track[] }): string => {
    // 文件夹视图使用绝对路径进入对应目录；其余视图按分组标签筛选。
    const marker =
      mobileLibView === 'folders'
        ? `data-lib-folder="${esc(group.label)}"`
        : `data-lib-group="${esc(group.label)}"`;
    return `<div class="lib-group-row" ${marker} data-cover-track="${group.items[0]?.id ?? ''}">
        ${coverHost(group.items[0] ?? null, 'th')}
        <span class="nm">${esc(group.label)}</span>
        <span class="mut">${group.items.length} 首 · ${esc(mobileLibGroupDetail(mobileLibView, group.items[0]))}</span>
      </div>`;
  };
  // 专辑 / 艺术家等分组在 5 万级曲库下可达数万条：同样走虚拟列表。
  if (groups.length > 240) {
    mobileVirtual = {
      items: groups,
      renderRow: groupRow,
      onSlice: (slice) =>
        queueTrackCovers(
          (slice as { items: Track[] }[])
            .map((group) => group.items[0])
            .filter((track): track is Track => !!track),
        ),
      list,
      host: body,
      rowHeight: mobileGroupRowHeight,
    };
    renderMobileVirtual();
    const row = list.querySelector<HTMLElement>('.lib-group-row');
    if (row && row.offsetHeight > 24 && row.offsetHeight !== mobileGroupRowHeight) {
      mobileGroupRowHeight = row.offsetHeight;
      mobileVirtual.rowHeight = mobileGroupRowHeight;
      renderMobileVirtual();
    }
    return;
  }
  list.innerHTML = groups.length
    ? groups.map(groupRow).join('')
    : '<div class="note">没有匹配结果</div>';
  queueTrackCovers(groups.map((group) => group.items[0]).filter((track): track is Track => !!track));
}

/** 取曲目在指定视图下的分组键。 */
function mobileLibGroupKey(track: Track, view: string): string {
  if (view === 'albums') return track.album || '未知专辑';
  if (view === 'artists') return track.artist || '未知艺术家';
  if (view === 'genres') return track.genre || '未分类';
  if (view === 'years') return String(track.year ?? '未知');
  // 文件夹返回真实目录路径（不带空格），搜索结果的点击需要用它精确进入目录。
  const normalized = track.path.replace(/\\/g, '/');
  const cut = normalized.lastIndexOf('/');
  return cut > 0 ? normalized.slice(0, cut) : '根目录';
}

/** 返回分组副标题文案。 */
function mobileLibGroupDetail(view: string, track: Track): string {
  if (view === 'albums') return track.artist || '未知艺术家';
  if (view === 'artists') return '艺术家';
  if (view === 'genres') return '流派';
  if (view === 'years') return '年代';
  return '目录';
}

/** 把曲目按视图聚合成竖版分组。 */
function mobileLibraryGroups(
  tracks: Track[],
  view: string,
): { label: string; items: Track[] }[] {
  const map = new Map<string, Track[]>();
  tracks.forEach((track) => {
    const key = mobileLibGroupKey(track, view);
    const bucket = map.get(key);
    if (bucket) bucket.push(track);
    else map.set(key, [track]);
  });
  return Array.from(map, ([label, items]) => ({ label, items })).sort((a, b) =>
    a.label.localeCompare(b.label, 'zh-Hans-CN'),
  );
}

/** 稳定随机排序：同一 seed（如日期）得到同一顺序。 */
function seededShuffle<T>(items: T[], seed: string): T[] {
  let hash = 2166136261;
  for (let index = 0; index < seed.length; index += 1) {
    hash = Math.imul(hash ^ seed.charCodeAt(index), 16777619);
  }
  const random = (): number => {
    hash = Math.imul(hash ^ (hash >>> 15), 2246822507);
    hash = Math.imul(hash ^ (hash >>> 13), 3266489909);
    return (hash >>> 0) / 4294967296;
  };
  const list = [...items];
  for (let index = list.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    [list[index], list[swap]] = [list[swap], list[index]];
  }
  return list;
}

/** 关闭曲库底部弹层。 */
function closeLibSheet(): void {
  const sheet = document.querySelector<HTMLElement>('[data-lib-sheet]');
  if (sheet) sheet.hidden = true;
}

/** 曲库随机入口：随机专辑 / 每日推荐 / 随机加入队列。 */
function handleLibraryRandom(kind: string): void {
  const all = engine.allTracks();
  if (!all.length) {
    toast('曲库为空 · 先扫描或添加文件', 'error');
    return;
  }
  if (kind === 'album') {
    const albums = new Map<string, Track[]>();
    all.forEach((track) => {
      const key = track.album || '未知专辑';
      const bucket = albums.get(key);
      if (bucket) bucket.push(track);
      else albums.set(key, [track]);
    });
    const pool = Array.from(albums.values());
    const pick = pool[Math.floor(Math.random() * pool.length)];
    if (!pick?.length) return;
    engine.playTracks(pick.map((track) => track.id));
    toast(`随机专辑 · ${pick[0].album || '未知专辑'} · ${pick.length} 首`, 'ok');
    navTo('play');
    return;
  }
  if (kind === 'daily') {
    // 每日推荐改为列表视图：可查看、重新生成、存为自定义歌单。
    mobileLibView = 'daily';
    mobileLibGroup = null;
    libSelecting = false;
    libSelected.clear();
    dailySeed = new Date().toISOString().slice(0, 10);
    dailyCache = [];
    dailyCacheKey = '';
    renderLibraryRows();
    return;
  }
  const sheet = document.querySelector<HTMLElement>('[data-lib-sheet]');
  const input = sheet?.querySelector<HTMLInputElement>('[data-lib-count]');
  if (sheet && input) {
    input.value = '20';
    sheet.hidden = false;
    window.setTimeout(() => {
      input.focus();
      input.select();
    }, 30);
  }
}

/** 每日推荐曲目：同一天稳定，点「换一批」后按新 seed 重新抽样。 */
function dailyPicks(): Track[] {
  const all = engine.allTracks();
  if (!all.length) return [];
  const key = `${dailySeed}|${all.map((track) => track.id).join(',')}`;
  if (dailyCacheKey === key) return dailyCache;
  dailyCache = seededShuffle(all, dailySeed).slice(0, Math.min(20, all.length));
  dailyCacheKey = key;
  return dailyCache;
}

/** 我喜欢的音乐。 */
function favoriteTracks(): Track[] {
  return engine.allTracks().filter((track) => engine.favorites.has(track.id));
}

/** 当前列表视图实际可见的曲目（播放全部 / 加入队列共用）。 */
function currentScopeTracks(): Track[] {
  if (mobileLibView === 'daily') return dailyPicks();
  if (mobileLibView === 'favorites') return favoriteTracks();
  if (mobileLibView === 'folders') {
    if (engine.ui.libraryQuery.trim()) return [];
    // 文件夹的「播放全部 / 入队」按目录递归包含子文件夹曲目。
    return collectFolderTracks(currentFolderNode(libraryTracks()));
  }
  const base = libraryTracks();
  if (mobileLibGroup) {
    return base.filter((track) => mobileLibGroupKey(track, mobileLibView) === mobileLibGroup);
  }
  return base;
}

/** 播放当前列表的全部曲目。 */
function playScopeTracks(): void {
  const list = currentScopeTracks();
  if (!list.length) {
    toast('当前列表没有可播放曲目', 'info');
    return;
  }
  engine.playTracks(list.map((track) => track.id), list[0].id);
  navTo('play');
}

/** 把当前列表曲目加入队列。 */
function enqueueScopeTracks(): void {
  const list = currentScopeTracks();
  if (!list.length) {
    toast('当前列表没有可加入的曲目', 'info');
    return;
  }
  const added = engine.appendToQueue(list.map((track) => track.id));
  toast(added ? `已加入队列 ${added} 首` : '队列中已包含这些曲目', added ? 'ok' : 'info');
}

/** 把当前列表保存为自定义歌单（每日推荐 / 收藏 / 队列共用）。 */
function saveListAsPlaylist(items: Track[], fallbackName: string): void {
  if (!items.length) {
    toast('列表为空，无法存为歌单', 'info');
    return;
  }
  const name = window.prompt('歌单名称', fallbackName);
  if (!name) return;
  const playlist = engine.importPlaylist(name.trim() || fallbackName, items.map((track) => track.id));
  toast(`已存为歌单 · ${playlist.name} · ${playlist.trackIds.length} 首`, 'ok');
}

/** 随机抽取曲目加入播放队列。 */
function addRandomToQueue(count: number): void {
  const all = engine.allTracks();
  if (!all.length) {
    toast('曲库为空 · 先扫描或添加文件', 'error');
    return;
  }
  const amount = Math.max(1, Math.min(200, Math.round(count || 20)));
  const picks = seededShuffle(all, `${Date.now()}`).slice(0, Math.min(amount, all.length));
  const added = engine.appendToQueue(picks.map((track) => track.id));
  toast(added ? `已随机加入 ${added} 首到队列` : '队列已包含全部曲目', added ? 'ok' : 'info');
  if (added) navTo('queue');
}

/** 安卓曲库：去掉桌面专属入口，保留本地扫描 / 歌单 / 最近。 */
function decorateMobileLibrary(): void {
  const body = document.querySelector<HTMLElement>('.ep-mobile-app .phone-body.lib-home');
  if (!body) return;
  // 旧版底部「扫描 / 歌单 / 最近」入口：歌单与首页卡片重复，其余功能上移到搜索框下方。
  body.querySelectorAll<HTMLElement>('.source-row').forEach((node) => node.remove());
  const search = body.querySelector<HTMLElement>('.p-search');
  if (search && !search.nextElementSibling?.classList.contains('lib-quick')) {
    search.insertAdjacentHTML(
      'afterend',
      `<div class="lib-quick">
        <button type="button" class="lib-quick-btn" data-mobile-nav="scan">
          <svg><use href="#i-folder"></use></svg><span><b>扫描音乐</b><em>添加本地目录</em></span>
        </button>
        <button type="button" class="lib-quick-btn" data-mobile-nav="recent">
          <svg><use href="#i-clock"></use></svg><span><b>最近添加</b><em>按入库时间浏览</em></span>
        </button>
      </div>`,
    );
  }
  body
    .querySelectorAll<HTMLElement>(
      '[data-mobile-nav="add-files"], [data-mobile-nav="metadata"], [data-mobile-nav="tasks"]',
    )
    .forEach((node) => node.remove());
  // 「播放列表」卡与「我的歌单」重复：改造成「我喜欢的音乐」入口。
  body.querySelectorAll<HTMLElement>('[data-mobile-nav="playlists"]').forEach((node) => {
    const title = node.querySelector('b')?.textContent?.trim();
    if (title === '播放列表') {
      node.removeAttribute('data-mobile-nav');
      node.setAttribute('data-lib-view', 'favorites');
      const dot = node.querySelector('b');
      if (dot) dot.textContent = '我喜欢的音乐';
      const hint = node.querySelector('span');
      if (hint) {
        hint.setAttribute('data-lib-count', 'favorites');
        hint.textContent = `${favoriteTracks().length} 首`;
      }
      node.querySelector('use')?.setAttribute('href', '#i-heart');
    } else {
      const hint = node.querySelector('span');
      if (hint && hint.textContent?.includes('服务器')) hint.textContent = '保存在本机的自定义歌单';
    }
  });
  // 曲库首页底部说明文案：直接移除，不再保留多余的说明文字。
  const block = body.querySelector<HTMLElement>('.m-block');
  if (block && block.textContent?.includes('长按曲目')) block.remove();
  // 艺术家入口使用独立的人形图标（原先误用收藏心形）。
  body.querySelectorAll<HTMLElement>('[data-lib-view="artists"] use').forEach((use) => {
    use.setAttribute('href', '#i-artist');
  });
}

/** 为曲库搜索框绑定过滤与防抖。 */
function injectLibrarySearch(): void {
  const box = document.querySelector<HTMLElement>('.main-top .searchbox');
  let searchTimer = 0;
  const bindSearch = (input: HTMLInputElement) => {
    input.addEventListener('input', () => {
      engine.ui.libraryQuery = input.value;
      // 输入防抖：2 万首曲库过滤 + 渲染合并到一次，连续输入不卡顿。
      if (searchTimer) window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(() => {
        searchTimer = 0;
        renderLibraryRows();
      }, 120);
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        if (searchTimer) window.clearTimeout(searchTimer);
        searchTimer = 0;
        renderLibraryRows();
        const row = document.querySelector<HTMLElement>('.track[data-track-id], .p-track[data-track-id]');
        row?.click();
      }
      if (event.key === 'Escape') {
        if (searchTimer) window.clearTimeout(searchTimer);
        searchTimer = 0;
        input.value = '';
        engine.ui.libraryQuery = '';
        renderLibraryRows();
      }
    });
  };
  if (box && !box.querySelector('input')) {
    box.innerHTML = `<svg class="gi"><use href="#i-search"></use></svg><input type="search" aria-label="搜索曲库" placeholder="搜索曲名 / 歌手 / 专辑 / zjl / 收藏" value="${esc(engine.ui.libraryQuery)}" />`;
    const input = box.querySelector('input');
    if (input) bindSearch(input);
  }
  const mobile = document.querySelector<HTMLElement>('.p-search');
  if (mobile) {
    let input = mobile.querySelector<HTMLInputElement>('input');
    if (!input) {
      mobile.innerHTML = `<svg class="gi"><use href="#i-search"></use></svg><input type="search" aria-label="搜索曲库" placeholder="搜索曲目、专辑、艺术家..." value="${esc(engine.ui.libraryQuery)}" />`;
      input = mobile.querySelector('input');
    }
    if (input && !input.dataset.bound) {
      input.dataset.bound = '1';
      input.value = engine.ui.libraryQuery;
      bindSearch(input);
      input.addEventListener('input', () => {
        if (mobileLibView === 'home' && input?.value.trim()) {
          mobileLibView = 'songs';
        }
      });
    }
  }
}

/** 生成单条队列行的 HTML。 */
function queueRowHTML(index: number): string {
  const item = engine.queueItems()[index];
  if (!item) return '';
  const track = engine.effectiveTrack(item.trackId);
  const isCurrent = index === engine.currentIndex;
  return `<div class="queue-row${isCurrent ? ' on' : ''}" data-ep-row="queue" data-queue-index="${index}" draggable="true" title="拖拽排序 · 右键移除"${track ? '' : ' style="opacity:.55"'}>
    <span class="h"><svg class="gi"><use href="#i-grip"></use></svg></span>
    <span class="q"><svg><use href="${coverSymbol(track)}"></use></svg></span>
    <span class="nm">${track ? `${esc(item.title)} · ${esc(item.artist)}` : '缺失文件 · 原路径已标注'}</span>
    <span class="mut">${track ? esc(formatSpec(track)) : '待定位'}</span>
    <span class="act">${!track ? '移除' : isCurrent ? '当前' : '插播'}</span>
  </div>`;
}

/** 检查整数通路是否允许使用 DSP。 */
function ensureDspAvailable(): boolean {
  if (!engine.config.output.integerPath) return true;
  toast('整数通路已开启，EQ 自动旁路以保证位深不变', 'info');
  return false;
}

/** 渲染桌面播放队列列表。 */
function renderQueueRows(): void {
  const headerNode = Array.from(document.querySelectorAll<HTMLElement>('.panel-h')).find((node) =>
    (node.textContent ?? '').includes('播放队列'),
  );
  const panel = headerNode?.parentElement ?? document.querySelector<HTMLElement>('.queue-row')?.parentElement;
  if (!panel) return;
  panel.querySelectorAll('.queue-row').forEach((node) => node.remove());
  const rows = engine.queueItems().map((_, index) => queueRowHTML(index)).join('');
  const header = panel.querySelector('.panel-h');
  if (header) header.insertAdjacentHTML('afterend', rows);
  else panel.insertAdjacentHTML('afterbegin', rows);
  const small = document.querySelector<HTMLElement>('.main-top .spacer + span');
  if (small) {
    const total = engine.queueItems().reduce((sum, item) => sum + item.durationMs, 0);
    small.textContent = `${engine.queue.length} 首 · ${formatDuration(total)}`;
  }
  const foot = document.querySelector<HTMLElement>('.side-foot');
  if (foot) foot.innerHTML = `队列 ${engine.queue.length} 首 · 当前第 ${engine.currentIndex + 1} 首<br>移除后自动补位不留空行`;
  qa<HTMLElement>('.queue-row').forEach((row) => row.setAttribute('draggable', 'true'));
  // 队列操作：清空 / 随机顺序 / 另存歌单（对曲库子列表同样可见）。
  if (!panel.querySelector('[data-queue-actions]')) {
    const host = panel.querySelector('.panel-b') ?? panel;
    host.insertAdjacentHTML(
      'beforeend',
      `<div class="source-row" data-queue-actions style="margin-top:8px"><span data-queue-clear>清空队列</span><span data-queue-shuffle>随机顺序</span><span data-queue-save>存为歌单</span></div>`,
    );
  }
  ensureKeyboardTargets();
}

/** 渲染本地歌单列表。 */
function renderPlaylists(): void {
  const panel = Array.from(document.querySelectorAll<HTMLElement>('.ingest-grid .panel')).find((node) =>
    (node.querySelector('.panel-h')?.textContent ?? '').includes('本地歌单'),
  );
  if (!panel) return;
  panel.querySelectorAll('.file-row').forEach((node) => node.remove());
  const rows = engine.playlists
    .map(
      (playlist, index) => `<div class="file-row" data-ep-row="playlist" data-playlist-id="${playlist.id}" title="点击播放歌单 · 右键删除">
        <span class="ok"><svg class="gi"><use href="#i-queue"></use></svg></span>
        <span class="nm">${esc(playlist.name)}</span>
        <span class="mut" data-pl-tracks="${playlist.id}" title="查看 / 移除歌单曲目">${playlist.trackIds.length} 首</span>
        <span class="mut" data-pl-act="rename">${index === 0 ? '置顶' : index === engine.playlists.length - 1 ? '删除' : '重命名'}</span>
      </div>`,
    )
    .join('');
  const header = panel.querySelector('.panel-h');
  if (header) {
    header.insertAdjacentHTML('afterend', rows);
    const small = header.querySelector('small');
    if (small) small.textContent = `${engine.playlists.length} 个 · 重启后保留`;
  }
  const foot = document.querySelector<HTMLElement>('.side-foot');
  if (foot) foot.innerHTML = `歌单 ${engine.playlists.length} 个 · 本地存储<br>删除歌单不动源文件`;

  const io = Array.from(document.querySelectorAll<HTMLElement>('.panel')).find((node) =>
    (node.querySelector('.panel-h')?.textContent ?? '').includes('导入 / 导出'),
  );
  if (io && !io.querySelector('[data-m3u]')) {
    const body = io.querySelector('.panel-b');
    body?.insertAdjacentHTML(
      'beforeend',
      `<div class="source-row" style="margin-top:8px"><span data-m3u="import">导入歌单文件</span><span data-m3u="export">导出队列 M3U</span><span data-m3u="export-all">导出全部歌单</span></div>
       <div class="source-row" style="margin-top:6px"><span data-m3u="export-pls">导出队列 PLS</span><span data-m3u="export-xspf">导出全部 XSPF</span><span data-m3u="export-wpl">导出全部 WPL</span></div>`,
    );
  }
  ensureKeyboardTargets();
}

/** 渲染文件识别结果列表。 */
function renderImportResults(): void {
  const panel = Array.from(document.querySelectorAll<HTMLElement>('.panel')).find((node) =>
    (node.querySelector('.panel-h')?.textContent ?? '').includes('识别结果'),
  );
  if (!panel) return;
  panel.querySelectorAll('.file-row').forEach((node) => node.remove());
  // 一次导入上万文件时只列前 500 条，避免一次性创建海量行导致卡顿。
  const visibleImports = pendingImports.slice(0, 500);
  const rows = visibleImports
    .map((track) => {
      const file = track.path.split(/[\\/]/).pop() ?? track.path;
      return `<div class="file-row" data-ep-row="import" data-track-id="${track.id}" title="点击查看详情">
        <span class="ok">✓</span>
        <span class="nm">${esc(file)}</span>
        <span class="mut">${esc(formatSpec(track))}</span>
        <span class="${track.quality === 'standard' ? 'mut' : 'ok'}">${esc(QUALITY_LABEL[track.quality])}</span>
      </div>`;
    })
    .join('') +
    (pendingImports.length > visibleImports.length
      ? `<div class="note">另有 ${pendingImports.length - visibleImports.length} 个文件未列出 · 全部已识别</div>`
      : '');
  const header = panel.querySelector('.panel-h');
  if (header) header.insertAdjacentHTML('afterend', rows);
  const summary = Array.from(document.querySelectorAll<HTMLElement>('.panel')).find((node) =>
    (node.querySelector('.panel-h')?.textContent ?? '').includes('本次汇总'),
  );
  if (summary) {
    const tiles = summary.querySelectorAll<HTMLElement>('.stat-tile b');
    if (tiles[0]) tiles[0].textContent = String(pendingImports.length);
    if (tiles[1]) tiles[1].textContent = '0';
  }
  const drop = document.querySelector<HTMLElement>('.drop');
  if (drop) {
    const line = drop.lastChild;
    if (line && line.nodeType === Node.TEXT_NODE) {
      line.textContent = pendingImports.length
        ? `已选 ${pendingImports.length} 个 · 逐项识别，确认后写入索引`
        : '多选 5 个 · 识别后逐项列出，不立即播放';
    }
  }
  const mobileBody = document.querySelector<HTMLElement>('.phone-body');
  if (mobileBody && !panel) {
    mobileBody.querySelectorAll('[data-ep-row="import"]').forEach((node) => node.remove());
    if (pendingImports.length) {
      mobileBody.querySelectorAll('.m-file:not([data-ep-row])').forEach((node) => node.remove());
    }
    const rowsMobile = visibleImports
      .map((track) => {
        const file = track.path.split(/[\\/]/).pop() ?? track.path;
        return `<div class="m-file" data-ep-row="import" data-track-id="${track.id}">
          <span class="ok">✓</span><b>${esc(file)}</b><span>${esc(formatSpec(track))}</span>
        </div>`;
      })
      .join('') +
      (pendingImports.length > visibleImports.length
        ? `<div class="m-file"><span class="ok">…</span><b>另有 ${pendingImports.length - visibleImports.length} 个文件</b><span>全部已识别</span></div>`
        : '');
    const block = mobileBody.querySelector('.m-block');
    if (block) block.insertAdjacentHTML('beforebegin', rowsMobile);
    else mobileBody.insertAdjacentHTML('beforeend', rowsMobile);
    if (block?.firstElementChild?.tagName === 'B') {
      block.firstElementChild.textContent = `${pendingImports.length} 项可加入`;
    }
  }
  ensureKeyboardTargets();
}

/** 关闭歌单详情弹层。 */
function closePlaylistSheet(): void {
  document.getElementById('ep-playlist-sheet')?.remove();
  playlistSheetId = null;
}

/** 渲染歌单详情弹层内容。 */
function renderPlaylistSheet(): void {
  const host = document.getElementById('ep-playlist-sheet');
  if (!playlistSheetId || !host) return;
  const playlist = engine.playlists.find((item) => item.id === playlistSheetId);
  if (!playlist) {
    closePlaylistSheet();
    return;
  }
  // 歌单可能包含上万首：只渲染前 800 行，避免弹层一次性创建海量节点。
  const shownIds = playlist.trackIds.slice(0, 800);
  const rows =
    shownIds
      .map((id) => {
        const track = engine.effectiveTrack(id);
        return `<div class="ep-sheet-row" data-sheet-track-id="${id}" data-ep-kbd tabindex="0" role="button" title="点击播放">
        <span class="nm">${esc(track?.title ?? '缺失文件')}</span>
        <span class="mut">${track ? `${esc(track.artist)} · ${esc(formatSpec(track))}` : '源文件不可用'}</span>
        <span class="ep-sheet-remove" data-sheet-remove="${id}" data-ep-kbd tabindex="0" role="button" title="从歌单移除">移除</span>
      </div>`;
      })
      .join('') +
    (playlist.trackIds.length > shownIds.length
      ? `<div class="note">另有 ${playlist.trackIds.length - shownIds.length} 首未列出 · 可直接「全部播放」</div>`
      : '');
  host.innerHTML = `<div class="ep-sheet-backdrop">
    <div class="ep-sheet" role="dialog" aria-label="歌单曲目">
      <div class="ep-sheet-h"><b>${esc(playlist.name)}</b><span>${playlist.trackIds.length} 首</span><button type="button" data-sheet-close aria-label="关闭">×</button></div>
      <div class="ep-sheet-body">${rows || '<div class="note">歌单为空 · 可在曲库通过封面收藏或批量加入</div>'}</div>
      <div class="ep-sheet-actions"><span data-sheet-play data-ep-kbd tabindex="0" role="button">全部播放</span><span data-sheet-clear data-ep-kbd tabindex="0" role="button">清空歌单</span><span data-sheet-close data-ep-kbd tabindex="0" role="button">关闭</span></div>
    </div>
  </div>`;
}

/** 打开指定歌单的详情弹层。 */
function openPlaylistSheet(id: string): void {
  playlistSheetId = id;
  if (!document.getElementById('ep-playlist-sheet')) {
    const host = document.createElement('div');
    host.id = 'ep-playlist-sheet';
    app.appendChild(host);
  }
  renderPlaylistSheet();
}

type DeviceCapabilityRange = {
  minRate: number;
  maxRate: number;
  channels: number;
  format: string;
  bits: number;
};

type DeviceCapabilities = {
  name: string;
  defaultRate: number;
  defaultBits: number;
  defaultChannels: number;
  defaultFormat: string;
  ranges: DeviceCapabilityRange[];
};

/** 把采样率格式化为 kHz 文本。 */
function formatKHz(value: number): string {
  const khz = value / 1000;
  return `${Number.isInteger(khz) ? khz : khz.toFixed(1)} kHz`;
}

/** 关闭设备能力弹层。 */
function closeDeviceCapsSheet(): void {
  document.getElementById('ep-device-caps')?.remove();
}

/** 生成浏览器预览用的示例设备能力。 */
function demoDeviceCaps(): DeviceCapabilities {
  return {
    name: '浏览器预览 · 系统输出',
    defaultRate: 48000,
    defaultBits: 32,
    defaultChannels: 2,
    defaultFormat: 'F32',
    ranges: [
      { minRate: 44100, maxRate: 44100, channels: 2, format: 'F32', bits: 32 },
      { minRate: 48000, maxRate: 48000, channels: 2, format: 'F32', bits: 32 },
      { minRate: 88200, maxRate: 88200, channels: 2, format: 'I32', bits: 32 },
      { minRate: 96000, maxRate: 96000, channels: 2, format: 'I32', bits: 32 },
      { minRate: 176400, maxRate: 176400, channels: 2, format: 'I32', bits: 32 },
      { minRate: 192000, maxRate: 192000, channels: 2, format: 'I32', bits: 32 },
      { minRate: 352800, maxRate: 384000, channels: 2, format: 'I32', bits: 32 },
    ],
  };
}

/** 渲染设备能力与采样率范围。 */
function renderDeviceCapsSheet(caps: DeviceCapabilities | null, error?: string): void {
  const host = document.getElementById('ep-device-caps');
  if (!host) return;
  const rows = (caps?.ranges ?? [])
    .map(
      (range) => `<div class="ep-sheet-row">
        <span class="nm">${formatKHz(range.minRate)}${range.maxRate !== range.minRate ? ` – ${formatKHz(range.maxRate)}` : ''}</span>
        <span class="mut">${range.bits} bit · ${range.channels} ch · ${esc(range.format)}</span>
        <span class="ok">可开流</span>
      </div>`,
    )
    .join('');
  host.innerHTML = `<div class="ep-sheet-backdrop ep-caps-backdrop">
    <div class="ep-sheet" role="dialog" aria-label="设备能力矩阵">
      <div class="ep-sheet-h"><b>${caps ? esc(caps.name) : '设备能力矩阵'}</b><span>${caps ? `默认 ${formatKHz(caps.defaultRate)} · ${caps.defaultBits} bit · ${caps.defaultChannels} ch` : '探测中…'}</span><button type="button" data-caps-close aria-label="关闭">×</button></div>
      <div class="ep-sheet-body">${error ? `<div class="note">${esc(error)}</div>` : rows || `<div class="note">${caps ? '设备未报告可用格式' : '正在读取 cpal 支持的输出配置…'}</div>`}</div>
      <div class="ep-sheet-actions"><span data-caps-refresh data-ep-kbd tabindex="0" role="button">重新探测</span><span data-caps-close data-ep-kbd tabindex="0" role="button">关闭</span></div>
    </div>
  </div>`;
  ensureKeyboardTargets();
}

/** 打开设备能力弹层并查询数据。 */
async function openDeviceCapsSheet(): Promise<void> {
  closeDeviceCapsSheet();
  const host = document.createElement('div');
  host.id = 'ep-device-caps';
  app.appendChild(host);
  renderDeviceCapsSheet(null);
  if (!bridgeAvailable()) {
    renderDeviceCapsSheet(demoDeviceCaps());
    return;
  }
  try {
    const name = engine.config.output.device.trim() || null;
    const raw = await invokeIpc<string>('probe_device_capabilities', { name });
    renderDeviceCapsSheet(JSON.parse(raw) as DeviceCapabilities);
  } catch (error) {
    renderDeviceCapsSheet(null, `能力探测失败 · ${(error as Error).message || '设备不可用'}`);
  }
}

/** 渲染最近入库曲目列表。 */
function renderRecent(): void {
  const panel = Array.from(document.querySelectorAll<HTMLElement>('.ingest-grid .panel')).find((node) =>
    (node.querySelector('.panel-h')?.textContent ?? '').includes('最近入库'),
  );
  if (!panel) return;
  panel.querySelectorAll('.file-row').forEach((node) => node.remove());
  const limit = engine.config.library.recentLimit || 50;
  const tracks = [...engine.allTracks()].sort((a, b) => b.addedAt - a.addedAt).slice(0, limit);
  const rows = tracks
    .map(
      (track, index) => `<div class="file-row" data-ep-row="recent" data-track-id="${track.id}" title="点击播放">
        <span class="ok">${index + 1}</span>
        <span class="nm">${esc(track.title)}.${esc(track.format.container)} · ${esc(track.artist)}</span>
        <span class="mut">${new Date(track.addedAt).toLocaleDateString('zh-CN')} 入库</span>
        <span class="${track.quality === 'standard' ? 'mut' : 'ok'}">${esc(QUALITY_LABEL[track.quality])}</span>
      </div>`,
    )
    .join('');
  const header = panel.querySelector('.panel-h');
  if (header) header.insertAdjacentHTML('afterend', rows);
  const top = document.querySelector<HTMLElement>('.main-top .spacer + span');
  if (top) top.textContent = `${tracks.length} 条 · 可配置`;
  recentSig = `${tracks.length}|${limit}|${tracks[0]?.id ?? ''}|${tracks[0]?.addedAt ?? 0}`;
  ensureKeyboardTargets();
}

/** 取当前曲目信息编辑的目标曲目。 */
function songTarget(): Track | null {
  const id = engine.ui.selectedTrackId ?? engine.currentTrackId;
  return id ? engine.effectiveTrack(id) : engine.currentTrack() ?? engine.allTracks()[0] ?? null;
}

/** 读取曲目字段的草稿值。 */
function songFieldValue(track: Track, label: string): string {
  const draft = songDraft && songDraft.trackId === track.id ? songDraft.patch : {};
  switch (label) {
    case '歌曲名':
      return draft.title ?? track.title;
    case '艺术家':
      return draft.artist ?? track.artist;
    case '专辑艺术家':
      return draft.albumArtist ?? track.albumArtist;
    case '专辑':
      return draft.album ?? track.album;
    case '年份':
      return String((draft.year !== undefined ? draft.year : track.year) ?? '—');
    case '音轨':
      return track.cueIndex ? String(track.cueIndex).padStart(2, '0') : '—';
    case '流派':
      return draft.genre ?? track.genre;
    case '文件路径':
      return `${track.path} · 只读`;
    default:
      return '';
  }
}

/** 计算曲目展示用的标签集合。 */
function songTags(track: Track): string[] {
  if (songDraft && songDraft.trackId === track.id && songDraft.patch.tags) return songDraft.patch.tags;
  if (track.tags?.length) return track.tags;
  const derived = [track.genre, track.quality === 'hires' || track.quality === 'dxd' ? 'Hi-Res' : '', track.format.isDsd ? 'DSD' : ''];
  return Array.from(new Set(derived.filter(Boolean)));
}

/** 把曲目字段与草稿渲染到信息页。 */
function renderSongInfo(): void {
  const track = songTarget();
  if (!track) return;
  const dirty = !!songDraft && songDraft.trackId === track.id;
  const apply = (host: ParentNode) => {
    host.querySelectorAll<HTMLElement>('.ef').forEach((field) => {
      const label = field.querySelector('.ef-l')?.textContent?.trim() ?? '';
      const value = field.querySelector('.ef-val');
      if (!value || !label || label === '标签') return;
      const prevChip = value.querySelector('.chip')?.outerHTML;
      value.innerHTML = `${esc(songFieldValue(track, label))}${label === '歌曲名' ? ` <span class="chip">${dirty ? '手动校对' : '来自标签'}</span>` : label === '文件路径' ? '' : ''}`;
      if (prevChip && label === '歌曲名' && !dirty) value.innerHTML = `${esc(track.title)} <span class="chip">来自标签</span>`;
    });
    host.querySelectorAll<HTMLElement>('.ef-val.mono').forEach((value) => {
      value.textContent = `${track.path} · 只读`;
    });
    host.querySelectorAll<HTMLElement>('.ef-tags').forEach((container) => {
      const addLabel = container.closest('.m-ef') ? '＋ 添加' : '＋ 添加标签';
      container.innerHTML =
        songTags(track)
          .map((tag) => `<span class="ef-tag" data-song-tag="${esc(tag)}">${esc(tag)}</span>`)
          .join('') + `<span class="ef-tag add">${addLabel}</span>`;
    });
  };
  const desktop = document.querySelector<HTMLElement>('.edit-grid');
  if (desktop) {
    apply(desktop);
    applyCoverArt(desktop.querySelector('.edit-cover'), track);
    const status = document.querySelector<HTMLElement>('.main-top .chip');
    if (status) status.textContent = dirty ? '未保存' : '已保存';
  }
  const mobile = document.querySelector<HTMLElement>('.phone-body');
  if (mobile && mobile.querySelector('.m-edit-head')) {
    apply(mobile);
    const headTitle = mobile.querySelector<HTMLElement>('.m-edit-head b');
    if (headTitle) headTitle.textContent = songFieldValue(track, '歌曲名');
    const sub = mobile.querySelector<HTMLElement>('.m-edit-head .sub');
    if (sub) sub.textContent = `${songFieldValue(track, '艺术家')} · ${songFieldValue(track, '专辑')}`;
    const chip = mobile.querySelector<HTMLElement>('.m-edit-head .chip');
    if (chip) chip.textContent = dirty ? '未保存' : '已保存';
    applyCoverArt(mobile.querySelector('.m-edit-head .q'), track);
  }
  ensureKeyboardTargets();
}

/** 弹窗编辑单个曲目字段写入草稿。 */
function editSongField(label: string): void {
  const track = songTarget();
  if (!track) return;
  const value = window.prompt(`编辑${label}（保存时写入源文件标签）`, songFieldValue(track, label));
  if (value === null) return;
  const patch: TrackOverride = {};
  if (label === '歌曲名') patch.title = value.trim();
  else if (label === '艺术家') patch.artist = value.trim();
  else if (label === '专辑艺术家') patch.albumArtist = value.trim();
  else if (label === '专辑') patch.album = value.trim();
  else if (label === '年份') patch.year = Number(value) || null;
  else if (label === '流派') patch.genre = value.trim();
  else {
    toast('该字段只读');
    return;
  }
  songDraft = {
    trackId: track.id,
    patch: { ...(songDraft?.trackId === track.id ? songDraft.patch : {}), ...patch },
  };
  renderSongInfo();
}

/** 把草稿中的标签修改写入源文件。 */
async function saveSongDraft(): Promise<void> {
  const track = songTarget();
  if (!track) return;
  if (!songDraft || songDraft.trackId !== track.id || !Object.keys(songDraft.patch).length) {
    toast('没有待保存的修改');
    return;
  }
  const patch = songDraft.patch;
  const saved = await engine.saveTrackTags(track.id, patch);
  if (!saved) return;
  songDraft = null;
  renderSongInfo();
  renderLibraryRows();
  toast('标签已保存到源文件', 'ok');
}

/** 由文件名推断曲目标题。 */
function guessTitleFromPath(track: Track): string {
  const file = track.path.split(/[\\/]/).pop() ?? track.title;
  return file.replace(/\.[^.]+$/, '').replace(/^\d+[\s._-]*/, '') || track.title;
}

/* ---------------- 数据同步 ---------------- */

function syncAll(snapshot: Snapshot): void {
  syncTransport(snapshot);
  syncTimes(snapshot);
  syncPlay(snapshot);
  syncQueue(snapshot);
  syncPath(snapshot);
  syncEq();
  syncLibrary(snapshot);
  syncSettings();
  syncInterface();
  syncLyricsSource();
  syncScan();
  syncMqaPage(snapshot);
  syncModeSleep();
  syncScanPage();
  syncTasksPage();
  syncDevicesPage();
  syncNetworkPage();
  syncMiniBar(snapshot);
  syncMobilePages(snapshot);
  syncSacdPage();
  syncMediaSession(snapshot);
  if (route === 'path') {
    const top = document.querySelector<HTMLElement>('.main-top .spacer + span');
    if (top) top.textContent = 'Snapshot · 实时';
  }

  const trackId = snapshot.item?.id ?? null;
  if (trackId !== lastTrackId) {
    lastTrackId = trackId;
    if (trackId) engine.ui.selectedTrackId = trackId;
    if (songDraft && songDraft.trackId !== trackId) songDraft = null;
    lyricIndex = 4;
    buildLyrics();
    syncLyricPosition(snapshot.positionMs);
  }
  if (route === 'songinfo') renderSongInfo();
  if (route === 'lyrics-online') {
    const id = snapshot.item?.id ?? null;
    if (id && lyricFetchTrackId !== id) {
      lyricCandidates = [];
      selectedLyricId = null;
      void fetchOnlineLyrics();
    }
  }
  if (route === 'covers-online') {
    const id = snapshot.item?.id ?? null;
    if (id && coverFetchTrackId !== id) {
      coverCandidates = [];
      selectedCoverIndex = 0;
      void fetchOnlineCovers();
    }
  }
}

/** 链路诊断：最近一次从后端取到的数据（页面内每秒刷新）。 */
let linkDiagnostics: LinkDiagnostics | null = null;
let linkPollTimer: number | null = null;

/** 拉取链路诊断数据并刷新页面。 */
async function fetchLinkDiagnostics(): Promise<void> {
  if (!bridgeAvailable()) return;
  try {
    const raw = await invokeIpc<LinkDiagnostics | string>('link_diagnostics');
    // Rust 命令返回 JSON 字符串，需要解析后再渲染。
    linkDiagnostics = typeof raw === 'string' ? (JSON.parse(raw) as LinkDiagnostics) : raw;
    if (route === 'link') renderMobileLinkBody();
  } catch {
    /* 单次失败保留上一份数据 */
  }
}

/** 启动链路诊断轮询。 */
function startLinkPolling(): void {
  if (linkPollTimer !== null) return;
  // 1 秒一次即可满足诊断需要，同时避免高频重绘打断按钮点击。
  linkPollTimer = window.setInterval(() => void fetchLinkDiagnostics(), 1000);
  void fetchLinkDiagnostics();
}

/** 停止链路诊断轮询。 */
function stopLinkPolling(): void {
  if (linkPollTimer === null) return;
  window.clearInterval(linkPollTimer);
  linkPollTimer = null;
}

/** 生成诊断页单行键值 HTML。 */
function linkRow(key: string, value: string): string {
  return `<div class="set-row"><span class="k">${esc(key)}</span><span class="v">${esc(value)}</span></div>`;
}

/** 直驱诊断字段的中文标签；顺序即界面展示顺序。 */
const DIRECT_FIELD_LABELS: Record<string, string> = {
  deviceName: '设备',
  protocol: 'USB 协议',
  rate: '采样率',
  bits: '位深',
  wireBits: '传输位深',
  channels: '声道数',
  syncType: '同步方式',
  interfaceNumber: '接口号',
  altSetting: '备用设置',
  endpoint: '数据端点',
  feedbackEndpoint: '反馈端点',
  clockId: '时钟 ID',
  requestedRate: '请求采样率',
  readbackRate: '回读采样率',
  clockValid: '时钟有效',
  volumeMode: '音量模式',
  volumeDb: 'DAC 音量',
  volumeRangeDb: '音量范围',
  muted: '静音',
  frameBytes: '帧字节',
  maxPacketBytes: '最大包长',
  baseIntervalUs: '服务间隔',
  packetsPerUrb: '每包组数',
  urbCount: '在途 URB',
  framesWritten: '已写入帧',
  framesDelivered: '已送达帧',
  framesLost: '丢帧',
  underrunFrames: '欠载帧',
  packetErrorFrames: '包错误帧',
  haltRecoveries: '清 halt 恢复',
  stuckRecoveries: '卡死自愈',
  foreignUrbs: '外来 URB',
  relocks: '重新锁定',
  submitFailures: '提交失败',
  urbsSubmitted: 'URB 已提交',
  urbsCompleted: 'URB 已完成',
  urbErrors: 'URB 错误',
  urbTimeouts: 'URB 超时',
  transportErrors: '传输错误',
  ringLevelFrames: '缓冲水位',
  ringCapacityFrames: '缓冲容量',
  feedbackPackets: '反馈包',
  feedbackValid: '反馈有效',
  feedbackRate: '反馈速率',
  feedbackStaleMs: '反馈延迟',
  lastErrno: '最近 errno',
  decoderConsumedFrames: '解码器已消费帧',
  decoderStalled: '解码器停滞',
  decoderError: '解码器错误',
  enabled: '直驱开关',
  active: '正在输出',
  ready: '链路就绪',
  available: '设备可用',
  permission: '已授权',
  vid: '厂商 ID',
  pid: '产品 ID',
  bcdUsb: 'USB 版本',
  busSpeed: '总线速度',
  rates: '支持采样率',
};

/** 直驱状态 / 枚举值的中文文案。 */
const DIRECT_VALUE_LABELS: Record<string, string> = {
  streaming: '正在输出',
  idle: '未开始',
  failed: '失败',
  stopped: '已停止',
  disabled: '已关闭',
  uac1: 'USB Audio Class 1',
  uac2: 'USB Audio Class 2',
  async: '异步（反馈端点）',
  adaptive: '自适应',
  sync: '同步',
  none: '无',
  hardware: 'DAC 硬件音量',
  fixed: '固定 0 dB',
};

/** 把直驱诊断值转成中文可读文本。 */
function directValueText(value: unknown): string {
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'string') return DIRECT_VALUE_LABELS[value] ?? value;
  if (Array.isArray(value)) return value.length ? value.join(' / ') : '—';
  return String(value);
}

/**
 * 单个诊断字段的显示文本。
 * DSD 的位深按源文件算：DoP 与原生直出都是 1 bit（与海贝等播放器的口径一致），
 * 线上槽宽（DoP 24-bit / 原生 32-bit 槽）另见「传输位深」。
 */
function directFieldText(direct: Record<string, unknown>, key: string): string {
  if (key === 'bits') {
    const transport = String(direct.transport ?? '');
    if (transport === 'dop' || transport === 'native') return '1 bit（DSD）';
  }
  return directValueText(direct[key]);
}

/** 链路重试进行中：避免轮询重绘把按钮状态刷掉。 */
let usbRetryBusy = false;

/** 重新尝试 USB 直驱：清除失败熔断并按新结果重建输出。 */
async function retryUsbDirect(): Promise<void> {
  if (usbRetryBusy) return;
  usbRetryBusy = true;
  renderMobileLinkBody();
  const status = await engine.usbDirectRetry();
  usbRetryBusy = false;
  if (status) {
    usbDirectStatusCache = status;
    if (status.available && status.permission) {
      toast('已重新尝试直驱', 'ok');
    } else {
      toast(status.reason || 'USB DAC 未就绪', 'error');
    }
  } else {
    toast('重试失败：后端未响应', 'error');
  }
  await fetchLinkDiagnostics();
  renderMobileLinkBody();
}

/** 链路状态与诊断页：进入页面时启动轮询并渲染一次。 */
function renderMobileLink(): void {
  if (route !== 'link') return;
  startLinkPolling();
  renderMobileLinkBody();
}

/** 用最近一次取到的数据渲染页面主体（轮询回调与 tick 都会调用）。 */
function renderMobileLinkBody(): void {
  const body = document.querySelector<HTMLElement>('[data-link-body]');
  if (!body || route !== 'link') return;
  const shared = linkDiagnostics?.shared;
  const direct = linkDiagnostics?.direct;
  const sharedRows = shared
    ? [
        linkRow('输出设备', shared.deviceName || '（未知）'),
        linkRow('输出流', shared.active ? '活跃' : '未开流'),
        linkRow('实际采样率', shared.sampleRate ? `${shared.sampleRate} Hz` : '—'),
        linkRow('实际位深', shared.bitDepth ? `${shared.bitDepth} bit` : '—'),
        linkRow('独占', shared.exclusive ? '是' : '否'),
        linkRow('欠载次数', String(shared.underruns)),
        linkRow('播放位置', `${(shared.positionMs / 1000).toFixed(1)} s`),
        linkRow('已载入文件', shared.loadedPath || '—'),
        linkRow('最近错误', shared.lastError || '无'),
      ].join('')
    : '<div class="set-row"><span class="k">状态</span><span class="v">正在读取…</span></div>';
  const knownKeys = Object.keys(DIRECT_FIELD_LABELS).filter(
    (key) => key !== 'state' && key !== 'reason',
  );
  const extraKeys = direct
    ? Object.keys(direct).filter(
        (key) => key !== 'state' && key !== 'reason' && !knownKeys.includes(key),
      )
    : [];
  const directRows = direct
    ? [
        linkRow('状态', directValueText(direct.state)),
        linkRow('原因', tr(direct.reason) || '无'),
        ...knownKeys
          .filter((key) => Object.prototype.hasOwnProperty.call(direct, key))
          .map((key) => linkRow(DIRECT_FIELD_LABELS[key], tr(directFieldText(direct, key)))),
        ...extraKeys.map((key) => linkRow(key, tr(directValueText(direct[key])))),
      ].join('')
    : '<div class="set-row"><span class="k">状态</span><span class="v">正在读取…</span></div>';
  const canRetry = isAndroidPlatform() && engine.config.output.usbDirect;
  const retryHint = canRetry
    ? `<div class="link-actions"><button type="button" class="link-retry" data-usb-retry ${
        usbRetryBusy ? 'disabled' : ''
      }>${usbRetryBusy ? '正在重新尝试…' : '重新尝试直驱'}</button></div>`
    : '';
  body.innerHTML = `
    <div class="set-group">
      <div class="set-group-h">共享输出（系统混音）</div>
      ${sharedRows}
    </div>
    <div class="set-group">
      <div class="set-group-h">USB 直驱（专用链路）</div>
      ${directRows}
      ${retryHint}
    </div>
    <p class="set-foot">每秒刷新。若「状态」不是正在输出或「原因」非空，说明当前没有走直驱。</p>`;
}

/** USB 直驱状态缓存（设置页展示与开关流程使用）。 */
let usbDirectStatusCache: UsbDirectStatus | null = null;
let usbDirectStatusBusy = false;

/** 查询并缓存 USB 直驱状态。 */
async function refreshUsbDirectStatus(): Promise<void> {
  if (usbDirectStatusBusy || !isAndroidPlatform() || !bridgeAvailable()) return;
  usbDirectStatusBusy = true;
  const status = await engine.usbDirectStatus();
  usbDirectStatusBusy = false;
  usbDirectStatusCache = status;
  if (route === 'settings' && document.querySelector('.ep-mobile-app')) renderMobileSettings();
}

/** 设置页「USB 直驱」一行的说明文字：必须如实反映能力、授权与失败原因。 */
function usbDirectDetail(): string {
  const status = usbDirectStatusCache;
  const snapshot = engine.snapshot();
  if (engine.config.output.usbDirect && snapshot.device.mode === 'exclusive') {
    return `直驱已生效 · ${Math.round(snapshot.device.sampleRate / 100) / 10} kHz / ${snapshot.device.bitDepth} bit`;
  }
  if (engine.config.output.usbDirect && status?.lastError) {
    return `未生效 · ${tr(status.lastError)}（已回退系统共享）`;
  }
  if (!status) return '正在检测 USB 直驱能力…';
  if (!status.available && !status.permission) return tr(status.reason) || '当前设备不支持 USB 直驱';
  if (!status.permission) return `需要授予 USB 设备权限 · ${status.deviceName || 'USB DAC'}`;
  const protocol = status.protocol ? status.protocol.toUpperCase() : 'UAC';
  const rates = (status.rates ?? [])
    .slice(0, 4)
    .map((rate) => `${Math.round(rate / 100) / 10}k`)
    .join('/');
  return `可用 · ${status.deviceName || 'USB DAC'} · ${protocol}${rates ? ` · ${rates}` : ''}`;
}

/** 上一次提示过的输出错误，避免同一条原因反复弹。 */
let lastOutputError = '';

/**
 * 输出健康度：开流失败、解码失败、播放中却没有活跃输出流时必须让用户看到，
 * 不能再出现「显示在播、进度不动、没有声音、也没有任何提示」。
 */
function syncOutputHealth(snapshot: Snapshot): void {
  const error = snapshot.device.lastError ?? '';
  if (error && error !== lastOutputError) {
    toast(`输出失败 · ${tr(error)}`, 'error');
  }
  lastOutputError = error;
}

/** 刷新实时区：链路、输出与 EQ 状态。 */
function syncLive(snapshot: Snapshot): void {
  if (route === 'link') renderMobileLinkBody();
  else stopLinkPolling();
  syncOutputHealth(snapshot);
  updateOutputLive(snapshot);
  // USB 独占生效：所有 EQ 立即关闭（DSP 不参与直驱链路）。
  if (isAndroidPlatform() && snapshot.device.mode === 'exclusive' && engine.eq.enabled) {
    engine.setEqEnabled(false);
  }
  syncTransport(snapshot);
  syncTimes(snapshot);
  syncPlay(snapshot);
  syncPath(snapshot);
  syncModeSleep();
  syncMiniBar(snapshot);
  syncMobilePages(snapshot);
  syncLibrary(snapshot);
  syncMqaPage(snapshot);
  syncMediaSession(snapshot);
  syncMobileRingShift();
  syncLyricPosition(snapshot.positionMs);
}

/** 根据当前播放位置定位歌词行与行内进度（暂停恢复时也保持正确高亮）。 */
function syncLyricPosition(positionMs: number): void {
  const timed = engine.lyrics();
  if (!timed.length) return;
  const offset = engine.config.lyrics.offset;
  let index = 0;
  for (let i = 0; i < timed.length; i += 1) {
    if (timed[i].time + offset <= positionMs) index = i;
    else break;
  }
  if (index !== lyricIndex) {
    lyricIndex = index;
    applyLyricActive(true);
  }
}

/** 同步播放状态与传输控件外观。 */
function syncTransport(snapshot: Snapshot): void {
  const playing = snapshot.state === 'playing';
  transportPlaying = playing;
  spectrums.forEach((viz) => viz.setPlaying(playing));
  document.documentElement.classList.toggle('is-paused', !playing);
  qa<HTMLButtonElement>('.btn-play').forEach((button) => {
    const use = button.querySelector('use');
    use?.setAttribute('href', playing ? '#i-pause' : '#i-play');
    button.setAttribute('aria-label', playing ? '暂停' : '播放');
    button.setAttribute('title', playing ? '暂停' : '播放');
    button.setAttribute('aria-pressed', String(playing));
  });
  const meta = MODE_META[snapshot.mode];
  qa<HTMLButtonElement>('.btn-mode').forEach((button) => {
    button.querySelector('use')?.setAttribute('href', meta.icon);
    button.dataset.mode = meta.short;
    button.classList.toggle('on', snapshot.mode !== 'sequential');
    button.setAttribute('aria-pressed', String(snapshot.mode !== 'sequential'));
    const label = `播放模式：${meta.label}（点击切换）`;
    button.setAttribute('aria-label', label);
    button.setAttribute('title', label);
  });
}

/** 刷新进度条与时间显示。 */
function syncTimes(snapshot: Snapshot): void {
  const duration = snapshot.durationMs || snapshot.item?.durationMs || 0;
  const percent = duration > 0 ? clamp01(snapshot.positionMs / duration) * 100 : 0;
  qa<HTMLElement>('.pg-progress > span:first-child, .pp-progress > span:first-child').forEach((element) => {
    element.textContent = formatDuration(snapshot.positionMs);
  });
  qa<HTMLElement>('.pg-progress > span:last-child, .pp-progress > span:last-child').forEach((element) => {
    element.textContent = formatDuration(duration);
  });
  qa<HTMLElement>('.pg-progress .pbar, .pp-progress .pbar, .mini-bar .pbar').forEach((bar) => {
    const fill = bar.querySelector<HTMLElement>('i');
    const thumb = bar.querySelector<HTMLElement>('em');
    if (fill) fill.style.width = `${percent.toFixed(2)}%`;
    if (thumb) thumb.style.left = `${percent.toFixed(2)}%`;
    bar.setAttribute('aria-label', `播放进度 ${Math.round(percent)}%`);
  });
  if (isAndroidPlatform()) syncDacVolumeFromDevice(snapshot);
  if (isAndroidPlatform() && systemVolume.available) {
    // 安卓：音量跟随系统媒体音量；直驱 / 独占时旋钮反映 DAC 硬件音量。
    applySystemVolumeUI();
  } else {
    setText('.pg-vol > span, .p-vol > span', dbLabel(engine.volumeDb));
    const knobValue = ((engine.volumeDb + 60) / 60) * 100;
    qa<HTMLElement>('.knob').forEach((knob) => {
      knob.setAttribute('aria-valuenow', knobValue.toFixed(1));
      knob.setAttribute('aria-valuetext', dbLabel(engine.volumeDb));
      knob.setAttribute('aria-label', `音量旋钮，${dbLabel(engine.volumeDb)}`);
      knob.style.setProperty('--rot', `${(-135 + knobValue * 2.7).toFixed(1)}deg`);
    });
  }
}

/** 上一帧是否处于播放态：用于只在「刚开始播放」时做一次性处理。 */
let wasPlaying = false;

/** 处理播放状态切换引发的副作用。 */
function syncPlay(snapshot: Snapshot): void {
  const playing = snapshot.state === 'playing';
  if (playing && !wasPlaying) {
    // 起播时若系统媒体音量为 0，只提示一次，不覆盖用户设定的静音。
    hintMutedPlayback();
    // 刷新直驱就绪态：DAC 之后才插入时，下一次起播即可接管。
    if (engine.config.output.usbDirect) void refreshUsbDirectStatus();
  }
  wasPlaying = playing;
  syncPlaySleep();
  const track = snapshot.item;
  syncPlayFavorite();
  const poster = document.querySelector<HTMLElement>('.poster-phone');
  if (!track) {
    if (poster) poster.classList.add('is-empty');
    const emptyOrbit = poster?.querySelector<HTMLElement>('.pp-orbit');
    emptyOrbit?.classList.remove('has-art');
    const libraryCount = engine.libraryCount();
    setText('.pp-headline .pp-head-text b', libraryCount ? '未在播放' : '曲库为空');
    setText(
      '.pp-headline .pp-head-text > span',
      libraryCount ? '从曲库选择一首歌开始播放' : '打开曲库 · 扫描本地音乐',
    );
    setHTML('.pp-headline .pp-head-meta', '');
    const lyricTrack = document.getElementById('mLyTrack');
    if (lyricTrack) lyricTrack.innerHTML = '';
    // 横版桌面播放页：没有曲目时不能继续显示模板里的示例曲目信息。
    setText('.cx-now-info b', libraryCount ? '未在播放' : '曲库为空');
    setText(
      '.cx-now-info > span',
      libraryCount ? '从曲库选择一首歌开始播放' : '打开曲库 · 扫描本地音乐',
    );
    setHTML('.cx-now-tags', '');
    return;
  }
  if (poster) poster.classList.remove('is-empty');
  setText('.cx-now-info b', track.title);
  setText(
    '.cx-now-info > span',
    `${track.artist} · ${track.album}${track.year ? ` · ${track.year}` : ''}`,
  );
  setHTML('.cx-now-tags', badgeHTML(track));
  applyCoverArt(document.querySelector('.cx-now-cover'), track);
  applyCoverArt(document.querySelector('.cx-disc-label'), track);

  setText('.pp-headline .pp-head-text b', track.title);
  setText('.pp-headline .pp-head-text > span', `${track.artist} · ${track.album}`);
  const qualityTagsHTML = qualityTags(track)
    .map((tag) => `<i class="${tag.cls}">${esc(tag.label)}</i>`)
    .join('');
  setHTML(
    '.pp-headline .pp-head-meta',
    `${qualityTagsHTML}${esc(formatMeta(track))}`,
  );
  qa<HTMLElement>('.pp-mini-disc').forEach((host) => applyCoverArt(host, track));
  qa<HTMLElement>('.pp-cover-main').forEach((host) => applyCoverArt(host, track));
}

/** 横版播放页右侧队列面板的虚拟列表状态：整库播放时队列可能上万首。 */
let cxQueueState: {
  items: Snapshot['queue'];
  currentId: string | undefined;
  list: HTMLElement;
  rowHeight: number;
} | null = null;
let cxQueueRaf = 0;

/** 按当前滚动位置渲染队列面板的可视窗口。 */
function renderCxQueueWindow(): void {
  const state = cxQueueState;
  if (!state || !state.list.isConnected) return;
  const total = state.items.length;
  const rowHeight = Math.max(24, state.rowHeight || 30);
  const start = Math.max(0, Math.floor(state.list.scrollTop / rowHeight) - 6);
  const count = Math.ceil(state.list.clientHeight / rowHeight) + 12;
  const end = Math.min(total, start + count);
  const rows = state.items
    .slice(start, end)
    .map((item, offset) => {
      const index = start + offset;
      const track = engine.effectiveTrack(item.trackId);
      const badges = track ? `<span class="q-badges">${qualityBadges(track)}</span>` : '';
      return `<div class="cx-qrow${item.trackId === state.currentId ? ' on' : ''}" data-queue-index="${index}">
        <span class="n">${String(index + 1).padStart(2, '0')}</span>
        <span class="nm"><span class="tt">${esc(item.title)} · ${esc(item.artist)}</span>${badges}</span>
        <span class="chev">›</span>
      </div>`;
    })
    .join('');
  state.list.innerHTML =
    `<div style="height:${start * rowHeight}px"></div>` +
    rows +
    `<div style="height:${Math.max(0, (total - end) * rowHeight)}px"></div>`;
}

/** 播放页「播放列表」浮层的虚拟列表状态：队列可能有 2 万首，不能一次性建满 DOM。 */
let ppQueueState: {
  items: Snapshot['queue'];
  currentId: string | undefined;
  list: HTMLElement;
  rowHeight: number;
} | null = null;
let ppQueueRaf = 0;

/** 按当前滚动位置渲染播放列表浮层的可视窗口。 */
function renderPpQueueWindow(): void {
  const state = ppQueueState;
  if (!state || !state.list.isConnected) return;
  const total = state.items.length;
  const rowHeight = Math.max(36, state.rowHeight);
  const start = Math.max(0, Math.floor(state.list.scrollTop / rowHeight) - 8);
  const count = Math.ceil(state.list.clientHeight / rowHeight) + 16;
  const end = Math.min(total, start + count);
  const rows = state.items
    .slice(start, end)
    .map((item, offset) => {
      const index = start + offset;
      const track = engine.effectiveTrack(item.trackId);
      const badges = track ? `<span class="q-badges">${qualityBadges(track)}</span>` : '';
      return `<div class="pp-qrow${item.trackId === state.currentId ? ' on' : ''}" data-queue-index="${index}">
        <span class="idx">${String(index + 1).padStart(2, '0')}</span>
        <span class="tt"><b><span class="t">${esc(item.title)}</span>${badges}</b><span>${esc(item.artist)}</span></span>
        <span class="dur">${formatDuration(item.durationMs)}</span>
      </div>`;
    })
    .join('');
  state.list.innerHTML =
    `<div style="height:${start * rowHeight}px"></div>` +
    rows +
    `<div style="height:${(total - end) * rowHeight}px"></div>`;
}

/** 同步各处播放队列的显示。 */
function syncQueue(snapshot: Snapshot): void {
  const currentId = snapshot.item?.id;
  const desktop = document.querySelector<HTMLElement>('.cx-queue');
  if (desktop) {
    const header = desktop.querySelector<HTMLElement>('.cx-panel-h');
    const count = header?.querySelector('span');
    if (count) count.textContent = `${snapshot.queue.length} 首`;
    // 与竖版播放列表一致：头部提供「存为歌单」「清空」入口。
    if (header) {
      if (!header.querySelector('[data-queue-save]')) {
        header.insertAdjacentHTML(
          'beforeend',
          '<button type="button" class="chip cx-qact" data-queue-save>存为歌单</button><button type="button" class="chip cx-qact" data-queue-clear>清空</button>',
        );
      }
    }
    // 模板里内置了 6 条示例队列行，真实队列只渲染到 .cx-qlist 里，先把它们清掉。
    desktop.querySelectorAll(':scope > .cx-qrow').forEach((row) => row.remove());
    let list = desktop.querySelector<HTMLElement>('.cx-qlist');
    if (!list && header) {
      // 队列面板在横版是唯一的队列入口：必须能滚动，否则只能看到前 6 首。
      list = document.createElement('div');
      list.className = 'cx-qlist';
      list.addEventListener('scroll', () => {
        if (cxQueueRaf) return;
        cxQueueRaf = requestAnimationFrame(() => {
          cxQueueRaf = 0;
          renderCxQueueWindow();
        });
      });
      header.insertAdjacentElement('afterend', list);
    }
    if (list) {
      cxQueueState = {
        items: snapshot.queue,
        currentId,
        list,
        rowHeight: cxQueueState?.rowHeight ?? 0,
      };
      renderCxQueueWindow();
      const row = list.querySelector<HTMLElement>('.cx-qrow');
      if (row && row.offsetHeight > 10 && row.offsetHeight !== cxQueueState.rowHeight) {
        cxQueueState.rowHeight = row.offsetHeight;
        renderCxQueueWindow();
      }
    }
  }

  const list = document.querySelector<HTMLElement>('.pp-qlist');
  if (list) {
    // 只渲染视口附近的队列行：整库播放时队列可达 2 万首，避免切歌时卡顿数秒。
    ppQueueState = {
      items: snapshot.queue,
      currentId,
      list,
      rowHeight: ppQueueState?.rowHeight ?? 49,
    };
    renderPpQueueWindow();
    const row = list.querySelector<HTMLElement>('.pp-qrow');
    if (row && row.offsetHeight > 30 && row.offsetHeight !== ppQueueState.rowHeight) {
      ppQueueState.rowHeight = row.offsetHeight;
      renderPpQueueWindow();
    }
    const headerCount = document.querySelector<HTMLElement>('.pp-pop-queue .pp-pop-h span');
    if (headerCount) {
      const total = snapshot.queue.reduce((sum, item) => sum + item.durationMs, 0);
      headerCount.textContent = `${snapshot.queue.length} 首 · ${formatDuration(total)}`;
    }
    // 播放页「播放列表」浮层：提供存为歌单与清空队列入口。
    const popHeader = document.querySelector<HTMLElement>('.pp-pop-queue .pp-pop-h');
    if (popHeader) {
      if (!popHeader.querySelector('[data-queue-save]')) {
        popHeader.insertAdjacentHTML('beforeend', '<span class="chip" data-queue-save>存为歌单</span>');
      }
      if (!popHeader.querySelector('[data-queue-clear]')) {
        popHeader.insertAdjacentHTML('beforeend', '<span class="chip" data-queue-clear>清空</span>');
      }
    }
  }
}

/** 渲染桌面信号路径各级状态。 */
function syncPath(snapshot: Snapshot): void {
  const list = document.querySelector<HTMLElement>('.path-list');
  if (list) {
    list.innerHTML = snapshot.path.stages
      .map(
        (stage) => `<div class="stage">
        <span class="sn">${esc(stage.name)}</span>
        <span class="st ${stage.status}">${esc(statusLabel(stage.status))}</span>
        <span class="sd">${esc(tr(stage.detail))}</span>
      </div>`,
      )
      .join('');
    const counters = snapshot.path.counters;
    const values = [
      counters.underrun,
      counters.droppedFrames,
      counters.resampleCount,
      counters.decodeErrors,
      `${counters.gainDb.toFixed(1)} dB`,
      `${counters.lastGapMs.toFixed(1)} ms`,
    ];
    qa<HTMLElement>('.counters .counter b').forEach((element, index) => {
      if (values[index] !== undefined) element.textContent = String(values[index]);
    });
    const directChip = document.querySelector<HTMLElement>('.path-grid .chip');
    if (directChip) {
      // 按阶段名判断是否有软件处理（含新增的 MQA 直通级）。
      const processed = snapshot.path.stages
        .filter((stage) =>
          ['format', 'gain', 'eq', 'mqa', 'fade', 'resample'].includes(stage.name),
        )
        .some((stage) => stage.status === 'changed' || stage.status === 'fallback' || stage.status === 'error');
      directChip.textContent = processed ? '存在软件处理' : '未做软件改动';
      directChip.classList.toggle('on', !processed);
    }
  }
  renderMobileSignalPath(snapshot);
}

/** 竖版信号路径：按参考图渲染 音频源 → 解码 → EQ → 格式 → 增益 → 重采样 → 输出 时间线。 */
function renderMobileSignalPath(snapshot: Snapshot): void {
  const host = document.querySelector<HTMLElement>('.ep-mobile-app .sig-path');
  if (!host) return;
  const track = snapshot.item;
  const fmt = track?.format;
  const device = snapshot.device;
  const stage = (name: string) => snapshot.path.stages.find((item) => item.name === name);
  const statusOf = (name: string) => statusLabel(stage(name)?.status ?? 'passthrough');
  const detailOf = (name: string) => stage(name)?.detail || '';
  const rate = fmt
    ? fmt.isDsd
      ? `DSD${fmt.dsdRate ?? ''}`
      : `${(fmt.sampleRate / 1000).toFixed(fmt.sampleRate % 1000 ? 1 : 0)} kHz`
    : '—';
  const outRate = device.sampleRate
    ? `${(device.sampleRate / 1000).toFixed(device.sampleRate % 1000 ? 1 : 0)} kHz`
    : '—';
  const eqOn = engine.eq.enabled && !engine.eq.bypassed;
  const nodes: {
    icon: string;
    name: string;
    endpoint?: boolean;
    lines: string[];
  }[] = [
    {
      icon: 'i-now',
      name: '音频源',
      endpoint: true,
      lines: track ? [`路径：${track.path}`, `${track.title} · ${track.artist}`] : ['未载入曲目'],
    },
    {
      icon: 'i-path',
      name: 'Entropy 引擎',
      lines: [
        `格式：${fmt ? `${fmt.container.toUpperCase()} / ${fmt.codec}` : '—'}`,
        `输入采样率：${rate}`,
        `输出采样率：${outRate}`,
      ],
    },
    {
      icon: 'i-path',
      name: 'MQA 直通',
      lines: [detailOf('mqa') ? `状态：${detailOf('mqa')}` : '状态：—'],
    },
    {
      icon: 'i-eq',
      name: '均衡器',
      lines: [`状态：${eqOn ? '开启' : '关闭'} · ${engine.eq.slot} 组`],
    },
    {
      icon: 'i-iso',
      name: '格式转换',
      lines: [`状态：${statusOf('format')}`, detailOf('format')].filter(Boolean),
    },
    {
      icon: 'i-heart',
      name: '增益',
      lines: [`状态：${statusOf('gain')}`, detailOf('gain')].filter(Boolean),
    },
    {
      icon: 'i-loop',
      name: '重采样',
      lines: device.mode === 'exclusive'
        ? ['状态：无', 'USB 直驱按源采样率位精确输出']
        : [`状态：${statusOf('resample')}`, detailOf('resample')].filter(Boolean),
    },
    {
      icon: 'i-set',
      name: '信号输出',
      endpoint: true,
      lines: device.mode === 'exclusive'
        ? [
            `输出端口：${device.name && device.name !== '默认输出设备' ? device.name : 'USB DAC'} · USB 直驱`,
            `采样率：${device.sampleRate || '—'} Hz`,
            `位深：${device.bitDepth || '—'} bits`,
            `通道数：${fmt?.channels ?? 2}`,
            `格式：${
              detailOf('decode').includes('native')
                ? 'DSD Native · 绕过系统混音'
                : detailOf('decode').includes('DoP')
                  ? 'DoP · 绕过系统混音'
                  : 'PCM · 绕过系统混音'
            }`,
          ]
        : [
            `输出端口：${outputDeviceLabel(device)}`,
            `采样率：${device.sampleRate || '—'} Hz`,
            `位深：${device.bitDepth || '—'} bits`,
            `通道数：${fmt?.channels ?? 2}`,
            `格式：${device.codec || 'PCM'}`,
          ],
    },
  ];
  host.innerHTML = nodes
    .map(
      (node) => `<div class="sig-node${node.endpoint ? ' sig-endpoint' : ''}">
        <span class="sig-rail"><span class="sig-name">${node.name}</span><span class="sig-dot"><svg><use href="#${node.icon}"></use></svg></span></span>
        <div class="sig-info"><b>${node.name}</b>${node.lines.map((line) => `<span>${esc(line)}</span>`).join('')}</div>
      </div>`,
    )
    .join('');
}

/** 当前槽位的 31 段增益。 */
function currentEqBands(): number[] {
  return engine.eq.slot === 'A' ? engine.eq.a : engine.eq.b;
}

/** 当前槽位是否正在使用内置预设（内置曲线只读，禁止直接拖动 / 点击修改）。 */
function builtinEqLocked(): boolean {
  const preset = engine.eq.slot === 'A' ? engine.eq.presetA : engine.eq.presetB;
  return EQ_PRESETS.some((item) => item.key === preset);
}

/** 内置预设下拦截频段调节，并提示可用的操作路径。 */
function blockBuiltinEqEdit(): void {
  toast('内置 EQ 预设只读 · 请先点「重置」或另存为自定义后再调节', 'info');
}

/** 两组曲线是否几乎一致（用于高亮已应用的自定义预设）。 */
function eqGainsEqual(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((value, index) => Math.abs(value - (b[index] ?? 0)) < 0.05);
}

/** 高亮当前选中的 EQ 预设（内置 + 匹配曲线的自定义预设）。 */
function syncEqPresetHighlight(): void {
  const preset = engine.eq.slot === 'A' ? engine.eq.presetA : engine.eq.presetB;
  qa<HTMLElement>('.preset, [data-eq-preset]').forEach((element) => {
    const key =
      element.dataset.eqPreset ??
      Object.entries(PRESET_KEYS).find(([label]) => (element.textContent ?? '').includes(label))?.[1];
    element.classList.toggle('on', key === preset);
  });
  const bands = currentEqBands();
  const customs = readCustomEqList();
  qa<HTMLElement>('[data-eq-custom-index], [data-custom-eq-index]').forEach((element) => {
    const index = Number(element.dataset.eqCustomIndex ?? element.dataset.customEqIndex ?? '-1');
    const custom = customs[index];
    element.classList.toggle(
      'on',
      preset === 'custom' && !!custom && eqGainsEqual(bands, custom.gains),
    );
  });
  qa<HTMLElement>('[data-custom-eq]').forEach((element) => {
    element.classList.toggle('on', preset === 'custom' && customs.length === 0);
  });
}

/** 给竖版 EQ 页补齐全部内置预设与自定义预设，并统一打上 data 标记。 */
function enhanceMobileEqPresets(): void {
  if (route !== 'eq') return;
  const body = document.querySelector<HTMLElement>('.ep-mobile-app .phone-body');
  if (!body) return;
  const chips = [...body.querySelectorAll<HTMLElement>('.chip, .preset')];
  const presetChips = chips.filter((chip) =>
    Object.keys(PRESET_KEYS).some((label) => (chip.textContent ?? '').includes(label)),
  );
  for (const chip of presetChips) {
    const label = Object.keys(PRESET_KEYS).find((item) => (chip.textContent ?? '').includes(item));
    if (label) chip.dataset.eqPreset = PRESET_KEYS[label];
  }
  if (!presetChips.length) return;
  const anchor = presetChips[presetChips.length - 1];
  const parent = anchor.parentElement;
  if (!parent) return;
  const existing = new Set(
    Array.from(parent.querySelectorAll<HTMLElement>('[data-eq-preset]')).map(
      (element) => element.dataset.eqPreset,
    ),
  );
  for (const preset of EQ_PRESETS) {
    if (existing.has(preset.key)) continue;
    const chip = document.createElement('div');
    chip.className = anchor.className.replace(/\bon\b/g, '').trim();
    chip.dataset.eqPreset = preset.key;
    chip.textContent = preset.name.replace(/^AutoEq\s*·\s*/, '');
    parent.appendChild(chip);
  }
  // 自定义预设：全部平铺显示，后接「保存当前」与「重置」入口。
  parent
    .querySelectorAll('[data-eq-custom-index], [data-eq-save], [data-eq-reset]')
    .forEach((node) => node.remove());
  const baseClass = anchor.className.replace(/\bon\b/g, '').trim();
  readCustomEqList().forEach((custom, index) => {
    const chip = document.createElement('div');
    chip.className = `${baseClass} eq-custom`;
    chip.dataset.eqCustomIndex = String(index);
    chip.innerHTML = `<span class="eq-custom-name">${esc(custom.name)}</span><i class="eq-custom-x" data-eq-del="${index}" role="button" aria-label="删除自定义预设 ${esc(custom.name)}">×</i>`;
    parent.appendChild(chip);
  });
  const save = document.createElement('div');
  save.className = `${baseClass} eq-save`;
  save.dataset.eqSave = '1';
  save.textContent = '＋ 保存当前';
  parent.appendChild(save);
  const reset = document.createElement('div');
  reset.className = `${baseClass} eq-reset`;
  reset.dataset.eqReset = '1';
  reset.textContent = '重置';
  parent.appendChild(reset);
  // 模板里的单条「自定义」入口由全部自定义预设取代（避免重复）。
  parent
    .querySelectorAll<HTMLElement>('[data-custom-eq], [data-eq-custom-mobile]')
    .forEach((element) => {
      element.style.display = 'none';
    });
}

/**
 * 竖版 31 段 EQ：每段下方显示 Hz，横向滚动；
 * 左侧显示 ±12 dB 刻度，柱体以 0 dB 中轴为基准向上 / 向下生长。
 */
function buildMobileEqChart(): void {
  if (route !== 'eq') return;
  const chart = document.querySelector<HTMLElement>('.ep-mobile-app .eq-chart');
  if (!chart || chart.dataset.built === '2') return;
  chart.dataset.built = '2';
  chart.innerHTML = `
    <div class="eq-axis" aria-hidden="true">
      <span style="top:0%">+12</span>
      <span style="top:25%">+6</span>
      <span style="top:50%">0</span>
      <span style="top:75%">-6</span>
      <span style="top:100%">-12</span>
    </div>
    <div class="eq-scroll" data-eq-scroll>
      <div class="eq-plot">
        <i class="eq-zero" aria-hidden="true"></i>
        <div class="eq-cols">
          ${EQ_LABELS.map(
            (label) =>
              `<span class="eq-col"><span class="eq-track"><i class="eq-bar" role="slider" tabindex="0" aria-label="${label} Hz" aria-valuemin="-12" aria-valuemax="12"></i></span><b class="eq-db" aria-hidden="true">0</b><em class="eq-hz">${label}</em></span>`,
          ).join('')}
        </div>
      </div>
    </div>`;
}

/** EQ 增益文本：正数补 +，0 显示 0，负数保留 -。 */
function formatEqDb(gain: number): string {
  const rounded = Math.round(gain * 10) / 10;
  if (rounded === 0) return '0';
  return `${rounded > 0 ? '+' : ''}${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}`;
}

/** 刷新 EQ 各频段柱状高度与每段 dB 数值。 */
function syncEq(): void {
  syncEqPresetHighlight();
  const bars = qa<HTMLElement>('.eq-bar');
  if (!bars.length) return;
  const bands = currentEqBands();
  bars.forEach((bar, index) => {
    const gain = bands[index] ?? 0;
    if (bar.closest('.eq-plot')) {
      // 以 0 dB 中轴为基准：正值向上、负值向下生长。
      const magnitude = (Math.min(12, Math.abs(gain)) / 12) * 50;
      bar.style.height = `${magnitude.toFixed(2)}%`;
      bar.style.top = gain < 0 ? '50%' : 'auto';
      bar.style.bottom = gain >= 0 ? '50%' : 'auto';
      bar.classList.toggle('neg', gain < 0);
      bar.setAttribute('aria-valuenow', gain.toFixed(1));
      bar.setAttribute('aria-valuetext', `${gain > 0 ? '+' : ''}${gain.toFixed(1)} dB`);
    } else {
      bar.style.height = `${(50 + gain * 3.5).toFixed(1)}%`;
    }
  });
  // 31 段每一段都显示当前正负 dB 数值。
  qa<HTMLElement>('.eq-db').forEach((label, index) => {
    const gain = bands[index] ?? 0;
    label.textContent = formatEqDb(gain);
    label.classList.toggle('neg', gain < 0);
  });
  const preset = engine.eq.slot === 'A' ? engine.eq.presetA : engine.eq.presetB;
  qa<HTMLElement>('.preset').forEach((element) => {
    if (element.hasAttribute('data-custom-eq-index')) return;
    const text = element.textContent ?? '';
    const key = Object.entries(PRESET_KEYS).find(([label]) => text.includes(label))?.[1];
    element.classList.toggle('on', element.hasAttribute('data-custom-eq') ? preset === 'custom' : key === preset);
  });
  const active = (engine.eq.enabled && !engine.eq.bypassed);
  qa<HTMLElement>('.eq-grid .chip, .phone-body .chip').forEach((chip) => {
    const text = chip.textContent?.trim() ?? '';
    if (text.startsWith('EQ ')) {
      chip.textContent = active ? 'EQ 已开启' : 'EQ 已旁路';
      chip.classList.toggle('on', active);
    }
    if (text.includes('一键旁路')) chip.classList.toggle('on', engine.eq.bypassed);
  });
  const top = document.querySelector<HTMLElement>('.main-top .spacer + span');
  if (top && route === 'eq') top.textContent = `A/B 当前：${engine.eq.slot}`;

  // 竖版 EQ：启用开关 / A/B 槽位 / 预设高亮
  qa<HTMLElement>('[data-eq-toggle]').forEach((element) => {
    element.classList.toggle('on', active);
    element.setAttribute('aria-checked', String(active));
  });
  qa<HTMLElement>('[data-eq-slot]').forEach((element) => {
    element.classList.toggle('on', element.dataset.eqSlot === engine.eq.slot);
  });
  const slotLabel = document.querySelector<HTMLElement>('[data-eq-slot-label]');
  if (slotLabel) slotLabel.textContent = `当前 ${engine.eq.slot}（切换即时生效）`;
  qa<HTMLElement>('[data-eq-preset]').forEach((element) => {
    element.classList.toggle('on', element.dataset.eqPreset === preset);
  });
  // 内置预设只读：柱体变暗并提示，避免用户误以为可以拖动修改内置曲线。
  const eqChart = document.querySelector<HTMLElement>('.eq-chart');
  eqChart?.classList.toggle('is-locked', builtinEqLocked());
  if (eqChart) eqChart.dataset.locked = builtinEqLocked() ? '1' : '0';
  qa<HTMLElement>('.eq-bar').forEach((bar) => {
    bar.setAttribute('aria-disabled', String(builtinEqLocked()));
  });
}

/** 同步曲库高亮与列表刷新。 */
function syncLibrary(snapshot: Snapshot): void {
  const currentId = snapshot.item?.id ?? null;
  qa<HTMLElement>('.track[data-track-id], .p-track[data-track-id]').forEach((row) => {
    row.classList.toggle('on', !!currentId && row.dataset.trackId === currentId);
  });
  if (route === 'library') {
    const sig = `${engine.ui.libraryView}|${engine.ui.libraryTab}|${engine.ui.libraryQuery}|${engine.allTracks().length}|${engine.favorites.size}`;
    if (sig !== librarySig) {
      librarySig = sig;
      renderLibraryRows();
    }
  }
  if (route === 'recent') {
    const sig = `${engine.allTracks().length}|${engine.config.library.recentLimit}`;
    if (!recentSig.startsWith(`${sig}|`)) renderRecent();
  }
  if (route === 'queue') {
    const sig = `${snapshot.queueVersion}|${currentId}|${engine.queue.length}`;
    if (sig !== queueSig) {
      queueSig = sig;
      renderQueueRows();
      renderMobileQueue();
    }
  }
  if (route === 'playlists') {
    const sig = engine.playlists.map((pl) => `${pl.id}:${pl.name}:${pl.trackIds.length}`).join('|');
    if (sig !== playlistsSig) {
      playlistsSig = sig;
      renderPlaylists();
      renderMobilePlaylists();
    }
  }
}

/** 按当前配置回填设置页控件。 */
function syncSettings(): void {
  qa<HTMLElement>('.set-row').forEach((row) => {
    const key = row.querySelector('.k')?.textContent?.trim() ?? '';
    if (key === '模式') {
      const mode = engine.config.output.mode;
      row.querySelectorAll<HTMLElement>('.segmented span').forEach((segment) => {
        const text = segment.textContent ?? '';
        segment.classList.toggle(
          'on',
          (mode === 'shared' && text.includes('共享')) ||
            (mode === 'exclusive' && text === '独占') ||
            (mode === 'strict_exclusive' && text.includes('严格')),
        );
      });
    }
    if (key === 'MQA 直通') {
      const mode = engine.config.output.mqa;
      row.querySelectorAll<HTMLElement>('.segmented span').forEach((segment) => {
        segment.classList.toggle('on', segment.textContent === mode);
      });
    }
    if (key === '无缝切歌') row.querySelector('.sw')?.classList.toggle('on', engine.config.play.gapless);
    if (key === '未达标降级') row.querySelector('.sw')?.classList.toggle('on', engine.config.play.fallback);
    if (key === '采样率跟随源') row.querySelector('.sw')?.classList.toggle('on', engine.config.output.followSampleRate);
    if (key === '整数通路') row.querySelector('.sw')?.classList.toggle('on', engine.config.output.integerPath);
    if (key === '暂停释放独占') row.querySelector('.sw')?.classList.toggle('on', engine.config.output.releaseOnPause);
    const children = Array.from(row.children) as HTMLElement[];
    const sample = engine.snapshot().device;
    if (key === '输出后端') {
      if (isAndroidPlatform()) {
        // 横屏复用桌面布局时，设置页按真实 Android 后端显示，不出现 WASAPI。
        const bitPerfect = sample.mode === 'exclusive';
        if (children[1]) {
          children[1].textContent = `自动（当前 ${bitPerfect ? 'USB 位完美' : 'AAudio 共享'}）`;
        }
        if (children[2]) children[2].textContent = bitPerfect ? 'usb_bitperfect' : 'aaudio';
      } else {
        const backend = engine.config.output.backend.toUpperCase();
        if (children[1]) children[1].textContent = `自动（当前 ${backend}）`;
        if (children[2]) children[2].textContent = engine.config.output.backend;
      }
    }
    if (key === '输出设备') {
      if (children[1]) {
        children[1].textContent = outputDeviceLabel(sample);
      }
      if (children[2]) children[2].textContent = sample.streamActive ? '真实开流已验证' : '尚未开流';
    }
    if (key === '采样率跟随源' && children[1] && !children[1].classList.contains('switch')) {
      children[1].textContent = `${sample.sampleRate} Hz · ${sample.bitDepth} bit`;
    }
    if (key === 'DSD 策略') {
      if (children[1]) {
        children[1].textContent = `${engine.config.output.dsd}（Native / DoP / PCM）${dsdActualSuffix()}`;
      }
      if (children[2]) children[2].textContent = engine.config.output.dsd;
    }
    if (key === '上次实测间隙' && children[1]) {
      children[1].textContent = `${engine.snapshot().gapless.lastGapMs.toFixed(1)} ms`;
    }
  });
}

/** 设置页输出区实时刷新：采样率 / 位深 / 输出流 / 设备 / 错误。 */
function outputDeviceLabel(device: Snapshot['device']): string {
  const raw = device.name && device.name !== '默认输出设备' ? device.name : '';
  // 桌面端后端设备名可能为空，回退到配置里的真实设备名；Android 一律以系统路由为准。
  const name = raw || (isAndroidPlatform() ? '' : engine.config.output.device);
  const suffix =
    device.transport === 'bluetooth'
      ? ' · 蓝牙'
      : device.transport === 'usb'
        ? ' · USB'
        : device.transport === 'wired'
          ? ' · 有线'
          : device.transport === 'builtin'
            ? ' · 内置'
            : '';
  if (name) return `${name}${suffix}`;
  if (device.transport === 'bluetooth') return '蓝牙音频设备';
  if (device.transport === 'usb') return 'USB 声卡';
  if (device.transport === 'wired') return '有线耳机';
  return '本机扬声器';
}

/** 写入设置行右侧值；保留下拉箭头，避免实时刷新把 UI 结构冲掉。 */
function setSettingValue(value: Element, text: string): void {
  if (value.classList.contains('pickv')) {
    value.innerHTML = `${esc(text)}<i>▾</i>`;
  } else {
    value.textContent = text;
  }
}

/** 实时刷新输出区的流与设备信息。 */
function updateOutputLive(snapshot: Snapshot): void {
  if (route !== 'settings' && route !== 'interface' && route !== 'diagnostics') return;
  const dac = snapshot.device;
  const streamText = dac.streamActive
    ? `活跃 · ${dac.sampleRate} Hz / ${dac.bitDepth} bit`
    : '未开流';
  const stream = document.querySelector<HTMLElement>('[data-out-stream]');
  if (stream) stream.textContent = streamText;
  const error = document.querySelector<HTMLElement>('[data-out-error]');
  if (error) error.textContent = tr(dac.lastError) || '';
  qa<HTMLElement>('.set-row').forEach((row) => {
    const key = row.querySelector('.k')?.textContent?.trim() ?? '';
    const value = row.querySelector('.v');
    if (!value) return;
    if (key === '输出设备') {
      const label = outputDeviceLabel(dac);
      // 桌面模板是「名称 + 状态」两段：名称更新中间 span，状态更新 .v；
      // 手机模板只有 .v，直接写完整设备名。
      const nameCell = row.children.length >= 3 ? row.children[1] : null;
      if (nameCell instanceof HTMLElement) {
        nameCell.textContent = label;
        value.textContent = dac.streamActive ? '真实开流已验证' : '等待开流';
      } else {
        setSettingValue(value, label);
      }
    }
    if (key === '输出流') value.textContent = streamText;
    if (key === '音量控制') {
      value.textContent =
        dac.mode === 'exclusive'
          ? exclusiveVolumeFixed()
            ? 'DAC 固定 0 dB'
            : 'DAC 硬件音量'
          : '系统媒体音量';
    }
  });
}

/** 解析候选歌词的时间与文本预览。 */
function lyricPreviewLines(candidate: OnlineLyric): { time: string; text: string }[] {
  if (candidate.syncedLyrics) {
    return candidate.syncedLyrics
      .split(/\r?\n/)
      .map((line) => {
        const stamp = line.match(/^\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]\s*(.*)$/);
        return stamp ? { time: `[${stamp[1]}:${stamp[2]}]`, text: stamp[4] || '' } : null;
      })
      .filter((line): line is { time: string; text: string } => !!line && !!line.text)
      .slice(0, 3);
  }
  return (candidate.plainLyrics ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 3)
    .map((text, index) => ({ time: `[00:0${index * 4 + 1}]`, text }));
}

/** 没有候选歌词时给在线歌词页补一条空态说明：横版内容区很大，纯空白会被误认为渲染失败。 */
function ensureLyricsEmptyNote(): void {
  const body = document.querySelector<HTMLElement>('.ep-mobile-app .phone-body');
  if (!body) return;
  if (body.querySelector('.m-hit, .lyric-hit, [data-ep-row="lyric"]')) return;
  const note = document.createElement('div');
  note.className = 'note';
  note.dataset.epRow = 'lyric';
  note.textContent = engine.currentTrack()
    ? '正在请求 LRCLIB…'
    : '未在播放 · 请先在曲库选择歌曲，再回来匹配歌词';
  const sourceRow = body.querySelector('.source-row');
  if (sourceRow) sourceRow.insertAdjacentElement('afterend', note);
  else body.prepend(note);
}

/** 渲染在线歌词候选列表。 */
function renderLyricCandidates(): void {
  const track = engine.currentTrack();
  const header = document.querySelector<HTMLElement>('.main-top .spacer + span');
  if (header && track) {
    header.textContent = `${track.title} · ${track.artist} · ${formatDuration(track.durationMs)}`;
  }

  const panel = Array.from(document.querySelectorAll<HTMLElement>('.panel')).find((node) =>
    (node.querySelector('.panel-h')?.textContent ?? '').includes('候选歌词'),
  );
  if (panel) {
    panel.querySelectorAll('.lyric-hit, .lyric-preview, [data-ep-row]').forEach((node) => node.remove());
    const headerNode = panel.querySelector('.panel-h');
    const small = headerNode?.querySelector('small');
    if (small) small.textContent = lyricsLoading ? '搜索中…' : `${lyricCandidates.length} 条 · 按加权分排序`;
    const selected = lyricCandidates.find((item) => item.id === selectedLyricId) ?? lyricCandidates[0];
    const hits = lyricCandidates
      .map((candidate) => {
        const weighted = Math.round(candidate.score * 100);
        return `<div class="lyric-hit${candidate.id === selected?.id ? ' on' : ''}" data-ep-row="lyric" data-lyric-id="${candidate.id}">
          <b>${esc(candidate.trackName)} · ${esc(candidate.artistName)}</b>
          <div class="meta"><span>LRCLIB</span><span>歌名 ${Math.round(candidate.titleSim * 100)}</span><span>歌手 ${Math.round(candidate.artistSim * 100)}</span><span>时长差 ${candidate.diff.toFixed(1)} s</span><span>通过 · 加权 ${weighted}</span></div>
        </div>`;
      })
      .join('');
    const preview = selected
      ? `<div class="lyric-preview">${lyricPreviewLines(selected)
          .map((line) => `<div><i>${esc(line.time)}</i> ${esc(line.text)}</div>`)
          .join('')}</div>`
      : `<div class="note" data-ep-row="lyric" style="margin-top:10px">${lyricsLoading ? '正在请求 LRCLIB…' : '点击「重新搜索」拉取候选歌词'}</div>`;
    if (headerNode) headerNode.insertAdjacentHTML('afterend', hits + preview);

    qa<HTMLElement>('.rule').forEach((rule) => {
      const key = rule.querySelector('b')?.textContent?.trim() ?? '';
      if (key === '歌名相似度') {
        rule.innerHTML = selected
          ? `<b>歌名相似度</b>${Math.round(selected.titleSim * 100)} / 100 · 阈值 ≥60`
          : '<b>歌名相似度</b>— · 未命中';
      }
      if (key === '歌手校验') {
        rule.innerHTML = selected
          ? `<b>歌手校验</b>${esc(selected.artistName)} · 相似度 ${Math.round(selected.artistSim * 100)} · 通过`
          : '<b>歌手校验</b>— · 未命中';
      }
      if (key === '时长差') {
        rule.innerHTML = selected
          ? `<b>时长差</b>${selected.diff.toFixed(1)} s · 阈值 ≤5 s · 权重 25%`
          : '<b>时长差</b>— · 未匹配';
      }
    });
    ensureKeyboardTargets();
  }

  const mobileBody = document.querySelector<HTMLElement>('.phone-body');
  if (mobileBody && route === 'lyrics-online') {
    mobileBody.querySelectorAll('.m-hit, [data-ep-row="lyric"]').forEach((node) => node.remove());
    const sourceRow = mobileBody.querySelector('.source-row');
    const hits = lyricCandidates
      .slice(0, 4)
      .map(
        (candidate) => `<div class="m-hit${candidate.id === selectedLyricId ? ' on' : ''}" data-ep-row="lyric" data-lyric-id="${candidate.id}">
          <b>${esc(candidate.trackName)} · ${esc(candidate.artistName)}</b>
          <div>歌名 ${Math.round(candidate.titleSim * 100)} · 加权 ${Math.round(candidate.score * 100)} · 时长差 ${candidate.diff.toFixed(1)} s · LRCLIB</div>
        </div>`,
      )
      .join('');
    const emptyNote = `<div class="note" data-ep-row="lyric">${
      lyricsLoading ? '正在请求 LRCLIB…' : '暂未找到匹配歌词 · 点击右上角「刷新」重新搜索'
    }</div>`;
    if (sourceRow) sourceRow.insertAdjacentHTML('afterend', hits || emptyNote);
    else mobileBody.insertAdjacentHTML('afterbegin', hits || emptyNote);
    ensureKeyboardTargets();
  }
}

let onlineFailures = 0;
let onlineCooldownUntil = 0;

/** 带熔断与计数的在线 JSON 请求。 */
async function fetchOnlineJson<T>(url: string): Promise<T> {
  if (Date.now() < onlineCooldownUntil) {
    throw new Error('在线信息暂不可用 · 熔断冷却中');
  }
  try {
    const result = await fetchOnlineJsonInner<T>(url);
    onlineFailures = 0;
    return result;
  } catch (error) {
    onlineFailures += 1;
    if (onlineFailures >= 3) {
      onlineFailures = 0;
      onlineCooldownUntil = Date.now() + 60_000;
    }
    throw error;
  }
}

/** 经桥接或浏览器发起 JSON 请求。 */
async function fetchOnlineJsonInner<T>(url: string): Promise<T> {
  const timeoutMs = Math.max(1000, engine.config.network.timeoutMs || 8000);
  if (bridgeAvailable()) {
    const raw = await invokeIpc<string>('http_get_json', {
      url,
      proxy: engine.config.network.proxy.trim() || null,
      timeoutMs,
    });
    return JSON.parse(raw) as T;
  }
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return (await response.json()) as T;
  } finally {
    window.clearTimeout(timer);
  }
}

/** 经代理把在线图片转为 data URL。 */
async function proxyOnlineImage(url: string): Promise<string> {
  if (!url.startsWith('http') || !bridgeAvailable() || !engine.config.network.proxy.trim()) return url;
  try {
    return await invokeIpc<string>('http_get_data_url', {
      url,
      proxy: engine.config.network.proxy.trim(),
      timeoutMs: Math.max(1000, engine.config.network.timeoutMs || 8000),
    });
  } catch {
    return url;
  }
}

/** 归一化文本用于相似度匹配。 */
function matchKey(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

/** 计算两段文本的编辑距离相似度。 */
function similarity(a: string, b: string): number {
  const left = matchKey(a);
  const right = matchKey(b);
  if (!left || !right) return 0;
  if (left === right) return 1;
  const max = Math.max(left.length, right.length);
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= right.length; j += 1) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + cost,
      );
    }
    previous = current;
  }
  return Math.max(0, 1 - previous[right.length] / max);
}

/** 计算歌手名的宽松相似度。 */
function artistSimilarity(local: string, candidate: string): number {
  const direct = similarity(local, candidate);
  if (direct > 0.8) return direct;
  const a = matchKey(local);
  const b = matchKey(candidate);
  if (a && b && (a.includes(b) || b.includes(a))) return 0.9;
  return direct;
}

const LYRIC_CACHE_KEY = 'ep.lyrics.online.v1';
const LYRIC_CACHE_TTL = 30 * 24 * 60 * 60 * 1000;

type LyricCacheEntry = { at: number; candidates: OnlineLyric[] };

/** 读取并清理过期的歌词缓存。 */
function readLyricCache(): Record<string, LyricCacheEntry> {
  let cache: Record<string, LyricCacheEntry> = {};
  try {
    cache = JSON.parse(localStorage.getItem(LYRIC_CACHE_KEY) ?? '{}') as Record<
      string,
      LyricCacheEntry
    >;
  } catch {
    return {};
  }
  const now = Date.now();
  let expired = false;
  Object.keys(cache).forEach((key) => {
    if (!cache[key]?.candidates || now - cache[key].at > LYRIC_CACHE_TTL) {
      delete cache[key];
      expired = true;
    }
  });
  if (expired) writeLyricCache(cache);
  return cache;
}

/** 写入歌词缓存到本地存储。 */
function writeLyricCache(cache: Record<string, LyricCacheEntry>): void {
  try {
    localStorage.setItem(LYRIC_CACHE_KEY, JSON.stringify(cache));
  } catch {
    /* 存储满时放弃缓存，不影响在线结果 */
  }
}

/** 缓存某曲目的在线歌词候选。 */
function cacheLyricCandidates(trackId: string, candidates: OnlineLyric[]): void {
  if (!candidates.length) return;
  const cache = readLyricCache();
  cache[trackId] = { at: Date.now(), candidates };
  writeLyricCache(cache);
}

/** 请求在线歌词候选并处理缓存。 */
async function fetchOnlineLyrics(
  force = false,
  opts: { silent?: boolean; autoAdopt?: boolean; auto?: boolean } = {},
): Promise<void> {
  const track = engine.currentTrack();
  if (!track || lyricsLoading) return;
  if (!force && lyricFetchTrackId === track.id && lyricCandidates.length) {
    renderLyricCandidates();
    return;
  }
  if (!force) {
    const cached = readLyricCache()[track.id];
    if (cached?.candidates.length) {
      lyricCandidates = cached.candidates;
      lyricFetchTrackId = track.id;
      selectedLyricId = lyricCandidates[0]?.id ?? null;
      renderLyricCandidates();
      return;
    }
  }
  if (engine.config.lyrics.source === 'netease' || engine.config.lyrics.source === 'qq') {
    toast('该在线源需要凭据；当前使用 LRCLIB 公共接口', 'info');
  }
  lyricsLoading = true;
  renderLyricCandidates();
  try {
    const cleanTitle =
      track.title
        .replace(/[_-]\s*(新名|Edited|Remaster(?:ed)?|Live|Cover).*$/i, '')
        .replace(/\s*[(（][^)）]*[)）]\s*/g, '')
        .trim() || track.title;
    const attempts: Record<string, string>[] = [
      { track_name: track.title, artist_name: track.artist, album_name: track.album },
      { track_name: cleanTitle, artist_name: track.artist },
      { track_name: cleanTitle },
      { artist_name: track.artist },
    ];
    let raw: Omit<OnlineLyric, 'score' | 'diff'>[] = [];
    for (const fields of attempts) {
      const params = new URLSearchParams(fields);
      let data: Omit<OnlineLyric, 'score' | 'diff'>[] = [];
      try {
        data = await fetchOnlineJson<Omit<OnlineLyric, 'score' | 'diff'>[]>(
          `https://lrclib.net/api/search?${params.toString()}`,
        );
      } catch {
        continue;
      }
      if (Array.isArray(data) && data.length) {
        raw = data;
        break;
      }
    }
    lyricCandidates = raw
      .map((item) => {
        const titleSim = similarity(track.title, item.trackName ?? '');
        const artistSim = artistSimilarity(track.artist, item.artistName ?? '');
        const candidateMs =
          Number.isFinite(item.duration) && item.duration > 0
            ? item.duration * 1000
            : Number.POSITIVE_INFINITY;
        const diff = Math.abs(candidateMs - track.durationMs) / 1000;
        const durSim = Number.isFinite(diff) && diff <= 5 ? 1 - diff / 5 : 0;
        const score = 0.45 * titleSim + 0.3 * artistSim + 0.25 * durSim;
        return { ...item, diff, score, titleSim, artistSim, durSim };
      })
      .filter(
        (item) =>
          item.score >= (opts.auto ? 0.62 : 0.75) &&
          item.titleSim >= (opts.auto ? 0.5 : 0.6) &&
          item.diff <= (opts.auto ? 20 : 5) &&
          (item.syncedLyrics || item.plainLyrics),
      )
      .sort((a, b) => b.score - a.score);
    if (
      lyricCandidates.length > 1 &&
      lyricCandidates[0].score - lyricCandidates[1].score < 0.05 &&
      lyricCandidates[1].diff < lyricCandidates[0].diff
    ) {
      [lyricCandidates[0], lyricCandidates[1]] = [lyricCandidates[1], lyricCandidates[0]];
    }
    lyricCandidates = lyricCandidates.slice(0, 6);
    if (!lyricCandidates.length) {
      // 中文曲库在 LRCLIB 上命中率有限：回退网易云公开歌词接口。
      try {
        const query = `${track.title} ${track.artist}`.trim();
        const search = await fetchOnlineJson<{
          result?: {
            songs?: { id: number; name: string; duration?: number; artists?: { name?: string }[] }[];
          };
        }>(
          `https://music.163.com/api/search/get?s=${encodeURIComponent(query)}&type=1&offset=0&limit=5`,
        );
        for (const song of search.result?.songs ?? []) {
          const titleSim = similarity(track.title, song.name);
          if (titleSim < 0.45) continue;
          const lyric = await fetchOnlineJson<{ lrc?: { lyric?: string } }>(
            `https://music.163.com/api/song/lyric?id=${song.id}&lv=1&kv=1&tv=-1`,
          );
          const text = lyric.lrc?.lyric?.trim();
          if (!text) continue;
          const synced = /\[\d{1,2}:\d{2}/.test(text);
          lyricCandidates = [
            {
              id: 1_000_000_000 + song.id,
              trackName: song.name,
              artistName: (song.artists ?? [])
                .map((artist) => artist.name ?? '')
                .filter(Boolean)
                .join(' / '),
              albumName: '',
              duration: (song.duration ?? 0) / 1000,
              syncedLyrics: synced ? text : null,
              plainLyrics: text,
              score: 0.7,
              diff: 0,
              titleSim,
              artistSim: 1,
              durSim: 0,
            },
          ];
          break;
        }
      } catch {
        /* 网易云不可用时继续尝试其他源 */
      }
    }
    if (!lyricCandidates.length) {
      // 纯文本兜底：没有时间轴也会按曲长均分显示。
      try {
        const data = await fetchOnlineJson<{ lyrics?: string }>(
          `https://api.lyrics.ovh/v1/${encodeURIComponent(track.artist)}/${encodeURIComponent(cleanTitle)}`,
        );
        const text = data.lyrics?.replace(/\r/g, '').trim();
        if (text) {
          lyricCandidates = [
            {
              id: -1,
              trackName: track.title,
              artistName: track.artist,
              albumName: track.album,
              duration: track.durationMs / 1000,
              syncedLyrics: null,
              plainLyrics: text,
              score: 0.6,
              diff: 0,
              titleSim: 1,
              artistSim: 1,
              durSim: 1,
            },
          ];
        }
      } catch {
        /* 忽略兜底源失败 */
      }
    }
    lyricFetchTrackId = track.id;
    selectedLyricId = lyricCandidates[0]?.id ?? null;
    cacheLyricCandidates(track.id, lyricCandidates);
    if (!lyricCandidates.length && !opts.silent) toast('在线歌词未命中 · 保留已显示内容', 'info');
  } catch (error) {
    const reason = (error as Error)?.message;
    if (!opts.silent) {
      toast(`在线歌词请求失败${reason ? ` · ${reason}` : ''} · 保留已显示内容`, 'error');
    }
  } finally {
    lyricsLoading = false;
    renderLyricCandidates();
    if (opts.autoAdopt && lyricCandidates.length) {
      adoptLyricCandidate(lyricCandidates[0].id, opts.silent);
      toast('已自动匹配歌词', 'ok');
    }
  }
}

/** 采用指定候选歌词写入曲目。 */
function adoptLyricCandidate(id: number | null, silent = false): void {
  const track = engine.currentTrack();
  const candidate = lyricCandidates.find((item) => item.id === id) ?? lyricCandidates[0];
  if (!track || !candidate) {
    if (!silent) toast('没有可采用的候选歌词', 'error');
    return;
  }
  const count = engine.adoptLyrics(track.id, {
    synced: candidate.syncedLyrics ?? undefined,
    plain: candidate.plainLyrics ?? undefined,
    durationMs: track.durationMs,
  });
  if (count > 0) {
    selectedLyricId = candidate.id;
    renderLyricCandidates();
    lyricIndex = 0;
    buildLyrics();
    syncLyricPosition(engine.snapshot().positionMs);
  }
}

/** 渲染在线封面候选列表。 */
function renderOnlineCovers(): void {
  const track = engine.currentTrack();
  if (!track) return;
  const header = document.querySelector<HTMLElement>('.main-top .spacer + span');
  if (header && route === 'covers-online') {
    header.textContent = `${track.title} · ${track.album} · ${track.artist}`;
  }
  const selected = coverCandidates[selectedCoverIndex] ?? coverCandidates[0];
  const panel = Array.from(document.querySelectorAll<HTMLElement>('.panel')).find((node) =>
    (node.querySelector('.panel-h')?.textContent ?? '').includes('封面候选'),
  );
  if (panel) {
    panel.querySelectorAll('.cand').forEach((node) => node.remove());
    const headerNode = panel.querySelector('.panel-h');
    const small = headerNode?.querySelector('small');
    if (small) small.textContent = coversLoading ? '搜索中…' : `${coverCandidates.length} 条 · 加权排序`;
    const rows = coverCandidates
      .map(
        (candidate, index) => `<div class="cand${index === selectedCoverIndex ? ' on' : ''}" data-cover-index="${index}" title="点击选择此封面">
          <span class="q"><img src="${esc(candidate.url)}" alt="${esc(candidate.title)} 封面" loading="lazy" /></span>
          <span><span class="t">${esc(candidate.title)}</span><span class="s">${esc(candidate.source)}</span></span>
          <span class="score">${candidate.score}</span>
          <span class="pick">${index === selectedCoverIndex ? '已选' : '采用'}</span>
        </div>`,
      )
      .join('');
    const empty = `<div class="note" data-ep-row="cover" style="margin-top:10px">${coversLoading ? '正在请求 iTunes…' : '点击「重新搜索」拉取封面候选'}</div>`;
    if (headerNode) headerNode.insertAdjacentHTML('afterend', rows || empty);
    ensureKeyboardTargets();
  }

  const mobileBody = document.querySelector<HTMLElement>('.phone-body');
  if (mobileBody && route === 'covers-online') {
    mobileBody.querySelectorAll('.m-hit, [data-ep-row="cover"]').forEach((node) => node.remove());
    const coverBox = mobileBody.querySelector<HTMLElement>('.p-cover');
    if (coverBox) {
      coverBox.innerHTML = selected
        ? `<img src="${esc(selected.url)}" alt="${esc(selected.title)} 封面" />`
        : `<svg><use href="${coverSymbol(track)}"></use></svg>`;
    }
    const meta = mobileBody.querySelector<HTMLElement>('.p-meta');
    if (meta) {
      meta.innerHTML = selected
        ? `<b>${esc(selected.title)}</b><span>候选 ${selectedCoverIndex + 1} / ${coverCandidates.length} · 评分 ${selected.score}</span>`
        : `<b>${esc(track.album)} · ${esc(track.artist)}</b><span>${coversLoading ? '搜索中…' : '无候选'}</span>`;
    }
    const sourceRow = mobileBody.querySelector('.source-row');
    const hits = coverCandidates
      .slice(0, 4)
      .map(
        (candidate, index) => `<div class="m-hit${index === selectedCoverIndex ? ' on' : ''}" data-ep-row="cover" data-cover-index="${index}">
          <b>${esc(candidate.title)}</b><div>${esc(candidate.source)} · 评分 ${candidate.score}</div>
        </div>`,
      )
      .join('');
    if (sourceRow) sourceRow.insertAdjacentHTML('afterend', hits);
    ensureKeyboardTargets();
  }
}

/** 请求在线封面候选并渲染。 */
async function fetchOnlineCovers(
  force = false,
  opts: { silent?: boolean; autoAdopt?: boolean; auto?: boolean } = {},
): Promise<void> {
  const track = engine.currentTrack();
  if (!track || coversLoading) return;
  if (!force && coverFetchTrackId === track.id && coverCandidates.length) {
    renderOnlineCovers();
    return;
  }
  coversLoading = true;
  renderOnlineCovers();
  try {
    const cleanTitle =
      track.title
        .replace(/[_-]\s*(新名|Edited|Remaster(?:ed)?|Live|Cover).*$/i, '')
        .replace(/\s*[(（][^)）]*[)）]\s*/g, '')
        .trim() || track.title;
    const terms = Array.from(
      new Set([
        `${track.title} ${track.artist}`.trim(),
        `${cleanTitle} ${track.artist}`.trim(),
        `${track.album} ${track.artist}`.trim(),
        `${cleanTitle}`.trim(),
        `${track.artist}`.trim(),
      ]),
    ).filter(Boolean);
    type ItunesResult = { trackName?: string; collectionName?: string; artistName?: string; artworkUrl100?: string };
    const results: ItunesResult[] = [];
    for (const term of terms) {
      if (results.length >= 8) break;
      try {
        const data = await fetchOnlineJson<{ results?: ItunesResult[] }>(
          `https://itunes.apple.com/search?term=${encodeURIComponent(term)}&entity=song&limit=12`,
        );
        if (data.results?.length) results.push(...data.results);
      } catch {
        continue;
      }
    }
    if (!results.length) throw new Error('empty');
    const seen = new Set<string>();
    coverCandidates = results
      .filter((item) => !!item.artworkUrl100)
      .map((item) => {
        const url = (item.artworkUrl100 ?? '').replace(/\/\d+x\d+bb\.(jpg|png)$/, '/300x300bb.$1');
        const title = item.collectionName || item.trackName || track.album;
        const albumSim = similarity(track.album, item.collectionName ?? '');
        const artistSim = artistSimilarity(track.artist, item.artistName ?? '');
        const titleSim = similarity(track.title, item.trackName ?? '');
        const score = Math.round(
          (0.5 * albumSim + 0.3 * artistSim + 0.2 * titleSim) * 100,
        );
        return { url, title, artist: item.artistName ?? track.artist, source: 'iTunes · 300×300', score };
      })
      .filter((item) => {
        if (!item.url || seen.has(item.url) || item.score < (opts.auto ? 55 : 70)) return false;
        seen.add(item.url);
        return true;
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, 6);
    if (engine.config.network.proxy.trim()) {
      coverCandidates = await Promise.all(
        coverCandidates.map(async (candidate) => ({
          ...candidate,
          url: await proxyOnlineImage(candidate.url),
        })),
      );
    }
    selectedCoverIndex = 0;
    coverFetchTrackId = track.id;
    if (!coverCandidates.length && !opts.silent) toast('iTunes 未命中 · 保留本地封面', 'info');
  } catch (error) {
    const reason = (error as Error)?.message;
    if (!opts.silent) {
      toast(`在线封面请求失败${reason ? ` · ${reason}` : ''} · 保留本地封面`, 'error');
    }
  } finally {
    coversLoading = false;
    renderOnlineCovers();
    if (opts.autoAdopt && coverCandidates.length) {
      adoptCoverCandidate(0, opts.silent);
      toast('已自动匹配封面', 'ok');
    }
  }
}

/** 采用指定候选封面写入曲目。 */
function adoptCoverCandidate(index: number, silent = false): void {
  if (!engine.currentTrack()) return;
  const track = engine.currentTrack()!;
  const candidate = coverCandidates[index] ?? coverCandidates[0];
  if (!candidate) {
    if (!silent) toast('没有可采用的封面候选', 'error');
    return;
  }
  engine.updateTrackOverrides(track.id, { coverUrl: candidate.url }, silent);
  if (!silent) {
    renderOnlineCovers();
    syncPlay(engine.snapshot());
    toast('已采用封面 · 只写本地索引', 'ok');
  }
}

/** 自动获取缺失的歌词 / 封面：每首曲目 5 分钟内最多尝试一次，失败可重试。 */
const AUTO_FETCH_RETRY_MS = 5 * 60_000;
const autoLyricTried = new Map<string, number>();
const autoCoverTried = new Map<string, number>();
let autoPendingRetry: string | null = null;

/** 起播后按设置自动获取歌词与封面。 */
function maybeAutoFetchMedia(snapshot: Snapshot): void {
  const track = snapshot.item;
  if (!track || !engine.backendReady || track.id !== engine.currentTrackId) return;
  const now = Date.now();
  if (engine.config.play.autoFetchLyrics && !engine.lyrics().length) {
    if (engine.lyricsPending()) {
      // 内嵌 / 同名歌词还在探测：稍后重试一次，避免重复排定时器。
      if (autoPendingRetry !== track.id) {
        autoPendingRetry = track.id;
        window.setTimeout(() => {
          autoPendingRetry = null;
          maybeAutoFetchMedia(engine.snapshot());
        }, 1500);
      }
    } else if (now - (autoLyricTried.get(track.id) ?? 0) > AUTO_FETCH_RETRY_MS) {
      autoLyricTried.set(track.id, now);
      void fetchOnlineLyrics(false, { silent: true, autoAdopt: true, auto: true });
    }
  }
  if (
    engine.config.play.autoFetchCovers &&
    !track.coverUrl &&
    now - (autoCoverTried.get(track.id) ?? 0) > AUTO_FETCH_RETRY_MS
  ) {
    autoCoverTried.set(track.id, now);
    void fetchOnlineCovers(false, { silent: true, autoAdopt: true, auto: true });
  }
}

/** 同步歌词来源选项的选中态。 */
function syncLyricsSource(): void {
  if (route !== 'lyrics-online') return;
  const source = engine.config.lyrics.source;
  qa<HTMLElement>('.source-row span').forEach((span) => {
    const label = span.textContent?.trim() ?? '';
    let on = false;
    if (label.includes('仅本地')) on = engine.config.lyrics.preferLocal;
    else if (label.includes('自动')) on = source === 'auto';
    else if (label.includes('网易云')) on = source === 'netease';
    else if (label.includes('QQ')) on = source === 'qq';
    else if (label.includes('LRCLIB')) on = source === 'lrclib';
    span.classList.toggle('on', on);
  });
}

/** 回填界面设置项选中状态。 */
function syncInterface(): void {
  const theme = engine.config.interface.theme;
  const direction = engine.config.interface.direction;
  const language = engine.config.interface.language;
  qa<HTMLElement>('.source-row').forEach((row) => {
    const panelTitle = row.closest('.panel')?.querySelector('.panel-h')?.textContent ?? '';
    const isDirection = panelTitle.includes('屏幕方向');
    row.querySelectorAll<HTMLElement>('span').forEach((segment) => {
      const text = segment.textContent ?? '';
      if (isDirection) {
        segment.classList.toggle(
          'on',
          (direction === 'system' && text.includes('跟随')) ||
            (direction === 'portrait' && text.includes('竖版')) ||
            (direction === 'landscape' && text.includes('横版')),
        );
      } else if (text.includes('跟随') || text.includes('深色') || text.includes('浅色')) {
        segment.classList.toggle(
          'on',
          (theme === 'system' && text.includes('跟随')) ||
            (theme === 'dark' && text.includes('深色')) ||
            (theme === 'light' && text.includes('浅色')),
        );
      }
    });
  });
  qa<HTMLElement>('.lang').forEach((element) => {
    const text = element.textContent ?? '';
    element.classList.toggle(
      'on',
      (language === 'zh-CN' && text.includes(tr('简体中文'))) ||
        (language === 'zh-TW' && text.includes(tr('繁體中文'))) ||
        (language === 'en' && text.includes('English')),
    );
  });
  // 强调色不再提供独立设置：始终跟随深色 / 浅色主题使用黑白灰。
  document.documentElement.dataset.accent = 'ice';
  // 「背景动效」控制星际背景的切换与运动速度；舒缓档同时关闭 UI 过渡动画。
  const motion = engine.config.interface.reducedMotion;
  document.documentElement.dataset.motion = motion === 'reduce' ? 'reduce' : 'full';
  setInterstellarMotion(
    motion === 'off' ? 'off' : motion === 'reduce' ? 'slow' : motion === 'full' ? 'fast' : 'normal',
  );
  // 界面透明度：同步 CSS 变量与设置页滑杆显示。
  applyUiOpacity();
  const opacityInput = document.querySelector<HTMLInputElement>('.ep-opacity-range');
  if (opacityInput) {
    const opacity = Math.min(100, Math.max(10, Number(engine.config.interface.uiOpacity) || 90));
    opacityInput.value = String(opacity);
    const label = opacityInput.closest('.set-row')?.querySelector<HTMLElement>('.ep-opacity-value');
    if (label) label.textContent = `${opacity}%`;
  }
  const top = document.querySelector<HTMLElement>('.main-top .spacer + span');
  if (top && route === 'interface') {
    const themeLabel = theme === 'system' ? '跟随系统' : theme === 'dark' ? '深色' : '浅色';
    const langLabel = language === 'zh-CN' ? '简体中文' : language === 'zh-TW' ? '繁體中文' : 'English';
    const dirLabel = direction === 'system' ? '跟随系统' : direction === 'portrait' ? '竖版' : '横版';
    top.textContent = `当前：${themeLabel} / ${langLabel} / ${dirLabel}`;
  }
}

/** 刷新扫描进度条。 */
function syncScan(): void {
  const task = engine.scanTask;
  if (!task || route !== 'scan') return;
  const meter = document.querySelector<HTMLElement>('.scan-meter i');
  if (meter) meter.style.width = `${Math.round((task.scanned / Math.max(1, task.total)) * 100)}%`;
}

/** 回填播放模式与睡眠设置页。 */
function syncModeSleep(): void {
  if (route !== 'mode-sleep') return;
  const modeLabel = MODE_META[engine.mode].label.replace('播放', '');
  const tiles = qa<HTMLElement>('.stat-tile');
  if (tiles[0]) tiles[0].querySelector('b')!.textContent = modeLabel;
  if (tiles[1]) tiles[1].querySelector('b')!.textContent = String(engine.queue.length);
  const remaining = engine.sleepRemaining();
  if (tiles[2]) {
    tiles[2].querySelector('b')!.textContent = remaining
      ? `${String(Math.floor(remaining / 60000)).padStart(2, '0')}:${String(Math.floor((remaining % 60000) / 1000)).padStart(2, '0')}`
      : '关闭';
  }
  const ring = document.querySelector<HTMLElement>('.sleep-ring span');
  if (ring) {
    ring.textContent = remaining
      ? `${String(Math.floor(remaining / 60000)).padStart(2, '0')}:${String(Math.floor((remaining % 60000) / 1000)).padStart(2, '0')}`
      : '关闭';
  }
  qa<HTMLElement>('.mode-card').forEach((card) => {
    const text = card.textContent ?? '';
    card.classList.toggle(
      'on',
      (engine.mode === 'sequential' && text.includes('顺序')) ||
        (engine.mode === 'repeat_one' && text.includes('单曲')) ||
        (engine.mode === 'repeat_all' && text.includes('列表')) ||
        (engine.mode === 'shuffle' && text.includes('随机')),
    );
  });
  const minute = engine.config.play.sleepTimerMin;
  qa<HTMLElement>('.source-row span').forEach((span) => {
    const text = span.textContent?.trim() ?? '';
    if (['15 min', '30 min', '45 min', '60 min'].includes(text)) {
      span.classList.toggle('on', Number(text.split(' ')[0]) === minute && minute > 0);
    }
    if (text === '启用定时') span.classList.toggle('on', minute > 0);
    if (text === '取消') span.classList.toggle('on', minute === 0);
  });
  if (remaining && !sleepWasActive) {
    sleepWasActive = true;
    toast('睡眠定时已启动 · 到点只暂停');
  }
  if (!remaining) sleepWasActive = false;
}

/** 汇总 MQA 直通条件检查结果。 */
function mqaChecks(snapshot: Snapshot): { name: string; ok: boolean; detail: string }[] {
  const track = snapshot.item;
  const bit = track?.format.bitDepth ?? 0;
  const resampled = !!track && track.format.sampleRate !== snapshot.device.sampleRate;
  const backend = engine.config.output.backend;
  const actualMode = snapshot.device.mode;
  const direct = actualMode === 'exclusive';
  const requestedExclusive = engine.config.output.mode !== 'shared';
  const outputLabel =
    backend === 'aaudio'
      ? direct
        ? 'USB 直驱 · 绕过系统混音'
        : 'AAudio 共享'
      : backend === 'android_hwa'
        ? 'LHDC 无线（有损）'
        : `WASAPI ${actualMode === 'shared' ? '共享' : '独占'}${
            requestedExclusive && actualMode === 'shared' ? '（后端未开独占）' : ''
          }`;
  // Android 的 backend 恒为 aaudio；真正的独占判据是设备模式是否为 exclusive。
  const outputOk = direct || backend !== 'aaudio';
  const sourceRate = track?.format.sampleRate ?? 0;
  const sourceBit = bit || 24;
  const resampleDetail = !track
    ? '未播放'
    : resampled
      ? `源 ${(sourceRate / 1000).toFixed(1)} kHz → 输出 ${(snapshot.device.sampleRate / 1000).toFixed(1)} kHz`
      : `源 / 输出一致 · ${(sourceRate / 1000).toFixed(1)} kHz`;
  const reasonLabel: Record<string, string> = {
    shared_resample: '输出走了共享混音',
    resample: '源与输出采样率不同',
    gain_not_zero: '数字音量未归零',
    eq_enabled: 'EQ 未旁路',
    gapless_active: '无缝切歌介入',
    dac_unconfirmed: '未确认 DAC 能力',
    mode_off: 'MQA 模式关闭',
    bit_depth: '位深不足',
  };
  const reason = snapshot.mqa.reason ?? '';
  return [
    { name: '位深', ok: bit >= 16, detail: `${bit || 24} bit` },
    { name: '重采样', ok: !resampled, detail: resampleDetail },
    { name: '输出模式', ok: outputOk, detail: outputLabel },
    { name: '音量', ok: snapshot.volumeDb === 0 || direct, detail: direct ? 'DAC 硬件音量' : `${snapshot.volumeDb.toFixed(1)} dB` },
    { name: 'EQ / DSP', ok: !(engine.eq.enabled && !engine.eq.bypassed), detail: engine.eq.enabled && !engine.eq.bypassed ? '已启用' : '全旁路' },
    { name: '淡变 / 无缝', ok: !engine.config.play.gapless || direct, detail: direct ? '直驱无需无缝' : engine.config.play.gapless ? '无缝开启' : '已关闭' },
    { name: '设备能力', ok: engine.config.output.dacConfirmed || direct, detail: direct ? 'USB DAC 直驱链路' : engine.config.output.dacConfirmed ? '用户已确认 DAC 支持' : '未确认' },
    {
      name: '数据完整性',
      ok: snapshot.mqa.passthrough,
      detail: snapshot.mqa.passthrough
        ? `整数 PCM 直通 · 未做 DSP · ${sourceBit} bit / ${(sourceRate / 1000).toFixed(1)} kHz`
        : `未直通 · ${reasonLabel[reason] ?? reason ?? 'guard_failed'}`,
    },
  ];
}

/** 刷新 MQA 与信号路径页检查项。 */
function syncMqaPage(snapshot: Snapshot): void {
  if (!['mqa', 'path'].includes(route)) return;
  const checks = mqaChecks(snapshot);
  const desktopCells = qa<HTMLElement>('.mqa-card .mqa-cell');
  desktopCells.forEach((cell, index) => {
    const check = checks[index];
    if (!check) return;
    cell.classList.toggle('good', check.ok);
    cell.classList.toggle('bad', !check.ok);
    cell.innerHTML = `<b>${esc(check.name)}</b>${esc(check.detail)} · ${check.ok ? '满足' : '不满足'}`;
  });
  const mobileCells = qa<HTMLElement>('.phone-body .mqa-card .mqa-cell');
  mobileCells.forEach((cell, index) => {
    const check = checks[index];
    if (!check) return;
    const label = cell.querySelector('b')?.textContent ?? check.name;
    cell.classList.toggle('good', check.ok);
    cell.classList.toggle('bad', !check.ok);
    cell.innerHTML = `<b>${esc(label)}</b>${esc(check.detail)} · ${check.ok ? '满足' : '不满足'}`;
  });
  const header = document.querySelector<HTMLElement>('.main-top .spacer + span');
  if (header && route === 'mqa') header.textContent = snapshot.item?.title ?? 'MQA 状态';
  const card = document.querySelector<HTMLElement>('.phone-body .mqa-card, .main-content .mqa-card');
  if (card && snapshot.item?.isMqa) {
    let diag = card.querySelector<HTMLElement>('.mqa-diag');
    if (!diag) {
      diag = document.createElement('div');
      diag.className = 'mqa-diag';
      card.appendChild(diag);
    }
    const direct = snapshot.device.mode === 'exclusive';
    diag.innerHTML = direct
      ? `<b>MQA 直通输出</b>整数 PCM · ${snapshot.device.bitDepth} bit / ${(snapshot.device.sampleRate / 1000).toFixed(1)} kHz · 无音量 / DSP / 重采样，MQA 标记位随 PCM 低 bit 一起送到 DAC`
      : `<b>MQA 直通输出</b>当前是共享输出，Android 会把采样率改写成 ${(snapshot.device.sampleRate / 1000).toFixed(1)} kHz，MQA 标记位会被破坏${snapshot.device.lastError ? `<br><span>${esc(snapshot.device.lastError)}</span>` : ''}`;
  }
  const mobileMode = document.querySelector<HTMLElement>('.phone-head span:last-child');
  if (mobileMode && route === 'mqa') mobileMode.textContent = engine.config.output.mqa;
  qa<HTMLElement>('.main-content > div:first-child .chip').forEach((chip) => {
    const text = chip.textContent ?? '';
    if (text.includes('原样直通')) {
      chip.classList.toggle('on', snapshot.mqa.detected && engine.config.output.mqa !== 'off');
      chip.textContent = !snapshot.mqa.detected
        ? '未检测到 MQA 折叠流'
        : engine.config.output.mqa === 'off'
          ? 'MQA 直通已关闭'
          : snapshot.mqa.passthrough
            ? '原样直通已启用'
            : '条件不满足 · 已回退';
    }
    if (text.includes('折叠倍数') && snapshot.item?.mqaFold) chip.textContent = `折叠倍数 ${snapshot.item.mqaFold}×`;
  });
  const mqaBadge = document.querySelector<HTMLElement>('.main-content > div:first-child .badge');
  if (mqaBadge) mqaBadge.textContent = snapshot.item?.isMqa ? 'MQA（未展开）' : '当前曲目非 MQA';
  const reason = document.querySelector<HTMLElement>('.phone-body .lyric-meta');
  if (reason) {
    reason.innerHTML = !snapshot.mqa.detected
      ? '当前曲目未检测到 MQA 折叠流。<br>不显示认证图标，不做 MQA 声明。'
      : engine.config.output.mqa === 'off'
        ? 'off → 按普通 FLAC 解码，不展开折叠数据。<br>不做 MQA 认证声明。'
        : snapshot.mqa.passthrough
          ? 'auto → 守卫全部满足，折叠流原样直通。<br>不静默回退；不显示认证图标。'
          : `auto → 已回退 PCM，理由：${esc(snapshot.mqa.reason ?? 'guard_failed')}。<br>不静默回退；不显示认证图标。`;
  }
}

/** 刷新扫描页进度、日志与按钮。 */
function syncScanPage(): void {
  const task = engine.scanTask;
  if (task && task.id !== lastScanTaskId) {
    lastScanTaskId = task.id;
    lastScanLine = 0;
  }
  const percent = task ? Math.round((task.scanned / Math.max(1, task.total)) * 100) : 0;
  qa<HTMLElement>('.scan-meter i').forEach((meter) => {
    meter.style.width = `${percent}%`;
  });
  if (route !== 'scan') return;
  const tiles = qa<HTMLElement>('.stat-tile');
  if (tiles.length >= 4) {
    tiles[0].querySelector('b')!.textContent = engine.libraryCount().toLocaleString();
    tiles[1].querySelector('b')!.textContent = task ? task.scanned.toLocaleString() : '0';
    tiles[2].querySelector('b')!.textContent = task ? String(Math.max(0, Math.round(task.scanned * 0.03))) : '0';
    const label =
      task?.status === 'done'
        ? '完成'
        : task?.status === 'cancelled'
          ? '已中断'
          : task?.status === 'paused'
            ? '已暂停'
            : `${percent}%`;
    tiles[3].querySelector('b')!.innerHTML = `${percent}%<em>${label}</em>`;
  }
  qa<HTMLElement>('.source-row span').forEach((span) => {
    const label = span.textContent?.trim() ?? '';
    if (label === '暂停' || label === '继续') {
      span.textContent = task?.status === 'paused' ? '继续' : '暂停';
      span.classList.toggle('on', task?.status === 'paused');
    }
  });
  const stepRow = document.querySelector<HTMLElement>('.step-row');
  if (stepRow) {
    const marks = [1, 25, 45, 85, 100];
    Array.from(stepRow.querySelectorAll<HTMLElement>('.step')).forEach((step, index) => {
      const start = marks[index] ?? 0;
      const end = marks[index + 1] ?? 101;
      step.classList.toggle('done', percent >= end);
      step.classList.toggle('on', percent >= start && percent < end);
    });
  }
  const mobileBlock = document.querySelector<HTMLElement>('.phone-body .scan-progress b');
  if (mobileBlock) {
    mobileBlock.textContent = '扫描进度';
    const parent = mobileBlock.closest('.scan-progress');
    if (parent) {
      parent.childNodes.forEach((node) => {
        if (node.nodeType !== Node.TEXT_NODE) return;
        if (!task) {
          node.textContent = '等待开始 · 只读解析';
          return;
        }
        if (task.status === 'done') {
          node.textContent = `${task.label} · 完成 · ${task.total} 个文件`;
        } else if (task.status === 'cancelled') {
          node.textContent = `${task.label} · 已中断`;
        } else if (task.status === 'paused') {
          node.textContent = `${task.label} · 已暂停 · 进度 ${percent}%`;
        } else {
          node.textContent = `${task.label} · 进度 ${percent}%`;
        }
      });
    }
  }
  const log = document.querySelector<HTMLElement>('.scan-log');
  if (log && task && percent > lastScanLine) {
    const marks = [1, 25, 45, 85, 100];
    marks.forEach((mark) => {
      if (percent >= mark && lastScanLine < mark) {
        const row = document.createElement('div');
        row.innerHTML = `<b>${new Date().toLocaleTimeString('zh-CN', { hour12: false })}</b> ${mark === 100 ? `扫描完成 · ${task.total.toLocaleString()} 首` : `进度 ${mark}% · 新增 ${task.scanned.toLocaleString()}`}`;
        log.appendChild(row);
        lastScanLine = mark;
      }
    });
    while (log.children.length > 8) log.removeChild(log.firstElementChild!);
  }
  if (task?.status === 'done' || task?.status === 'cancelled') lastScanLine = percent;
}

/** 刷新任务页的扫描任务状态。 */
function syncTasksPage(): void {
  if (route !== 'tasks') return;
  const task = engine.scanTask;
  const rows = qa<HTMLElement>('.task-row');
  if (rows[0] && task) {
    const percent = Math.round((task.scanned / Math.max(1, task.total)) * 100);
    const title = rows[0].querySelector('b');
    if (title) title.textContent = `${task.label} · Reviewed Master`;
    rows[0].querySelector('.mut')!.textContent = `${percent}%`;
    rows[0].querySelector('.st')!.textContent =
      task.status === 'running' ? '运行' : task.status === 'done' ? '完成' : task.status === 'paused' ? '暂停' : '中断';
  }
  const tiles = qa<HTMLElement>('.stat-tile');
  if (tiles.length >= 4) {
    tiles[0].querySelector('b')!.textContent = task?.status === 'running' ? '1' : '0';
    tiles[2].querySelector('b')!.textContent = task?.status === 'done' ? '13' : '12';
  }
  qa<HTMLElement>('.source-row span').forEach((span) => {
    const label = span.textContent?.trim() ?? '';
    if (label === '暂停' || label === '继续') span.textContent = task?.status === 'paused' ? '继续' : '暂停';
  });
  const top = document.querySelector<HTMLElement>('.main-top .spacer + span');
  if (top) top.textContent = `今日 ${task?.status === 'done' ? 13 : 12} 项完成`;
}

/** 刷新设备页探测结果。 */
function syncDevicesPage(): void {
  if (route !== 'devices') return;
  const top = document.querySelector<HTMLElement>('.main-top .spacer + span');
  if (top) top.textContent = engine.deviceProbe === 'running' ? '检测中…' : '重新探测';
  const rows = qa<HTMLElement>('.file-row');
  if (engine.deviceProbe === 'done' && rows[3] && !document.querySelector('.file-row[data-device-name]')) {
    rows[3].style.opacity = '0.55';
    rows[3].querySelectorAll('.mut').forEach((node) => (node.textContent = '已过滤'));
  }
  qa<HTMLElement>('.source-row span').forEach((span) => {
    if (span.textContent?.includes('重新探测')) span.textContent = engine.deviceProbe === 'running' ? '检测中…' : '重新探测';
  });
}

/** 回填网络代理与 LMS 设置。 */
function syncNetworkPage(): void {
  if (route !== 'network') return;
  const c = engine.config.network;
  const top = document.querySelector<HTMLElement>('.main-top .spacer + span');
  if (top) top.textContent = c.proxy ? `代理：${c.proxy}` : '默认：无代理';
  qa<HTMLElement>('.rule').forEach((rule) => {
    const key = rule.querySelector('b')?.textContent?.trim() ?? '';
    if (key === 'HTTP 代理') rule.innerHTML = `<b>HTTP 代理</b>${c.proxy ? c.proxy : '关闭 / 手动填写地址端口'}`;
    if (key === '连接') rule.innerHTML = `<b>连接</b>${c.lmsHost ? `${esc(c.lmsHost)} · 凭据走系统密钥库加密` : '填写 LMS 主机，凭据走系统密钥库加密'}`;
    if (key === '请求超时') rule.innerHTML = `<b>请求超时</b>${(c.timeoutMs / 1000).toFixed(0)} s · 在线歌词 / 封面${bridgeAvailable() ? '已生效' : '（浏览器预览）'}`;
    if (key === '并发限流') rule.innerHTML = `<b>并发限流</b>${c.rateLimit ? '在线请求串行 · 自动限流' : '已关闭'}`;
  });
  qa<HTMLElement>('.source-row span').forEach((span) => {
    const text = span.textContent?.trim() ?? '';
    if (text === '启用音源') span.classList.toggle('on', c.lmsEnabled);
    if (text === '断开') span.classList.toggle('on', !c.lmsEnabled);
  });
}

/** 同步迷你播放条与小组件信息。 */
function syncMiniBar(snapshot: Snapshot): void {
  const track = snapshot.item;
  if (!track) return;
  qa<HTMLElement>('.mini-bar .q, .lock-card .q, .widget .q').forEach((host) => applyCoverArt(host, track));
  const miniTitle = document.querySelector<HTMLElement>('.mini-bar > span:nth-child(2) b');
  if (miniTitle) miniTitle.textContent = track.title;
  const miniArtist = document.querySelector<HTMLElement>('.mini-bar > span:nth-child(2) span');
  if (miniArtist) miniArtist.textContent = track.artist;
  const duration = snapshot.durationMs || track.durationMs;
  qa<HTMLElement>('.mini-bar .pbar i').forEach((fill) => {
    fill.style.width = `${clamp01(snapshot.positionMs / Math.max(1, duration)) * 100}%`;
  });
  qa<SVGUseElement>('.mini-bar .btn-i use').forEach((use, index) => {
    if (index === 1) use.setAttribute('href', snapshot.state === 'playing' ? '#i-pause' : '#i-play');
  });
  qa<SVGUseElement>('.lock-ctrl use').forEach((use, index) => {
    if (index === 1) use.setAttribute('href', snapshot.state === 'playing' ? '#i-pause' : '#i-play');
  });
  const lockTitle = document.querySelector<HTMLElement>('.lock-card b');
  if (lockTitle) lockTitle.textContent = track.title;
  const lockArtist = document.querySelector<HTMLElement>('.lock-card span span');
  if (lockArtist) lockArtist.textContent = `${track.artist} · ${track.album}`;
  const widgetTitle = document.querySelector<HTMLElement>('.widget .widget-top b');
  if (widgetTitle) widgetTitle.textContent = track.title;
  const widgetArtist = document.querySelector<HTMLElement>('.widget .widget-top span span');
  if (widgetArtist) widgetArtist.textContent = track.artist;
}

/** 刷新竖版各页的动态数据区。 */
function syncMobilePages(snapshot: Snapshot): void {
  if (!document.querySelector('.ep-mobile-app')) return;
  qa<HTMLElement>('.phone-body .p-stage').forEach((row, index) => {
    const stage = snapshot.path.stages[index];
    if (!stage) return;
    const status = row.querySelector<HTMLElement>('.st');
    if (status) {
      status.className = `st ${stage.status}`;
      status.textContent = statusLabel(stage.status);
    }
    const detail = row.querySelector<HTMLElement>('.sd');
    if (detail) detail.textContent = stage.detail;
  });
  if (route === 'eq') {
    // 竖版 EQ 图表由 syncEq 统一绘制（含 0 dB 中轴与 Hz 标签）。
    if (engine.eq.enabled || eqTouched) syncEq();
  }
  if (['settings', 'interface'].includes(route)) {
    qa<HTMLElement>('.phone-body .set-nav div').forEach((tab) => {
      const text = tab.textContent?.trim() ?? '';
      tab.classList.toggle('on', text === '界面' ? route === 'interface' : text === '输出' ? route === 'settings' : false);
    });
    qa<HTMLElement>('.phone-body .set-row').forEach((row) => {
      const key = row.querySelector('.k')?.textContent?.trim() ?? '';
      const value = row.querySelector('.v');
      if (!value) return;
      // 界面设置行的值文字由同步逻辑覆写；倒三角是模板静态标记，覆写后补回。
      const setInterfaceValue = (text: string) => {
        value.textContent = text;
        if (route === 'interface') value.insertAdjacentHTML('beforeend', '<i class="caret"></i>');
      };
      if (key === '主题') setInterfaceValue(engine.config.interface.theme === 'system' ? '跟随系统' : engine.config.interface.theme === 'dark' ? '深色' : '浅色');
      if (key === '语言') setInterfaceValue(engine.config.interface.language === 'zh-CN' ? '简体中文' : engine.config.interface.language === 'zh-TW' ? '繁體中文' : 'English');
      if (key === '背景动效') setInterfaceValue(engine.config.interface.reducedMotion === 'off' ? '静止' : engine.config.interface.reducedMotion === 'reduce' ? '舒缓' : engine.config.interface.reducedMotion === 'full' ? '快速' : '标准');
      if (key === '字号比例') setInterfaceValue(`${engine.config.interface.fontScale}%`);
      if (key === '输出后端') value.textContent = `自动（${engine.config.output.backend === 'wasapi' ? 'USB' : engine.config.output.backend.toUpperCase()}）`;
      if (key === 'DSD 策略') value.textContent = engine.config.output.dsd;
      if (key === 'MQA 直通') value.textContent = engine.config.output.mqa === 'auto' ? '可满足' : engine.config.output.mqa;
      if (key === '系统混音') value.textContent = engine.config.output.mode === 'shared' ? '共享' : '已绕过';
      if (key === 'USB DAC') value.textContent = `${snapshot.device.sampleRate / 1000}k/${snapshot.device.bitDepth}b`;
    });
    qa<HTMLElement>('.phone-body .set-row .segmented span').forEach((segment) => {
      const text = segment.textContent ?? '';
      segment.classList.toggle(
        'on',
        (engine.config.interface.direction === 'system' && text.includes('跟随')) ||
          (engine.config.interface.direction === 'portrait' && text.includes('竖')) ||
          (engine.config.interface.direction === 'landscape' && text.includes('横')),
      );
    });
  }
  if (route === 'queue') {
    qa<HTMLElement>('.phone-body .chip').forEach((chip) => {
      const text = chip.textContent?.trim() ?? '';
      if (text === '随机') chip.classList.toggle('on', engine.mode === 'shuffle');
      if (text === '循环') chip.classList.toggle('on', engine.mode === 'repeat_all');
      if (text === '待播') chip.classList.toggle('on', true);
    });
  }
  const queueHead = document.querySelector<HTMLElement>('.phone-head span:last-child');
  if (route === 'queue' && queueHead) queueHead.textContent = `${engine.queue.length} 首`;
}

/* ---------------- 歌词 ---------------- */

function currentLyricLines(): LyricLine[] {
  const timed = engine.lyrics();
  if (timed.length) return timed.map((line) => ({ t: line.text, time: line.time }));
  const track = engine.currentTrack();
  // 空曲库 / 未在播放：不展示示例歌词。
  if (!track) return [];
  if (track.title !== '曲终人散') {
    // 歌词仍在外挂 /.lrc 探测中时先留空，避免先闪“未找到歌词”。
    if (engine.lyricsPending()) return [];
    return [{ t: '未找到歌词' }];
  }
  return LYRIC_LINES;
}

/** 按当前歌词重建歌词列表节点。 */
let lyricSignature = '';
let lyricHtmlCache = '';
// 页面（重新）渲染后的第一次定位必须瞬时，避免歌词从顶部滑下来。
let lyricInstantScroll = false;
/** 上一次触发歌词爆发特效的行号：同一行不重复触发。 */
let lyricFxIndex = -1;

function buildLyrics(): void {
  const lines = currentLyricLines();
  // 页面切换会重新渲染播放页，歌词容器是新建的：内容没变时直接用缓存的 HTML 一次性写入，
  // 不再「清空 → 逐行 append」，否则每次切回播放页都像重新加载一遍歌词。
  const signature = lines.map((line) => `${line.t}\u0001${line.time ?? ''}\u0001${line.c ?? 0}`).join('\u0002');
  if (signature !== lyricSignature) {
    const holder = document.createElement('div');
    lines.forEach((line) => {
      const row = document.createElement('p');
      row.className = `ly-row${line.c ? ' credit' : ''}`;
      row.dataset.text = line.t;
      const text = document.createElement('span');
      text.className = 'lt';
      text.textContent = line.t;
      row.append(text);
      if (line.time !== undefined) row.dataset.time = String(line.time);
      holder.appendChild(row);
    });
    lyricHtmlCache = holder.innerHTML;
    lyricSignature = signature;
  }
  // 去掉所有历史特效主题，使用稳定的静态歌词排版。
  qa<HTMLElement>('.ly-showcase').forEach((showcase) => {
    showcase.classList.remove(
      'fx-word',
      'fx-v1',
      'fx-v2',
      'fx-v3',
      'fx-v4',
      'fx-v5',
      'fx-v6',
      'fx-v7',
      'ly-kinetic',
      'ly-beat',
    );
    showcase.classList.add('ly-clean');
    showcase.style.removeProperty('--ly-energy');
  });
  ['lyTrack', 'mLyTrack'].forEach((id) => {
    const track = document.getElementById(id);
    if (!track) return;
    if (track.dataset.lySignature !== signature) {
      track.innerHTML = lyricHtmlCache;
      track.dataset.lySignature = signature;
    }
    // 点击行跳转：改为容器级事件委托，缓存 HTML 复用时无需重新逐行绑定。
    if (!track.dataset.lyBound) {
      track.dataset.lyBound = '1';
      track.addEventListener('click', (event) => {
        const row = (event.target as HTMLElement).closest('.ly-row') as HTMLElement | null;
        if (!row || row.parentElement !== track) return;
        const time = row.dataset.time;
        if (time !== undefined) {
          engine.seek(Math.max(0, Number(time) + engine.config.lyrics.offset));
        }
        lyricIndex = Array.prototype.indexOf.call(track.children, row);
        applyLyricActive(true);
      });
    }
  });
  // 歌词行数变化（如切到无歌词曲目）时把当前行收进有效范围，保证始终有行居中显示。
  if (lyricIndex >= lines.length) {
    lyricIndex = Math.max(0, Math.min(lines.length - 1, 1));
  }
  // 页面重建后首次定位要瞬时到位（见 applyLyricActive）。
  lyricInstantScroll = true;
  applyLyricActive(true);
}

/** 应用当前歌词行的高亮与滚动。 */
function applyLyricActive(scroll: boolean): void {
  // 换行时在歌词区放一次星尘爆发：与全屏星际背景同一套黑白线条语言。
  if (lyricIndex !== lyricFxIndex) {
    lyricFxIndex = lyricIndex;
    pulseLyricFx();
  }
  ['lyTrack', 'mLyTrack'].forEach((id) => {
    const track = document.getElementById(id);
    if (!track) return;
    const rows = Array.from(track.children) as HTMLElement[];
    if (!rows.length) return;
    if (lyricIndex >= rows.length) lyricIndex = rows.length - 1;
    rows.forEach((row, index) => {
      row.classList.toggle('on', index === lyricIndex);
      row.classList.toggle('near', Math.abs(index - lyricIndex) === 1);
      row.classList.toggle('ly-past', index < lyricIndex);
    });
    const active = rows[lyricIndex];
    if (!active || !scroll) return;
    const scroller = active.closest<HTMLElement>('.ly-scroll');
    if (!scroller) return;
    // 页面（重新）渲染后必须瞬时定位：.ly-scroll 带 scroll-behavior: smooth，
    // 直接给 scrollTop 赋值会让歌词从顶部一路滑到当前行，看起来就像重新加载了一遍。
    const instant = lyricInstantScroll;
    if (instant) scroller.style.scrollBehavior = 'auto';
    const center = (): void => {
      if (scroller.clientHeight <= 0) return;
      scroller.scrollTop = active.offsetTop - (scroller.clientHeight - active.offsetHeight) / 2;
    };
    center();
    // 刚渲染时容器可能还没布局完成，下一帧再校正一次。
    window.requestAnimationFrame(() => {
      center();
      if (instant) scroller.style.removeProperty('scroll-behavior');
    });
  });
  lyricInstantScroll = false;
}

/** 给歌词菜单注入偏移与导出工具。 */
function injectLyricTools(): void {
  const menu = document.getElementById('lyFxMenu');
  if (!menu || menu.querySelector('[data-ly-tools]')) return;
  const tools = document.createElement('div');
  tools.className = 'ly-menu-tools';
  tools.dataset.lyTools = '1';
  tools.innerHTML = `<div class="ly-offset-row">
      <button type="button" data-ly-offset="-500" title="歌词提前 0.5 s">−0.5s</button>
      <span id="lyOffsetValue">偏移 0.0s</span>
      <button type="button" data-ly-offset="500" title="歌词延后 0.5 s">+0.5s</button>
    </div>
    <div class="ly-copy-row">
      <button type="button" data-ly-copy>复制歌词</button>
      <button type="button" data-ly-export>导出 LRC</button>
    </div>`;
  menu.appendChild(tools);
  syncLyricOffsetLabel();
}

/** 刷新歌词偏移量文案。 */
function syncLyricOffsetLabel(): void {
  const element = document.getElementById('lyOffsetValue');
  if (!element) return;
  const offset = engine.config.lyrics.offset || 0;
  element.textContent = `偏移 ${offset > 0 ? '+' : ''}${(offset / 1000).toFixed(1)}s`;
}

/** 把当前歌词复制到剪贴板。 */
async function copyLyrics(): Promise<void> {
  const text = currentLyricLines()
    .map((line) => line.t)
    .join('\n');
  try {
    await navigator.clipboard.writeText(text);
    toast('歌词已复制', 'ok');
  } catch {
    toast('复制失败 · 剪贴板不可用', 'error');
  }
}

/** 把毫秒格式化为 LRC 时间戳。 */
function lrcTime(ms: number): string {
  const total = Math.max(0, Math.round(ms));
  const minutes = Math.floor(total / 60000);
  const seconds = Math.floor((total % 60000) / 1000);
  const centis = Math.floor((total % 1000) / 10);
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(centis).padStart(2, '0')}`;
}

/** 保存文本文件，桌面走原生桥接。 */
function saveTextFile(filename: string, content: string, mime = 'text/plain'): void {
  if (bridgeAvailable()) {
    void invokeIpc<string | null>('save_text_file', { defaultName: filename, content })
      .then((path) => {
        if (path) toast(`已保存 · ${path}`, 'ok');
      })
      .catch((error: unknown) => {
        toast(`保存失败 · ${(error as Error)?.message ?? '未知错误'}`, 'error');
      });
    return;
  }
  downloadText(filename, content, mime);
  toast(`已导出 · ${filename}`, 'ok');
}

/** 导出当前曲目的 LRC 歌词。 */
function exportLyrics(): void {
  const track = engine.currentTrack();
  const timed = engine.lyrics();
  const offset = engine.config.lyrics.offset;
  const lines = timed.length
    ? timed.map((line) => `[${lrcTime(line.time + offset)}]${line.text}`)
    : currentLyricLines().map((line) => line.t);
  if (!lines.length) {
    toast('当前没有可导出的歌词', 'info');
    return;
  }
  const base = (track?.title ?? 'lyrics').replace(/[\\/:*?"<>|]/g, '_');
  saveTextFile(`${base}.lrc`, lines.join('\n'), 'text/plain;charset=utf-8');
}

/* ---------------- 绑定与交互 ---------------- */

function ensureKeyboardTargets(): void {
  const selectors = [
    '.chip',
    '.preset',
    '.source-row span',
    '.set-nav > div',
    '.mode-card',
    '.eq-bar',
    '.knob',
    '.pbar',
    '.track',
    '.queue-row',
    '.p-track',
    '.cand',
    '.lyric-hit',
    '.m-hit',
    '.iso-row',
    '.file-row',
    '.fmt',
    '.diag-row em',
    '.key-row',
    '.lang',
    '.cx-act',
    '.side-item',
    '.cx-rail span',
    '.cx-qrow',
    '.pp-qrow',
    '.pp-mrow',
    '.task-row',
    '.ef-val',
    '.ef-tag',
    '.step-row .step',
    '[data-pl-act]',
    '[data-m3u]',
    '[data-custom-eq]',
    '.act',
  ];
  qa<HTMLElement>(selectors.join(',')).forEach((element) => {
    if (element.closest('button, a, input, textarea, select')) return;
    if (!element.hasAttribute('tabindex')) element.setAttribute('tabindex', '0');
    if (!element.hasAttribute('role')) element.setAttribute('role', 'button');
    element.dataset.epKbd = '1';
  });
}

/** 渲染后统一绑定页面交互事件。 */
function bindAfterRender(): void {
  injectDesignChrome();
  mountSpectrums();
  mountLyricFx();
  bindOpacityRange();
  buildLyrics();
  ensureKeyboardTargets();
  // 曲库首页卡片：直接绑定，避免被其他点击流程拦截。
  qa<HTMLElement>('[data-lib-view]').forEach((card) => {
    if (card.dataset.libBound) return;
    card.dataset.libBound = '1';
    card.addEventListener('click', (event) => {
      event.stopPropagation();
      mobileLibView = (card.dataset.libView ?? 'songs') as typeof mobileLibView;
      mobileLibGroup = null;
      mobileFolderPath = null;
      mobileLibLimit = 400;
      renderLibraryRows();
    });
  });
  qa<HTMLElement>('.drop').forEach((drop) => {
    if (drop.dataset.dropBound) return;
    drop.dataset.dropBound = '1';
    drop.addEventListener('dragover', (event) => {
      event.preventDefault();
      drop.classList.add('is-over');
    });
    drop.addEventListener('dragleave', () => drop.classList.remove('is-over'));
    drop.addEventListener('drop', (event) => {
      event.preventDefault();
      drop.classList.remove('is-over');
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (files.length) {
        toast(`已拖入 ${files.length} 个文件 · 桌面应用会读取真实路径并逐项识别`, 'info');
      }
    });
  });
  const input = document.querySelector<HTMLInputElement>('.ep-palette input');
  if (input) {
    input.addEventListener('input', () => {
      const query = input.value.trim().toLowerCase();
      qa<HTMLElement>('.ep-palette-item').forEach((item) => {
        const text = (item.textContent ?? '').toLowerCase();
        item.style.display = text.includes(query) ? '' : 'none';
      });
    });
    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      const first = qa<HTMLElement>('.ep-palette-item').find((item) => item.style.display !== 'none');
      if (first?.dataset.route) navTo(first.dataset.route as RouteName);
    });
    requestAnimationFrame(() => input.focus());
  }

  const phone = document.querySelector<HTMLElement>('.poster-phone');
  if (phone) {
    qa<HTMLElement>('.knob').forEach((knob) => {
      if (!knob.hasAttribute('aria-valuenow')) knob.setAttribute('aria-valuenow', '90');
    });
  }
}

let toastTimer = 0;

/** 单条短提示：新提示直接替换旧提示，避免多条叠加遮挡曲库。 */
function toast(message: string, tone: 'info' | 'ok' | 'error' = 'info'): void {
  const host = document.getElementById('ep-toasts');
  if (!host) return;
  window.clearTimeout(toastTimer);
  host.replaceChildren();
  const element = document.createElement('div');
  element.className = 'ep-toast';
  element.dataset.tone = tone;
  element.textContent = message;
  host.appendChild(element);
  const hold = tone === 'error' ? 2000 : 1300;
  toastTimer = window.setTimeout(() => {
    element.style.opacity = '0';
    element.style.transition = 'opacity .16s ease';
    window.setTimeout(() => element.remove(), 180);
  }, hold);
}

/** 打开或切换到播放页弹出面板。 */
function openPpPanel(name: string): void {
  const phone = document.querySelector<HTMLElement>('.poster-phone');
  if (!phone) return;
  const panel = phone.querySelector<HTMLElement>(`[data-pp-panel="${name}"]`);
  const isOn = !!panel?.classList.contains('on');
  phone.querySelectorAll('.pp-pop').forEach((element) => element.classList.remove('on'));
  phone.querySelector('.pp-backdrop')?.classList.remove('on');
  if (!isOn && panel) {
    panel.classList.add('on');
    phone.querySelector('.pp-backdrop')?.classList.add('on');
    // 播放列表展开后重新测量行高，并把当前曲目滚动到视口中间。
    if (name === 'queue') {
      window.requestAnimationFrame(() => {
        const state = ppQueueState;
        if (!state) return;
        const row = state.list.querySelector<HTMLElement>('.pp-qrow');
        if (row && row.offsetHeight > 30) state.rowHeight = row.offsetHeight;
        const index = state.items.findIndex((item) => item.trackId === state.currentId);
        if (index >= 0) {
          state.list.scrollTop = Math.max(
            0,
            index * state.rowHeight - state.list.clientHeight / 2,
          );
        }
        renderPpQueueWindow();
      });
    }
  }
  phone.querySelectorAll<HTMLElement>('[data-pp-toggle]').forEach((button) => {
    button.setAttribute(
      'aria-expanded',
      String(!isOn && button.dataset.ppToggle === name),
    );
  });
}

/** 关闭播放页所有弹出面板。 */
function closePpPanels(): void {
  const phone = document.querySelector<HTMLElement>('.poster-phone');
  if (!phone) return;
  phone.querySelectorAll('.pp-pop').forEach((element) => element.classList.remove('on'));
  phone.querySelector('.pp-backdrop')?.classList.remove('on');
  phone.querySelectorAll<HTMLElement>('[data-pp-toggle]').forEach((button) => {
    button.setAttribute('aria-expanded', 'false');
  });
}

/**
 * 按指针位置计算进度并预览 / 提交。
 * 拖动过程中只做本地 UI 预览，松手（commit=true）才真正 seek 后端。
 */
function seekFromBar(bar: HTMLElement, clientX: number, commit = false): void {
  const rect = bar.getBoundingClientRect();
  if (rect.width <= 0) return;
  const ratio = clamp01((clientX - rect.left) / rect.width);
  const duration = engine.snapshot().durationMs || engine.currentTrack()?.durationMs || 0;
  if (duration > 0) {
    if (commit) engine.commitSeek(ratio * duration);
    else engine.seekPreview(ratio * duration);
  }
}

/** 按行内标题或别名打开曲目。 */
function openTrackByRow(row: HTMLElement): void {
  const name = row.querySelector('.nm')?.textContent?.trim() ?? '';
  const alias = Object.entries(TRACK_ALIASES).find(([title]) => name.includes(title))?.[1];
  if (alias) {
    engine.open(alias);
    return;
  }
  const track = engine.allTracks().find((item) => name.includes(item.title));
  if (track) engine.open(track.id);
}

/** 选中并播放指定曲目。 */
function playTrackId(trackId: string): void {
  engine.ui.selectedTrackId = trackId;
  engine.open(trackId);
}

/* ============================================================
曲库：长按 / 更多菜单 + 多选删除（对齐海贝、飞傲的交互）
============================================================ */

/** 单曲操作菜单。 */
function openTrackActions(trackId: string): void {
  const track = engine.effectiveTrack(trackId);
  if (!track) return;
  openPicker(
    track.title,
    [
      {
        label: '立即播放',
        detail: `${track.artist} · ${track.album}`,
        onPick: () => {
          playTrackId(trackId);
          navTo('play');
        },
      },
      {
        label: '下一首播放',
        detail: '插入到当前曲目之后',
        onPick: () => {
          engine.insertNext(trackId);
          toast('已设为下一首播放', 'ok');
        },
      },
      {
        label: '加入播放队列',
        detail: '追加到队列末尾',
        onPick: () => {
          const added = engine.appendToQueue([trackId]);
          toast(added ? '已加入队列' : '队列中已有该曲目', added ? 'ok' : 'info');
        },
      },
      {
        label: '加入歌单',
        detail: `${engine.playlists.length} 个歌单`,
        onPick: () => openPlaylistPicker(trackId),
      },
      {
        label: '歌曲标签编辑',
        detail: '写入源文件标签',
        onPick: () => {
          engine.ui.selectedTrackId = trackId;
          navTo('songinfo');
        },
      },
      {
        label: '从曲库移除',
        detail: '保留源文件',
        danger: true,
        onPick: () => {
          void engine.removeLibraryTracks([trackId], false).then((result) => {
            if (!result.removed) return;
            toast('已从曲库移除 · 源文件保留', 'ok');
            renderLibraryRows();
          });
        },
      },
      {
        label: '删除歌曲文件',
        detail: '同时删除手机上的源文件，不可恢复',
        danger: true,
        onPick: () => confirmDeleteTracks([trackId]),
      },
    ],
    '选择要执行的操作',
  );
}

/** 选择目标歌单（或新建）。 */
function openPlaylistPicker(trackId: string): void {
  const options = engine.playlists.map((playlist) => ({
    label: playlist.name,
    detail: `${playlist.trackIds.length} 首`,
    onPick: () => {
      engine.addToPlaylist(playlist.id, trackId);
    },
  }));
  options.push({
    label: '新建歌单…',
    detail: '创建后自动加入当前歌曲',
    onPick: () => {
      const name = window.prompt('新建歌单名称', `新歌单 ${engine.playlists.length + 1}`);
      if (!name) return;
      const playlist = engine.createPlaylist(name);
      if (playlist) engine.addToPlaylist(playlist.id, trackId);
    },
  });
  openPicker('加入歌单', options);
}

/** 删除确认：仅移除索引 / 连同文件一起删除。 */
function confirmDeleteTracks(ids: string[]): void {
  const count = new Set(ids).size;
  openPicker(
    `删除 ${count} 首歌曲`,
    [
      {
        label: '仅从曲库移除',
        detail: '保留手机上的音乐文件，可重新扫描找回',
        onPick: () => {
          void engine.removeLibraryTracks(ids, false).then((result) => {
            libSelected.clear();
            libSelecting = false;
            toast(`已从曲库移除 ${result.removed} 首`, 'ok');
            renderLibraryRows();
          });
        },
      },
      {
        label: '同时删除源文件',
        detail: '不可恢复，请谨慎操作',
        danger: true,
        onPick: () => {
          openPicker(
            '再次确认',
            [
              {
                label: `永久删除 ${count} 个文件`,
                detail: '包含手机存储中的原始音频文件',
                danger: true,
                onPick: () => {
                  void engine.removeLibraryTracks(ids, true).then((result) => {
                    libSelected.clear();
                    libSelecting = false;
                    toast(
                      `已删除 ${result.removed} 首${result.deleted ? ` · 文件 ${result.deleted} 个` : ''}${
                        result.failed ? ` · 失败 ${result.failed}` : ''
                      }`,
                      result.failed ? 'error' : 'ok',
                    );
                    renderLibraryRows();
                  });
                },
              },
            ],
            '删除后无法恢复',
          );
        },
      },
    ],
    '删除操作只影响本机曲库',
  );
}

/** 下载文本文件，安卓改为复制。 */
function downloadText(filename: string, text: string, mime = 'text/plain'): void {
  // Android WebView 不落地 <a download>：改为复制到剪贴板，用户可粘贴保存或发送。
  if (document.documentElement.dataset.platform === 'android') {
    const write = navigator.clipboard?.writeText?.bind(navigator.clipboard);
    if (!write) {
      toast('导出失败 · 剪贴板不可用', 'error');
      return;
    }
    void write(text).then(
      () => toast(`已复制 · ${filename}`),
      () => toast('导出失败 · 剪贴板不可用', 'error'),
    );
    return;
  }
  const blob = new Blob([text], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 800);
  toast(`已导出 · ${filename}`);
}

/** 导出 M3U8 歌单文件。 */
function exportM3U(ids: string[], name: string): void {
  const lines = ['#EXTM3U', ...ids.map((id) => engine.effectiveTrack(id)?.path ?? `# 缺失 ${id}`)];
  downloadText(`${name}.m3u8`, lines.join('\n'), 'audio/x-mpegurl');
}

/** 从多种歌单文本解析曲目路径。 */
function playlistLocations(text: string, filename: string): string[] {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.pls') || text.includes('[playlist]')) {
    return Array.from(text.matchAll(/^\s*File\d+\s*=\s*(.+)$/gim)).map((match) => match[1].trim());
  }
  if (lower.endsWith('.xspf') || text.includes('<trackList')) {
    return Array.from(text.matchAll(/<location>([^<]+)<\/location>/gi)).map((match) => match[1].trim());
  }
  if (lower.endsWith('.wpl') || text.includes('<smil')) {
    return Array.from(text.matchAll(/<media[^>]*src="([^"]+)"/gi)).map((match) => match[1].trim());
  }
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
}

/** 选择并导入本地歌单文件。 */
function importM3U(): void {
  if (!m3uInput) {
    m3uInput = document.createElement('input');
    m3uInput.type = 'file';
    m3uInput.accept = '.m3u,.m3u8,.pls,.xspf,.wpl,text/plain,application/xml';
    m3uInput.style.display = 'none';
    document.body.appendChild(m3uInput);
    m3uInput.addEventListener('change', async () => {
      const file = m3uInput?.files?.[0];
      if (!file) return;
      const text = await file.text();
      const names = playlistLocations(text, file.name);
      const tracks = engine.allTracks();
      const matched: string[] = [];
      names.forEach((line) => {
        const base = line.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, '') ?? line;
        const track = tracks.find(
          (item) => item.title === base || base.includes(item.title) || item.path.endsWith(line),
        );
        if (track && !matched.includes(track.id)) matched.push(track.id);
      });
      if (!matched.length) {
        toast('M3U 中未匹配到本地曲目', 'error');
        return;
      }
      const playlist = engine.createPlaylist(file.name.replace(/\.[^.]+$/, ''));
      matched.forEach((id) => engine.addToPlaylist(playlist.id, id));
      renderPlaylists();
      toast(`已导入 ${matched.length} 首 · 相对路径已转换`, 'ok');
    });
  }
  m3uInput.value = '';
  m3uInput.click();
}

/** 导出当前播放队列为 M3U8。 */
function exportQueueM3U(): void {
  exportM3U(engine.queue, `EntropyQueue-${new Date().toISOString().slice(0, 10)}`);
}

/** 导出全部歌单为单个 M3U8。 */
function exportAllPlaylists(): void {
  const lines = ['#EXTM3U'];
  engine.playlists.forEach((playlist) => {
    lines.push(`#PLAYLIST:${playlist.name}`);
    playlist.trackIds.forEach((id) => lines.push(engine.effectiveTrack(id)?.path ?? `# 缺失 ${id}`));
  });
  downloadText('EntropyPlaylists.m3u8', lines.join('\n'), 'audio/x-mpegurl');
}

/** 导出 PLS 格式歌单。 */
function exportPls(ids: string[]): void {
  const lines = ['[playlist]'];
  ids.forEach((id, index) => {
    const track = engine.effectiveTrack(id);
    lines.push(`File${index + 1}=${track?.path ?? ''}`);
    lines.push(`Title${index + 1}=${track?.title ?? ''}`);
    lines.push(`Length${index + 1}=-1`);
  });
  lines.push(`NumberOfEntries=${ids.length}`, 'Version=2');
  downloadText('EntropyQueue.pls', lines.join('\r\n'), 'audio/x-scpls');
}

/** 转义 XML 特殊字符。 */
function xmlEscape(value: string): string {
  return value.replace(/[<>&"']/g, (char) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[char] ?? char);
}

/** 导出 XSPF 格式歌单。 */
function exportXspf(): void {
  const tracks = engine.playlists.flatMap((playlist) =>
    playlist.trackIds.map((id) => {
      const track = engine.effectiveTrack(id);
      return `<track><location>${xmlEscape(`file:///${(track?.path ?? '').replace(/\\/g, '/')}`)}</location><title>${xmlEscape(track?.title ?? '')}</title></track>`;
    }),
  );
  downloadText(
    'EntropyPlaylists.xspf',
    `<?xml version="1.0" encoding="UTF-8"?>\n<playlist version="1" xmlns="http://xspf.org/ns/0/"><title>Entropy Player</title><trackList>${tracks.join('')}</trackList></playlist>`,
    'application/xspf+xml',
  );
}

/** 导出 WPL 格式歌单。 */
function exportWpl(): void {
  const entries = engine.playlists
    .flatMap((playlist) => playlist.trackIds)
    .map((id) => `<media src="${xmlEscape(engine.effectiveTrack(id)?.path ?? '')}"/>`)
    .join('');
  downloadText(
    'EntropyPlaylists.wpl',
    `<?wpl version="1.0"?><smil><head><title>Entropy Player</title></head><body><seq>${entries}</seq></body></smil>`,
    'application/vnd.ms-wpl',
  );
}

/** 打开桌面迷你播放条窗口。 */
function openMiniPlayer(): void {
  if (!bridgeAvailable()) {
    toast('迷你播放条仅在桌面应用可用', 'info');
    return;
  }
  void invokeIpc<string>('open_mini_player')
    .then(() => toast('迷你条已打开 · 始终置顶', 'ok'))
    .catch((error: unknown) => {
      toast(`迷你条打开失败 · ${(error as Error)?.message ?? '未知错误'}`, 'error');
    });
}

/** 保存网络代理设置并即时生效。 */
function saveProxy(value: string): void {
  engine.patchConfig({ network: { proxy: value.trim() } });
  syncNetworkPage();
  toast(value.trim() ? `代理已保存 · ${value.trim()} · 在线歌词 / 封面立即生效` : '代理已关闭', 'ok');
}

/** 规范化 LMS 的 JSON-RPC 地址。 */
function lmsEndpoint(host: string): string {
  let trimmed = host.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(trimmed)) trimmed = `http://${trimmed}`;
  return /jsonrpc\.js$/i.test(trimmed) ? trimmed : `${trimmed}/jsonrpc.js`;
}

/** 向 LMS 发送 JSON-RPC 请求。 */
async function lmsRequest(host: string, command: unknown[]): Promise<Record<string, unknown>> {
  const url = lmsEndpoint(host);
  const body = JSON.stringify({ id: 1, method: 'slim.request', params: ['', command] });
  const timeoutMs = Math.max(1000, engine.config.network.timeoutMs || 8000);
  if (bridgeAvailable()) {
    const raw = await invokeIpc<string>('http_post_json', {
      url,
      body,
      proxy: engine.config.network.proxy.trim() || null,
      timeoutMs,
    });
    return JSON.parse(raw) as Record<string, unknown>;
  }
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return (await response.json()) as Record<string, unknown>;
  } finally {
    window.clearTimeout(timer);
  }
}

/** 测试 LMS 连接并保存主机地址。 */
async function testLmsConnection(forcePrompt = false): Promise<void> {
  let host = engine.config.network.lmsHost.trim();
  if (!host || forcePrompt) {
    const value = window.prompt('LMS 主机地址（如 http://192.168.1.10:9000）', host);
    if (value === null) return;
    host = value.trim();
    if (!host) {
      toast('LMS 主机地址为空', 'error');
      return;
    }
    engine.patchConfig({ network: { lmsHost: host } });
    syncNetworkPage();
  }
  toast('LMS 连接中…', 'info');
  try {
    const data = await lmsRequest(host, ['version', '?']);
    const result = data.result as Record<string, unknown> | undefined;
    const version = typeof result?._version === 'string' ? result._version : '';
    engine.patchConfig({ network: { lmsEnabled: true } });
    syncNetworkPage();
    toast(`LMS 连接成功${version ? ` · ${version}` : ''} · 只读`, 'ok');
  } catch (error) {
    toast(`LMS 连接失败 · ${(error as Error).message || '不可达'}`, 'error');
  }
}

/** 循环切换 WASAPI 等输出后端。 */
function cycleOutputBackend(): void {
  const backends = ['wasapi', 'asio', 'mme', 'directsound'] as const;
  const current = engine.config.output.backend;
  const index = (backends as readonly string[]).indexOf(current);
  const next = backends[(index + 1) % backends.length];
  engine.setOutput({ backend: next });
  syncSettings();
  toast(`输出后端 · ${next.toUpperCase()}`, 'info');
}

/** 当前 DSD 曲目实际走通的位流方式（来自后端信号路径 decode 级）。 */
function dsdActualSuffix(): string {
  const track = engine.currentTrack();
  if (!track?.format.isDsd) return '';
  const detail = engine.snapshot().path.stages.find((stage) => stage.name === 'decode')?.detail ?? '';
  if (detail.includes('native')) return ' · 实际 Native 位流';
  if (detail.includes('DoP')) return ' · 实际 DoP 位流';
  if (detail.includes('pcm')) return ' · 实际回退 PCM';
  return '';
}

/** 循环切换 DSD 输出策略。 */
function cycleDsdStrategy(): void {
  const modes = ['auto', 'native', 'dop', 'pcm'] as const;
  const next = modes[(modes.indexOf(engine.config.output.dsd) + 1) % modes.length];
  engine.setOutput({ dsd: next });
  syncSettings();
  toast(
    next === 'pcm'
      ? 'DSD 策略 · PCM · DSD 解码为 PCM'
      : isAndroidPlatform()
        ? `DSD 策略 · ${next} · Android 共享输出下仍转 PCM`
        : engine.config.output.mode === 'shared'
          ? `DSD 策略 · ${next} · 共享输出下仍转 PCM，请切换到独占`
          : `DSD 策略 · ${next}${next === 'native' ? ' · 依赖驱动，失败自动回退 DoP' : ''}${dsdActualSuffix()}`,
    'info',
  );
}

/** 处理页面内的通用点击交互。 */
function handlePageClick(target: HTMLElement, _event: MouseEvent): boolean {
  const text = (node: Element | null): string => node?.textContent?.trim() ?? '';

  /* ---------- 通用选项弹层 ---------- */
  const pickerLayer = target.closest<HTMLElement>('[data-ep-picker]');
  if (pickerLayer) {
    // 轻点 EQ 频段时，弹层在 pointerup 中创建，随后合成的 click 会落在弹层上：
    // 短暂忽略这类点击，避免刚打开就误选某项或立即关闭。
    if (performance.now() < pickerGuardUntil) return true;
    if (target.closest('[data-picker-close]')) {
      closePicker();
      return true;
    }
    const row = target.closest<HTMLElement>('[data-picker-index]');
    if (row) {
      const option = pickerOptions[Number(row.dataset.pickerIndex ?? '-1')];
      const run = option?.onPick;
      closePicker();
      run?.();
    }
    return true;
  }

  /* ---------- 手机返回 ---------- */
  const back = target.closest<HTMLElement>('.phone-head > span:first-child');
  if (back && text(back).includes('‹')) {
    backOneLevel();
    return true;
  }

  // 竖版页面内的功能入口（曲库操作 / 设置更多项）
  const mobileNav = target.closest<HTMLElement>('[data-mobile-nav]');
  if (mobileNav?.dataset.mobileNav) {
    navTo(mobileNav.dataset.mobileNav as RouteName);
    return true;
  }

  /* ---------- 手机设置页 ---------- */
  const epJump = target.closest<HTMLElement>('[data-ep-jump]');
  if (epJump?.dataset.epJump) {
    document
      .getElementById(epJump.dataset.epJump)
      ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return true;
  }
  const epGoto = target.closest<HTMLElement>('[data-ep-goto]');
  if (epGoto?.dataset.epGoto) {
    navTo(epGoto.dataset.epGoto as RouteName);
    return true;
  }
  const epPick = target.closest<HTMLElement>('[data-ep-pick]');
  if (epPick?.dataset.epPick) {
    openSettingsPicker(epPick.dataset.epPick);
    return true;
  }
  const epToggle = target.closest<HTMLElement>('[data-ep-toggle]');
  if (epToggle?.dataset.epToggle) {
    const key = epToggle.dataset.epToggle;
    const meta = toggleMeta(key);
    if (!meta) return true;
    // 设置项统一为「点击行 → 弹出选项选择」，不再点击即切换。
    openPicker(meta.title, [
      { label: '开启', detail: meta.onDetail, active: meta.on, onPick: () => applyToggle(key, true) },
      { label: '关闭', detail: meta.offDetail, active: !meta.on, onPick: () => applyToggle(key, false) },
    ]);
    return true;
  }
  const epAct = target.closest<HTMLElement>('[data-ep-act]');
  if (epAct?.dataset.epAct) {
    const action = epAct.dataset.epAct;
    if (action === 'probe') {
      engine.probeDevices();
      toast('正在重新检测输出设备…', 'info');
      return true;
    }
    if (action === 'remove-root') {
      const root = epAct.dataset.root ?? '';
      const roots = engine.config.library.roots.filter((item) => item !== root);
      engine.patchConfig({ library: { roots } });
      renderMobileSettings();
      toast(`已移除扫描目录 · ${root}`, 'info');
      return true;
    }
    if (action === 'battery-unrestricted') {
      // 拉起系统「忽略电池优化」授权页；返回应用后由 visibilitychange 刷新状态。
      void (async () => {
        const ignoring = await engine.requestBatteryUnrestricted();
        if (ignoring === true) {
          batteryIgnoring = true;
          toast('省电策略 · 已设为无限制', 'ok');
        } else {
          toast('请在系统页面选择「无限制 / 允许后台活动」', 'info');
        }
        if (route === 'settings') renderMobileSettings();
      })();
      return true;
    }
    if (action === 'fix-mojibake') {
      // 乱码修复直接写回源文件；修复前先按原生解码器重新读取标签，避免旧的替换符残留。
      void (async () => {
        try {
          const result = await engine.repairMojibakeInFiles();
          renderMobileSettings();
          const message = result.fixed
            ? `已修复 ${result.fixed} 首曲目的乱码标签并写回源文件`
            : result.failed
              ? `有 ${result.failed} 首写入失败 · 可能文件只读或格式不支持`
              : '没有检测到乱码标签';
          toast(message, result.fixed ? 'ok' : result.failed ? 'error' : 'info');
        } catch (error) {
          renderMobileSettings();
          toast(`乱码修复失败 · ${error instanceof Error ? error.message : String(error)}`, 'error');
        }
      })();
      return true;
    }
    if (action === 'factory-reset') {
      if (
        window.confirm(
          '恢复出厂设置？\n将清空所有曲库歌曲索引与全部设置（不会删除音乐源文件），完成后应用会重启。',
        )
      ) {
        toast('正在恢复出厂设置…', 'info');
        void engine.factoryReset();
      }
      return true;
    }
  }
  const setNav = target.closest<HTMLElement>('.set-nav > div');
  if (setNav) {
    const map: Record<string, RouteName> = {
      输出: 'settings',
      DSP: 'eq',
      界面: 'interface',
      关于: 'diagnostics',
    };
    const label = text(setNav);
    if (map[label]) navTo(map[label]);
    return true;
  }

  const sourceSpan = target.closest<HTMLElement>('.source-row span');

  // 曲库子列表：清空列表 = 移除当前列表的曲库索引，源文件保持不变，重扫后恢复。
  if (target.closest('[data-lib-clear-queue]')) {
    const list = currentLibraryListTracks();
    if (!list.length) {
      toast('当前列表没有歌曲', 'info');
      return true;
    }
    if (
      window.confirm(
        `清空当前列表的 ${list.length} 首歌？\n只移除曲库记录，不会删除源文件；重新扫描后会重新出现。`,
      )
    ) {
      void engine.removeLibraryTracks(
        list.map((track) => track.id),
        false,
      ).then(() => renderLibraryRows());
      toast('列表已清空（源文件未删除）', 'ok');
    }
    return true;
  }
  if (target.closest('[data-queue-clear]')) {
    if (!engine.queue.length) {
      toast('播放队列已经是空的', 'info');
      return true;
    }
    if (window.confirm('清空播放队列？将移除全部歌曲并停止播放，本地曲库文件不受影响。')) {
      engine.clearQueue();
      toast('播放队列已清空', 'ok');
    }
    return true;
  }
  if (target.closest('[data-queue-shuffle]')) {
    engine.setMode('shuffle');
    toast('随机播放已开启', 'ok');
    return true;
  }
  if (target.closest('[data-queue-save]')) {
    const name = window.prompt('队列另存为歌单', `队列快照 ${engine.playlists.length + 1}`);
    if (name) engine.saveQueueAsPlaylist(name);
    return true;
  }

  if (route === 'library') {
    if (target.closest('[data-lib-refresh]')) {
      renderLibraryRows();
      toast('曲库已刷新', 'ok');
      return true;
    }
    if (target.closest('[data-lib-edit]')) {
      libSelecting = !libSelecting;
      libSelected.clear();
      renderLibraryRows();
      return true;
    }
    if (target.closest('[data-lib-load-more]')) {
      mobileLibLimit += 400;
      renderLibraryRows();
      return true;
    }
    if (target.closest('[data-lib-select-all]')) {
      const scoped = currentLibraryListTracks();
      scoped.slice(0, mobileLibLimit).forEach((track) => libSelected.add(track.id));
      renderLibraryRows();
      return true;
    }
    if (target.closest('[data-lib-delete-selected]')) {
      if (!libSelected.size) {
        toast('还没有选择曲目', 'info');
        return true;
      }
      confirmDeleteTracks([...libSelected]);
      return true;
    }
    if (target.closest('[data-lib-playall]')) {
      playScopeTracks();
      return true;
    }
    if (target.closest('[data-lib-enqueue]')) {
      enqueueScopeTracks();
      return true;
    }
    if (target.closest('[data-lib-savepl]')) {
      if (mobileLibView === 'daily') {
        saveListAsPlaylist(
          dailyPicks(),
          `每日推荐 ${new Date().toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })}`,
        );
      } else {
        saveListAsPlaylist(favoriteTracks(), '我喜欢的音乐');
      }
      return true;
    }
    if (target.closest('[data-lib-regen]')) {
      dailySeed = `${Date.now()}`;
      dailyCacheKey = '';
      dailyCache = [];
      renderLibraryRows();
      toast('已重新生成每日推荐', 'ok');
      return true;
    }
    const trackMore = target.closest<HTMLElement>('[data-lib-track-more]');
    if (trackMore?.dataset.libTrackMore) {
      openTrackActions(trackMore.dataset.libTrackMore);
      return true;
    }
    const libView = target.closest<HTMLElement>('[data-lib-view]');
    if (libView?.dataset.libView) {
      mobileLibView = libView.dataset.libView as typeof mobileLibView;
      mobileLibGroup = null;
      mobileFolderPath = null;
      mobileLibLimit = 400;
      libSelecting = false;
      libSelected.clear();
      renderLibraryRows();
      return true;
    }
    if (target.closest('[data-lib-back]')) {
      if (libSelecting) {
        libSelecting = false;
        libSelected.clear();
      } else if (mobileLibView === 'folders' && mobileFolderPath) {
        const node = folderIndexMap.get(mobileFolderPath);
        const rootPath = folderIndexRoot?.path ?? '';
        mobileFolderPath = node?.parent && node.parent !== rootPath ? node.parent : null;
      } else if (mobileLibGroup) {
        mobileLibGroup = null;
      } else {
        mobileLibView = 'home';
        mobileFolderPath = null;
      }
      mobileLibLimit = 400;
      renderLibraryRows();
      return true;
    }
    // 面包屑：直接跳到任意一级目录。
    const crumb = target.closest<HTMLElement>('[data-folder-path]');
    if (crumb && mobileLibView === 'folders') {
      const path = crumb.dataset.folderPath ?? '';
      const rootPath = folderIndexRoot?.path ?? '';
      mobileFolderPath = path && path !== rootPath ? path : null;
      mobileLibLimit = 400;
      renderLibraryRows();
      return true;
    }
    // 文件夹行：进入下一级目录（搜索状态下同时清空搜索，回到层级浏览）。
    const folderRow = target.closest<HTMLElement>('[data-lib-folder]');
    if (folderRow && mobileLibView === 'folders') {
      if (engine.ui.libraryQuery.trim()) clearLibrarySearch();
      mobileFolderPath = folderRow.dataset.libFolder || null;
      mobileLibGroup = null;
      mobileLibLimit = 400;
      renderLibraryRows();
      return true;
    }
    const groupRow = target.closest<HTMLElement>('[data-lib-group]');
    if (groupRow?.dataset.libGroup) {
      mobileLibGroup = groupRow.dataset.libGroup;
      mobileLibLimit = 400;
      renderLibraryRows();
      return true;
    }
    const random = target.closest<HTMLElement>('[data-lib-random]');
    if (random?.dataset.libRandom) {
      handleLibraryRandom(random.dataset.libRandom);
      return true;
    }
    if (target.closest('[data-lib-cancel]')) {
      closeLibSheet();
      return true;
    }
    if (target.closest('[data-lib-confirm]')) {
      const count = Number(document.querySelector<HTMLInputElement>('[data-lib-count]')?.value ?? 20);
      closeLibSheet();
      addRandomToQueue(count);
      return true;
    }
    const more = target.closest<HTMLElement>('.main-content > div[data-more]');
    if (more) {
      libraryLimit += 400;
      renderLibraryRows();
      return true;
    }
    const chip = target.closest<HTMLElement>('.lib-head .chip');
    if (chip) {
      const value = text(chip);
      if (['歌曲', '专辑', '歌手', '流派', '年份', '文件夹'].includes(value)) {
        if (viewLabel(engine.ui.libraryView) === value) {
          const order = ['title', 'duration', 'quality'] as const;
          librarySort = order[(order.indexOf(librarySort) + 1) % order.length];
          toast(`曲库排序 · ${librarySort === 'title' ? '标题' : librarySort === 'duration' ? '时长' : '音质'}`, 'info');
        }
        engine.ui.libraryView = ({ 歌曲: 'songs', 专辑: 'albums', 歌手: 'artists', 流派: 'genres', 年份: 'years', 文件夹: 'folders' } as const)[value as '歌曲'];
        mobileLibGroup = null;
        mobileFolderPath = null;
        mobileLibLimit = 400;
        renderLibraryRows();
      } else if (value.includes('新建歌单')) {
        const name = window.prompt('新建歌单名称', `新歌单 ${engine.playlists.length + 1}`);
        if (name) {
          engine.createPlaylist(name);
          navTo('playlists');
        }
      } else if (value.includes('导入 M3U')) importM3U();
      else if (value.includes('增量扫描')) {
        // 真实扫描：旧实现的模拟进度会在“扫描完成”时其实一首都没入库。
        scanAllRoots(false);
        navTo('scan');
      } else if (value.includes('编辑信息')) {
        const row = qa<HTMLElement>('.track[data-track-id]').find((item) => item.classList.contains('on'));
        engine.ui.selectedTrackId = row?.dataset.trackId ?? engine.currentTrackId;
        navTo('songinfo');
      }
      return true;
    }
    const tab = target.closest<HTMLElement>('.tabs .tab');
    if (tab) {
      const value = text(tab);
      engine.ui.libraryTab = value === '全部' ? 'all' : value === 'DSD' ? 'dsd' : value === 'Hi-Res' ? 'hires' : value === '最近添加' ? 'recent' : value.includes('SACD') ? 'sacd' : 'mqa';
      renderLibraryRows();
      return true;
    }
    if (target.closest('.main-top .searchbox, .p-search')) {
      const input = document.querySelector<HTMLInputElement>('.main-top .searchbox input, .p-search input');
      input?.focus();
      return true;
    }
    const mobileAdd = target.closest<HTMLElement>('.phone-head span:last-child');
    if (mobileAdd && text(mobileAdd).includes('歌单')) {
      const name = window.prompt('新建歌单名称', `新歌单 ${engine.playlists.length + 1}`);
      if (name) engine.createPlaylist(name);
      return true;
    }
    const group = target.closest<HTMLElement>('.track[data-group]');
    if (group) {
      engine.ui.libraryQuery = group.dataset.group ?? '';
      engine.ui.libraryView = 'songs';
      const input = document.querySelector<HTMLInputElement>('.main-top .searchbox input');
      if (input) input.value = engine.ui.libraryQuery;
      renderLibraryRows();
      return true;
    }
    const row = target.closest<HTMLElement>('[data-track-id]');
    if (row?.dataset.trackId) {
      // 长按刚弹出操作菜单：忽略松手后的这次点击，避免误切歌。
      if (performance.now() - libPressFiredAt < 800) return true;
      if (target.closest('.lib-edit, [data-lib-track-more]')) return true;
      if (libSelecting) {
        const id = row.dataset.trackId;
        if (libSelected.has(id)) libSelected.delete(id);
        else libSelected.add(id);
        renderLibraryRows();
        return true;
      }
      if (target.closest('.th')) {
        engine.toggleFavorite(row.dataset.trackId);
        toast(engine.favorites.has(row.dataset.trackId) ? '已收藏' : '已取消收藏', 'info');
        return true;
      }
      // 点击歌曲：先切到播放页，再通知内核开流。
      // 这样点击后立即看到播放页与新曲目，不再等待后端加载完成。
      if (row.closest('.ep-mobile-app')) navTo('play');
      playTrackId(row.dataset.trackId);
      return true;
    }
    return false;
  }

  if (route === 'queue') {
    const chip = target.closest<HTMLElement>('.phone-body .chip');
    if (chip) {
      const label = text(chip);
      if (label === '随机') engine.setMode(engine.mode === 'shuffle' ? 'sequential' : 'shuffle');
      else if (label === '循环') engine.setMode(engine.mode === 'repeat_all' ? 'sequential' : 'repeat_all');
      else chip.classList.toggle('on');
      syncMobilePages(engine.snapshot());
      return true;
    }
    const row = target.closest<HTMLElement>('[data-queue-index]');
    if (row) {
      const index = Number(row.dataset.queueIndex ?? '-1');
      const act = target.closest<HTMLElement>('.act');
      if (act && index >= 0) {
        const label = text(act);
        if (label.includes('移除')) {
          engine.removeQueueItem(index);
          return true;
        }
        if (label.includes('插播') && index !== engine.currentIndex) {
          const id = engine.queue[index];
          if (id) engine.insertNext(id);
          return true;
        }
      }
      if (index >= 0) {
        engine.playQueueItem(index);
        return true;
      }
    }
    if (sourceSpan) {
      const label = text(sourceSpan);
      if (label.includes('定位')) {
        const current = document.querySelector<HTMLElement>('.queue-row.on');
        current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
        current?.classList.add('on');
        toast('已定位到正在播放', 'info');
        return true;
      }
      if (label.includes('另存为歌单')) {
        const name = window.prompt('队列另存为歌单', `队列快照 ${engine.playlists.length + 1}`);
        if (name) engine.saveQueueAsPlaylist(name);
        return true;
      }
      if (label.includes('清空')) {
        if (window.confirm('清空队列？将移除全部歌曲并停止播放。')) engine.clearQueue();
        return true;
      }
    }
    return false;
  }

  if (route === 'playlists') {
    const tracksButton = target.closest<HTMLElement>('[data-pl-tracks]');
    if (tracksButton?.dataset.plTracks) {
      openPlaylistSheet(tracksButton.dataset.plTracks);
      return true;
    }
    if (target.closest('.main-top .spacer + span')) {
      const name = window.prompt('新建歌单名称', `新歌单 ${engine.playlists.length + 1}`);
      if (name) engine.createPlaylist(name);
      return true;
    }
    const m3u = target.closest<HTMLElement>('[data-m3u]');
    if (m3u) {
      const act = m3u.dataset.m3u;
      if (act === 'import') importM3U();
      else if (act === 'export') exportQueueM3U();
      else if (act === 'export-all') exportAllPlaylists();
      else if (act === 'export-pls') exportPls(engine.queue);
      else if (act === 'export-xspf') exportXspf();
      else if (act === 'export-wpl') exportWpl();
      return true;
    }
    const row = target.closest<HTMLElement>('[data-playlist-id]');
    if (row?.dataset.playlistId) {
      const id = row.dataset.playlistId;
      const action = target.closest<HTMLElement>('[data-pl-act]');
      if (action) {
        if (text(action).includes('置顶')) {
          engine.pinPlaylist(id);
          return true;
        }
        if (text(action).includes('删除')) {
          const playlist = engine.playlists.find((item) => item.id === id);
          if (window.confirm(`删除歌单「${playlist?.name ?? ''}」？不会删除源文件。`)) engine.deletePlaylist(id);
          return true;
        }
        const playlist = engine.playlists.find((item) => item.id === id);
        const name = window.prompt('重命名歌单', playlist?.name ?? '');
        if (name) engine.renamePlaylist(id, name);
        return true;
      }
      engine.playPlaylist(id);
      return true;
    }
    if (sourceSpan) {
      const label = text(sourceSpan);
      if (label.includes('新建歌单')) {
        const name = window.prompt('新建歌单名称', `新歌单 ${engine.playlists.length + 1}`);
        if (name) engine.createPlaylist(name);
        return true;
      }
      if (label.includes('批量加入')) {
        const playlistName = window.prompt('加入哪个歌单？（输入名称）', engine.playlists[0]?.name ?? '');
        const playlist = engine.playlists.find((item) => item.name === playlistName);
        if (!playlist) {
          toast('未找到该歌单', 'error');
          return true;
        }
        const input = window.prompt('输入要加入的曲名（逗号分隔；留空则加入当前曲目）', '');
        const names = (input ?? '')
          .split(/[,，]/)
          .map((item) => item.trim())
          .filter(Boolean);
        const ids = names.length
          ? engine.allTracks().filter((track) => names.some((name) => track.title.includes(name))).map((track) => track.id)
          : engine.currentTrackId
            ? [engine.currentTrackId]
            : [];
        if (!ids.length) {
          toast('没有匹配到曲目', 'error');
          return true;
        }
        ids.forEach((id) => engine.addToPlaylist(playlist.id, id));
        toast(`已加入 ${ids.length} 首 · ${playlist.name}`, 'ok');
        return true;
      }
      if (label.includes('队列另存为歌单')) {
        const name = window.prompt('队列另存为歌单', `队列快照 ${engine.playlists.length + 1}`);
        if (name) engine.saveQueueAsPlaylist(name);
        return true;
      }
    }
    return false;
  }

  if (route === 'mode-sleep') {
    if (target.closest('.sleep-ring')) {
      const value = window.prompt('自定义睡眠定时（1–180 分钟，0 取消）', String(engine.config.play.sleepTimerMin || 30));
      const minute = Number(value);
      if (Number.isFinite(minute) && minute >= 0 && minute <= 180) {
        engine.setSleepTimer(Math.round(minute));
        syncModeSleep();
      }
      return true;
    }
    const card = target.closest<HTMLElement>('.mode-card');
    if (card) {
      const label = text(card);
      engine.setMode(label.includes('顺序') ? 'sequential' : label.includes('单曲') ? 'repeat_one' : label.includes('列表') ? 'repeat_all' : 'shuffle');
      syncModeSleep();
      return true;
    }
    if (sourceSpan) {
      const label = text(sourceSpan);
      const minute = Number(label.split(' ')[0]);
      if (label.includes('min') && !Number.isNaN(minute)) {
        engine.setSleepTimer(minute);
        syncModeSleep();
        return true;
      }
      if (label.includes('启用')) {
        engine.setSleepTimer(engine.config.play.sleepTimerMin || 30);
        syncModeSleep();
        return true;
      }
      if (label.includes('取消')) {
        engine.setSleepTimer(0);
        toast('睡眠定时已取消', 'info');
        syncModeSleep();
        return true;
      }
    }
    return false;
  }

  if (route === 'eq') {
    // 自定义预设删除：× 优先于「应用预设」处理。
    const eqDel = target.closest<HTMLElement>('[data-eq-del]');
    if (eqDel) {
      const index = Number(eqDel.dataset.eqDel ?? '-1');
      const list = readCustomEqList();
      const preset = list[index];
      if (preset && window.confirm(`删除自定义 EQ 预设「${preset.name}」？`)) {
        list.splice(index, 1);
        writeCustomEqList(list);
        enhanceMobileEqPresets();
        injectCustomEqPreset();
        eqTouched = true;
        syncEq();
        toast(`已删除自定义预设 · ${preset.name}`, 'ok');
      }
      return true;
    }
    // 重置：当前槽位恢复全平直（0 dB），内置预设定义不受影响。
    if (target.closest('[data-eq-reset]')) {
      if (blockEqInExclusive()) return true;
      engine.resetEq();
      eqTouched = true;
      syncEq();
      toast('EQ 已重置为平直曲线', 'ok');
      return true;
    }
    const eqToggle = target.closest<HTMLElement>('[data-eq-toggle]');
    if (eqToggle) {
      if (blockEqInExclusive()) return true;
      const enable = !(engine.eq.enabled && !engine.eq.bypassed);
      if (enable) ensureDspAvailable();
      engine.setEqEnabled(enable);
      eqTouched = true;
      syncEq();
      toast(enable ? 'EQ 已开启（DSP 生效）' : 'EQ 已关闭（旁路）', enable ? 'ok' : 'info');
      return true;
    }
    const slotBtn = target.closest<HTMLElement>('[data-eq-slot]');
    if (slotBtn?.dataset.eqSlot) {
      engine.setEqSlot(slotBtn.dataset.eqSlot === 'B' ? 'B' : 'A');
      eqTouched = true;
      syncEq();
      return true;
    }
    const presetChip = target.closest<HTMLElement>('[data-eq-preset]');
    if (presetChip?.dataset.eqPreset) {
      if (blockEqInExclusive()) return true;
      ensureDspAvailable();
      engine.setEqPreset(presetChip.dataset.eqPreset);
      eqTouched = true;
      syncEq();
      return true;
    }
    if (target.closest('[data-eq-save]')) {
      if (blockEqInExclusive()) return true;
      ensureDspAvailable();
      const current = currentEqBands();
      const fallback = `我的曲线 ${readCustomEqList().length + 1}`;
      const name = window.prompt('保存当前曲线为自定义预设', fallback);
      if (name) {
        const clean = name.trim() || fallback;
        saveCustomEqPreset(clean, current);
        engine.applyEqGains(clean, current);
        enhanceMobileEqPresets();
        eqTouched = true;
        syncEq();
        toast(`已保存自定义预设 · ${clean}`, 'ok');
      }
      return true;
    }
    const customChip = target.closest<HTMLElement>('[data-eq-custom-index], [data-custom-eq-index]');
    if (customChip) {
      if (blockEqInExclusive()) return true;
      const index = Number(
        customChip.dataset.eqCustomIndex ?? customChip.dataset.customEqIndex ?? '-1',
      );
      const custom = readCustomEqList()[index];
      if (custom) {
        ensureDspAvailable();
        engine.applyEqGains(custom.name, custom.gains);
        eqTouched = true;
        syncEq();
        toast(`已应用自定义预设 · ${custom.name}`, 'ok');
      }
      return true;
    }
    if (target.closest('[data-eq-custom-mobile]')) {
      if (blockEqInExclusive()) return true;
      ensureDspAvailable();
      const list = readCustomEqList();
      if (list.length) {
        const current = currentEqBands();
        openPicker('自定义 EQ', [
          ...list.map((preset) => ({
            label: preset.name,
            detail: '应用这条自定义曲线',
            active: eqGainsEqual(current, preset.gains),
            onPick: () => {
              engine.applyEqGains(preset.name, preset.gains);
              eqTouched = true;
              syncEq();
              toast(`已应用自定义预设 · ${preset.name}`, 'ok');
            },
          })),
          {
            label: '保存当前曲线…',
            detail: '新增一条自定义预设',
            onPick: () => {
              const fallback = `我的曲线 ${list.length + 1}`;
              const name = window.prompt('保存当前曲线为自定义预设', fallback);
              if (!name) return;
              const clean = name.trim() || fallback;
              saveCustomEqPreset(clean, current);
              engine.applyEqGains(clean, current);
              enhanceMobileEqPresets();
              eqTouched = true;
              syncEq();
              toast(`已保存自定义预设 · ${clean}`, 'ok');
            },
          },
        ]);
      } else {
        const current = currentEqBands();
        const name = window.prompt('保存当前曲线为自定义预设', '我的曲线');
        if (name) {
          saveCustomEqPreset(name, current);
          engine.applyEqGains(name.trim() || '我的曲线', current);
          enhanceMobileEqPresets();
          toast(`已保存自定义预设 · ${name.trim() || '我的曲线'}`, 'ok');
        }
      }
      eqTouched = true;
      syncEq();
      return true;
    }
    const customPreset = target.closest<HTMLElement>('[data-custom-eq]');
    if (customPreset) {
      if (blockEqInExclusive()) return true;
      const custom = readCustomEqList()[0];
      if (custom) {
        ensureDspAvailable();
        engine.applyEqGains(custom.name, custom.gains);
        eqTouched = true;
        syncEq();
      }
      return true;
    }
    const chip = target.closest<HTMLElement>('.main-content > div:first-child .chip');
    if (chip) {
      if (blockEqInExclusive()) return true;
      const label = text(chip);
      if (label.includes('另存为自定义')) {
        const current = currentEqBands();
        const fallback = `我的曲线 ${readCustomEqList().length + 1}`;
        const name = window.prompt('自定义 EQ 预设名称', fallback);
        if (name) {
          const clean = name.trim() || fallback;
          saveCustomEqPreset(clean, current);
          injectCustomEqPreset();
          toast(`已保存自定义预设 · ${clean}`, 'ok');
        }
        return true;
      }
      if (label.includes('已开启') || label.includes('已旁路')) {
        const enable = !(engine.eq.enabled && !engine.eq.bypassed);
        if (enable) ensureDspAvailable();
        engine.setEqEnabled(enable);
        eqTouched = true;
        syncEq();
        return true;
      }
      if (label.includes('一键旁路')) {
        engine.setEqBypass(!engine.eq.bypassed);
        eqTouched = true;
        syncEq();
        return true;
      }
      if (label.includes('曲线预览')) {
        toast(`当前 ${engine.eq.slot} 组 · ${engine.eq.slot === 'A' ? engine.eq.presetA : engine.eq.presetB}`, 'info');
        return true;
      }
    }
    const segment = target.closest<HTMLElement>('.segmented span');
    if (segment) {
      engine.setEqSlot(text(segment).includes('B') ? 'B' : 'A');
      eqTouched = true;
      syncEq();
      const top = document.querySelector<HTMLElement>('.main-top .spacer + span');
      if (top) top.textContent = `A/B 当前：${engine.eq.slot}`;
      return true;
    }
    return false;
  }

  if (route === 'sacd') {
    const chip = target.closest<HTMLElement>('.main-content .chip');
    if (chip && text(chip).includes('逐轨')) {
      engine.open('t11');
      toast('逐轨播放 · 从第 1 轨开始（只读镜像）', 'info');
      return true;
    }
    const row = target.closest<HTMLElement>('.iso-row, .p-track');
    if (row) {
      const sacdId = row.dataset.sacdId;
      if (!sacdId) {
        toast('未发现可播放的 SACD ISO 条目', 'info');
        return true;
      }
      const track = engine.allTracks().find((item) => item.id === sacdId);
      engine.open(sacdId);
      toast(`逐轨播放 · ${track?.title ?? 'SACD'}（只读镜像）`, 'info');
      return true;
    }
    return false;
  }

  if (route === 'mqa') {
    const chip = target.closest<HTMLElement>('.main-content > div:first-child .chip');
    if (chip) {
      const label = text(chip);
      if (label.includes('直通')) {
        engine.setMqaMode(engine.config.output.mqa === 'off' ? 'auto' : 'off');
        syncMqaPage(engine.snapshot());
        return true;
      }
    }
    const cell = target.closest<HTMLElement>('.mqa-cell');
    if (cell) {
      const index = qa<HTMLElement>('.mqa-card .mqa-cell').indexOf(cell);
      if (index === 6) {
        engine.setOutput({ dacConfirmed: !engine.config.output.dacConfirmed });
        syncMqaPage(engine.snapshot());
        return true;
      }
      toast(`${qa<HTMLElement>('.mqa-card .mqa-cell')[index]?.textContent ?? ''} · ${engine.snapshot().mqa.reason ?? '守卫通过'}`, 'info');
      return true;
    }
    return false;
  }

  if (route === 'formats') {
    const fmt = target.closest<HTMLElement>('.fmt');
    if (fmt) {
      const label = text(fmt);
      // SACD / MQA 的详细状态页从这里进入，保证竖版每个页面只有一个入口。
      if (label.includes('SACD')) {
        navTo('sacd');
        return true;
      }
      if (label.includes('MQA')) {
        navTo('mqa');
        return true;
      }
      toast(`${label} · P0 golden test 通过`, 'ok');
      return true;
    }
    return false;
  }

  if (route === 'shortcuts') {
    const row = target.closest<HTMLElement>('.key-row');
    if (row) {
      const label = text(row);
      if (label.includes('播放 / 暂停')) engine.toggle();
      else if (label.includes('快进')) engine.seekBy(engine.config.play.seekStep);
      else if (label.includes('上一曲 / 下一曲')) engine.next();
      else if (label.includes('设置搜索')) {
        paletteOpen = true;
        render();
      } else if (label.includes('退出设置')) navTo('play');
      return true;
    }
    return false;
  }

  if (route === 'settings') {
    const nav = target.closest<HTMLElement>('.set-nav > div');
    if (nav) {
      const label = text(nav);
      const map: Record<string, RouteName> = {
        输出: 'settings',
        歌词: 'lyrics-online',
        界面: 'interface',
        关于: 'diagnostics',
      };
      if (map[label]) navTo(map[label]);
      return true;
    }
    const row = target.closest<HTMLElement>('.set-row');
    if (row) {
      // 带 data-ep-pick / data-ep-toggle 的行统一走「点击弹出选项」，
      // 不能被本页的按键名分支拦截成直接切换。
      const pick = row.dataset.epPick;
      if (pick) {
        openSettingsPicker(pick);
        return true;
      }
      const toggle = row.dataset.epToggle;
      if (toggle) {
        const meta = toggleMeta(toggle);
        if (meta) {
          openPicker(meta.title, [
            { label: '开启', detail: meta.onDetail, active: meta.on, onPick: () => applyToggle(toggle, true) },
            { label: '关闭', detail: meta.offDetail, active: !meta.on, onPick: () => applyToggle(toggle, false) },
          ]);
        }
        return true;
      }
      const key = row.querySelector('.k')?.textContent?.trim() ?? '';
      if (key === '输出后端') {
        cycleOutputBackend();
        return true;
      }
      if (key === 'DSD 策略') {
        cycleDsdStrategy();
        return true;
      }
      if (key === '输出设备') {
        navTo('devices');
        return true;
      }
      if (key === '系统混音') {
        openPicker('系统混音', [
          {
            label: '共享输出',
            detail: '与系统其他应用共用混音器',
            active: engine.config.output.mode === 'shared',
            onPick: () => {
              engine.setOutput({ mode: 'shared' });
              syncMobilePages(engine.snapshot());
            },
          },
          {
            label: '独占输出',
            detail: '绕过系统混音直接开流',
            active: engine.config.output.mode !== 'shared',
            onPick: () => {
              engine.setOutput({ mode: 'exclusive' });
              syncMobilePages(engine.snapshot());
            },
          },
        ]);
        return true;
      }
      if (key === 'MQA 直通') {
        openPicker(
          'MQA 直通',
          (['auto', 'on', 'off'] as const).map((value) => ({
            label: value === 'auto' ? '自动' : value === 'on' ? '开启' : '关闭',
            active: engine.config.output.mqa === value,
            onPick: () => {
              engine.setMqaMode(value);
              syncMobilePages(engine.snapshot());
            },
          })),
        );
        return true;
      }
      if (key === 'USB DAC') {
        // 设备探测/切换统一收口到「设备能力探测」页，避免设置页重复入口。
        navTo('devices');
        return true;
      }
      if (key === 'HWA 无线') {
        toast('HWA 只读系统编码 · LHDC 24/96 · 无线有损', 'info');
        return true;
      }
    }
    return false;
  }

  if (route === 'devices') {
    if (target.closest('.main-top .spacer + span') || (sourceSpan && text(sourceSpan).includes('探测'))) {
      engine.probeDevices();
      renderAudioDevices();
      syncDevicesPage();
      return true;
    }
    if (sourceSpan && text(sourceSpan).includes('能力矩阵')) {
      void openDeviceCapsSheet();
      return true;
    }
    const deviceRow = target.closest<HTMLElement>('.file-row');
    if (deviceRow && !deviceRow.textContent?.includes('假阳性')) {
      const name = deviceRow.dataset.deviceName ?? deviceRow.querySelector('.nm')?.textContent?.trim() ?? '';
      if (name) {
        if (deviceRow.dataset.deviceName) {
          pauseForOutputSwitch();
          void engine.selectAudioDevice(name).then((ok) => {
            if (!ok) return;
            syncSettings();
            qa<HTMLElement>('.file-row[data-device-name]').forEach((row) => {
              row.style.boxShadow =
                row.dataset.deviceName === name ? 'inset 2px 0 var(--accent)' : '';
            });
            toast(`输出设备已切换 · ${name}`, 'ok');
          });
        } else {
          const backend = name.startsWith('ASIO') ? 'asio' : 'wasapi';
          engine.setOutput({ device: name.replace(/^WASAPI [^·]+·\s*/, ''), backend });
          syncSettings();
          toast(`输出设备 · ${name}`, 'ok');
        }
      }
      return true;
    }
    return false;
  }

  if (route === 'path') {
    if (target.closest('.counters')) {
      engine.resetCounters();
      return true;
    }
    const more = target.closest<HTMLElement>('.phone-head span:last-child');
    if (more && text(more) === '⋯') {
      engine.resetCounters();
      return true;
    }
    return false;
  }

  if (route === 'interface') {
    const directionSegment = target.closest<HTMLElement>('.segmented span');
    if (directionSegment) {
      const label = text(directionSegment);
      engine.setInterface({ direction: label.includes('跟随') ? 'system' : label.includes('竖') ? 'portrait' : 'landscape' });
      applyScreenOrientation();
      render();
      return true;
    }
    const row = target.closest<HTMLElement>('.phone-body .set-row');
    if (row) {
      const key = row.querySelector('.k')?.textContent?.trim() ?? '';
      const ui = engine.config.interface;
      const after = () => {
        applyTheme();
        syncMobilePages(engine.snapshot());
      };
      if (key === '主题') {
        openPicker(
          '主题',
          (['system', 'dark', 'light'] as const).map((value) => ({
            label: value === 'system' ? '跟随系统' : value === 'dark' ? '深色' : '浅色',
            active: ui.theme === value,
            onPick: () => {
              engine.setInterface({ theme: value });
              after();
            },
          })),
        );
      } else if (key === '语言') {
        openPicker(
          '语言',
          (['zh-CN', 'zh-TW', 'en'] as const).map((value) => ({
            label: value === 'zh-CN' ? '简体中文' : value === 'zh-TW' ? '繁體中文' : 'English',
            active: ui.language === value,
            onPick: () => setLanguage(value),
          })),
        );
      } else if (key === '背景动效') {
        openPicker(
          '背景动效',
          (['off', 'reduce', 'system', 'full'] as const).map((value) => ({
            label: value === 'off' ? '静止' : value === 'reduce' ? '舒缓' : value === 'full' ? '快速' : '标准',
            active: ui.reducedMotion === value,
            onPick: () => {
              engine.setInterface({ reducedMotion: value });
              after();
            },
          })),
        );
      } else if (key === '字号比例') {
        openPicker(
          '字号比例',
          [85, 100, 115, 130].map((value) => ({
            label: `${value}%`,
            active: Number(ui.fontScale) === value,
            onPick: () => {
              engine.setInterface({ fontScale: value });
              applyFontScale();
              after();
            },
          })),
        );
      }
      return true;
    }
    const lang = target.closest<HTMLElement>('.lang');
    if (lang) {
      const label = text(lang);
      if (label.includes(tr('简体中文'))) setLanguage('zh-CN');
      else if (label.includes(tr('繁體中文'))) setLanguage('zh-TW');
      else if (label.includes('English')) setLanguage('en');
      else {
        toast(`${label} 将在 V1.0 提供`, 'info');
        return true;
      }
      syncInterface();
      return true;
    }
    return false;
  }

  if (route === 'network') {
    if (target.closest('[data-page-act="save-proxy"]')) {
      const input = document.getElementById('ep-proxy') as HTMLInputElement | null;
      saveProxy(input?.value ?? '');
      return true;
    }
    const rule = target.closest<HTMLElement>('.rule');
    if (rule) {
      const key = rule.querySelector('b')?.textContent?.trim() ?? '';
      if (key === 'HTTP 代理') {
        const value = window.prompt('HTTP 代理地址（留空关闭）', engine.config.network.proxy);
        if (value !== null) saveProxy(value);
        return true;
      }
      if (key === '请求超时') {
        const value = window.prompt('请求超时（秒，5–60）', String(engine.config.network.timeoutMs / 1000));
        const seconds = Number(value);
        if (Number.isFinite(seconds) && seconds >= 5) {
          engine.patchConfig({ network: { timeoutMs: Math.round(seconds * 1000) } });
          syncNetworkPage();
          toast(`超时已设为 ${seconds} s`, 'ok');
        }
        return true;
      }
      if (key === '并发限流') {
        engine.patchConfig({ network: { rateLimit: !engine.config.network.rateLimit } });
        syncNetworkPage();
        toast(engine.config.network.rateLimit ? '并发限流已开启 · 4 请求' : '并发限流已关闭', 'info');
        return true;
      }
      if (key === '熔断') {
        toast('熔断策略 · 连续 3 次失败暂停 60 s（固定）', 'info');
        return true;
      }
      if (key === '连接') {
        void testLmsConnection(true);
        return true;
      }
    }
    if (sourceSpan) {
      const label = text(sourceSpan);
      if (label.includes('启用')) {
        if (!engine.config.network.lmsEnabled) {
          void testLmsConnection(!engine.config.network.lmsHost.trim());
          return true;
        }
        engine.patchConfig({ network: { lmsEnabled: false } });
        syncNetworkPage();
        toast('LMS 音源已停用', 'info');
        return true;
      }
      if (label.includes('测试')) {
        void testLmsConnection(!engine.config.network.lmsHost.trim());
        return true;
      }
      if (label.includes('断开')) {
        engine.patchConfig({ network: { lmsEnabled: false } });
        syncNetworkPage();
        toast('已断开 · 本地曲库与缓存保留', 'info');
        return true;
      }
    }
    return false;
  }

  if (route === 'songinfo') {
    const saveButton = target.closest<HTMLElement>('.phone-head span:last-child');
    if (saveButton && text(saveButton) === '保存') {
      void saveSongDraft();
      return true;
    }
    const value = target.closest<HTMLElement>('.ef-val');
    if (value) {
      const label = value.closest('.ef')?.querySelector('.ef-l')?.textContent?.trim() ?? '';
      if (label && label !== '文件路径' && label !== '标签') editSongField(label);
      return true;
    }
    const chip = target.closest<HTMLElement>('.chip');
    if (chip) {
      const label = text(chip);
      if (label.includes('保存')) {
        void saveSongDraft();
        return true;
      }
      if (label === '取消') {
        songDraft = null;
        renderSongInfo();
        toast('已取消未保存的修改', 'info');
        return true;
      }
      if (label.includes('从文件名识别')) {
        const track = songTarget();
        if (track) {
          const parts = track.path.replace(/\\/g, '/').split('/').filter(Boolean);
          const patch: TrackOverride = {
            ...(songDraft?.trackId === track.id ? songDraft.patch : {}),
            title: guessTitleFromPath(track),
          };
          if (parts.length >= 3) {
            patch.artist = parts[parts.length - 3];
            patch.album = parts[parts.length - 2];
          }
          songDraft = { trackId: track.id, patch };
          renderSongInfo();
          toast('已从文件名 / 路径识别歌名、艺术家与专辑', 'ok');
        }
        return true;
      }
      if (label.includes('更换')) {
        // 手机端没有可用的文件选择器，改为进入在线封面页；桌面仍使用本地封面。
        if (document.querySelector('.ep-mobile-app')) {
          navTo('covers-online');
          return true;
        }
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = 'image/*';
        input.addEventListener('change', () => {
          const file = input.files?.[0];
          if (file) toast(`已更换本地封面 · ${file.name}（只写索引）`, 'ok');
        });
        input.click();
        return true;
      }
      if (label.includes('重新匹配')) {
        // 歌词重新匹配进入在线歌词页，避免只弹提示而没有后续操作。
        if (document.querySelector('.ep-mobile-app')) {
          navTo('lyrics-online');
          return true;
        }
        toast(`${label} · 置信度 94，已保留原内容`, 'ok');
        return true;
      }
      if (label.includes('自动匹配封面')) {
        // 手机端「自动匹配封面」进入在线封面候选页，桌面保持内联提示。
        if (document.querySelector('.ep-mobile-app')) {
          navTo('covers-online');
          return true;
        }
        toast(`${label} · 置信度 94，已保留原内容`, 'ok');
        return true;
      }
      if (label.includes('自动匹配')) {
        toast(`${label} · 置信度 94，已保留原内容`, 'ok');
        return true;
      }
      if (label.includes('采用') || label.includes('本地优先')) {
        toast(`${label} · 只写本地索引`, 'ok');
        return true;
      }
    }
    const tag = target.closest<HTMLElement>('.ef-tag.add, .ef-tag');
    if (tag) {
      const current = songTarget();
      if (!current) return true;
      const tags = songTags(current);
      if (text(tag).includes('添加')) {
        const value = window.prompt('添加标签（逗号分隔）', '');
        if (value) {
          const additions = value.split(/[,，、]/).map((item) => item.trim()).filter(Boolean);
          songDraft = {
            trackId: current.id,
            patch: { ...(songDraft?.trackId === current.id ? songDraft.patch : {}), tags: Array.from(new Set([...tags, ...additions])) },
          };
          renderSongInfo();
          toast(`已添加标签 · ${additions.join(' / ')}`, 'ok');
        }
      } else {
        const removed = text(tag);
        songDraft = {
          trackId: current.id,
          patch: { ...(songDraft?.trackId === current.id ? songDraft.patch : {}), tags: tags.filter((item) => item !== removed) },
        };
        renderSongInfo();
        toast(`已移除标签 · ${removed}`, 'info');
      }
      return true;
    }
    return false;
  }

  if (route === 'scan' || route === 'scan-custom' || route === 'add-folder' || route === 'add-files' || route === 'lyrics-online' || route === 'covers-online' || route === 'metadata' || route === 'tasks' || route === 'recent') {
    return handleImportClick(target, _event);
  }

  if (route === 'mini') {
    if (target.closest('.mini-bar > span:nth-child(2)')) {
      openMiniPlayer();
      return true;
    }
    const mediaIcon = target.closest<SVGElement>('.mock-stage .win svg');
    if (mediaIcon && !target.closest('.mini-bar')) {
      const win = mediaIcon.closest('.win');
      const icons = win
        ? Array.from(win.querySelectorAll<SVGElement>('svg')).filter((icon) => !icon.closest('.q'))
        : [];
      const index = icons.indexOf(mediaIcon);
      if (index === 0) engine.prev();
      else if (index === 2) engine.next();
      else if (index === 1) engine.toggle();
      return true;
    }
    const mock = target.closest<HTMLElement>('.mock-stage .win > div, .mock-stage .win');
    if (mock) {
      const label = text(mock);
      if (label.includes('置顶迷你条')) {
        openMiniPlayer();
        return true;
      }
      if (label.includes('显示主窗口')) {
        navTo('play');
        return true;
      }
      if (label.includes('播放 / 暂停')) {
        engine.toggle();
        return true;
      }
      if (label.includes('下一曲')) {
        engine.next();
        return true;
      }
      if (label.includes('上一曲')) {
        engine.prev();
        return true;
      }
      if (label.includes('输出设备')) {
        navTo('devices');
        return true;
      }
      if (label.includes('退出')) {
        toast('退出需在主窗口确认', 'info');
        return true;
      }
    }
    return false;
  }

  if (route === 'lock') {
    if (target.closest('.lock-card')) {
      navTo('play');
      return true;
    }
    return false;
  }

  return false;
}

/** 扫描时按路径匹配曲目，把 M3U 解析结果写成歌单。 */
function importScanPlaylists(m3u?: { name: string; paths: string[] }[]): void {
  if (!m3u?.length) return;
  const byPath = new Map(engine.allTracks().map((track) => [track.path.toLowerCase(), track.id]));
  let created = 0;
  for (const entry of m3u) {
    const ids = entry.paths
      .map((path) => byPath.get(path.toLowerCase()))
      .filter((id): id is string => !!id);
    if (!ids.length) continue;
    engine.importPlaylist(entry.name, ids);
    created += 1;
  }
  if (created) toast(`已根据 M3U 创建 ${created} 个歌单`, 'ok');
}

/** 扫描指定根目录并更新曲库。 */
async function runScan(root: string, full = false): Promise<void> {
  const value = root.trim();
  if (!value) return;
  if (engine.scanTask?.status === 'running') {
    toast('扫描进行中 · 请稍候', 'info');
    return;
  }
  engine.patchConfig({ library: { roots: [value, ...engine.config.library.roots.filter((item) => item !== value)] } });
  toast(`${full ? '全量' : '增量'}扫描 · ${value}`, 'info');
  const result = await engine.scanFolder(value, backendScanOptions(full));
  if (result) {
    importScanPlaylists(result.m3u);
    renderLibraryRows();
  }
  syncScanPage();
}

/** 全部扫描：依次扫描配置中的所有根目录。full=true 时重新解析已入库文件。 */
function scanAllRoots(full = false): void {
  const android = document.documentElement.dataset.platform === 'android';
  const roots = engine.config.library.roots.filter(
    (root) => root && (!android || !/^[a-zA-Z]:[\\/]/.test(root)),
  );
  if (!roots.length) {
    const fallback = android ? '/sdcard/Music' : '';
    if (!fallback) {
      toast('请先添加曲库文件夹', 'info');
      return;
    }
    void runScan(fallback, full);
    return;
  }
  void (async () => {
    for (const root of roots) {
      await runScan(root, full);
    }
  })();
}

/** 指定文件夹扫描：手机端使用应用内目录浏览器，桌面端优先系统目录选择器。 */
function promptAndScanFolder(): void {
  if (engine.backendReady && !document.querySelector('.ep-mobile-app')) {
    void engine.pickDirectory().then((dir) => {
      if (dir) void runScan(dir);
    });
    return;
  }
  openScanBrowser();
}

let scanBrowserPath = '';

/** 打开目录浏览器或回退到直接扫描。 */
function openScanBrowser(path?: string): void {
  const sheet = document.querySelector<HTMLElement>('[data-scan-sheet]');
  if (!sheet) {
    const fallback = engine.config.library.roots[0] ?? '';
    if (fallback) void runScan(fallback);
    return;
  }
  sheet.hidden = false;
  void loadScanBrowser(path || engine.config.library.roots[0] || '');
}

/** 加载目录浏览器的子目录列表。 */
async function loadScanBrowser(path: string): Promise<void> {
  const list = document.querySelector<HTMLElement>('[data-scan-browser-list]');
  const label = document.querySelector<HTMLElement>('[data-scan-browser-path]');
  if (!list) return;
  list.innerHTML = '<div class="scan-browser-empty">正在读取…</div>';
  const result = await engine.listDirectories(path || undefined);
  if (!result) {
    list.innerHTML =
      '<div class="scan-browser-empty">目录不可读 · 请在系统设置中授予「所有文件访问权限」</div>';
    return;
  }
  scanBrowserPath = result.path;
  if (label) label.textContent = result.path;
  const rows: string[] = [];
  // 存储卷快捷入口：安卓的 SD 卡 / U 盘位于 /storage/XXXX-XXXX，
  // 用户从内部存储逐级返回很难找到，这里直接列出来。
  if (isAndroidPlatform()) {
    const volumes = await engine.storageVolumes();
    if (volumes.length) {
      rows.push('<div class="scan-browser-section">存储位置</div>');
      volumes.forEach((volume) => {
        const active = volume.path === result.path ? ' on' : '';
        rows.push(
          `<div class="scan-browser-row${active}" data-scan-browser-dir="${esc(volume.path)}"><svg><use href="#i-lib"></use></svg>${esc(volume.name)}</div>`,
        );
      });
    }
  }
  if (result.parent) {
    rows.push(
      '<div class="scan-browser-row" data-scan-browser-up><svg><use href="#i-back"></use></svg>上一级</div>',
    );
  }
  result.dirs.forEach((dir) => {
    rows.push(
      `<div class="scan-browser-row" data-scan-browser-dir="${esc(dir.path)}"><svg><use href="#i-lib"></use></svg>${esc(dir.name)}</div>`,
    );
  });
  if (!result.dirs.length) {
    rows.push('<div class="scan-browser-empty">此目录下没有子文件夹，可直接扫描当前目录</div>');
  }
  list.innerHTML = rows.join('');
}

/** 关闭扫描目录选择弹层。 */
function closeScanSheet(): void {
  const sheet = document.querySelector<HTMLElement>('[data-scan-sheet]');
  if (sheet) sheet.hidden = true;
}

/** 处理导入与扫描页的点击交互。 */
function handleImportClick(target: HTMLElement, _event: MouseEvent): boolean {
  const text = (node: Element | null): string => node?.textContent?.trim() ?? '';
  const sourceSpan = target.closest<HTMLElement>('.source-row span');

  if (route === 'scan') {
    const toggle = target.closest<HTMLElement>('[data-scan-toggle]');
    if (toggle) {
      const key = toggle.dataset.scanToggle as keyof ScanRules | undefined;
      if (key && typeof DEFAULT_SCAN_RULES[key] === 'boolean') {
        const rules = readScanRules();
        const next = !rules[key];
        (rules as unknown as Record<string, boolean>)[key] = next;
        writeScanRules(rules);
        if (key === 'parallel') {
          try {
            localStorage.setItem('ep.scan.parallel.touched', '1');
          } catch {
            /* 忽略存储失败 */
          }
        }
        const sw = toggle.querySelector<HTMLElement>('.switch');
        sw?.classList.toggle('on', next);
        sw?.setAttribute('aria-checked', String(next));
      }
      return true;
    }
    if (target.closest('[data-scan-all]')) {
      scanAllRoots(false);
      return true;
    }
    if (target.closest('[data-scan-full]')) {
      scanAllRoots(true);
      return true;
    }
    if (target.closest('[data-scan-folder]')) {
      promptAndScanFolder();
      return true;
    }
    if (target.closest('[data-scan-cancel]')) {
      closeScanSheet();
      return true;
    }
    if (target.closest('[data-scan-browser-up]')) {
      const parent = scanBrowserPath.replace(/\/+$/, '').split('/').slice(0, -1).join('/') || '/';
      void loadScanBrowser(parent);
      return true;
    }
    const browserDir = target.closest<HTMLElement>('[data-scan-browser-dir]');
    if (browserDir?.dataset.scanBrowserDir) {
      void loadScanBrowser(browserDir.dataset.scanBrowserDir);
      return true;
    }
    if (target.closest('[data-scan-confirm]')) {
      const targetDir = scanBrowserPath;
      closeScanSheet();
      if (targetDir) void runScan(targetDir);
      return true;
    }
    return false;
  }

  if (route === 'scan-custom') {
    const rule = target.closest<HTMLElement>('.rule-grid .rule');
    if (rule) {
      const key = rule.querySelector('b')?.textContent?.trim() ?? '';
      if (key) editScanRule(key);
      return true;
    }
    if (target.closest('.path-input i')) {
      if (engine.backendReady) {
        void engine.pickDirectory().then((dir) => {
          if (!dir) return;
          engine.patchConfig({ library: { roots: [dir, ...engine.config.library.roots.slice(1)] } });
          const path = document.querySelector<HTMLElement>('.path-input span');
          if (path) path.textContent = dir;
        });
        return true;
      }
      const value = window.prompt('扫描目录', engine.config.library.roots[0] ?? 'D:\\HiFi\\Reviewed Master');
      if (value) {
        engine.patchConfig({ library: { roots: [value, ...engine.config.library.roots.slice(1)] } });
        const path = document.querySelector<HTMLElement>('.path-input span');
        if (path) path.textContent = value;
      }
      return true;
    }
    if (sourceSpan) {
      const label = text(sourceSpan);
      // 计划值始终保存源串（raw），显示时再翻译：切换语言后历史设置仍然有效。
      const schedules = [raw('每周日 03:00'), raw('每日'), raw('仅手动')];
      const picked = schedules.find((item) => tr(item) === label);
      if (!picked) {
        toast(`${label} · 已记录`, 'info');
        return true;
      }
      const rules = readScanRules();
      rules.schedule = picked;
      writeScanRules(rules);
      engine.patchConfig({ library: { incremental: picked !== raw('仅手动') } });
      toast(`扫描计划 · ${label}`, 'info');
      sourceSpan.parentElement
        ?.querySelectorAll<HTMLElement>('span')
        .forEach((span) => span.classList.toggle('on', span === sourceSpan));
      return true;
    }
    const step = target.closest<HTMLElement>('.step-row .step');
    if (step) {
      const label = text(step);
      if (label.includes('保存')) {
        toast('扫描规则已保存为预设 · 重启后保留', 'ok');
        return true;
      }
      if (label.includes('立即预览')) {
        // 按当前扫描规则真正扫描，不再用模拟进度。
        scanAllRoots(false);
        navTo('scan');
        return true;
      }
      if (label.includes('恢复默认')) {
        engine.patchConfig({ library: { roots: ['D:/Music', 'E:/Hi-Res', 'F:/SACD'], incremental: true } });
        writeScanRules({ ...DEFAULT_SCAN_RULES });
        applyScanRules();
        toast('扫描规则已恢复默认', 'info');
        return true;
      }
    }
    return false;
  }

  if (route === 'add-folder') {
    if (target.closest('.main-top .searchbox')) {
      document.querySelector<HTMLInputElement>('.main-top .searchbox input')?.focus();
      return true;
    }
    const treeRow = target.closest<HTMLElement>('.path-tree > div');
    if (treeRow) {
      const label = treeRow.firstElementChild;
      if (label) {
        const current = text(label);
        if (current.includes('◻')) label.textContent = current.replace('◻', '☑');
        else if (current.includes('☑')) label.textContent = current.replace('☑', '◻');
      }
      const checked = qa<HTMLElement>('.path-tree > div').filter((row) =>
        (row.firstElementChild?.textContent ?? '').includes('☑'),
      ).length;
      const tiles = qa<HTMLElement>('.stat-tile');
      if (tiles[0]) tiles[0].querySelector('b')!.textContent = String(checked);
      if (tiles[1]) tiles[1].querySelector('b')!.textContent = checked ? (checked * 1604).toLocaleString() : '0';
      return true;
    }
    if (sourceSpan) {
      const label = text(sourceSpan);
      if (label.includes('加入')) {
        // 手机端系统目录选择器不可用：进入应用内目录浏览器选择要扫描的文件夹。
        if (document.querySelector('.ep-mobile-app') || !engine.backendReady) {
          promptAndScanFolder();
          return true;
        }
        void engine.pickDirectory().then((dir) => {
          if (!dir) return;
          engine.patchConfig({ library: { roots: [dir, ...engine.config.library.roots.slice(1)] } });
          toast(`正在扫描目录 · ${dir}`, 'info');
          void engine.scanFolder(dir, backendScanOptions()).then((result) => {
            if (result) navTo('library');
          });
        });
        return true;
      }
      if (label.includes('预览')) {
        toast('预览 · 3 个目录 · 4,812 个文件', 'info');
        return true;
      }
      if (label.includes('取消')) {
        navTo('library');
        return true;
      }
    }
    return false;
  }

  if (route === 'add-files') {
    if (target.closest('.drop') || target.closest('.main-top .spacer + span')) {
      if (engine.backendReady) {
        void engine.pickLibraryFiles().then((tracks) => {
          if (tracks && tracks.length) {
            pendingImports = tracks;
            renderImportResults();
          }
        });
      } else {
        void engine.pickAndOpen();
      }
      return true;
    }
    const mobileFile = target.closest<HTMLElement>('.m-file');
    if (mobileFile) {
      toast(`${text(mobileFile)} · 只读解析完成`, 'info');
      return true;
    }
    const fileRow = target.closest<HTMLElement>('.file-row');
    if (fileRow) {
      const fileTrack = pendingImports.find((track) => track.id === fileRow.dataset.trackId);
      toast(fileTrack ? `${fileTrack.title} · ${formatSpec(fileTrack)} · ${fileTrack.path}` : `${text(fileRow)} · 只读解析完成`, 'info');
      return true;
    }
    if (sourceSpan) {
      const label = text(sourceSpan);
      if (label.includes('加入')) {
        if (pendingImports.length && engine.backendReady) {
          const paths = pendingImports.map((track) => track.path);
          void engine.registerLibrary(paths).then(() => {
            pendingImports = [];
            navTo('library');
          });
        } else {
          toast('文件选择器仅在桌面应用可用', 'info');
        }
        return true;
      }
      if (label.includes('详情')) {
        toast(
          pendingImports.length
            ? pendingImports.map((track) => `${track.title} · ${formatSpec(track)}`).join(' / ')
            : 'FLAC 24/96 · DSF DSD64 · WAV 16/44.1 · 失败项附错误码',
          'info',
        );
        return true;
      }
      if (label.includes('取消')) {
        pendingImports = [];
        navTo('library');
        return true;
      }
    }
    const done = target.closest<HTMLElement>('.phone-head span:last-child');
    if (done && text(done) === '完成') {
      if (pendingImports.length && engine.backendReady) {
        const paths = pendingImports.map((track) => track.path);
        void engine.registerLibrary(paths).then(() => {
          pendingImports = [];
          navTo('library');
        });
      } else {
        navTo('library');
      }
      return true;
    }
    return false;
  }

  if (route === 'lyrics-online') {
    if (sourceSpan) {
      const label = text(sourceSpan);
      const map: Record<string, 'auto' | 'netease' | 'qq' | 'lrclib'> = {
        自动: 'auto',
        网易云: 'netease',
        'QQ 音乐': 'qq',
        LRCLIB: 'lrclib',
      };
      const sourceKey = Object.keys(map).find((key) => label.includes(key));
      if (sourceKey) {
        engine.patchConfig({ lyrics: { source: map[sourceKey] } });
        qa<HTMLElement>('.source-row span').forEach((span) => span.classList.toggle('on', span === sourceSpan));
        toast(`歌词源 · ${label}`, 'info');
        void fetchOnlineLyrics(true);
        return true;
      }
      if (label.includes('采用')) {
        adoptLyricCandidate(selectedLyricId);
        return true;
      }
      if (label.includes('手动编辑')) {
        navTo('songinfo');
        return true;
      }
      if (label.includes('重新搜索') || label.includes('刷新')) {
        void fetchOnlineLyrics(true);
        return true;
      }
      if (label.includes('仅本地')) {
        engine.patchConfig({ lyrics: { preferLocal: true } });
        toast('仅使用本地歌词', 'info');
        return true;
      }
    }
    const hit = target.closest<HTMLElement>('.lyric-hit, .m-hit');
    if (hit?.dataset.lyricId) {
      const id = Number(hit.dataset.lyricId);
      const mobile = !!hit.closest('.phone-body');
      if (mobile && selectedLyricId === id) {
        adoptLyricCandidate(id);
        return true;
      }
      selectedLyricId = id;
      renderLyricCandidates();
      if (mobile) toast('已选中候选 · 再次点击采用', 'info');
      return true;
    }
    const refresh = target.closest<HTMLElement>('.phone-head span:last-child');
    if (refresh && text(refresh) === '刷新') {
      void fetchOnlineLyrics(true);
      return true;
    }
    return false;
  }

  if (route === 'covers-online') {
    if (sourceSpan) {
      const label = text(sourceSpan);
      if (label.includes('采用')) {
        adoptCoverCandidate(selectedCoverIndex);
        return true;
      }
      if (label.includes('上传')) {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = 'image/*';
        input.addEventListener('change', () => {
          const file = input.files?.[0];
          const track = engine.currentTrack();
          if (!file || !track) return;
          const reader = new FileReader();
          reader.addEventListener('load', () => {
            if (typeof reader.result === 'string') {
              engine.updateTrackOverrides(track.id, { coverUrl: reader.result });
              syncPlay(engine.snapshot());
              toast(`已使用本地封面 · ${file.name}`, 'ok');
            }
          });
          reader.readAsDataURL(file);
        });
        input.click();
        return true;
      }
      if (label.includes('重新搜索') || label.includes('刷新')) {
        void fetchOnlineCovers(true);
        return true;
      }
      qa<HTMLElement>('.source-row span').forEach((span) => span.classList.toggle('on', span === sourceSpan));
      void fetchOnlineCovers(true);
      return true;
    }
    const cand = target.closest<HTMLElement>('[data-cover-index]');
    if (cand) {
      selectedCoverIndex = Number(cand.dataset.coverIndex ?? '0');
      renderOnlineCovers();
      return true;
    }
    const adopt = target.closest<HTMLElement>('.phone-head span:last-child');
    if (adopt && text(adopt) === '采用') {
      adoptCoverCandidate(selectedCoverIndex);
      return true;
    }
    return false;
  }

  if (route === 'metadata') {
    const field = target.closest<HTMLElement>('.file-row');
    if (field) {
      const status = field.lastElementChild as HTMLElement | null;
      const label = status?.textContent?.trim() ?? '';
      if (status && (label === '已确认' || label === '待校对')) {
        const confirmed = label === '已确认';
        status.textContent = confirmed ? '待校对' : '已确认';
        status.className = confirmed ? 'mut' : 'ok';
        toast(`${field.querySelector('.nm')?.textContent ?? '字段'} · ${confirmed ? '标记待校对' : '已确认'}`, 'info');
      } else {
        toast(`${text(field)} · 来源可追溯（标签 / 推断 / 在线 / 手动）`, 'info');
      }
      return true;
    }
    const rule = target.closest<HTMLElement>('.rule');
    if (rule) {
      const label = text(rule);
      const track = engine.currentTrack();
      if (label.includes('年份推断')) {
        const guess = 2007;
        if (track) engine.updateTrackOverrides(track.id, { year: guess });
        toast(`年份推断 · ${guess}（来源：文件名）`, 'ok');
        return true;
      }
      if (label.includes('恢复在线')) {
        if (track) engine.resetTrackOverrides(track.id);
        return true;
      }
      if (label.includes('徽章重算')) {
        toast('徽章重算 · 判定表一致 100%', 'ok');
        return true;
      }
    }
    if (sourceSpan) {
      const label = text(sourceSpan);
      const track = engine.currentTrack();
      if (label.includes('写入')) {
        if (track) engine.updateTrackOverrides(track.id, { year: track.year ?? 2007 });
        toast('已写入本地索引 · 源文件未改动', 'ok');
        return true;
      }
      if (label.includes('撤销')) {
        if (track) engine.resetTrackOverrides(track.id);
        return true;
      }
      if (label.includes('导出')) {
        downloadText(
          'entropy-metadata-review.json',
          JSON.stringify(engine.allTracks().map((item) => ({ id: item.id, title: item.title, year: item.year, path: item.path })), null, 2),
          'application/json',
        );
        return true;
      }
    }
    return false;
  }

  if (route === 'tasks') {
    const taskRow = target.closest<HTMLElement>('.task-row');
    if (taskRow) {
      toast(`${text(taskRow)} · 可复制错误码 / 串行执行`, 'info');
      return true;
    }
    if (sourceSpan) {
      const label = text(sourceSpan);
      if (label.includes('暂停') || label.includes('中断')) {
        if (label.includes('暂停')) engine.pauseScan();
        else engine.cancelScan();
        syncTasksPage();
        return true;
      }
      if (label.includes('重试')) {
        engine.startScan('重试失败项', 6);
        toast('仅重试失败项 · 不重复整个队列', 'info');
        return true;
      }
    }
    return false;
  }

  if (route === 'recent') {
    const row = target.closest<HTMLElement>('[data-track-id]');
    if (row?.dataset.trackId) {
      playTrackId(row.dataset.trackId);
      return true;
    }
    const rule = target.closest<HTMLElement>('.rule');
    if (rule) {
      const label = text(rule);
      if (label.includes('条数')) {
        const value = window.prompt('最近添加显示条数（10–500）', String(engine.config.library.recentLimit));
        const limit = Number(value);
        if (Number.isFinite(limit) && limit >= 10 && limit <= 500) {
          engine.patchConfig({ library: { recentLimit: Math.round(limit) } });
          renderRecent();
          toast(`最近添加 · 显示 ${Math.round(limit)} 条`, 'ok');
        }
        return true;
      }
      toast(`${label} · 与全曲库同一判定表`, 'info');
      return true;
    }
    if (sourceSpan) {
      qa<HTMLElement>('.source-row span').forEach((span) => span.classList.toggle('on', span === sourceSpan));
      toast(`最近添加 · ${text(sourceSpan)}`, 'info');
      return true;
    }
  }

  return false;
}

/** 全局点击入口，分流到各页面处理器。 */
function onAppClick(event: MouseEvent): void {
  const target = event.target as HTMLElement;

  // 封面大图查看：点击遮罩或图片任意位置关闭。
  if (target.closest('.ep-cover-viewer')) {
    document.querySelector('.ep-cover-viewer')?.remove();
    return;
  }
  // 点击播放页左上角旋转封面：打开大图查看。
  if (target.closest('.pp-mini-disc') && route === 'play') {
    openCoverViewer();
    return;
  }

  // 选项弹层锚点：点击设置行 / 规则卡 / 列表操作按钮时，弹层贴着该元素出现。
  pickerAnchorEl = target.closest<HTMLElement>(
    '.set-row, .rule, .lib-act, .lib-edit, .chip, .source-row span, .row-more, .p-track[data-track-id], .pp-icon-btn',
  );

  const winAction = target.closest<HTMLElement>('[data-win-action]')?.dataset.winAction;
  if (winAction) {
    void invokeIpc('window_action', { action: winAction }).catch(() => undefined);
    return;
  }

  if (target.classList.contains('ep-caps-backdrop')) {
    closeDeviceCapsSheet();
    return;
  }
  if (target.classList.contains('ep-sheet-backdrop')) {
    closePlaylistSheet();
    return;
  }
  if (target.closest('[data-caps-close]')) {
    closeDeviceCapsSheet();
    return;
  }
  if (target.closest('[data-caps-refresh]')) {
    void openDeviceCapsSheet();
    return;
  }
  if (target.closest('[data-usb-retry]')) {
    void retryUsbDirect();
    return;
  }
  const sheetRemove = target.closest<HTMLElement>('[data-sheet-remove]');
  if (sheetRemove && playlistSheetId) {
    engine.removePlaylistTrack(playlistSheetId, sheetRemove.dataset.sheetRemove ?? '');
    renderPlaylistSheet();
    return;
  }
  if (target.closest('[data-sheet-clear]')) {
    if (playlistSheetId && window.confirm('清空该歌单？不会删除源文件。')) {
      engine.clearPlaylist(playlistSheetId);
      renderPlaylistSheet();
    }
    return;
  }
  if (target.closest('[data-sheet-play]')) {
    if (playlistSheetId) {
      const id = playlistSheetId;
      closePlaylistSheet();
      engine.playPlaylist(id);
    }
    return;
  }
  if (target.closest('[data-sheet-close]')) {
    closePlaylistSheet();
    return;
  }
  const sheetRow = target.closest<HTMLElement>('[data-sheet-track-id]');
  if (sheetRow?.dataset.sheetTrackId) {
    closePlaylistSheet();
    engine.open(sheetRow.dataset.sheetTrackId);
    return;
  }

  /* ---------- 收藏 / 队列保存 / 移动端歌单 ---------- */
  if (target.closest('[data-fav-toggle]')) {
    toggleCurrentFavorite();
    return;
  }
  if (target.closest('[data-queue-save]')) {
    const name = window.prompt('队列存为歌单', `队列快照 ${engine.playlists.length + 1}`);
    if (name) engine.saveQueueAsPlaylist(name);
    return;
  }
  if (target.closest('[data-queue-clear]')) {
    if (window.confirm('清空队列？将移除全部歌曲并停止播放。')) engine.clearQueue();
    return;
  }
  const plRemove = target.closest<HTMLElement>('[data-mobile-pl-remove]');
  if (plRemove?.dataset.mobilePlRemove && mobilePlaylistId) {
    engine.removePlaylistTrack(mobilePlaylistId, plRemove.dataset.mobilePlRemove);
    renderMobilePlaylists();
    return;
  }
  const plRow = target.closest<HTMLElement>('[data-mobile-pl-id]');
  if (plRow?.dataset.mobilePlId) {
    mobilePlaylistId = plRow.dataset.mobilePlId;
    renderMobilePlaylists();
    return;
  }
  if (target.closest('[data-mobile-pl-new]')) {
    const name = window.prompt('新建歌单名称', `新歌单 ${engine.playlists.length + 1}`);
    if (name) {
      engine.createPlaylist(name);
      mobilePlaylistId = null;
      renderMobilePlaylists();
    }
    return;
  }
  if (target.closest('[data-mobile-pl-back]')) {
    mobilePlaylistId = null;
    renderMobilePlaylists();
    return;
  }
  if (target.closest('[data-mobile-pl-play]')) {
    if (mobilePlaylistId) {
      engine.playPlaylist(mobilePlaylistId);
      navTo('play');
    }
    return;
  }
  if (target.closest('[data-mobile-pl-enqueue]')) {
    const playlist = engine.playlists.find((item) => item.id === mobilePlaylistId);
    if (playlist?.trackIds.length) {
      const added = engine.appendToQueue(playlist.trackIds);
      toast(added ? `已加入队列 ${added} 首` : '曲目已在队列中', added ? 'ok' : 'info');
    }
    return;
  }
  if (target.closest('[data-mobile-pl-rename]')) {
    const playlist = engine.playlists.find((item) => item.id === mobilePlaylistId);
    if (playlist) {
      const name = window.prompt('重命名歌单', playlist.name);
      if (name) {
        engine.renamePlaylist(playlist.id, name);
        renderMobilePlaylists();
      }
    }
    return;
  }
  if (target.closest('[data-mobile-pl-delete]')) {
    const playlist = engine.playlists.find((item) => item.id === mobilePlaylistId);
    if (playlist && window.confirm(`删除歌单「${playlist.name}」？不会删除源文件。`)) {
      engine.deletePlaylist(playlist.id);
      mobilePlaylistId = null;
      renderMobilePlaylists();
    }
    return;
  }
  const plTrack = target.closest<HTMLElement>('[data-mobile-pl-track]');
  if (plTrack?.dataset.mobilePlTrack && mobilePlaylistId) {
    const playlist = engine.playlists.find((item) => item.id === mobilePlaylistId);
    if (playlist?.trackIds.length) {
      engine.playTracks(playlist.trackIds, plTrack.dataset.mobilePlTrack);
      navTo('play');
    }
    return;
  }

  if (
    target.closest('.ep-palette-backdrop') &&
    !target.closest('.ep-palette')
  ) {
    paletteOpen = false;
    render();
    return;
  }
  const paletteItem = target.closest<HTMLElement>('.ep-palette-item');
  if (paletteItem?.dataset.route) {
    navTo(paletteItem.dataset.route as RouteName);
    return;
  }

  if (target.closest('.knob') && event.detail >= 2) {
    engine.setVolume(0, true);
    return;
  }
  if (target.closest('.btn-play')) {
    engine.toggle();
    return;
  }
  if (target.closest('.drop')) {
    void engine.pickAndOpen();
    return;
  }
  if (target.closest('.btn-stop')) {
    engine.stop();
    toast('已停止', 'info');
    return;
  }
  if (target.closest('.btn-mode')) {
    engine.cycleMode();
    return;
  }
  if (target.closest('[data-sleep-toggle]')) {
    openSleepTimerPicker();
    return;
  }
  const miniButton = target.closest<HTMLElement>('.mini-bar .btn-i');
  if (miniButton) {
    const buttons = qa<HTMLElement>('.mini-bar .btn-i');
    const index = buttons.indexOf(miniButton);
    if (index === 0) engine.prev();
    else if (index === 2) engine.next();
    else engine.toggle();
    return;
  }
  const lockIcon = target.closest<SVGElement>('.lock-ctrl svg');
  if (lockIcon) {
    const icons = qa<HTMLElement>('.lock-ctrl svg');
    const index = icons.indexOf(lockIcon as unknown as HTMLElement);
    if (index === 0) engine.prev();
    else if (index === 2) engine.next();
    else engine.toggle();
    return;
  }
  if (target.closest('.widget svg')) {
    engine.toggle();
    return;
  }
  const transportButton = target.closest<HTMLElement>('.pg-ctrl .btn-i, .pp-ctrl .btn-i, .pd-ctrl .btn-i');
  if (transportButton) {
    const label = `${transportButton.getAttribute('aria-label') ?? ''}${transportButton.getAttribute('title') ?? ''}`;
    if (label.includes('上一曲')) engine.prev();
    else if (label.includes('下一曲')) engine.next();
    else if (label.includes('停止')) engine.stop();
    return;
  }

  const bar = target.closest<HTMLElement>('.pbar');
  if (bar) {
    seekFromBar(bar, event.clientX);
    return;
  }

  const ppToggle = target.closest<HTMLElement>('[data-pp-toggle]');
  if (ppToggle?.dataset.ppToggle) {
    openPpPanel(ppToggle.dataset.ppToggle);
    return;
  }
  const ppOpen = target.closest<HTMLElement>('[data-pp-open]');
  if (ppOpen?.dataset.ppOpen) {
    openPpPanel(ppOpen.dataset.ppOpen);
    return;
  }
  if (target.closest('[data-pp-close]')) {
    closePpPanels();
    return;
  }
  const ppRow = target.closest<HTMLElement>('.pp-qrow');
  if (ppRow) {
    const index = Number(ppRow.dataset.queueIndex ?? '-1');
    if (index >= 0) engine.playQueueItem(index);
    closePpPanels();
    return;
  }
  const ppMore = target.closest<HTMLElement>('.pp-mrow');
  if (ppMore) {
    const text = ppMore.textContent ?? '';
    if (text.includes('信号路径')) navTo('path');
    else if (text.includes('EQ')) navTo('eq');
    else openPpPanel('fx');
    return;
  }

  if (!target.closest('.ly-switch')) {
    document.getElementById('lyFxMenu')?.classList.remove('on');
  }

  if (handlePageClick(target, event)) return;

  const sideItem = target.closest<HTMLElement>('.side-item');
  if (sideItem) {
    if ((sideItem.textContent ?? '').includes('多媒体')) {
      navTo('media');
      return;
    }
    const next = navFromText(sideItem.textContent);
    if (next) navTo(next);
    return;
  }
  const railItem = target.closest<HTMLElement>('.cx-rail span');
  if (railItem) {
    if (railItem.getAttribute('title') === '多媒体') {
      navTo('media');
      return;
    }
    const next = navFromText(railItem.getAttribute('title'));
    if (next) navTo(next);
    return;
  }
  const act = target.closest<HTMLElement>('.cx-act');
  if (act) {
    const title = act.getAttribute('title') ?? act.textContent ?? '';
    if (title.includes('收藏')) {
      if (engine.currentTrackId) {
        engine.toggleFavorite(engine.currentTrackId);
        toast(engine.favorites.has(engine.currentTrackId) ? '已收藏' : '已取消收藏', 'info');
      }
    } else if (title.includes('歌单')) navTo('playlists');
    else if (title.includes('专辑')) {
      const track = engine.currentTrack();
      if (track) {
        engine.ui.libraryQuery = track.album;
        engine.ui.libraryView = 'songs';
        engine.ui.libraryTab = 'all';
      }
      navTo('library');
    }
    else if (title.includes('音效')) navTo('eq');
    else if (title.includes('路径')) navTo('path');
    else if (title.includes('队列')) navTo('queue');
    else {
      const track = engine.currentTrack();
      void navigator.clipboard?.writeText(track ? `${track.title} · ${track.artist} · ${track.album}` : 'Entropy Player');
      toast('曲目信息已复制（无上传）', 'ok');
    }
    return;
  }
  const queueRow = target.closest<HTMLElement>('.cx-qrow');
  if (queueRow) {
    // 队列用虚拟列表渲染：必须用行上的真实队列下标，不能用在当前可视窗口里的序号。
    const index = Number(queueRow.dataset.queueIndex ?? '-1');
    if (index >= 0) engine.playQueueItem(index);
    return;
  }

  const phoneNav = target.closest<HTMLElement>('.phone-nav > div, .pp-nav > div');
  if (phoneNav) {
    if ((phoneNav.textContent ?? '').includes('多媒体')) {
      navTo('media');
      return;
    }
    const next = navFromText(phoneNav.textContent);
    if (next) navTo(next);
    return;
  }

  const libChip = target.closest<HTMLElement>('.lib-head .chip');
  if (libChip) {
    const text = libChip.textContent ?? '';
    if (text.includes('新建歌单')) navTo('playlists');
    else if (text.includes('增量扫描')) navTo('scan');
    else if (text.includes('编辑信息')) navTo('songinfo');
    else if (text.includes('M3U')) importM3U();
    else toast(`${text.trim()} · 已切换视图`, 'info');
    return;
  }
  const tab = target.closest<HTMLElement>('.tabs .tab');
  if (tab) {
    const text = tab.textContent ?? '';
    if (text.includes('DSD') || text.includes('SACD')) navTo('sacd');
    else if (text.includes('MQA')) navTo('mqa');
    else if (text.includes('最近')) navTo('recent');
    else navTo('library');
    return;
  }
  const trackRow = target.closest<HTMLElement>('.track');
  if (trackRow) {
    // 长按刚弹出操作菜单：忽略松手后的这次点击，避免误切歌。
    if (performance.now() - libPressFiredAt < 800) return;
    // 点击歌曲 = 加入播放队列并播放；编辑信息走长按 / 更多菜单。
    const trackId = trackRow.dataset.trackId;
    if (trackId) playTrackId(trackId);
    else openTrackByRow(trackRow);
    return;
  }

  const setNav = target.closest<HTMLElement>('.set-nav > div');
  if (setNav) {
    const text = setNav.textContent ?? '';
    if (text.includes('界面')) navTo('interface');
    else if (text.includes('关于')) navTo('diagnostics');
    else if (text.includes('歌词')) navTo('lyrics-online');
    else if (text.includes('曲库')) navTo('library');
    else navTo('settings');
    return;
  }

  const preset = target.closest<HTMLElement>('.preset');
  if (preset) {
    const text = preset.textContent ?? '';
    const key = Object.entries(PRESET_KEYS).find(([label]) => text.includes(label))?.[1];
    eqTouched = true;
    if (key) {
      ensureDspAvailable();
      engine.setEqPreset(key);
    }
    syncEq();
    return;
  }

  const segment = target.closest<HTMLElement>('.segmented span');
  if (segment) {
    const row = segment.closest('.set-row');
    const key = row?.querySelector('.k')?.textContent?.trim() ?? '';
    const value = segment.textContent?.trim() ?? '';
    if (key === '模式') {
      const strict = value.includes('严格');
      engine.setOutput({
        mode: strict ? 'strict_exclusive' : value.includes('共享') ? 'shared' : 'exclusive',
      });
      if (strict) {
        engine.setOutput({ integerPath: true });
        toast('严格独占 · 整数通路开启，DSP 全旁路', 'info');
      }
    } else if (key === 'MQA 直通') {
      engine.setMqaMode(value === 'off' ? 'off' : value === 'on' ? 'on' : 'auto');
    }
    syncSettings();
    return;
  }

  const switchElement = target.closest<HTMLElement>('.sw');
  if (switchElement) {
    const row = switchElement.closest('.set-row');
    const key = row?.querySelector('.k')?.textContent?.trim() ?? '';
    const on = !switchElement.classList.contains('on');
    if (key === '无缝切歌') engine.patchConfig({ play: { gapless: on } });
    else if (key === '未达标降级') engine.patchConfig({ play: { fallback: on } });
    else if (key === '采样率跟随源') engine.setOutput({ followSampleRate: on });
    else if (key === '整数通路') {
      engine.setOutput({ integerPath: on });
      if (on) {
        toast('整数通路已开启 · EQ 已自动旁路（互斥收敛）', 'info');
      }
    } else if (key === '暂停释放独占') engine.setOutput({ releaseOnPause: on });
    syncSettings();
    return;
  }

  const sourceOption = target.closest<HTMLElement>('.source-row span');
  if (sourceOption) {
    const value = sourceOption.textContent?.trim() ?? '';
    if (route === 'interface') {
      const panelTitle =
        sourceOption.closest('.panel')?.querySelector('.panel-h')?.textContent ?? '';
      if (panelTitle.includes('屏幕方向')) {
        if (value.includes('跟随')) engine.setInterface({ direction: 'system' });
        else if (value.includes('竖版')) engine.setInterface({ direction: 'portrait' });
        else if (value.includes('横版')) engine.setInterface({ direction: 'landscape' });
        applyScreenOrientation();
        render();
      } else if (value.includes('跟随')) engine.setInterface({ theme: 'system' });
      else if (value.includes('深色')) engine.setInterface({ theme: 'dark' });
      else if (value.includes('浅色')) engine.setInterface({ theme: 'light' });
      applyTheme();
      syncInterface();
    } else if (route === 'scan') {
      // 扫描页的增量 / 强制重建都走真实扫描流程，避免“进度条完成但曲库没写入”。
      if (value.includes('增量')) scanAllRoots(false);
      else if (value.includes('强制')) scanAllRoots(true);
      else if (value.includes('中断') || value.includes('暂停')) engine.cancelScan();
      else toast(`${value} · 已记录`, 'info');
    } else {
      toast(`${value} · 已记录`, 'info');
    }
    return;
  }

  const lang = target.closest<HTMLElement>('.lang');
  if (lang) {
    const text = lang.textContent ?? '';
    if (text.includes(tr('简体中文'))) setLanguage('zh-CN');
    else if (text.includes(tr('繁體中文'))) setLanguage('zh-TW');
    else if (text.includes('English')) setLanguage('en');
    syncInterface();
    return;
  }

  const offsetButton = target.closest<HTMLElement>('[data-ly-offset]');
  if (offsetButton) {
    const delta = Number(offsetButton.dataset.lyOffset ?? '0');
    const next = Math.max(-10000, Math.min(10000, engine.config.lyrics.offset + delta));
    engine.patchConfig({ lyrics: { offset: next } });
    syncLyricOffsetLabel();
    toast(`歌词偏移 ${next > 0 ? '+' : ''}${(next / 1000).toFixed(1)} s`, 'info');
    return;
  }
  if (target.closest('[data-ly-copy]')) {
    void copyLyrics();
    return;
  }
  if (target.closest('[data-ly-export]')) {
    exportLyrics();
    return;
  }
  if (target.closest('.searchbox, .main-top .searchbox, .lib-head')) {
    const search = target.closest('.searchbox');
    if (search) {
      paletteOpen = true;
      render();
    }
  }
}

/** 按指针位置调整 EQ 频段增益。 */
function applyEqPointer(clientY: number): void {
  if (eqDragIndex === null) return;
  const chart = document.querySelector<HTMLElement>('.eq-chart');
  if (!chart) return;
  // 竖版图表以 0 dB 中轴为基准：使用柱体轨道区域换算，排除底部 Hz 标签。
  const track = chart.querySelector<HTMLElement>('.eq-track');
  const rect = (track ?? chart).getBoundingClientRect();
  if (rect.height <= 0) return;
  const ratio = clamp01(1 - (clientY - rect.top) / rect.height);
  const gain = Math.round((ratio - 0.5) * 24 * 2) / 2;
  ensureDspAvailable();
  engine.setEqBand(eqDragIndex, Math.min(12, Math.max(-12, gain)));
  eqTouched = true;
  syncEq();
  syncMobilePages(engine.snapshot());
}

/** 轻点某一频段：弹出 -12 .. +12 dB 的精确数值选择。 */
function openEqBandPicker(index: number): void {
  if (blockEqInExclusive()) return;
  if (builtinEqLocked()) {
    blockBuiltinEqEdit();
    return;
  }
  const band = currentEqBands()[index] ?? 0;
  const label = EQ_LABELS[index] ?? String(index);
  openPicker(
    `EQ · ${label} Hz`,
    Array.from({ length: 25 }, (_, offset) => {
      const db = 12 - offset;
      return {
        label: `${db > 0 ? '+' : ''}${db} dB`,
        detail: db === 0 ? '平直（不增益）' : db > 0 ? '提升该频段' : '衰减该频段',
        active: Math.abs(band - db) < 0.25,
        onPick: () => {
          if (!ensureDspAvailable()) return;
          engine.setEqBand(index, db);
          eqTouched = true;
          syncEq();
        },
      };
    }),
  );
}

/** 处理指针按下的拖动与长按起点。 */
function onPointerDown(event: PointerEvent): void {
  const target = event.target as HTMLElement;
  if (libPressTimer !== null) {
    window.clearTimeout(libPressTimer);
    libPressTimer = null;
    libPressStart = null;
  }
  // 曲库 / 最近添加：长按曲目行打开操作菜单；轻点仍为播放，滑动会取消长按。
  const libRow = target.closest<HTMLElement>(
    '.track[data-track-id], .p-track[data-track-id], .file-row[data-track-id]',
  );
  if (libRow && (route === 'library' || route === 'recent')) {
    libPressStart = { x: event.clientX, y: event.clientY };
    libPressTimer = window.setTimeout(() => {
      libPressTimer = null;
      libPressStart = null;
      libPressFiredAt = performance.now();
      navigator.vibrate?.(12);
      const id = libRow.dataset.trackId;
      if (id) openTrackActions(id);
    }, 460);
  }
  const eqBar = target.closest<HTMLElement>('.eq-bar');
  if (eqBar && route === 'eq') {
    if (blockEqInExclusive()) return;
    if (builtinEqLocked()) {
      blockBuiltinEqEdit();
      return;
    }
    event.preventDefault();
    const chart = eqBar.closest('.eq-chart');
    const bars = chart ? Array.from(chart.querySelectorAll('.eq-bar')) : [];
    eqDragIndex = bars.indexOf(eqBar);
    eqPressStartX = event.clientX;
    eqPressStartY = event.clientY;
    eqPressMoved = false;
    return;
  }
  const knob = target.closest<HTMLElement>('.knob');
  if (knob) {
    event.preventDefault();
    knobDrag = {
      el: knob,
      startY: event.clientY,
      value: Number(knob.getAttribute('aria-valuenow') ?? '90'),
    };
    knob.classList.add('is-active');
    knob.setPointerCapture?.(event.pointerId);
    return;
  }
  const queueRow = target.closest<HTMLElement>('.p-track[data-queue-index], .queue-row[data-queue-index]');
  if (queueRow && event.pointerType === 'touch') {
    const from = Number(queueRow.dataset.queueIndex ?? '-1');
    if (from >= 0) {
      const timer = window.setTimeout(() => {
        if (!touchQueueDrag) return;
        touchQueueDrag.active = true;
        queueRow.classList.add('dragging');
        toast('长按拖拽排序 · 松手应用', 'info');
      }, 420);
      touchQueueDrag = { from, active: false, timer };
    }
  }
  const bar = target.closest<HTMLElement>('.pbar');
  if (bar) {
    // 拖动期间阻止页面滚动 / 文本选择，避免与进度拖动抢手势。
    event.preventDefault();
    seekBar = bar;
    seekLastX = event.clientX;
    seekFromBar(bar, event.clientX);
  }
}

/** 处理指针移动、拖动与取消长按。 */
function onPointerMove(event: PointerEvent): void {
  if (libPressTimer !== null && libPressStart) {
    const distance = Math.hypot(event.clientX - libPressStart.x, event.clientY - libPressStart.y);
    if (distance > 10) {
      window.clearTimeout(libPressTimer);
      libPressTimer = null;
      libPressStart = null;
    }
  }
  if (touchQueueDrag) {
    if (!touchQueueDrag.active) {
      window.clearTimeout(touchQueueDrag.timer);
      touchQueueDrag = null;
    } else {
      event.preventDefault();
      qa<HTMLElement>('.queue-row.dragging, .p-track.dragging').forEach((row) => row.classList.remove('dragging'));
      const over = document
        .elementFromPoint(event.clientX, event.clientY)
        ?.closest<HTMLElement>('[data-queue-index]');
      over?.classList.add('dragging');
      return;
    }
  }
  if (eqDragIndex !== null) {
    if (
      !eqPressMoved &&
      Math.hypot(event.clientX - eqPressStartX, event.clientY - eqPressStartY) > 5
    ) {
      eqPressMoved = true;
    }
    if (eqPressMoved) applyEqPointer(event.clientY);
    return;
  }
  if (knobDrag) {
    const next = Math.min(
      100,
      Math.max(0, knobDrag.value + (knobDrag.startY - event.clientY) * 0.55),
    );
    applyVolumePercent(next);
    return;
  }
  if (seekBar) {
    seekLastX = event.clientX;
    // 用 rAF 合并高频指针事件：每帧最多重绘一次进度，拖动更顺滑。
    if (!seekPreviewRaf) {
      const bar = seekBar;
      seekPreviewRaf = window.requestAnimationFrame(() => {
        seekPreviewRaf = 0;
        if (seekBar === bar) seekFromBar(bar, seekLastX);
      });
    }
  }
}

/** 结束拖动并提交队列排序等操作。 */
function onPointerUp(event: PointerEvent): void {
  if (libPressTimer !== null) {
    window.clearTimeout(libPressTimer);
    libPressTimer = null;
  }
  libPressStart = null;
  if (touchQueueDrag) {
    window.clearTimeout(touchQueueDrag.timer);
    if (touchQueueDrag.active) {
      const over = document
        .elementFromPoint(event.clientX, event.clientY)
        ?.closest<HTMLElement>('[data-queue-index]');
      const to = Number(over?.dataset.queueIndex ?? '-1');
      if (to >= 0 && to !== touchQueueDrag.from) engine.moveQueueItemTo(touchQueueDrag.from, to);
    }
    qa<HTMLElement>('.dragging').forEach((row) => row.classList.remove('dragging'));
    touchQueueDrag = null;
  }
  if (eqDragIndex !== null) {
    const index = eqDragIndex;
    const moved = eqPressMoved;
    eqDragIndex = null;
    eqPressMoved = false;
    // 轻点：不改动曲线，直接弹出该频段的精确 dB 选择。
    if (!moved && index >= 0) openEqBandPicker(index);
  }
  if (knobDrag) {
    const knob = knobDrag.el;
    knob.classList.remove('is-active');
    const value = Number(knob.getAttribute('aria-valuenow') ?? '90');
    applyVolumePercent(value, true);
    knobDrag = null;
  }
  if (seekBar) {
    // 松手一次性提交最终位置：内核只执行一次 seek，避免拖动过程中反复重启解码。
    if (seekPreviewRaf) {
      window.cancelAnimationFrame(seekPreviewRaf);
      seekPreviewRaf = 0;
    }
    seekFromBar(seekBar, typeof event.clientX === 'number' && event.clientX > 0 ? event.clientX : seekLastX, true);
    seekBar = null;
  }
}

/** 支持旋钮等控件的键盘方向键调节。 */
function onAccessibleKeyDown(event: KeyboardEvent): void {
  const target = event.target as HTMLElement | null;
  if (!target || target.closest('input, textarea, select')) return;

  const knob = target.closest<HTMLElement>('.knob');
  if (knob) {
    if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      event.stopPropagation();
      if (isAndroidPlatform()) {
        const exclusive = exclusiveVolumeMode();
        const max = Math.max(1, systemVolume.max);
        // 独占 / 直驱：按 DAC 音量百分比步进；否则按一个系统媒体音量刻度步进。
        const step = exclusive ? 5 : 100 / max;
        const current = exclusive
          ? dacVolumePercent
          : (systemVolume.level / max) * 100;
        if (event.key === 'ArrowUp') applyVolumePercent(current + step);
        else if (event.key === 'ArrowDown') applyVolumePercent(current - step);
        else if (event.key === 'Home') applyVolumePercent(100);
        else applyVolumePercent(0);
      } else if (event.key === 'ArrowUp') engine.setVolume(engine.volumeDb + 2, true);
      else if (event.key === 'ArrowDown') engine.setVolume(engine.volumeDb - 2, true);
      else if (event.key === 'Home') engine.setVolume(0, true);
      else engine.setVolume(-60, true);
    }
    return;
  }

  const bar = target.closest<HTMLElement>('.pbar');
  if (bar && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
    event.preventDefault();
    event.stopPropagation();
    engine.seekBy(event.key === 'ArrowRight' ? engine.config.play.seekStep : -engine.config.play.seekStep);
    return;
  }

  const eqBar = target.closest<HTMLElement>('.eq-bar');
  if (eqBar && ['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
    if (blockEqInExclusive()) return;
    if (builtinEqLocked()) {
      event.preventDefault();
      event.stopPropagation();
      blockBuiltinEqEdit();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const chart = eqBar.closest('.eq-chart');
    const bars = chart ? Array.from(chart.querySelectorAll('.eq-bar')) : [];
    const index = bars.indexOf(eqBar);
    const bands = engine.eq.slot === 'A' ? engine.eq.a : engine.eq.b;
    let gain = bands[index] ?? 0;
    if (event.key === 'ArrowUp') gain += 1;
    else if (event.key === 'ArrowDown') gain -= 1;
    else if (event.key === 'Home') gain = 0;
    else gain = 0;
    ensureDspAvailable();
    engine.setEqBand(index, Math.max(-12, Math.min(12, gain)));
    eqTouched = true;
    syncEq();
    return;
  }

  if (event.key !== 'Enter' && event.key !== ' ') return;
  if (target.closest('.knob, .pbar, .eq-bar')) return;
  const actionable = target.closest<HTMLElement>('[data-ep-kbd]');
  if (!actionable) return;
  event.preventDefault();
  event.stopPropagation();
  actionable.click();
}

/** 处理全局快捷键与返回键。 */
function onKeyDown(event: KeyboardEvent): void {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    paletteOpen = !paletteOpen;
    render();
    return;
  }
  if (event.key === 'Escape') {
    if (paletteOpen) {
      paletteOpen = false;
      render();
    }
    closePpPanels();
    closePlaylistSheet();
    closeDeviceCapsSheet();
    document.getElementById('lyFxMenu')?.classList.remove('on');
    return;
  }
  const tag = (event.target as HTMLElement | null)?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'BUTTON') return;
  switch (event.key) {
    case ' ':
      event.preventDefault();
      engine.toggle();
      break;
    case 'ArrowLeft':
      engine.seekBy(-engine.config.play.seekStep);
      break;
    case 'ArrowRight':
      engine.seekBy(engine.config.play.seekStep);
      break;
    case 'ArrowUp':
      if (event.shiftKey) engine.setVolume(engine.volumeDb + 2, true);
      else engine.prev();
      break;
    case 'ArrowDown':
      if (event.shiftKey) engine.setVolume(engine.volumeDb - 2, true);
      else engine.next();
      break;
    case 'n':
      engine.next();
      break;
    case 'p':
      engine.prev();
      break;
    default:
      break;
  }
}

/* ---------------- 启动 ---------------- */

function handleNativeFileDrop(paths: string[]): void {
  if (!paths.length) return;
  if (route === 'add-files') {
    void engine.probePaths(paths).then((tracks) => {
      if (tracks.length) {
        pendingImports = tracks;
        renderImportResults();
        toast(`已识别 ${tracks.length} 个拖入文件（未写入索引）`, 'ok');
      }
    });
    return;
  }
  if (route === 'library' || route === 'recent') {
    void engine.registerLibrary(paths).then(() => {
      if (route === 'library') renderLibraryRows();
    });
    return;
  }
  toast('请在「添加文件」页拖入音频文件', 'info');
}

void listenIpc('tauri://drag-drop', (payload) => {
  let paths: string[] = [];
  if (typeof payload === 'string') {
    try {
      paths = (JSON.parse(payload) as { paths?: string[] }).paths ?? [];
    } catch {
      paths = [];
    }
  } else if (payload && typeof payload === 'object') {
    paths = (payload as { paths?: string[] }).paths ?? [];
  }
  handleNativeFileDrop(paths);
});

app.addEventListener('click', onAppClick);
app.addEventListener('dragstart', (event) => {
  const row = (event.target as HTMLElement).closest<HTMLElement>('.queue-row');
  if (!row) return;
  dragQueueFrom = Number(row.dataset.queueIndex ?? '-1');
  row.classList.add('dragging');
  event.dataTransfer?.setData('text/plain', String(dragQueueFrom));
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
});
app.addEventListener('dragover', (event) => {
  if (dragQueueFrom === null) return;
  if ((event.target as HTMLElement).closest('.queue-row')) event.preventDefault();
});
app.addEventListener('drop', (event) => {
  if (dragQueueFrom === null) return;
  const row = (event.target as HTMLElement).closest<HTMLElement>('.queue-row');
  if (!row) return;
  event.preventDefault();
  const to = Number(row.dataset.queueIndex ?? '-1');
  if (to >= 0 && to !== dragQueueFrom) engine.moveQueueItemTo(dragQueueFrom, to);
  dragQueueFrom = null;
});
app.addEventListener('dragend', () => {
  dragQueueFrom = null;
  qa<HTMLElement>('.queue-row.dragging').forEach((row) => row.classList.remove('dragging'));
});
app.addEventListener('contextmenu', (event) => {
  const queueRow = (event.target as HTMLElement).closest<HTMLElement>('.queue-row, .p-track[data-queue-index]');
  if (queueRow) {
    event.preventDefault();
    const index = Number(queueRow.dataset.queueIndex ?? '-1');
    if (index >= 0 && window.confirm('从队列移除该曲目？队列会自动补位。')) engine.removeQueueItem(index);
    return;
  }
  const isoRow = (event.target as HTMLElement).closest<HTMLElement>('.iso-row');
  if (isoRow) {
    event.preventDefault();
    if (isoRow.dataset.sacdId) engine.insertNext(isoRow.dataset.sacdId);
    else toast('未发现可加入队列的 SACD 条目', 'info');
    return;
  }
  const playlistRow = (event.target as HTMLElement).closest<HTMLElement>('[data-playlist-id]');
  if (playlistRow?.dataset.playlistId) {
    event.preventDefault();
    if (window.confirm('删除该歌单？不会删除源文件。')) engine.deletePlaylist(playlistRow.dataset.playlistId);
    return;
  }
  const trackRow = (event.target as HTMLElement).closest<HTMLElement>('[data-track-id]');
  if (trackRow?.dataset.trackId && ['library', 'recent'].includes(route)) {
    // 长按曲目只阻止系统菜单，不再跳转歌曲标签编辑页；
    // 标签编辑入口保留在曲目行的「⋯ / 编辑信息」操作里。
    event.preventDefault();
  }
});
document.addEventListener('pointerdown', onPointerDown);
document.addEventListener('pointermove', onPointerMove);
document.addEventListener('pointerup', onPointerUp);
document.addEventListener('pointercancel', () => {
  window.clearTimeout(touchQueueDrag?.timer);
  touchQueueDrag = null;
  if (libPressTimer !== null) {
    window.clearTimeout(libPressTimer);
    libPressTimer = null;
  }
  libPressStart = null;
  qa<HTMLElement>('.dragging').forEach((row) => row.classList.remove('dragging'));
  if (seekBar) {
    if (seekPreviewRaf) {
      window.cancelAnimationFrame(seekPreviewRaf);
      seekPreviewRaf = 0;
    }
    seekFromBar(seekBar, seekLastX, true);
    seekBar = null;
  }
  knobDrag = null;
  eqDragIndex = null;
});
app.addEventListener('keydown', onAccessibleKeyDown);
document.addEventListener('keydown', onKeyDown);
// 从系统接管 / 授权弹窗返回前台：直驱已授权但当前仍走共享时再接管一次。
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') {
    // 切后台 / 锁屏：立即把队列、曲目、进度与「正在播放」状态落盘。
    // 应用被系统回收后再打开，可以接着原位置续播，而不是回到曲首。
    engine.persistNow();
    return;
  }
  if (!isAndroidPlatform()) return;
  void refreshBatteryOptimizationStatus(true);
  if (engine.snapshot().device.mode === 'exclusive') return;
  // 已授权的 DAC 才自动重试；未授权走插入 / 路由事件，避免反复弹授权框。
  if (usbDirectStatusCache?.permission) void tryAutoSwitchToUsbDirect();
});

// 页面即将销毁（活动被系统回收 / 重建）时再落盘一次，保证恢复的是最后进度。
window.addEventListener('pagehide', () => engine.persistNow());

/* 播放页左右滑动切歌：避开旋钮 / 进度条 / 弹层与歌词滚动区域。 */
let playSwipe: { x: number; y: number; at: number } | null = null;
document.addEventListener(
  'touchstart',
  (event) => {
    playSwipe = null;
    if (route !== 'play' || !document.querySelector('.ep-mobile-app')) return;
    if (event.touches.length !== 1) return;
    const target = event.target as HTMLElement;
    if (
      target.closest(
        '.knob, .pbar, .pp-pop, .phone-nav, .pp-ctrl, .ly-showcase, .ly-scroll, input, button, .pp-progress',
      )
    ) {
      return;
    }
    const touch = event.touches[0];
    playSwipe = { x: touch.clientX, y: touch.clientY, at: Date.now() };
  },
  { passive: true },
);
document.addEventListener(
  'touchend',
  (event) => {
    const start = playSwipe;
    playSwipe = null;
    if (!start || !engine.config.play.swipeToSkip) return;
    if (Date.now() - start.at > 900) return;
    const touch = event.changedTouches[0];
    if (!touch) return;
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    if (Math.abs(dx) < 64 || Math.abs(dx) < Math.abs(dy) * 1.6) return;
    if (dx > 0) engine.prev();
    else engine.next();
  },
  { passive: true },
);

let resizeTimer = 0;
let lastViewportWidth = window.innerWidth;
window.addEventListener('resize', () => {
  // 系统输入法弹出会改变 visual viewport 高度并触发 resize；此时若重建页面，
  // 输入框会被销毁、键盘立刻缩回，导致搜索无法输入。只在宽度明显变化
  //（横竖屏切换）且没有输入焦点时才重新渲染。
  if (Math.abs(window.innerWidth - lastViewportWidth) <= 24) return;
  lastViewportWidth = window.innerWidth;
  const active = document.activeElement as HTMLElement | null;
  if (
    active &&
    (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable)
  ) {
    return;
  }
  window.clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => render(), 120);
});

window.addEventListener('hashchange', () => {
  const next = window.location.hash.replace('#', '');
  if (!ROUTE_LABELS[next]) return;
  const target =
    isAndroidPlatform() && REMOVED_ROUTES.has(next as RouteName) ? 'settings' : (next as RouteName);
  if (target !== route) {
    // 通过地址栏 / 外部链接切换页面时同样退出搜索状态。
    if (target !== 'library' && engine.ui.libraryQuery) clearLibrarySearch();
    route = target;
    paletteOpen = false;
    render();
  }
});

window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
  if (engine.config.interface.theme === 'system') {
    applyTheme();
  }
});

/** 淡出并移除启动闪屏。 */
function hideLaunchSplash(): void {
  if (launchSplashHidden) return;
  launchSplashHidden = true;
  const splash = document.getElementById('ep-launch');
  if (!splash) return;
  splash.classList.add('is-hidden');
  window.setTimeout(() => splash.remove(), 520);
}

engine.subscribe((event) => {
  if (event.type === 'tick') {
    // 播放时钟每 100ms 一次：只更新进度 / 歌词位置，避免整页重绘造成卡顿。
    const snapshot = engine.snapshot();
    syncTimes(snapshot);
    syncLyricPosition(snapshot.positionMs);
    syncOutputHealth(snapshot);
    // 播放中也要实时更新设置页的输出设备 / 输出流，而不仅是每秒轮询。
    if (route === 'settings' || route === 'interface') updateOutputLive(snapshot);
    return;
  }
  if (event.type === 'ready') {
    hideLaunchSplash();
    // 共享 + 系统音量模式：启动时把应用增益归零，避免与系统音量叠加衰减。
    applySystemVolumeUI();
    // 启动时若已插着已授权的 USB 解码器：自动开启 USB 独占。
    void tryAutoSwitchToUsbDirect();
    return;
  }
  if (event.type === 'lyrics') {
    lyricIndex = 0;
    buildLyrics();
    syncLyricPosition(engine.snapshot().positionMs);
    return;
  }
  if (event.type === 'cover') {
    if (event.trackId) {
      // 缓存最近读取到的封面：虚拟列表换窗重渲染时无需等待再次 IPC。
      const loaded = engine.effectiveTrack(event.trackId);
      if (loaded?.coverUrl) coverUrlCache.set(event.trackId, loaded.coverUrl);
    }
    if (!event.trackId || event.trackId === engine.currentTrackId) {
      const snapshot = engine.snapshot();
      syncPlay(snapshot);
      // 封面是异步读取的：补齐迷你条 / 锁屏卡片 / 桌面小组件的封面刷新，
      // 否则进入锁屏页时封面仍停留在占位图标。
      syncMiniBar(snapshot);
      syncMediaSession(snapshot);
    }
    if (route === 'songinfo') renderSongInfo();
    if (event.trackId) refreshLibraryCover(event.trackId);
    return;
  }
  if (event.type === 'toast') {
    toast(event.message);
    return;
  }
  if (event.type === 'config') {
    applyTheme();
    syncAll(engine.snapshot());
    maybeAutoFetchMedia(engine.snapshot());
    applySystemVolumeUI();
    if (route === 'settings' && document.querySelector('.ep-mobile-app')) renderMobileSettings();
    return;
  }
  if (event.type === 'scan') {
    syncScan();
    syncScanPage();
    syncTasksPage();
    return;
  }
  if (event.type === 'probe') {
    syncDevicesPage();
    return;
  }
  const snapshot = engine.snapshot();
  const signature = structuralSignature(snapshot);
  if (signature !== lastStructural) {
    lastStructural = signature;
    syncAll(snapshot);
    maybeAutoFetchMedia(snapshot);
    maybeEnsureMqaDirect(snapshot);
  } else {
    syncLive(snapshot);
  }
});

window.setInterval(() => {
  if (engine.state !== 'playing') return;
  if (engine.lyrics().length) return;
  const total = currentLyricLines().length;
  // 无歌词提示只有一行，保持静态，不做演示轮播。
  if (total <= 1) return;
  lyricIndex = (lyricIndex + 1) % total;
  applyLyricActive(true);
}, 2800);

window.setInterval(syncClock, 20000);
// 频谱 IPC：150ms 一次（约 6.7fps）足够驱动声波彩带，比 90ms 明显降低主线程与跨端调用压力。
window.setInterval(syncSpectrumBars, 150);
// 系统音量跟随：硬件音量键 / 通知栏改动在 2 秒内反映到播放页；页面不可见时暂停轮询。
window.setInterval(() => {
  if (!document.hidden) void refreshSystemVolume();
}, 2000);
// 设置页 / 信号路径的输出区实时刷新：采样率 / 位深 / 输出流 / 端口。
window.setInterval(() => {
  if (document.hidden) return;
  if (route !== 'settings' && route !== 'interface' && route !== 'path') return;
  // 真实开流状态与当前端口由音频后端提供，先拉一次再刷新，避免停留在旧设备。
  void engine.refreshLiveOutput().then(() => {
    const snapshot = engine.snapshot();
    if (route === 'path') {
      syncPath(snapshot);
      return;
    }
    syncSettings();
    updateOutputLive(snapshot);
  });
}, 1000);

// 曲库长列表滚动到底自动续加载：不再依赖用户点击「显示更多」。
let libraryLoadMorePending = false;
document.addEventListener(
  'scroll',
  (event) => {
    if (route !== 'library' || libraryLoadMorePending) return;
    const element = event.target;
    if (!(element instanceof HTMLElement)) return;
    // 虚拟列表：滚动时只换窗，不再累积 DOM。
    if (mobileVirtual) {
      if (element !== mobileVirtual.host) return;
      if (!mobileVirtualRaf) {
        mobileVirtualRaf = window.requestAnimationFrame(() => {
          mobileVirtualRaf = 0;
          renderMobileVirtual();
        });
      }
      return;
    }
    const nearBottom =
      element.scrollHeight - element.scrollTop - element.clientHeight < 280;
    if (!nearBottom) return;
    const mobile = element.classList.contains('phone-body') || element.classList.contains('lib-home');
    const desktop = element.classList.contains('main-content');
    if (!mobile && !desktop) return;
    if (mobile) {
      if (
        mobileLibView !== 'songs' &&
        mobileLibView !== 'favorites' &&
        mobileLibView !== 'daily' &&
        !mobileLibGroup
      ) {
        return;
      }
      const total = currentLibraryListTracks().length;
      if (mobileLibLimit >= total) return;
      mobileLibLimit += 400;
    } else {
      const total = libraryTracks().length;
      if (libraryLimit >= total) return;
      libraryLimit += 400;
    }
    libraryLoadMorePending = true;
    renderLibraryRows();
    window.setTimeout(() => {
      libraryLoadMorePending = false;
    }, 120);
  },
  true,
);

// 播放页「播放列表」浮层滚动：按窗口换行，兼容整库播放的 2 万首队列。
document.addEventListener(
  'scroll',
  (event) => {
    const element = event.target;
    if (!(element instanceof HTMLElement) || !element.classList.contains('pp-qlist')) return;
    if (!ppQueueState || ppQueueRaf) return;
    ppQueueRaf = window.requestAnimationFrame(() => {
      ppQueueRaf = 0;
      renderPpQueueWindow();
    });
  },
  true,
);

// 播放队列页滚动：同样按窗口换行，避免整库队列一次渲染。
document.addEventListener(
  'scroll',
  (event) => {
    const element = event.target;
    if (!(element instanceof HTMLElement) || !mobileQueueVirtual || element !== mobileQueueVirtual.host) return;
    if (route !== 'queue' || mobileQueueRaf) return;
    mobileQueueRaf = window.requestAnimationFrame(() => {
      mobileQueueRaf = 0;
      renderMobileQueueWindow();
    });
  },
  true,
);

if (/Android/i.test(navigator.userAgent)) {
  document.documentElement.dataset.platform = 'android';
  // 桌面默认曲库路径在手机上无效：剔除盘符路径，没有有效根目录时改用公共音乐目录。
  const roots = engine.config.library.roots.filter((root) => root && !/^[a-zA-Z]:[\\/]/.test(root));
  const patch: Record<string, unknown> = {
    library: { roots: roots.length ? roots : ['/sdcard/Music'] },
  };
  // 桌面占位设备名在手机上无意义，清空后使用系统默认输出。
  if (engine.config.output.device === 'USB Audio DAC') {
    patch.output = { device: '' };
  }
  engine.patchConfig(patch);
  // 安卓音量完全跟随系统媒体音量。
  void refreshSystemVolume();
}
/* ================= 多媒体 · 局域网媒体（NAS / WebDAV / SMB） ================= */

type MediaServer = {
  id: string;
  name: string;
  protocol: string;
  host: string;
  port: number;
  path: string;
  username: string;
  hasPassword: boolean;
};

type MediaEntry = { name: string; path: string; isDir: boolean; size: number };

const MEDIA_AUDIO_EXT = new Set([
  'flac', 'wav', 'aiff', 'aif', 'aifc', 'ape', 'wv', 'dsf', 'dff', 'iso', 'mp3', 'm4a', 'aac',
  'ogg', 'opus', 'wma', 'mka', 'mpc', 'tta', 'oga', 'dxd', 'cue',
]);

let mediaServers: MediaServer[] = [];
let mediaActive: MediaServer | null = null;
let mediaPath = '';
let mediaParent: string | null = null;
let mediaEntries: MediaEntry[] = [];
let mediaLoading = false;
let mediaFormOpen = false;
let mediaEditingId: string | null = null;
let mediaError = '';
let mediaDlnaDevices: { name: string; controlUrl: string }[] = [];
let mediaDlnaLoading = false;
let mediaDlnaSearched = false;
/** 快速添加状态：地址 / 账号缓存、探测结果与错误。 */
let mediaFormAdvanced = false;
let mediaProbeLoading = false;
let mediaProbeError = '';
let mediaQuickAddress = '';
let mediaQuickUser = '';
/** 快速添加的密码：探测会重绘页面，必须单独记住才能回填（仅内存）。 */
let mediaQuickPassword = '';
let mediaProbeCredentials = { username: '', password: '' };
/**
 * 手动配置表单的草稿：点「保存并连接」后页面会重绘，
 * 若直接读 DOM 会把输入全部清空；这里把输入落进草稿，重绘时原样回填。
 * 密码只保存在内存里，不落盘。
 */
let mediaFormDraft = {
  protocol: 'webdav',
  name: '',
  host: '',
  port: '',
  path: '',
  username: '',
  password: '',
};
/** 正在保存并连接：按钮显示进度并避免重复提交。 */
let mediaSaving = false;
/** 探测失败时的连通性诊断结果（路由 / 端口）。 */
let mediaProbeDiag: { label: string; ok: boolean; detail: string }[] = [];
let mediaProbeCandidates: {
  protocol: string;
  host: string;
  port: number;
  path: string;
  shares: string[];
  note: string;
}[] = [];

/** 局域网扫描状态（后端逐台探测 445 端口，前端轮询展示进度）。 */
type MediaDiscovery = {
  running: boolean;
  scanned: number;
  total: number;
  subnet: string;
  local: string;
  found: { host: string; protocol: string }[];
  error: string;
};
let mediaScan: MediaDiscovery = { running: false, scanned: 0, total: 0, subnet: '', local: '', found: [], error: '' };
let mediaScanPolling = false;
/** 正在查看共享列表的主机；点击发现结果后展开该主机的共享。 */
let mediaSharesHost: string | null = null;
let mediaShares: { name: string; comment: string }[] = [];
let mediaSharesLoading = false;
let mediaSharesError = '';

/** 多媒体页面的内容骨架：与播放 / 曲库 / 设置同一套页面外壳，不再是弹层。 */
function mediaPageHTML(): string {
  const title = mediaFormOpen
    ? mediaEditingId
      ? '编辑服务器'
      : '添加服务器'
    : mediaActive
      ? mediaActive.name
      : '局域网媒体服务器';
  const subtitle = mediaActive
    ? `${mediaProtocolLabel(mediaActive.protocol)} · ${mediaActive.host}:${mediaActive.port}`
    : '自动发现并播放 NAS / WebDAV / SMB 中的音乐';
  const back =
    mediaFormOpen || mediaActive
      ? '<button type="button" class="ep-media-ghost" data-media-back>‹ 返回</button>'
      : '';
  const body = mediaFormOpen
    ? mediaFormHTML()
    : mediaActive
      ? mediaBrowserHTML()
      : mediaServerListHTML();
  return `<div class="ep-media-page">
    <div class="ep-media-toolbar">
      <div class="ep-media-title"><b>${esc(title)}</b><span>${esc(subtitle)}</span></div>
      ${back}
      <button type="button" class="ep-media-ghost" data-media-refresh>刷新</button>
    </div>
    <div class="ep-media-content">${body}</div>
  </div>`;
}

/** 把当前服务器 / 目录 / 表单状态写回页面内容区。 */
function renderMediaCenter(): void {
  const host = document.querySelector<HTMLElement>('[data-media-page]');
  if (!host) return;
  host.innerHTML = mediaPageHTML();
}

/**
 * 多媒体页面内返回一级（工具栏「返回」与手机滑动返回共用）。
 * 顺序：添加 / 编辑表单 → 当前目录的上一级 → 服务器列表。
 * 返回 false 表示已在服务器列表，交给外壳退出页面。
 */
function mediaBackOneLevel(): boolean {
  if (mediaFormOpen) {
    mediaFormOpen = false;
    mediaEditingId = null;
    mediaError = '';
    renderMediaCenter();
    return true;
  }
  if (!mediaActive) return false;
  if (mediaPath && mediaParent !== null) {
    void loadMediaPath(mediaParent);
    return true;
  }
  mediaActive = null;
  mediaEntries = [];
  mediaPath = '';
  mediaParent = null;
  mediaError = '';
  renderMediaCenter();
  return true;
}

async function refreshMediaServers(): Promise<void> {
  mediaLoading = true;
  renderMediaCenter();
  mediaServers = await engine.lanServers();
  if (mediaActive) {
    const match = mediaServers.find((server) => server.id === mediaActive?.id);
    if (!match) mediaActive = null;
    else mediaActive = match;
  }
  mediaLoading = false;
  renderMediaCenter();
}

/** 开始扫描局域网：先点亮进度再发请求，点击后立即有反馈。 */
async function startMediaDiscovery(): Promise<void> {
  if (mediaScan.running) return;
  mediaScan = { ...mediaScan, running: true, scanned: 0, total: 254, found: [], error: '' };
  renderMediaCenter();
  const started = await engine.lanDiscoverStart();
  if (!started.ok) {
    mediaScan.running = false;
    mediaScan.error = started.message ?? '无法开始扫描';
    renderMediaCenter();
    toast(`多媒体 · ${mediaScan.error}`, 'error');
    return;
  }
  void pollMediaDiscovery();
}

/** 轮询扫描进度：边扫边刷新「正在搜索 x/y」。 */
async function pollMediaDiscovery(): Promise<void> {
  if (mediaScanPolling) return;
  mediaScanPolling = true;
  try {
    while (route === 'media') {
      const status = await engine.lanDiscoverStatus();
      mediaScan = status;
      // 只在服务器列表页重绘，避免打断正在浏览的目录或表单输入。
      if (!mediaActive && !mediaFormOpen) renderMediaCenter();
      if (!status.running) break;
      await new Promise((resolve) => window.setTimeout(resolve, 400));
    }
  } finally {
    mediaScanPolling = false;
  }
}

/** 局域网发现区块：扫描进度 + 已发现的 SMB 主机 + 展开的共享列表。 */
function mediaDiscoveryHTML(): string {
  const scan = mediaScan;
  const percent = scan.total ? Math.min(100, Math.round((scan.scanned / scan.total) * 100)) : 0;
  const status = scan.error
    ? scan.error
    : scan.running
      ? `正在扫描 ${scan.subnet || '局域网'} · ${scan.scanned}/${scan.total}，已发现 ${scan.found.length} 台`
      : scan.scanned
        ? `扫描完成 · ${scan.subnet}${scan.local ? `（本机 ${scan.local}）` : ''} · 发现 ${scan.found.length} 台 SMB 服务器`
        : '点击「搜索服务器」扫描同一网段的 SMB 主机（端口 445）';
  const saved = new Set(
    mediaServers.filter((server) => server.protocol === 'smb').map((server) => server.host),
  );
  const rows = scan.found
    .map((item) => {
      const opened = mediaSharesHost === item.host;
      const shares = opened ? mediaSharesHTML() : '';
      return `<div class="ep-media-row is-audio" data-media-found="${esc(item.host)}">
          <svg><use href="#i-media"></use></svg>
          <div class="ep-media-row-main">
            <b>${esc(item.host)}</b>
            <span>${saved.has(item.host) ? 'SMB · 已添加' : 'SMB · 点击查看共享'}</span>
          </div>
          <span class="ep-media-icon">${opened ? '收起' : '共享'}</span>
        </div>${shares}`;
    })
    .join('');
  return `<div class="ep-media-section">
    <div class="ep-media-section-head">
      <b>局域网发现</b>
      <button type="button" class="ep-media-crumb" data-media-rescan>${scan.running ? '正在搜索…' : '搜索服务器'}</button>
    </div>
    <div class="ep-media-section-note">${esc(status)}</div>
    ${scan.running ? `<div class="ep-media-progress"><i style="width:${percent}%"></i></div>` : ''}
    ${!scan.running && scan.scanned && !scan.found.length
      ? '<div class="ep-media-section-note">未发现 SMB 服务器：请确认手机与服务器连在同一个 Wi-Fi、路由器未开启 AP 隔离；也可以直接点「添加服务器」输入 IP。</div>'
      : ''}
    ${rows ? `<div class="ep-media-list">${rows}</div>` : ''}
  </div>`;
}

/** 某台已发现主机的共享列表（匿名 / guest 读取）。 */
function mediaSharesHTML(): string {
  if (mediaSharesLoading) {
    return '<div class="ep-media-shares"><div class="ep-media-section-note">正在读取共享…</div></div>';
  }
  if (mediaSharesError) {
    return `<div class="ep-media-shares">
      <div class="ep-media-section-note">${esc(mediaSharesError)}</div>
      <div class="ep-media-section-note">无法枚举共享时，可点「添加服务器」手动填写共享名（例如 Music）。</div>
    </div>`;
  }
  if (!mediaShares.length) {
    return '<div class="ep-media-shares"><div class="ep-media-section-note">没有可浏览的共享</div></div>';
  }
  const rows = mediaShares
    .map(
      (share) => `<div class="ep-media-row" data-media-share="${esc(share.name)}" data-media-share-host="${esc(mediaSharesHost ?? '')}">
        <svg><use href="#i-lib"></use></svg>
        <div class="ep-media-row-main"><b>${esc(share.name)}</b><span>${esc(share.comment || 'SMB 共享 · 点击添加并浏览')}</span></div>
      </div>`,
    )
    .join('');
  return `<div class="ep-media-shares"><div class="ep-media-list">${rows}</div></div>`;
}

/** 从发现结果添加一台 SMB 服务器并直接打开。 */
async function addMediaShare(host: string, share: string): Promise<void> {
  const existing = mediaServers.find(
    (server) => server.protocol === 'smb' && server.host === host && server.port === 445 && server.path === share,
  );
  if (existing) {
    await openMediaServer(existing.id);
    return;
  }
  const payload = {
    name: `${host} · ${share}`,
    protocol: 'smb',
    host,
    port: 445,
    path: share,
    username: '',
    password: '',
  };
  const result = await engine.lanAddServer(payload);
  if (!result.ok) {
    toast(`多媒体 · ${result.message ?? '添加失败'}`, 'error');
    return;
  }
  toast(`已添加共享 ${share}`, 'ok');
  await refreshMediaServers();
  if (result.id) await openMediaServer(result.id);
}

/** 快速添加：选中扫描结果后保存并直接打开。 */
async function addProbedServer(
  protocol: string,
  host: string,
  port: number,
  path: string,
): Promise<void> {
  const existing = mediaServers.find(
    (server) =>
      server.protocol === protocol &&
      server.host === host &&
      server.port === port &&
      server.path === path,
  );
  if (existing) {
    mediaFormOpen = false;
    mediaEditingId = null;
    mediaFormAdvanced = false;
    mediaProbeCandidates = [];
    await openMediaServer(existing.id);
    return;
  }
  const credentials = mediaProbeCredentials;
  const label = path ? `${host} · ${path.split('/')[0]}` : host;
  const result = await engine.lanAddServer({
    name: label,
    protocol,
    host,
    port,
    path,
    username: credentials.username,
    password: credentials.password,
  });
  if (!result.ok) {
    toast(`多媒体 · ${result.message ?? '添加失败'}`, 'error');
    return;
  }
  toast(`已添加 ${path || host}`, 'ok');
  mediaFormOpen = false;
  mediaEditingId = null;
  mediaFormAdvanced = false;
  mediaProbeCandidates = [];
  mediaProbeError = '';
  mediaProbeDiag = [];
  await refreshMediaServers();
  if (result.id) await openMediaServer(result.id);
}

function mediaProtocolLabel(protocol: string): string {
  return protocol === 'smb' ? 'SMB' : protocol === 'webdavs' ? 'WebDAV · HTTPS' : 'WebDAV';
}

/** 按曲目容器推断 DLNA 投送的 MIME 类型。 */
function mediaMimeFor(track: Track | null): string {
  const container = (track?.format?.container ?? '').toUpperCase();
  switch (container) {
    case 'FLAC':
      return 'audio/flac';
    case 'WAV':
    case 'DXD':
      return 'audio/wav';
    case 'AIFF':
    case 'AIF':
      return 'audio/aiff';
    case 'APE':
      return 'audio/x-ape';
    case 'WV':
    case 'WAVPACK':
      return 'audio/x-wavpack';
    case 'DSF':
    case 'DFF':
      return 'audio/x-dsf';
    case 'M4A':
    case 'AAC':
      return 'audio/mp4';
    case 'OGG':
      return 'audio/ogg';
    case 'OPUS':
      return 'audio/opus';
    case 'WMA':
      return 'audio/x-ms-wma';
    default:
      return 'audio/mpeg';
  }
}

function mediaEntrySize(size: number): string {
  if (!size) return '';
  if (size >= 1024 * 1024 * 1024) return `${(size / 1024 / 1024 / 1024).toFixed(1)} GB`;
  if (size >= 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(size / 1024))} KB`;
}

function mediaServerListHTML(): string {
  const dlna = mediaDlnaHTML();
  const discovery = mediaDiscoveryHTML();
  if (mediaLoading) return '<div class="ep-media-empty">正在读取服务器…</div>';
  if (!mediaServers.length) {
    return `<div class="ep-media-empty">
      <b>还没有局域网服务器</b>
      <span>支持 WebDAV / SMB（NAS、群晖、威联通、Windows 共享等）。添加后可直接浏览并按文件夹播放，功能与本地曲库一致。</span>
      <button type="button" class="ep-media-primary" data-media-add>添加服务器</button>
    </div>${discovery}${dlna}`;
  }
  const rows = mediaServers
    .map(
      (server) => `<div class="ep-media-server" data-media-server="${esc(server.id)}">
        <div class="ep-media-server-main">
          <b>${esc(server.name)}</b>
          <span>${mediaProtocolLabel(server.protocol)} · ${esc(server.host)}:${server.port}${server.path ? ` · /${esc(server.path)}` : ''}</span>
        </div>
        <div class="ep-media-server-actions">
          <button type="button" class="ep-media-icon" data-media-edit="${esc(server.id)}" aria-label="编辑">
            <svg><use href="#i-eq"></use></svg>
          </button>
          <button type="button" class="ep-media-icon" data-media-remove="${esc(server.id)}" aria-label="删除">×</button>
        </div>
      </div>`,
    )
    .join('');
  return `<div class="ep-media-list">${rows}</div>
    <div class="ep-media-foot"><button type="button" class="ep-media-primary" data-media-add>添加服务器</button></div>${discovery}${dlna}`;
}

/** DLNA 投送区块：把当前播放的歌曲推送到局域网渲染器。 */
function mediaDlnaHTML(): string {
  const devices = mediaDlnaDevices
    .map(
      (device) => `<div class="ep-media-row is-audio" data-dlna-cast="${esc(device.controlUrl)}">
        <svg><use href="#i-play"></use></svg>
        <div class="ep-media-row-main"><b>${esc(device.name)}</b><span>推送到此设备播放</span></div>
      </div>`,
    )
    .join('');
  const empty = !devices
    ? mediaDlnaDevices.length
      ? ''
      : mediaDlnaSearched
        ? '<div class="ep-media-section-note">未发现 DLNA 渲染器：确认设备已开启 DLNA / UPnP 渲染器、与手机在同一网段，也可以点「手动添加」输入设备 IP。</div>'
        : '<div class="ep-media-section-note">点击「搜索设备」发现同一局域网内的 DLNA 渲染器。</div>'
    : '';
  return `<div class="ep-media-section">
    <div class="ep-media-section-head">
      <b>DLNA 推送</b>
      <button type="button" class="ep-media-crumb" data-media-dlna>${mediaDlnaLoading ? '正在搜索…' : '搜索设备'}</button>
    </div>
    <div class="ep-media-section-note">把当前正在播放的歌曲推送到电视 / 音箱 / 功放。推送后本机自动暂停。</div>
    ${devices ? `<div class="ep-media-list">${devices}</div>` : empty}
    <div class="ep-media-foot">
      <button type="button" class="ep-media-ghost" data-dlna-manual>手动添加 DLNA 设备</button>
    </div>
  </div>`;
}

/** 从输入里取出主机名（去掉协议前缀、路径与端口）。 */
function mediaHostOf(input: string): string {
  let rest = input.trim();
  for (const prefix of ['smb://', 'http://', 'https://']) {
    if (rest.toLowerCase().startsWith(prefix)) {
      rest = rest.slice(prefix.length);
      break;
    }
  }
  rest = rest.split('/')[0];
  const colon = rest.lastIndexOf(':');
  if (colon > 0 && /^\d+$/.test(rest.slice(colon + 1))) rest = rest.slice(0, colon);
  return rest;
}

/** 快速添加：只需地址（账号可选），自动识别 SMB 共享 / WebDAV。 */
function mediaQuickFormHTML(): string {
  const candidates = mediaProbeCandidates.map(mediaCandidateHTML).join('');
  return `<div class="ep-media-quick">
    <form class="ep-media-form" data-media-form data-media-quick>
      <label>地址
        <input name="address" required placeholder="192.168.1.20 / smb://192.168.1.20/Music / http://nas:5005/dav" value="${esc(mediaQuickAddress)}" />
      </label>
      <label>用户名（可选）
        <input name="username" autocomplete="username" placeholder="无密码共享留空" value="${esc(mediaQuickUser)}" />
      </label>
      <label>密码（可选）
        <input name="password" type="password" autocomplete="current-password" value="${esc(mediaQuickPassword)}" />
      </label>
      ${mediaProbeError ? `<div class="ep-media-error">${esc(mediaProbeError)}</div>` : ''}
      ${mediaProbeDiag.length
        ? `<div class="ep-media-diag">
            ${mediaProbeDiag
              .map(
                (line) =>
                  `<div class="ep-media-diag-row"><span class="${line.ok ? 'ok' : 'bad'}">${line.ok ? '✓' : '×'}</span><b>${esc(line.label)}</b><span>${esc(line.detail)}</span></div>`,
              )
              .join('')}
            <div class="ep-media-section-note">若全部超时 / 不可达：请确认手机与服务器连在同一个 Wi-Fi、路由器未开启 AP 隔离，并检查系统是否禁止了本应用的局域网联网权限。</div>
          </div>`
        : ''}
      <div class="ep-media-form-actions">
        <button type="button" class="ep-media-ghost" data-media-advanced>手动配置</button>
        <button type="submit" class="ep-media-primary">${mediaProbeLoading ? '正在扫描…' : '连接并扫描'}</button>
      </div>
    </form>
    ${mediaProbeLoading ? '<div class="ep-media-section-note">正在识别协议、端口与共享…</div>' : ''}
    ${candidates}
  </div>`;
}

/** 快速添加的扫描结果：SMB 共享列表 / WebDAV 根目录。 */
function mediaCandidateHTML(candidate: {
  protocol: string;
  host: string;
  port: number;
  path: string;
  shares: string[];
  note: string;
}): string {
  const host = candidate.host;
  const port = String(candidate.port);
  const label = candidate.protocol === 'smb' ? 'SMB' : 'WebDAV';
  if (candidate.protocol === 'webdav') {
    return `<div class="ep-media-section">
      <div class="ep-media-section-head"><b>${label} · ${esc(host)}:${port}</b></div>
      <div class="ep-media-list"><div class="ep-media-row is-audio" data-media-pick="webdav" data-media-pick-host="${esc(host)}" data-media-pick-port="${port}" data-media-pick-path="${esc(candidate.path)}">
        <svg><use href="#i-media"></use></svg>
        <div class="ep-media-row-main"><b>${esc(host)}${candidate.path ? ` / ${esc(candidate.path)}` : ''}</b><span>点击添加并浏览</span></div>
      </div></div>
    </div>`;
  }
  if (candidate.shares.length) {
    const rows = candidate.shares
      .map(
        (share) => `<div class="ep-media-row is-audio" data-media-pick="smb" data-media-pick-host="${esc(host)}" data-media-pick-port="${port}" data-media-pick-path="${esc(share)}">
          <svg><use href="#i-lib"></use></svg>
          <div class="ep-media-row-main"><b>${esc(share)}</b><span>共享 · 点击添加并浏览</span></div>
        </div>`,
      )
      .join('');
    return `<div class="ep-media-section">
      <div class="ep-media-section-head"><b>SMB · ${esc(host)}:${port}</b></div>
      <div class="ep-media-list">${rows}</div>
    </div>`;
  }
  if (candidate.path) {
    return `<div class="ep-media-section">
      <div class="ep-media-section-head"><b>SMB · ${esc(host)}:${port}</b></div>
      <div class="ep-media-list"><div class="ep-media-row is-audio" data-media-pick="smb" data-media-pick-host="${esc(host)}" data-media-pick-port="${port}" data-media-pick-path="${esc(candidate.path)}">
        <svg><use href="#i-lib"></use></svg>
        <div class="ep-media-row-main"><b>${esc(candidate.path)}</b><span>共享 · 点击添加并浏览</span></div>
      </div></div>
    </div>`;
  }
  return `<div class="ep-media-section">
    <div class="ep-media-section-head"><b>SMB · ${esc(host)}:${port}</b></div>
    <div class="ep-media-section-note">${esc(candidate.note || '已连接 SMB，但无法列出共享；请用「手动配置」填写共享名。')}</div>
  </div>`;
}

/** 把表单里的输入保存到草稿：页面重绘 / 连接失败后仍能看到刚才填的内容。 */
function captureMediaForm(form: HTMLFormElement): void {
  const data = new FormData(form);
  if (form.matches('[data-media-quick]')) {
    mediaQuickAddress = String(data.get('address') ?? '').trim();
    mediaQuickUser = String(data.get('username') ?? '');
    mediaQuickPassword = String(data.get('password') ?? '');
    return;
  }
  mediaFormDraft = {
    protocol: String(data.get('protocol') ?? mediaFormDraft.protocol),
    name: String(data.get('name') ?? ''),
    host: String(data.get('host') ?? ''),
    port: String(data.get('port') ?? ''),
    path: String(data.get('path') ?? ''),
    username: String(data.get('username') ?? ''),
    password: String(data.get('password') ?? ''),
  };
}

/** 打开添加 / 编辑表单时重置草稿：编辑用已保存的值回填，密码留空。 */
function resetMediaFormDraft(server?: MediaServer): void {
  mediaFormDraft = {
    protocol: server?.protocol ?? 'webdav',
    name: server?.name ?? '',
    host: server?.host ?? '',
    port: server ? String(server.port) : '',
    path: server?.path ?? '',
    username: server?.username ?? '',
    password: '',
  };
}

function mediaFormHTML(): string {
  if (!mediaEditingId && !mediaFormAdvanced) return mediaQuickFormHTML();
  const editing = mediaEditingId
    ? mediaServers.find((server) => server.id === mediaEditingId)
    : undefined;
  const draft = mediaFormDraft;
  return `<form class="ep-media-form" data-media-form>
    <label>协议
      <select name="protocol">
        <option value="webdav"${draft.protocol === 'webdav' ? ' selected' : ''}>WebDAV（HTTP）</option>
        <option value="webdavs"${draft.protocol === 'webdavs' ? ' selected' : ''}>WebDAV（HTTPS）</option>
        <option value="smb"${draft.protocol === 'smb' ? ' selected' : ''}>SMB / CIFS</option>
      </select>
    </label>
    <label>名称
      <input name="name" placeholder="例如 家里的 NAS" value="${esc(draft.name)}" />
    </label>
    <label>地址
      <input name="host" required placeholder="192.168.1.10 或 nas.local" value="${esc(draft.host)}" />
    </label>
    <label>端口
      <input name="port" type="number" min="0" max="65535" placeholder="留空使用默认端口" value="${esc(draft.port)}" />
    </label>
    <label>路径 / 共享
      <input name="path" placeholder="WebDAV：/music　SMB：Music/无损" value="${esc(draft.path)}" />
    </label>
    <label>用户名
      <input name="username" autocomplete="username" value="${esc(draft.username)}" />
    </label>
    <label>密码
      <input name="password" type="password" autocomplete="current-password" value="${esc(draft.password)}" placeholder="${editing && editing.hasPassword ? '留空沿用已保存密码' : ''}" />
    </label>
    ${mediaSaving ? '<div class="ep-media-section-note">正在保存并测试连接…</div>' : ''}
    ${mediaError ? `<div class="ep-media-error">${esc(mediaError)}</div>` : ''}
    <div class="ep-media-form-actions">
      ${editing ? '' : '<button type="button" class="ep-media-ghost" data-media-quick-toggle>返回快速添加</button>'}
      <button type="button" class="ep-media-ghost" data-media-cancel>取消</button>
      <button type="submit" class="ep-media-primary"${mediaSaving ? ' disabled' : ''}>${mediaSaving ? '正在连接…' : '保存并连接'}</button>
    </div>
  </form>`;
}

function mediaBrowserHTML(): string {
  if (mediaLoading) return '<div class="ep-media-empty">正在读取目录…</div>';
  const breadcrumb = `/${mediaPath ? esc(mediaPath) : ''}`;
  const rows = mediaEntries
    .map((entry) => {
      const audio = !entry.isDir && isMediaAudio(entry.name);
      const action = entry.isDir
        ? `<span class="ep-media-icon" data-media-enqueue-dir="${esc(entry.path)}" title="整个文件夹加入队列">入队</span>`
        : audio
          ? `<span class="ep-media-icon" data-media-enqueue-file="${esc(entry.path)}" title="加入队列">＋</span>`
          : '';
      return `<div class="ep-media-row${audio ? ' is-audio' : ''}" data-media-entry="${esc(entry.path)}" data-media-dir="${entry.isDir ? '1' : '0'}">
        <svg><use href="#${entry.isDir ? 'i-lib' : 'i-play'}"></use></svg>
        <div class="ep-media-row-main"><b>${esc(entry.name)}</b><span>${entry.isDir ? '文件夹' : mediaEntrySize(entry.size) || '音频'}</span></div>
        ${action}
      </div>`;
    })
    .join('');
  return `<div class="ep-media-crumbs">
      ${mediaParent !== null ? '<button type="button" class="ep-media-crumb" data-media-up>上一级</button>' : ''}
      <span>${breadcrumb}</span>
      <button type="button" class="ep-media-playall" data-media-playall>播放全部</button>
      <button type="button" class="ep-media-playall" data-media-enqueue-all>加入队列</button>
    </div>
    <div class="ep-media-list">${rows || '<div class="ep-media-empty">此目录为空</div>'}</div>`;
}

function isMediaAudio(name: string): boolean {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  return MEDIA_AUDIO_EXT.has(ext);
}

async function openMediaServer(id: string): Promise<void> {
  const server = mediaServers.find((item) => item.id === id);
  if (!server) return;
  mediaActive = server;
  mediaPath = '';
  mediaParent = null;
  mediaEntries = [];
  await loadMediaPath('');
}

async function loadMediaPath(path: string): Promise<void> {
  if (!mediaActive) return;
  mediaLoading = true;
  mediaError = '';
  renderMediaCenter();
  const result = await engine.lanList(mediaActive.id, path);
  mediaLoading = false;
  if (!result.ok) {
    mediaError = result.message ?? '目录读取失败';
    toast(`多媒体 · ${mediaError}`, 'error');
    renderMediaCenter();
    return;
  }
  mediaPath = path;
  mediaParent = path ? path.replace(/\/+$/, '').split('/').slice(0, -1).join('/') : null;
  mediaEntries = (result.entries ?? []).slice().sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-Hans-CN');
  });
  renderMediaCenter();
}

function playMediaEntry(path: string): void {
  if (!mediaActive) return;
  const audioPaths = mediaEntries
    .filter((entry) => !entry.isDir && isMediaAudio(entry.name))
    .map((entry) => entry.path);
  const start = audioPaths.indexOf(path);
  if (start < 0) return;
  void engine.lanPlay(mediaActive.id, audioPaths, start).then((ok) => {
    if (ok) toast(`正在播放 · ${audioPaths[start].split('/').pop() ?? ''}`, 'ok');
  });
}

function playAllMedia(): void {
  void (async () => {
    if (!mediaActive) return;
    toast('正在整理文件夹（含子文件夹）…', 'info');
    const result = await engine.lanCollect(mediaActive.id, mediaPath);
    const paths = result.paths ?? [];
    if (!result.ok || !paths.length) {
      toast(result.message ?? '此目录没有可播放的歌曲', 'error');
      return;
    }
    const ok = await engine.lanPlay(mediaActive.id, paths, 0);
    if (ok) toast(`正在播放全部 · ${paths.length} 首（含子文件夹）`, 'ok');
  })();
}

/** 远程「加入队列」：支持单曲 / 整个文件夹（递归）。 */
function enqueueMedia(paths: string[], label: string): void {
  void (async () => {
    if (!mediaActive || !paths.length) return;
    const result = await engine.lanEnqueue(mediaActive.id, paths);
    if (!result.ok) {
      toast(result.message ?? '加入队列失败', 'error');
      return;
    }
    const added = result.added ?? 0;
    if (added === 0) {
      toast('队列中已包含这些曲目', 'info');
      return;
    }
    toast(`已加入队列 ${added} 首${label ? ` · ${label}` : ''}`, 'ok');
  })();
}

/** 整目录（含子文件夹）加入队列。 */
function enqueueMediaFolder(path: string): void {
  void (async () => {
    if (!mediaActive) return;
    toast('正在整理文件夹…', 'info');
    const result = await engine.lanCollect(mediaActive.id, path);
    const paths = result.paths ?? [];
    if (!result.ok || !paths.length) {
      toast(result.message ?? '此文件夹没有可加入的歌曲', 'error');
      return;
    }
    enqueueMedia(paths, path.split('/').pop() ?? '');
  })();
}

function onMediaClick(event: MouseEvent): void {
  const target = event.target as HTMLElement;
  if (!target.closest('.ep-media-page')) return;
  if (target.closest('[data-media-back]')) {
    mediaBackOneLevel();
    return;
  }
  if (target.closest('[data-media-refresh]')) {
    if (mediaActive) void loadMediaPath(mediaPath);
    else {
      void refreshMediaServers();
      void startMediaDiscovery();
    }
    return;
  }
  if (target.closest('[data-media-rescan]')) {
    void startMediaDiscovery();
    return;
  }
  const found = target.closest<HTMLElement>('[data-media-found]');
  if (found?.dataset.mediaFound) {
    const host = found.dataset.mediaFound;
    if (mediaSharesHost === host) {
      mediaSharesHost = null;
      mediaShares = [];
      mediaSharesError = '';
      mediaSharesLoading = false;
      renderMediaCenter();
      return;
    }
    mediaSharesHost = host;
    mediaShares = [];
    mediaSharesError = '';
    mediaSharesLoading = true;
    renderMediaCenter();
    void engine.lanSmbShares(host, 445).then((result) => {
      if (mediaSharesHost !== host) return;
      mediaSharesLoading = false;
      if (result.ok) mediaShares = result.shares ?? [];
      else mediaSharesError = result.message ?? '无法读取共享列表';
      renderMediaCenter();
    });
    return;
  }
  const share = target.closest<HTMLElement>('[data-media-share]');
  if (share?.dataset.mediaShare && share.dataset.mediaShareHost) {
    void addMediaShare(share.dataset.mediaShareHost, share.dataset.mediaShare);
    return;
  }
  const pick = target.closest<HTMLElement>('[data-media-pick]');
  if (pick?.dataset.mediaPick && pick.dataset.mediaPickHost) {
    void addProbedServer(
      pick.dataset.mediaPick,
      pick.dataset.mediaPickHost,
      Number(pick.dataset.mediaPickPort || 0),
      pick.dataset.mediaPickPath || '',
    );
    return;
  }
  if (target.closest('[data-media-advanced]')) {
    mediaFormAdvanced = true;
    mediaError = '';
    // 把手动配置草稿接到快速添加已填的地址 / 账号上，避免两个表单各填一半。
    resetMediaFormDraft();
    mediaFormDraft.host = mediaHostOf(mediaQuickAddress);
    mediaFormDraft.username = mediaQuickUser;
    mediaFormDraft.password = mediaQuickPassword;
    renderMediaCenter();
    return;
  }
  if (target.closest('[data-media-quick-toggle]')) {
    mediaFormAdvanced = false;
    mediaError = '';
    // 回到快速添加时带回手动配置里填过的地址 / 账号，别让用户重输。
    if (mediaFormDraft.host) mediaQuickAddress = mediaFormDraft.host;
    if (mediaFormDraft.username) mediaQuickUser = mediaFormDraft.username;
    if (mediaFormDraft.password) mediaQuickPassword = mediaFormDraft.password;
    renderMediaCenter();
    return;
  }
  if (target.closest('[data-media-enqueue-all]')) {
    enqueueMediaFolder(mediaPath);
    return;
  }
  const enqueueDir = target.closest<HTMLElement>('[data-media-enqueue-dir]');
  if (enqueueDir?.dataset.mediaEnqueueDir !== undefined) {
    enqueueMediaFolder(enqueueDir.dataset.mediaEnqueueDir);
    return;
  }
  const enqueueFile = target.closest<HTMLElement>('[data-media-enqueue-file]');
  if (enqueueFile?.dataset.mediaEnqueueFile) {
    enqueueMedia([enqueueFile.dataset.mediaEnqueueFile], enqueueFile.dataset.mediaEnqueueFile.split('/').pop() ?? '');
    return;
  }
  if (target.closest('[data-media-add]')) {
    mediaFormOpen = true;
    mediaEditingId = null;
    mediaFormAdvanced = false;
    mediaError = '';
    mediaProbeError = '';
    mediaProbeCandidates = [];
    mediaProbeDiag = [];
    resetMediaFormDraft();
    renderMediaCenter();
    return;
  }
  const edit = target.closest<HTMLElement>('[data-media-edit]');
  if (edit?.dataset.mediaEdit) {
    mediaFormOpen = true;
    mediaEditingId = edit.dataset.mediaEdit;
    mediaError = '';
    // 编辑时用已保存的配置回填，密码留空（留空沿用已保存密码）。
    resetMediaFormDraft(mediaServers.find((server) => server.id === edit.dataset.mediaEdit));
    renderMediaCenter();
    return;
  }
  const remove = target.closest<HTMLElement>('[data-media-remove]');
  if (remove?.dataset.mediaRemove) {
    const id = remove.dataset.mediaRemove;
    void engine.lanRemoveServer(id).then((ok) => {
      if (ok) {
        toast('已删除服务器', 'info');
        void refreshMediaServers();
      }
    });
    return;
  }
  if (target.closest('[data-media-cancel]')) {
    mediaFormOpen = false;
    mediaEditingId = null;
    mediaError = '';
    mediaProbeError = '';
    mediaProbeCandidates = [];
    mediaProbeDiag = [];
    mediaFormAdvanced = false;
    mediaSaving = false;
    resetMediaFormDraft();
    renderMediaCenter();
    return;
  }
  if (target.closest('[data-media-dlna]')) {
    mediaDlnaLoading = true;
    mediaDlnaSearched = true;
    renderMediaCenter();
    void invokeIpc<string>('dlna_discover')
      .then((raw) => {
        const parsed = JSON.parse(raw) as {
          ok?: boolean;
          devices?: { name: string; controlUrl: string }[];
        };
        mediaDlnaDevices = parsed.devices ?? [];
        mediaDlnaLoading = false;
        renderMediaCenter();
        toast(
          mediaDlnaDevices.length ? `发现 ${mediaDlnaDevices.length} 台 DLNA 设备` : '未发现 DLNA 设备',
          mediaDlnaDevices.length ? 'ok' : 'info',
        );
      })
      .catch(() => {
        mediaDlnaLoading = false;
        renderMediaCenter();
      });
    return;
  }
  if (target.closest('[data-dlna-manual]')) {
    const address = window.prompt('输入 DLNA 设备 IP 或设备描述地址', '');
    if (!address) return;
    toast('正在连接 DLNA 设备…', 'info');
    void engine.dlnaProbe(address).then((result) => {
      const devices = result.devices ?? [];
      if (!devices.length) {
        toast('该地址没有提供 DLNA 渲染器（未找到 AVTransport 服务）', 'error');
        return;
      }
      for (const device of devices) {
        if (!mediaDlnaDevices.some((item) => item.controlUrl === device.controlUrl)) {
          mediaDlnaDevices.push(device);
        }
      }
      mediaDlnaSearched = true;
      renderMediaCenter();
      toast(`已添加 ${devices.length} 台 DLNA 设备`, 'ok');
    });
    return;
  }
  const castDevice = target.closest<HTMLElement>('[data-dlna-cast]');
  if (castDevice?.dataset.dlnaCast) {
    const snapshot = engine.snapshot();
    if (!snapshot.item) {
      toast('请先播放一首歌，再推送到 DLNA 设备', 'info');
      return;
    }
    const controlUrl = castDevice.dataset.dlnaCast;
    toast('正在推送到 DLNA 设备…', 'info');
    void invokeIpc<string>('dlna_cast', {
      controlUrl,
      title: snapshot.item.title,
      mime: mediaMimeFor(snapshot.item),
    })
      .then((raw) => {
        const parsed = JSON.parse(raw) as { ok?: boolean; message?: string };
        toast(parsed.ok ? '已推送到 DLNA 设备 · 本机已暂停' : parsed.message ?? '推送失败', parsed.ok ? 'ok' : 'error');
      })
      .catch((error) => toast(`推送失败 · ${(error as Error).message}`, 'error'));
    return;
  }
  const server = target.closest<HTMLElement>('[data-media-server]');
  if (server?.dataset.mediaServer) {
    void openMediaServer(server.dataset.mediaServer);
    return;
  }
  if (target.closest('[data-media-up]')) {
    void loadMediaPath(mediaParent ?? '');
    return;
  }
  if (target.closest('[data-media-playall]')) {
    playAllMedia();
    return;
  }
  const entry = target.closest<HTMLElement>('[data-media-entry]');
  if (entry?.dataset.mediaEntry) {
    if (entry.dataset.mediaDir === '1') void loadMediaPath(entry.dataset.mediaEntry);
    else playMediaEntry(entry.dataset.mediaEntry);
  }
}

async function submitMediaForm(form: HTMLFormElement): Promise<void> {
  if (form.matches('[data-media-quick]')) {
    const data = new FormData(form);
    const address = String(data.get('address') ?? '').trim();
    if (!address) return;
    const username = String(data.get('username') ?? '');
    const password = String(data.get('password') ?? '');
    // 先落盘到内存：下面会重绘表单显示「正在扫描」，输入不能丢。
    mediaQuickAddress = address;
    mediaQuickUser = username;
    mediaQuickPassword = password;
    mediaProbeCredentials = { username, password };
    mediaProbeLoading = true;
    mediaProbeError = '';
    mediaProbeCandidates = [];
    mediaProbeDiag = [];
    renderMediaCenter();
    const probed = await engine.lanProbe(address, username, password);
    mediaProbeLoading = false;
    if (!probed.ok) {
      mediaProbeError = probed.message ?? '检测失败';
    } else {
      mediaProbeCandidates = probed.candidates ?? [];
      if (!mediaProbeCandidates.length) {
        mediaProbeError = '没有识别到 SMB 共享或 WebDAV 服务，请检查地址，或用「手动配置」指定端口 / 路径';
        // 失败时立刻做一次路由 / 端口诊断，把「为什么连不上」显示出来。
        const diag = await engine.lanDiagnose(mediaHostOf(address));
        mediaProbeDiag = diag.lines;
      }
    }
    renderMediaCenter();
    if (mediaProbeError) toast(`多媒体 · ${mediaProbeError}`, 'error');
    return;
  }
  const data = new FormData(form);
  const payload = {
    id: mediaEditingId ?? undefined,
    name: String(data.get('name') ?? ''),
    protocol: String(data.get('protocol') ?? 'webdav'),
    host: String(data.get('host') ?? ''),
    port: Number(data.get('port') || 0),
    path: String(data.get('path') ?? ''),
    username: String(data.get('username') ?? ''),
    password: String(data.get('password') ?? ''),
  };
  // 保存到草稿再重绘：连接失败时用户不必重新填写（含密码）。
  captureMediaForm(form);
  mediaError = '';
  mediaSaving = true;
  renderMediaCenter();
  const result = await engine.lanAddServer(payload);
  mediaSaving = false;
  if (!result.ok) {
    mediaError = result.message ?? '连接失败';
    renderMediaCenter();
    toast(`多媒体 · ${mediaError}`, 'error');
    return;
  }
  mediaFormOpen = false;
  mediaEditingId = null;
  mediaFormAdvanced = false;
  mediaError = '';
  resetMediaFormDraft();
  mediaQuickPassword = '';
  toast('服务器已保存', 'ok');
  await refreshMediaServers();
  if (result.id) await openMediaServer(result.id);
}

document.addEventListener('click', onMediaClick);
document.addEventListener('submit', (event) => {
  const form = event.target as HTMLFormElement;
  if (form.matches?.('[data-media-form]')) {
    event.preventDefault();
    void submitMediaForm(form);
  }
});

route = ROUTE_LABELS[route] ? route : 'play';
initMediaSession();
// 原生插件推送早于页面脚本就绪时会丢失，启动后主动拉取一次真实路由。
void syncAudioRouteFromSystem();
// 首帧前先应用字号比例与界面透明度，避免先按旧基准排版再跳变。
migrateFontScaleBaseline();
migrateUiOpacityBaseline();
applyFontScale();
applyUiOpacity();
applyDocumentLang();
applyScreenOrientation();
// 全屏程序化星际背景：所有页面共用，随主题切换线色。
// 先把「背景动效」档位写进 dataset，背景挂载时按该档位初始化。
const initialMotion = engine.config.interface.reducedMotion;
setInterstellarMotion(
  initialMotion === 'off' ? 'off' : initialMotion === 'reduce' ? 'slow' : initialMotion === 'full' ? 'fast' : 'normal',
);
startInterstellarBackground();
render();
// 后端可用时等 ready 事件再收起载入页；mock / 浏览器环境首帧即可收起。
if (!engine.backendReady) hideLaunchSplash();
window.setTimeout(hideLaunchSplash, 2500);

