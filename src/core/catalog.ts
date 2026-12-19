import type { Config, EqState, LyricLine, Track } from './types';

export const EQ_FREQS = [
  20, 25, 31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630,
  800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000, 12500, 16000, 20000,
];

export const EQ_LABELS = ['20', '25', '31.5', '40', '50', '63', '80', '100', '125', '160', '200',
  '250', '315', '400', '500', '630', '800', '1k', '1.25k', '1.6k', '2k', '2.5k', '3.15k', '4k',
  '5k', '6.3k', '8k', '10k', '12.5k', '16k', '20k'];

/**
 * 八种内置 EQ 预设：古典 / 流行 / 摇滚 / 爵士 / 人声 / 重低音 / 轻音乐 / 电子。
 * 增益按 31 段 1/3 倍频程频点逐一给定（与 EQ_FREQS 顺序严格对齐）；
 * 内置曲线只读，用户在界面上的调整只作用于当前曲线，不会改动预设本身。
 */
export const FLAT_EQ_GAINS: number[] = EQ_FREQS.map(() => 0);

export const EQ_PRESETS: { key: string; name: string; gains: number[] }[] = [
  {
    key: 'classical',
    name: '古典',
    gains: [0, 0, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 1, 1, 1, 0, 0, 0, -1, -1, -2],
  },
  {
    key: 'pop',
    name: '流行',
    gains: [2, 2, 3, 3, 3, 3, 3, 2, 2, 2, 1, 1, 0, 0, 1, 1, 2, 2, 2, 3, 3, 3, 2, 2, 1, 1, 1, 0, 0, -1, -1],
  },
  {
    key: 'rock',
    name: '摇滚',
    gains: [2, 3, 4, 4, 4, 3, 3, 2, 2, 1, 1, 0, 0, 0, 0, 1, 2, 2, 2, 1, 2, 3, 3, 3, 2, 2, 1, 1, 0, 0, -1],
  },
  {
    key: 'jazz',
    name: '爵士',
    gains: [1, 1, 2, 2, 2, 2, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 2, 2, 1, 1, 0, 0, 0, 0, 0, -1],
  },
  {
    key: 'vocal',
    name: '人声',
    gains: [-3, -3, -3, -2, -2, -2, -2, -1, -1, 0, 0, 1, 2, 3, 4, 4, 4, 4, 4, 4, 3, 3, 2, 1, 1, 0, 0, 0, -1, -2, -3],
  },
  {
    key: 'bass',
    name: '重低音',
    gains: [6, 6, 7, 7, 7, 6, 6, 5, 4, 3, 2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, -1, -1, -2, -2, -3],
  },
  {
    key: 'light',
    name: '轻音乐',
    gains: [0, 0, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0],
  },
  {
    key: 'electronic',
    name: '电子',
    gains: [3, 3, 5, 5, 5, 4, 4, 3, 2, 2, 1, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 3, 3, 2, 2, 1, 1, 1, 0, 0, -1],
  },
];

