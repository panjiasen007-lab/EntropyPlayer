/* ============================================================
   Entropy Player — 界面多语言运行时（简体中文 / 繁體中文 / English）

   设计要点：
   - 源码里的中文是唯一「源语言」，构建期由 tools/i18n-plugin.mjs 把含中文的
     字符串字面量、模板静态片段与中文对象键统一包成 __epT(...)，运行时按当前
     语言查词典。因此「界面文本」与「读取界面文本做判断的逻辑」永远同步，不会
     因为翻译而失配。
   - 只翻译源码静态片段，插值进来的用户数据（曲名 / 歌手 / 歌词 / 路径）永不翻译。
   - 词典键为「空白归一化后的源串」，查找时保留原串首尾空白，保证拼接间距不变。
   - 语言在模块求值时从本地配置读取；切换语言后整页重载，模板常量重新求值。
   ============================================================ */

import { DICT_EN } from './dict.en';
import { DICT_ZH_TW } from './dict.zh-TW';

export type Lang = 'zh-CN' | 'zh-TW' | 'en';

/** 界面语言配置键（与 engine 的 STORE_KEYS.config 一致）。 */
const CONFIG_KEY = 'ep.config.v1';

/** 是否含中日韩汉字（词典只覆盖汉字串）。 */
const CJK = /[\u3400-\u9fff\uf900-\ufaff]/;

/** 读取当前语言：直接读持久化配置，避免与引擎初始化顺序耦合。 */
function readLang(): Lang {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { interface?: { language?: string } };
      const value = parsed?.interface?.language;
      if (value === 'zh-TW' || value === 'en' || value === 'zh-CN') return value;
    }
  } catch {
    /* 存储不可用或配置损坏时回退简体中文 */
  }
  return 'zh-CN';
}

const lang: Lang = readLang();
const dict: Record<string, string> =
  lang === 'zh-TW' ? DICT_ZH_TW : lang === 'en' ? DICT_EN : {};

/** 当前界面语言。 */
export function currentLang(): Lang {
  return lang;
}