const cnLyricsA = [
  '我终于知道曲终人散的寂寞', '只有伤心人才有', '你最后一身红 残留在我眼中', '我没有再依恋的借口',
  '原来这就是曲终人散的寂寞', '我还想等你什么', '你紧紧拉住我衣袖', '又放开让我走',
  '这一次跟我彻底分手', '我躲在一个人的角落', '多一眼都是痛', '每一句都成折磨',
  '爱到深处才懂', '曲终人散后 谁还记得我',
];
const cnLyricsB = [
  '素胚勾勒出青花笔锋浓转淡', '瓶身描绘的牡丹一如你初妆', '冉冉檀香透过窗心事我了然', '宣纸上走笔至此搁一半',
  '釉色渲染仕女图韵味被私藏', '而你嫣然的一笑如含苞待放', '你的美一缕飘散', '去到我去不了的地方',
  '天青色等烟雨 而我在等你', '炊烟袅袅升起 隔江千万里', '在瓶底书汉隶仿前朝的飘逸', '就当我为遇见你伏笔',
  '如传世的青花瓷自顾自美丽', '你眼带笑意',
];
const cnLyricsC = [
  '一群嗜血的蚂蚁 被腐肉所吸引', '我面无表情 看孤独的风景', '失去你 爱恨开始分明', '失去你 还有什么事好关心',
  '当鸽子不再象征和平', '我终于被提醒', '广场上喂食的是秃鹰', '我用漂亮的押韵',
  '形容被掠夺一空的爱情', '为你弹奏萧邦的夜曲', '纪念我死去的爱情', '跟夜风一样的声音',
  '心碎的很好听', '手在键盘敲很轻',
];
const enLyricsA = [
  'So we sailed on to the sun', 'Till we found the sea of green', 'And we lived beneath the waves', 'In our yellow submarine',
  'We all live in a yellow submarine', 'Yellow submarine, yellow submarine', 'And our friends are all aboard', 'Many more of them live next door',
  'And the band begins to play', 'As we live a life of ease', 'Every one of us has all we need', 'Sky of blue and sea of green',
  'In our yellow submarine', 'We all live in a yellow submarine',
];
const cnLyricsD = [
  '对这个世界如果你有太多的抱怨', '跌倒了就不敢继续往前走', '为什么人要这么的脆弱 堕落', '请你打开电视看看',
  '多少人为生命在努力勇敢的走下去', '我们是不是该知足', '珍惜一切 就算没有拥有', '还记得你说家是唯一的城堡',
  '随着稻香河流继续奔跑', '微微笑 小时候的梦我知道', '不要哭让萤火虫带着你逃跑', '乡间的歌谣永远的依靠',
  '回家吧 回到最初的美好', '所谓的那快乐',
];
const cnLyricsE = [
  '屋檐如悬崖 风铃如沧海', '我等燕归来', '时间被安排 演一场意外', '你悄然走开',
  '故事在城外 浓雾散不开', '看不清对白', '你听不出来 风声不存在', '是我在感慨',
  '梦醒来 是谁在窗台', '把结局打开', '那薄如蝉翼的未来', '经不起谁来拆',
  '我送你离开 千里之外', '你无声黑白',
];
const cnLyricsF = [
  '拦路雨偏似雪花 饮泣的你冻吗', '这风褛我给你磨到有襟花', '连调了职也不怕 怎么始终牵挂', '苦心选中今天想车你回家',
  '原谅我不再送花 伤口应要结疤', '花瓣铺满心里坟场才害怕', '如若你非我不嫁 彼此终必火化', '一生一世等一天需要代价',
  '谁都只得那双手 靠拥抱亦难任你拥有', '要拥有必先懂失去怎接受', '曾沿着雪路浪游 为何为好事泪流', '谁能凭爱意要富士山私有',
  '何不把悲哀感觉 假设是来自你虚构', '试管里找不到它染污眼眸',
];
const cnLyricsG = [
  '故事的小黄花 从出生那年就飘着', '童年的荡秋千 随记忆一直晃到现在', '吹着前奏望着天空', '我想起花瓣试着掉落',
  '为你翘课的那一天', '花落的那一天', '教室的那一间', '我怎么看不见',
  '消失的下雨天', '我好想再淋一遍', '没想到失去的勇气我还留着', '好想再问一遍',
  '你会等待还是离开', '刮风这天我试过握着你手',
];
const enLyricsB = [
  'Is this the real life? Is this just fantasy?', 'Caught in a landslide, no escape from reality', 'Open your eyes, look up to the skies and see',
  'I am just a poor boy, I need no sympathy', 'Because I am easy come, easy go', 'Little high, little low',
  'Any way the wind blows, does not really matter to me', 'Mama, just killed a man', 'Put a gun against his head',
  'Pulled my trigger, now he is dead', 'Mama, life had just begun', 'But now I have gone and thrown it all away',
  'Mama, ooh, I did not mean to make you cry', 'If I am not back again this time tomorrow',
];

const lyricSets = [cnLyricsA, cnLyricsB, cnLyricsC, enLyricsA, enLyricsB, cnLyricsD, cnLyricsE, cnLyricsF, cnLyricsG];

/** 按曲长把纯文本歌词均匀分配时间轴。 */
function buildLyrics(lines: string[], durationMs: number): LyricLine[] {
  const start = 12000;
  const end = Math.max(start + 20000, durationMs - 18000);
  const step = (end - start) / lines.length;
  return lines.map((text, i) => ({ time: Math.round(start + i * step), text }));
}

interface TrackSeed {
  id: string;
  title: string;
  artist: string;
  album: string;
  year: number;
  durationMs: number;
  container: string;
  codec: string;
  sampleRate: number;
  bitDepth: number;
  bitrate: number;
  quality: Track['quality'];
  isMqa?: boolean;
  mqaFold?: number | null;
  dsd?: boolean;
  dsdRate?: number | null;
  cueIndex?: number | null;
  lyrics?: number | null;
  sourceNote?: string;
}

/** Android 发布包不内置示例曲目：曲库从零开始，由用户扫描本地音乐。 */
const DEMO_ENABLED = !/Android/i.test(navigator.userAgent);

const seeds: TrackSeed[] = [
  { id: 't01', title: '曲终人散', artist: '张宇', album: '雨一直下', year: 1999, durationMs: 239000, container: 'flac', codec: 'flac', sampleRate: 96000, bitDepth: 24, bitrate: 4617, quality: 'hires', lyrics: 0, cueIndex: 1 },
  { id: 't02', title: '青花瓷', artist: '周杰伦', album: '我很忙', year: 2007, durationMs: 239000, container: 'flac', codec: 'flac', sampleRate: 96000, bitDepth: 24, bitrate: 4617, quality: 'hires', lyrics: 1 },
  { id: 't03', title: '夜曲', artist: '周杰伦', album: '十一月的萧邦', year: 2005, durationMs: 228000, container: 'flac', codec: 'flac', sampleRate: 44100, bitDepth: 16, bitrate: 1058, quality: 'hq', lyrics: 2 },
  { id: 't04', title: '稻香', artist: '周杰伦', album: '魔杰座', year: 2008, durationMs: 223000, container: 'flac', codec: 'flac', sampleRate: 44100, bitDepth: 16, bitrate: 1006, quality: 'sq', lyrics: 5 },
  { id: 't05', title: 'Kind of Blue', artist: 'Miles Davis', album: 'Kind of Blue', year: 1959, durationMs: 337000, container: 'flac', codec: 'flac', sampleRate: 192000, bitDepth: 24, bitrate: 9216, quality: 'hires', lyrics: null },
  { id: 't06', title: '千里之外', artist: '周杰伦', album: '依然范特西', year: 2006, durationMs: 256000, container: 'mp3', codec: 'mp3', sampleRate: 44100, bitDepth: 16, bitrate: 320, quality: 'standard', lyrics: 6 },
  { id: 't07', title: 'Folded 02', artist: 'Studio A', album: 'MQA Sampler', year: 2024, durationMs: 271000, container: 'flac', codec: 'flac', sampleRate: 48000, bitDepth: 24, bitrate: 2304, quality: 'mqa', isMqa: true, mqaFold: 2, lyrics: null },
  { id: 't08', title: 'DSD Sampler', artist: 'Various Artists', album: 'DSD Reference', year: 2023, durationMs: 372000, container: 'dsf', codec: 'dsd', sampleRate: 352800, bitDepth: 1, bitrate: 22579, quality: 'dsd256', dsd: true, dsdRate: 256, lyrics: null, sourceNote: 'Native DSD · 11.2896 MHz' },
  { id: 't09', title: '富士山下', artist: '陈奕迅', album: "What's Going On…?", year: 2006, durationMs: 259000, container: 'flac', codec: 'flac', sampleRate: 44100, bitDepth: 16, bitrate: 1000, quality: 'sq', lyrics: 7 },
  { id: 't10', title: 'Bohemian Rhapsody', artist: 'Queen', album: 'A Night at the Opera', year: 1975, durationMs: 355000, container: 'flac', codec: 'flac', sampleRate: 96000, bitDepth: 24, bitrate: 4608, quality: 'hires', lyrics: 4 },
  { id: 't11', title: 'Symphony No.5 — I. Allegro', artist: 'Wiener Philharmoniker', album: 'SACD Sampler', year: 2020, durationMs: 522000, container: 'iso', codec: 'dsd', sampleRate: 2822400, bitDepth: 1, bitrate: 5645, quality: 'dsd64', dsd: true, dsdRate: 64, cueIndex: 1, lyrics: null, sourceNote: 'SACD ISO · 只读镜像 · 独立解析进程' },
  { id: 't12', title: '晴天', artist: '周杰伦', album: '叶惠美', year: 2003, durationMs: 269000, container: 'flac', codec: 'flac', sampleRate: 44100, bitDepth: 16, bitrate: 1002, quality: 'sq', lyrics: 8 },
];

export const TRACKS: Track[] = DEMO_ENABLED ? seeds.map((s, index) => {
  const lyricSet = s.lyrics === null ? null : lyricSets[(s.lyrics ?? index) % lyricSets.length];
  return {
    id: s.id,
    path: `D:/Music/${s.artist}/${s.album}/${s.title}.${s.container}`,
    cueIndex: s.cueIndex ?? null,
    cueStartMs: null,
    cueSheet: null,
    title: s.title,
    artist: s.artist,
    album: s.album,
    albumArtist: s.artist,
    year: s.year,
    genre: s.title.match(/[A-Za-z]/) ? 'Jazz / Classical' : '华语流行',
    durationMs: s.durationMs,
    format: {
      container: s.container,
      codec: s.codec,
      sampleRate: s.sampleRate,
      bitDepth: s.bitDepth,
      channels: 2,
      isDsd: !!s.dsd,
      dsdRate: s.dsdRate ?? null,
      bitrate: s.bitrate,
    },
    quality: s.quality,
    isMqa: !!s.isMqa,
    mqaFold: s.mqaFold ?? null,
    addedAt: Date.now() - (index + 1) * 86400000 * 2,
    favorite: index === 1 || index === 4,
    lyrics: lyricSet ? buildLyrics(lyricSet, s.durationMs) : [],
    sourceNote: s.sourceNote,
  };
}) : [];