/** 空白归一化：与词典键的生成规则保持一致。 */
function norm(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function lookup(key: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : undefined;
}

/** 整段命中：保留原串首尾空白，只替换中间内容。 */
function replaceWhole(text: string): string | null {
  const key = norm(text);
  if (!key || !CJK.test(key)) return null;
  const hit = lookup(key);
  if (hit === undefined) return null;
  const lead = text.length - text.trimStart().length;
  const trail = text.length - text.trimEnd().length;
  return text.slice(0, lead) + hit + (trail > 0 ? text.slice(text.length - trail) : '');
}

/** 翻译一段纯文本；未命中时按引号再拆一次（处理被插值截断的属性值尾巴）。 */
function translateText(text: string): string {
  if (!CJK.test(text)) return text;
  const whole = replaceWhole(text);
  if (whole !== null) return whole;
  if (text.includes('"')) {
    let changed = false;
    const out = text
      .split('"')
      .map((part) => {
        const next = translateText(part);
        if (next !== part) changed = true;
        return next;
      })
      .join('"');
    if (changed) return out;
  }
  return text;
}

const ATTR_RE = /([a-zA-Z-]+)(\s*=\s*)"([^"]*)("?)/g;
const SEG_RE = /<[^>]*>|([^<]+)/g;

/**
 * 翻译一段静态片段（可能是纯文本，也可能是含标签的 HTML 片段）：
 * 1) 整段命中；2) 标签内的属性值；3) 标签外的文本节点。
 */
function translateChunk(src: string): string {
  if (!CJK.test(src)) return src;
  const whole = replaceWhole(src);
  if (whole !== null) return whole;

  let out = src.replace(ATTR_RE, (match, name: string, eq: string, value: string, quote: string) => {
    if (!CJK.test(value)) return match;
    const hit = replaceWhole(value);
    return hit === null ? match : `${name}${eq}"${hit}${quote}`;
  });

  SEG_RE.lastIndex = 0;
  out = out.replace(SEG_RE, (match, text?: string) => (text === undefined ? match : translateText(text)));
  return out;
}

/** 按「静态片段 + 插值」拼接，并优先用整句模式（可重排语序）。 */
function joinTranslated(parts: readonly string[], values: readonly unknown[]): string {
  let pattern = parts[0] ?? '';
  for (let i = 1; i < parts.length; i += 1) pattern += `{${i - 1}}` + (parts[i] ?? '');
  const key = norm(pattern);
  if (CJK.test(key)) {
    const hit = lookup(key);
    if (hit !== undefined) {
      return hit.replace(/\{(\d+)\}/g, (match, index: string) => {
        const i = Number(index);
        return i < values.length ? String(values[i]) : match;
      });
    }
  }
  let out = translateChunk(parts[0] ?? '');
  for (let i = 0; i < values.length; i += 1) out += String(values[i]) + translateChunk(parts[i + 1] ?? '');
  return out;
}

/**
 * 翻译入口（构建期注入）。
 * - 单参数：普通字符串字面量。
 * - 标签模板：`` __epT`共 ${n} 首` ``，按整句模式翻译，失败则逐段翻译。
 */
export function __t(text: string): string;
export function __t(strings: TemplateStringsArray, ...values: unknown[]): string;
export function __t(input: string | TemplateStringsArray, ...values: unknown[]): string {
  if (typeof input === 'string') return translateChunk(input);
  return joinTranslated(input, values);
}

/** 翻译入口（构建期注入）：字符串拼接链，`'共 ' + n + ' 首'`。 */
export function __tC(parts: readonly string[], values: readonly unknown[]): string {
  return joinTranslated(parts, values);
}

/** 手动翻译动态文本（原生层返回的中文状态、错误原因等）；未收录的串原样返回。 */
export function tr(text: string | null | undefined): string {
  if (!text) return text ?? '';
  return translateChunk(text);
}

/**
 * 标记「持久化 / 逻辑比较用」的源串，构建期不翻译。
 *
 * 例如扫描规则里的目录深度会写进本地存储，之后再与界面文本比对；
 * 这类值必须始终保持源语言，只在显示时用 tr() 翻译。
 */
export function raw(text: string): string {
  return text;
}

/** 译文 → 源串的反查表：用于把界面文本还原成源语言再做逻辑匹配。 */
const reverseDict: Record<string, string> = {};
for (const [source, translated] of Object.entries(dict)) {
  if (translated && !(translated in reverseDict)) reverseDict[translated] = source;
}

/** 把界面文本还原为源语言（整串命中时）。 */
function toSource(text: string): string | null {
  const key = norm(text);
  if (Object.prototype.hasOwnProperty.call(reverseDict, key)) return reverseDict[key];
  if (Object.prototype.hasOwnProperty.call(reverseDict, text)) return reverseDict[text];
  return null;
}

/**
 * 界面文本包含判断（构建期注入）。
 *
 * 界面逻辑大量依赖「读取 DOM 文本再 includes」：译文的大小写、词序、连字符
 * 都可能与短探针不同，因此这里做三重匹配：译文包含、原文包含、以及把整段
 * 文本反查回源语言后再包含。简体中文下等价于原生 includes。
 */
export function __includes(haystack: unknown, needle: string): boolean {
  if (typeof haystack !== 'string' || !haystack) return false;
  const translated = tr(needle);
  const lowerHay = haystack.toLowerCase();
  if (translated && lowerHay.includes(translated.toLowerCase())) return true;
  if (lowerHay.includes(needle.toLowerCase())) return true;
  const source = toSource(haystack);
  return source ? source.toLowerCase().includes(needle.toLowerCase()) : false;
}

/** 把当前语言写进 <html lang>，并同步样式里用到的界面文案变量。 */
export function applyDocumentLang(): void {
  if (typeof document === 'undefined') return;
  document.documentElement.lang = lang === 'zh-TW' ? 'zh-Hant' : lang;
  // CSS content 里的文案无法走源码翻译，统一由变量注入（JSON.stringify 生成合法 CSS 字符串）。
  document.documentElement.style.setProperty('--ep-i18n-eq-readonly', JSON.stringify(tr('内置预设只读')));
}