export const TRACK_MAP = new Map(TRACKS.map((t) => [t.id, t]));

export const DEFAULT_QUEUE = DEMO_ENABLED
  ? ['t01', 't02', 't03', 't05', 't04', 't07', 't08', 't09', 't10', 't11', 't12', 't06']
  : [];

export const defaultConfig: Config = {
  version: 1,
  output: {
    backend: 'wasapi',
    device: 'USB Audio DAC',
    mode: 'shared',
    followSampleRate: true,
    dsd: 'auto',
    dsdPcmRate: 0,
    mqa: 'auto',
    integerPath: false,
    releaseOnPause: true,
    androidOutput: 'shared',
    hwaCodec: 'LHDC',
    dacConfirmed: true,
    usbDirect: false,
    exclusiveVolume: 'hardware',
    volumeControl: 'system',
  },
  play: {
    gapless: true,
    targetMs: 5,
    fallback: true,
    sleepTimerMin: 0,
    seekStep: 5,
    resumeOnStart: true,
    fadeMs: 300,
    autoPlayOnHeadset: false,
    swipeToSkip: true,
    folderSkip: true,
    albumSkip: true,
    autoFetchLyrics: false,
    autoFetchCovers: false,
  },
  library: {
    roots: ['D:/Music', 'E:/Hi-Res', 'F:/SACD'],
    incremental: true,
    preferredView: 'songs',
    recentLimit: 50,
  },
  lyrics: {
    source: 'auto',
    offset: 0,
    preferLocal: true,
  },
  interface: {
    theme: 'dark',
    accent: 'ice',
    language: 'zh-CN',
    direction: 'system',
    reducedMotion: 'system',
    lyricsEffect: 'v5',
    fontScale: 100,
    uiOpacity: 90,
    frame: 'borderless',
  },
  network: {
    proxy: '',
    timeoutMs: 8000,
    rateLimit: true,
    lmsEnabled: false,
    lmsHost: '',
  },
  portable: false,
};

/** 生成默认 EQ 状态：两个槽位均为平直曲线且关闭。 */
export function initialEq(): EqState {
  return {
    enabled: false,
    bypassed: false,
    slot: 'A',
    a: FLAT_EQ_GAINS.slice(),
    b: FLAT_EQ_GAINS.slice(),
    presetA: 'flat',
    presetB: 'flat',
  };
}

export const QUALITY_LABEL: Record<Track['quality'], string> = {
  dsd64: 'DSD64',
  dsd128: 'DSD128',
  dsd256: 'DSD256',
  dsd512: 'DSD512',
  dxd: 'DXD',
  hires: 'Hi-Res',
  sq: 'SQ',
  hq: 'HQ',
  standard: 'Standard',
  unknown: 'Unknown',
  mqa: 'MQA（未展开）',
};

export const QUALITY_CLASS: Record<Track['quality'], string> = {
  dsd64: 'b-dsd64',
  dsd128: 'b-dsd128',
  dsd256: 'b-dsd256',
  dsd512: 'b-dsd512',
  dxd: 'b-dxd',
  hires: 'b-hr',
  sq: 'b-sq',
  hq: 'b-hq',
  standard: 'b-standard',
  unknown: 'b-unknown',
  mqa: 'b-mqa',
};

export const MODE_LABEL: Record<string, string> = {
  sequential: '顺序播放',
  repeat_all: '列表循环',
  repeat_one: '单曲循环',
  shuffle: '随机播放',
};

/** 把采样率格式化为 Hz、kHz 或 MHz。 */
export function formatHz(hz: number): string {
  if (hz >= 1000000) return `${(hz / 1000000).toFixed(4).replace(/0+$/, '').replace(/\.$/, '')} MHz`;
  if (hz >= 1000) return `${(hz / 1000).toFixed(hz % 1000 === 0 ? 0 : 1)} kHz`;
  return `${hz} Hz`;
}

/** 生成曲目格式规格的简短展示文本。 */
export function formatSpec(track: Track | null): string {
  if (!track) return '—';
  const f = track.format;
  if (f.isDsd) return `${f.container.toUpperCase()} · DSD${f.dsdRate ?? ''}`;
  return `${f.container.toUpperCase()} ${f.bitDepth}/${f.sampleRate / 1000}`;
}
