import {
  SEARCH_CANDIDATE_FETCH_LIMIT,
  SEARCH_DEFAULT_EXCERPT_LENGTH,
  SEARCH_DEFAULT_LIMIT,
  SEARCH_MAX_LIMIT,
} from "../../config/constants.js";
import {
  matchesMemoryCategory,
  resolveCategoryAlias,
} from "../../domain/memory-categories.js";
import type { MemoraStore } from "../../store/store.interface.js";
import type { ExtractedFields, MemoryRecord, SpaceRecord } from "../../types/domain.js";

export interface HighlightSpan {
  start: number;
  end: number;
}

export interface FoldedTextResult {
  folded: string;
  offsets: number[];
}

export interface ExcerptResult {
  excerpt: string;
  highlights: HighlightSpan[];
}

export interface ParsedMemoryQuery {
  raw: string;
  freeText: string;
  category: string | null;
  spaceHint: string | null;
  afterMs: number | null;
  beforeMs: number | null;
  timeLabel: string | null;
  includeArchived: boolean;
  activeFilters: string[];
  conflict: boolean;
}

export interface PinyinMatchResult {
  rank: number;
  spans: HighlightSpan[];
}

export type MemoryMatchSource =
  | "title_note"
  | "location"
  | "tags_fields"
  | "ocr"
  | "pinyin"
  | "filter";

export interface MemorySearchHit {
  memory: MemoryRecord;
  spaceName: string;
  score: number;
  matchSource: MemoryMatchSource;
  excerpt: string;
  highlights: HighlightSpan[];
}

export interface SearchAccessibleMemoriesInput {
  memories: MemoryRecord[];
  spacesById: Map<string, SpaceRecord>;
  ocrByMemoryId: Map<string, string>;
  query: string;
  spaceId?: string;
  includeArchived?: boolean;
  limit?: number;
  frecencyByMemoryId?: Map<string, number>;
  nowMs?: number;
}

export interface SearchAccessibleMemoriesResult {
  parsedFilters: string[];
  conflict: boolean;
  total: number;
  hits: MemorySearchHit[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

function isHanCodePoint(code: number): boolean {
  return code >= 0x4e00 && code <= 0x9fff;
}

function isWhitespaceChar(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\u00a0" || ch === "\u3000";
}

function isAsciiAlphaNum(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/**
 * Fast zero-offset-allocation text folding for candidate scanning.
 * Produces the exact same normalized string as `foldTextWithOffsets(text).folded`
 * without allocating per-character offset arrays across hundreds of OCR blocks.
 */
export function foldSearchText(text: string): string {
  if (!text) return "";
  let folded = "";
  let hasPendingSpace = false;
  let prevCharCode = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    const code = text.charCodeAt(i);

    if (isWhitespaceChar(ch)) {
      if (prevCharCode !== 0) {
        hasPendingSpace = true;
      }
      continue;
    }

    if (hasPendingSpace) {
      if (!(isHanCodePoint(prevCharCode) && isHanCodePoint(code))) {
        folded += " ";
      }
      hasPendingSpace = false;
    }

    folded += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : ch.toLowerCase();
    prevCharCode = code;
  }

  return folded;
}

/**
 * Normalizes text for search matching while recording a 1:1 map from every
 * folded UTF-16 index back to the exact original UTF-16 index.
 *
 * Spaces accidentally injected by OCR between adjacent CJK Han characters
 * (e.g. "西 湖 烧 肉") are collapsed away so literal matching stays resilient.
 */
export function foldTextWithOffsets(text: string): FoldedTextResult {
  let folded = "";
  const offsets: number[] = [];
  let pendingSpacePos = -1;
  let prevCharCode = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    const code = text.charCodeAt(i);

    if (isWhitespaceChar(ch)) {
      if (prevCharCode !== 0 && pendingSpacePos < 0) {
        pendingSpacePos = i;
      }
      continue;
    }

    if (pendingSpacePos >= 0) {
      const dropGap = isHanCodePoint(prevCharCode) && isHanCodePoint(code);
      if (!dropGap) {
        folded += " ";
        offsets.push(pendingSpacePos);
      }
      pendingSpacePos = -1;
    }

    const lower = ch.toLowerCase();
    for (let k = 0; k < lower.length; k++) {
      folded += lower.charAt(k);
      offsets.push(i);
    }
    prevCharCode = code;
  }

  offsets.push(text.length);
  return { folded, offsets };
}

function mergeSpans(spans: HighlightSpan[]): HighlightSpan[] {
  if (spans.length <= 1) return spans;
  const sorted = spans
    .slice()
    .sort((a, b) => (a.start !== b.start ? a.start - b.start : a.end - b.end));
  const merged: HighlightSpan[] = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i];
    const last = merged[merged.length - 1];
    if (cur.start <= last.end) {
      if (cur.end > last.end) {
        last.end = cur.end;
      }
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

/**
 * Clean-room compact Han-to-Pinyin table for high-frequency everyday memory
 * terms (cities, food, shopping, travel, home, parking, pickup, scheduling).
 */
const PINYIN_SINGLE_MAP: Record<string, string> = {
  // 地点与城市
  西: "xi", 湖: "hu", 杭: "hang", 州: "zhou", 上: "shang", 海: "hai", 北: "bei", 京: "jing",
  深: "shen", 圳: "zhen", 广: "guang", 成: "cheng", 渝: "yu", 宁: "ning", 苏: "su", 南: "nan",
  东: "dong", 城: "cheng", 拱: "gong", 墅: "shu", 滨: "bin", 江: "jiang", 银: "yin", 泰: "tai",
  庆: "qing", 津: "jin", 汉: "han", 蓉: "rong", 厦: "xia", 岛: "dao", 福: "fu", 青: "qing",
  沈: "shen", 阳: "yang", 安: "an", 郑: "zheng", 昆: "kun", 贵: "gui", 兰: "lan", 哈: "ha",
  万: "wan", 象: "xiang", 路: "lu", 街: "jie", 大: "da", 道: "dao", 号: "hao", 楼: "lou",
  层: "ceng", 门: "men", 口: "kou", 站: "zhan", 场: "chang", 馆: "guan", 院: "yuan", 园: "yuan",
  桥: "qiao", 塔: "ta", 寺: "si", 山: "shan", 河: "he", 边: "bian", 附: "fu", 近: "jin",
  雷: "lei", 峰: "feng", 灵: "ling", 隐: "yin", 云: "yun", 丽: "li", 理: "li", 桂: "gui",
  // 餐饮与美食
  烧: "shao", 烤: "kao", 肉: "rou", 炭: "tan", 火: "huo", 锅: "guo", 底: "di", 捞: "lao",
  餐: "can", 厅: "ting", 饭: "fan", 吃: "chi", 喝: "he", 茶: "cha", 咖: "ka", 啡: "fei",
  店: "dian", 菜: "cai", 谱: "pu", 食: "shi", 双: "shuang", 人: "ren", 套: "tao", 包: "bao",
  间: "jian", 窗: "chuang", 靠: "kao", 味: "wei", 甜: "tian", 面: "mian", 粉: "fen", 鱼: "yu",
  牛: "niu", 羊: "yang", 鸡: "ji", 虾: "xia", 蟹: "xie", 聚: "ju", 约: "yue", 宴: "yan",
  // 券、订单、票务与取件
  券: "quan", 团: "tuan", 购: "gou", 折: "zhe", 付: "fu", 实: "shi", 原: "yuan", 价: "jia",
  元: "yuan", 订: "ding", 单: "dan", 保: "bao", 修: "xiu", 质: "zhi", 发: "fa", 票: "piao",
  码: "ma", 取: "qu", 件: "jian", 快: "kuai", 递: "di", 驿: "yi", 丰: "feng", 巢: "chao",
  裹: "guo", 预: "yu", 期: "qi", 限: "xian", 有: "you", 效: "xiao", 截: "jie", 止: "zhi",
  演: "yan", 唱: "chang", 会: "hui", 影: "ying", 机: "ji", 车: "che", 登: "deng",
  // 停车与出行
  停: "ting", 位: "wei", 库: "ku", 地: "di", 下: "xia", 负: "fu", 泊: "bo", 导: "dao",
  航: "hang", 旅: "lv", 游: "you", 攻: "gong", 略: "lve", 民: "min", 宿: "su", 酒: "jiu",
  景: "jing", 点: "dian", 线: "xian", 飞: "fei", 铁: "tie", 高: "gao", 班: "ban",
  // 居家、装修、通知与生活
  新: "xin", 家: "jia", 装: "zhuang", 书: "shu", 房: "fang", 桌: "zhuo", 椅: "yi", 木: "mu",
  胡: "hu", 桃: "tao", 具: "ju", 灯: "deng", 瓷: "ci", 砖: "zhuan", 空: "kong", 尺: "chi",
  物: "wu", 业: "ye", 材: "cai", 料: "liao", 提: "ti", 交: "jiao", 改: "gai", 通: "tong",
  知: "zhi", 醒: "xing", 备: "bei", 案: "an", 办: "ban", 宽: "kuan", 带: "dai",
  身: "shen", 份: "fen", 证: "zheng", 卡: "ka", 密: "mi", 私: "si", 复: "fu",
  医: "yi", 诊: "zhen", 药: "yao", 检: "jian", 病: "bing", 历: "li", 显: "xian", 示: "shi",
  器: "qi", 电: "dian", 脑: "nao", 手: "shou", 屏: "ping", 爸: "ba", 妈: "ma", 朋: "peng",
  友: "you", 娃: "wa", 孩: "hai", 伴: "ban", 侣: "lv", 周: "zhou", 末: "mo", 今: "jin",
  明: "ming", 昨: "zuo", 天: "tian", 年: "nian", 月: "yue", 日: "ri", 晚: "wan", 早: "zao",
  午: "wu", 拾: "shi", 忆: "yi", 我: "wo", 的: "de", 记: "ji", 存: "cun", 忘: "wang",
  清: "qing", 风: "feng", 苑: "yuan", 小: "xiao", 六: "liu", 第: "di", 畔: "pan",
  黑: "hei", 色: "se", 哑: "ya", 光: "guang", 腿: "tui", 浅: "qian", 纹: "wen", 老: "lao",
  板: "ban", 买: "mai", 想: "xiang", 去: "qu", 找: "zhao", 看: "kan", 来: "lai", 拿: "na",
  用: "yong", 完: "wan", 结: "jie", 算: "suan", 账: "zhang", 租: "zu", 水: "shui", 费: "fei",
  核: "he", 销: "xiao", 退: "tui", 款: "kuan", 售: "shou", 后: "hou", 换: "huan", 货: "huo",
  请: "qing", 假: "jia", 群: "qun", 聊: "liao", 话: "hua", 联: "lian", 系: "xi", 址: "zhi",
  中: "zhong", 华: "hua", 商: "shang", 圈: "quan", 室: "shi",
  白: "bai", 红: "hong", 绿: "lv", 蓝: "lan", 金: "jin", 暖: "nuan", 冷: "leng", 烫: "tang",
  // 常见高频字补充
  一: "yi", 二: "er", 三: "san", 四: "si", 五: "wu", 七: "qi", 八: "ba", 九: "jiu",
  十: "shi", 百: "bai", 千: "qian", 个: "ge", 是: "shi", 不: "bu", 在: "zai", 到: "dao",
  从: "cong", 和: "he", 与: "yu", 里: "li", 外: "wai", 内: "nei", 左: "zuo", 右: "you",
  前: "qian", 时: "shi", 分: "fen", 秒: "miao", 次: "ci", 张: "zhang", 条: "tiao", 本: "ben",
};

const PINYIN_POLYPHONES: Record<string, string[]> = {
  重: ["zhong", "chong"],
  长: ["chang", "zhang"],
  行: ["hang", "xing"],
  乐: ["le", "yue"],
  调: ["diao", "tiao"],
  便: ["bian", "pian"],
  朝: ["chao", "zhao"],
  藏: ["cang", "zang"],
  单: ["dan", "shan"],
  区: ["qu", "ou"],
  会: ["hui", "kuai"],
  解: ["jie", "xie"],
  参: ["can", "shen"],
  度: ["du", "duo"],
  宿: ["su", "xiu"],
  校: ["xiao", "jiao"],
  率: ["lv", "lu", "shuai"],
  还: ["hai", "huan"],
  得: ["de", "dei"],
  数: ["shu", "shuo"],
  差: ["cha", "chai"],
  传: ["chuan", "zhuan"],
  省: ["sheng", "xing"],
};

interface PinyinUnit {
  start: number;
  end: number;
  syllables: string[];
  isHan: boolean;
}

function getCharSyllables(ch: string): string[] {
  const poly = PINYIN_POLYPHONES[ch];
  if (poly) return poly;
  const single = PINYIN_SINGLE_MAP[ch];
  if (!single) return [];
  if (single.includes("v")) {
    return [single, single.replace(/v/g, "u")];
  }
  return [single];
}

function tokenizePinyinUnits(text: string): { units: PinyinUnit[]; hasHan: boolean } {
  const units: PinyinUnit[] = [];
  let hasHan = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    const code = text.charCodeAt(i);
    if (isHanCodePoint(code)) {
      const syls = getCharSyllables(ch);
      if (syls.length > 0) {
        hasHan = true;
        units.push({ start: i, end: i + 1, syllables: syls, isHan: true });
      } else {
        // Preserve unknown Han char boundary so distant matches don't wrongly fuse
        units.push({ start: i, end: i + 1, syllables: [], isHan: true });
      }
      continue;
    }
    if (isAsciiAlphaNum(code)) {
      units.push({ start: i, end: i + 1, syllables: [ch.toLowerCase()], isHan: false });
    }
  }
  return { units, hasHan };
}

function normalizeAsciiQuery(query: string): string | null {
  let out = "";
  for (let i = 0; i < query.length; i++) {
    const ch = query.charAt(i);
    if (isWhitespaceChar(ch)) continue;
    const code = query.charCodeAt(i);
    if (!isAsciiAlphaNum(code)) return null;
    out += ch.toLowerCase();
  }
  return out.length > 0 ? out : null;
}

/**
 * Matches ASCII full-pinyin, initials, mixed syllable+initial, or trailing
 * partial-syllable queries (e.g. "xihu", "xh", "shaok", "qjm") against Han text.
 * Lower rank is stronger (0 = exact full start, 1 = prefix start, 2 = substring).
 */
export function matchPinyin(text: string, query: string): PinyinMatchResult | null {
  const aq = normalizeAsciiQuery(query);
  if (!aq || !text) return null;

  const { units, hasHan } = tokenizePinyinUnits(text);
  if (!hasHan || units.length === 0 || units.length > 160) return null;

  const maxStart = aq.length === 1 ? 1 : units.length;

  for (let startIdx = 0; startIdx < maxStart; startIdx++) {
    if (units[startIdx].syllables.length === 0) continue;
    const failed = new Set<string>();

    const dfs = (ui: number, qi: number): number => {
      if (qi === aq.length) return ui;
      if (ui >= units.length) return -1;
      const key = `${ui}:${qi}`;
      if (failed.has(key)) return -1;

      const unit = units[ui];
      const rem = aq.slice(qi);

      for (const syl of unit.syllables) {
        if (!syl) continue;
        // Full syllable match
        if (syl.length > 1 && rem.startsWith(syl)) {
          const end = dfs(ui + 1, qi + syl.length);
          if (end > 0) return end;
        }
        // Initial letter (or exact ASCII char)
        if (rem.charAt(0) === syl.charAt(0)) {
          const end = dfs(ui + 1, qi + 1);
          if (end > 0) return end;
        }
        // Trailing partial syllable while user is typing (e.g. "shaok" -> "shao" + "k[ao]")
        if (unit.isHan && rem.length < syl.length && syl.startsWith(rem)) {
          return ui + 1;
        }
      }

      failed.add(key);
      return -1;
    };

    const endIdx = dfs(startIdx, 0);
    if (endIdx > startIdx) {
      const span: HighlightSpan = {
        start: units[startIdx].start,
        end: units[endIdx - 1].end,
      };
      const rank =
        startIdx === 0 && endIdx === units.length ? 0 : startIdx === 0 ? 1 : 2;
      return { rank, spans: [span] };
    }
  }

  return null;
}

/**
 * Finds all matching UTF-16 ranges in `text` for `query` using OCR-space-tolerant
 * folding first, with clean-room Pinyin fallback for ASCII queries.
 */
export function findHighlightSpans(text: string, query: string): HighlightSpan[] {
  if (!text || !query.trim()) return [];
  const qFold = foldTextWithOffsets(query).folded;
  if (!qFold) return [];

  const { folded: srcFold, offsets } = foldTextWithOffsets(text);
  const rawSpans: HighlightSpan[] = [];

  let from = 0;
  while (from < srcFold.length) {
    const idx = srcFold.indexOf(qFold, from);
    if (idx < 0) break;
    const start = offsets[idx];
    const end = offsets[idx + qFold.length];
    if (end > start) {
      rawSpans.push({ start, end });
    }
    from = idx + Math.max(1, qFold.length);
  }

  if (rawSpans.length > 0) {
    return mergeSpans(rawSpans);
  }

  const pyMatch = matchPinyin(text, query);
  if (pyMatch) {
    return pyMatch.spans;
  }

  return [];
}

/**
 * Extracts a short display excerpt centered around the first match, returning
 * relative highlight spans valid against the returned `excerpt` string.
 */
export function extractExcerpt(
  text: string,
  query: string,
  maxLength = SEARCH_DEFAULT_EXCERPT_LENGTH
): ExcerptResult {
  const cleaned = text.trim();
  if (!cleaned) {
    return { excerpt: "", highlights: [] };
  }

  const spans = findHighlightSpans(cleaned, query);
  if (cleaned.length <= maxLength) {
    return { excerpt: cleaned, highlights: spans };
  }

  let winStart = 0;
  if (spans.length > 0) {
    const first = spans[0];
    const matchWidth = first.end - first.start;
    const effectiveMax = Math.max(maxLength, matchWidth + 8);
    winStart = Math.max(
      0,
      Math.min(first.start - Math.floor((effectiveMax - matchWidth) / 3), cleaned.length - effectiveMax)
    );
    const winEnd = Math.min(cleaned.length, winStart + effectiveMax);
    const prefix = winStart > 0 ? "…" : "";
    const suffix = winEnd < cleaned.length ? "…" : "";
    const shift = prefix.length - winStart;
    const relSpans: HighlightSpan[] = [];
    for (const s of spans) {
      if (s.end > winStart && s.start < winEnd) {
        relSpans.push({
          start: Math.max(winStart, s.start) + shift,
          end: Math.min(winEnd, s.end) + shift,
        });
      }
    }
    return {
      excerpt: `${prefix}${cleaned.slice(winStart, winEnd)}${suffix}`,
      highlights: mergeSpans(relSpans),
    };
  }

  return {
    excerpt: `${cleaned.slice(0, maxLength)}…`,
    highlights: [],
  };
}

interface TimeWindowMatch {
  afterMs: number;
  beforeMs: number;
  label: string;
}

function resolveTimeToken(tokenLower: string, nowMs: number): TimeWindowMatch | null {
  const now = new Date(nowMs);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfTomorrow = startOfToday + DAY_MS;

  switch (tokenLower) {
    case "today":
    case "今天":
      return { afterMs: startOfToday, beforeMs: startOfTomorrow, label: "今天" };
    case "yesterday":
    case "昨天":
      return { afterMs: startOfToday - DAY_MS, beforeMs: startOfToday, label: "昨天" };
    case "week":
    case "本周":
    case "这周": {
      const weekday = now.getDay();
      const offsetToMon = (weekday + 6) % 7;
      const monday = startOfToday - offsetToMon * DAY_MS;
      return { afterMs: monday, beforeMs: monday + 7 * DAY_MS, label: "本周" };
    }
    case "上周": {
      const weekday = now.getDay();
      const offsetToMon = (weekday + 6) % 7;
      const thisMonday = startOfToday - offsetToMon * DAY_MS;
      return { afterMs: thisMonday - 7 * DAY_MS, beforeMs: thisMonday, label: "上周" };
    }
    case "month":
    case "本月":
    case "这个月": {
      const firstOfMonth = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
      const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1).getTime();
      return { afterMs: firstOfMonth, beforeMs: nextMonth, label: "本月" };
    }
    case "上个月":
    case "上月": {
      const firstOfPrev = new Date(now.getFullYear(), now.getMonth() - 1, 1).getTime();
      const firstOfCurr = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
      return { afterMs: firstOfPrev, beforeMs: firstOfCurr, label: "上个月" };
    }
    case "去年": {
      const prevYearStart = new Date(now.getFullYear() - 1, 0, 1).getTime();
      const currYearStart = new Date(now.getFullYear(), 0, 1).getTime();
      return { afterMs: prevYearStart, beforeMs: currYearStart, label: "去年" };
    }
    case "7d":
    case "近7天":
      return { afterMs: nowMs - 7 * DAY_MS, beforeMs: nowMs + DAY_MS, label: "近7天" };
    case "30d":
    case "近30天":
      return { afterMs: nowMs - 30 * DAY_MS, beforeMs: nowMs + DAY_MS, label: "近30天" };
    default:
      return null;
  }
}

const NL_TIME_PHRASES: string[] = ["上个月", "这个月", "近30天", "近7天", "昨天", "今天", "本周", "这周", "上周", "本月", "上月", "去年"];

/**
 * Parses inline structured filters (`券:西湖`, `in:周末聚餐`, `7d`, `archived:`)
 * and natural-language time expressions (`上个月`, `昨天`, `去年`) into explicit predicates.
 */
export function parseMemoryQuery(raw: string, nowMs = Date.now()): ParsedMemoryQuery {
  const result: ParsedMemoryQuery = {
    raw,
    freeText: "",
    category: null,
    spaceHint: null,
    afterMs: null,
    beforeMs: null,
    timeLabel: null,
    includeArchived: false,
    activeFilters: [],
    conflict: false,
  };

  const trimmed = raw.trim();
  if (!trimmed) return result;

  const tokens = trimmed.split(/\s+/);
  const kept: string[] = [];

  const applyTime = (tw: TimeWindowMatch) => {
    const nextAfter = result.afterMs === null ? tw.afterMs : Math.max(result.afterMs, tw.afterMs);
    const nextBefore = result.beforeMs === null ? tw.beforeMs : Math.min(result.beforeMs, tw.beforeMs);
    result.afterMs = nextAfter;
    result.beforeMs = nextBefore;
    result.timeLabel = tw.label;
    result.activeFilters.push(`时间:${tw.label}`);
    if (nextAfter >= nextBefore) {
      result.conflict = true;
    }
  };

  const applyCategory = (cat: string, displayPrefix: string) => {
    if (result.category !== null && result.category !== cat) {
      result.conflict = true;
    } else {
      result.category = cat;
      result.activeFilters.push(`类型:${displayPrefix}`);
    }
  };

  for (const tok of tokens) {
    const lower = tok.toLowerCase();

    // 1. Colon-separated prefix filter (ASCII ":" or full-width "：")
    const colonIdx = tok.search(/[:：]/);
    if (colonIdx > 0) {
      const prefix = tok.slice(0, colonIdx).toLowerCase();
      const rest = tok.slice(colonIdx + 1).trim();

      if (prefix === "archived" || prefix === "归档" || prefix === "已用完") {
        result.includeArchived = true;
        result.activeFilters.push("包含归档");
        if (rest) kept.push(rest);
        continue;
      }

      if (prefix === "in" || prefix === "空间" || prefix === "在") {
        if (rest) {
          if (result.spaceHint !== null && result.spaceHint.toLowerCase() !== rest.toLowerCase()) {
            result.conflict = true;
          } else {
            result.spaceHint = rest;
            result.activeFilters.push(`空间:${rest}`);
          }
          continue;
        }
      }

      if (prefix === "date" || prefix === "time" || prefix === "时间") {
        const tw = resolveTimeToken(rest.toLowerCase(), nowMs);
        if (tw) {
          applyTime(tw);
          continue;
        }
      }

      const mappedCat = resolveCategoryAlias(prefix);
      if (mappedCat) {
        applyCategory(mappedCat, tok.slice(0, colonIdx));
        if (rest) kept.push(rest);
        continue;
      }
    }

    // 2. Standalone time window tokens
    const exactTw = resolveTimeToken(lower, nowMs);
    if (exactTw) {
      applyTime(exactTw);
      continue;
    }

    // 3. Embedded Chinese NL time phrase inside continuous sentence (e.g. "上个月杭州烧烤店")
    let remaining = tok;
    for (const phrase of NL_TIME_PHRASES) {
      if (remaining.includes(phrase)) {
        const tw = resolveTimeToken(phrase, nowMs);
        if (tw) {
          applyTime(tw);
          remaining = remaining.split(phrase).join(" ").trim();
        }
      }
    }
    if (remaining) {
      kept.push(remaining);
    }
  }

  result.freeText = kept.join(" ").trim();
  return result;
}

/**
 * Time-decayed frequency score (Frecency) promoting frequently reused memories.
 */
export function computeFrecencyScore(
  opens: number,
  lastUsedMs: number,
  nowMs = Date.now()
): number {
  if (opens <= 0) return 0;
  const ageHours = Math.max(0, nowMs - lastUsedMs) / HOUR_MS;
  let weight = 0.5;
  if (ageHours <= 4) {
    weight = 4.0;
  } else if (ageHours <= 24) {
    weight = 2.5;
  } else if (ageHours <= 24 * 7) {
    weight = 1.5;
  } else if (ageHours <= 24 * 30) {
    weight = 1.0;
  }
  return opens * weight;
}

/**
 * Two-stage stable merge: never reorders lexical results already displayed;
 * appends unique semantic candidates at the end.
 */
export function mergeLexicalAndSemantic<T extends { memoryId: string }>(
  lexical: T[],
  semantic: T[],
  maxExtra = 12
): T[] {
  if (semantic.length === 0 || maxExtra <= 0) return lexical.slice();
  const seen = new Set<string>();
  for (const item of lexical) {
    seen.add(item.memoryId);
  }
  const merged = lexical.slice();
  let added = 0;
  for (const item of semantic) {
    if (seen.has(item.memoryId)) continue;
    seen.add(item.memoryId);
    merged.push(item);
    added += 1;
    if (added >= maxExtra) break;
  }
  return merged;
}

const SYNONYM_EXPANSIONS: Record<string, string[]> = {
  烧烤: ["烧肉", "烤肉", "炭火"],
  烤肉: ["烧肉", "炭火"],
  杭州: ["西湖", "上城", "拱墅"],
  吃饭: ["聚餐", "餐厅", "烧肉", "火锅"],
  聚会: ["聚餐", "包间"],
  快递: ["取件", "驿站", "菜鸟"],
  桌子: ["书桌", "原木", "家具"],
  装修: ["书桌", "家具", "家居", "物业"],
};

const QUERY_FILLERS = [
  "朋友",
  "推荐",
  "那家",
  "什么",
  "叫什么",
  "有哪些",
  "多少钱",
  "多少",
  "在哪",
  "哪里",
  "时候",
  "存的",
  "收藏的",
  "之前",
  "我的",
  "？",
  "?",
  "，",
  "。",
];

function expandSearchTerms(freeTextFolded: string): string[] {
  let cleaned = freeTextFolded;
  for (const filler of QUERY_FILLERS) {
    cleaned = cleaned.split(filler).join(" ");
  }
  const rawTokens = cleaned.split(/\s+/).filter((t) => t.length > 0);
  const terms: string[] = [];
  const pushUnique = (term: string) => {
    if (term && !terms.includes(term)) {
      terms.push(term);
    }
  };

  for (const tok of rawTokens) {
    pushUnique(tok);
    if (tok.length >= 3) {
      for (let i = 0; i < tok.length - 1; i++) {
        pushUnique(tok.slice(i, i + 2));
      }
    }
    const syns = SYNONYM_EXPANSIONS[tok];
    if (syns) {
      for (const s of syns) pushUnique(s);
    }
  }

  // Also check synonyms on 2-char bigrams extracted from longer terms
  for (const t of terms.slice()) {
    const syns = SYNONYM_EXPANSIONS[t];
    if (syns) {
      for (const s of syns) pushUnique(s);
    }
  }
  return terms;
}

function getEffectiveFields(mem: MemoryRecord): ExtractedFields {
  return {
    ...(mem.aiFields ?? {}),
    ...(mem.userFields ?? {}),
  };
}

/**
 * Searches accessible memories using OCR-space-tolerant folding, structured
 * inline/NL filter predicates, clean-room Pinyin matching, archived demotion,
 * and within-tier Frecency ordering.
 */
export function searchAccessibleMemories(
  input: SearchAccessibleMemoriesInput
): SearchAccessibleMemoriesResult {
  const nowMs = input.nowMs ?? Date.now();
  const limit = Math.max(1, Math.min(SEARCH_MAX_LIMIT, input.limit ?? SEARCH_DEFAULT_LIMIT));
  const parsed = parseMemoryQuery(input.query, nowMs);
  const allowArchived = Boolean(input.includeArchived || parsed.includeArchived);

  if (parsed.conflict) {
    return {
      parsedFilters: parsed.activeFilters,
      conflict: true,
      total: 0,
      hits: [],
    };
  }

  const freeFolded = foldSearchText(parsed.freeText);
  const expandedTerms = freeFolded ? expandSearchTerms(freeFolded) : [];
  const spaceHintFold = parsed.spaceHint ? foldSearchText(parsed.spaceHint) : null;
  const foldedSpaceNameById = new Map<string, string>();

  interface ScoredCandidate {
    hit: MemorySearchHit;
    tier: number;
    archivedPenalty: number;
    frecency: number;
    updatedMs: number;
  }

  const candidates: ScoredCandidate[] = [];

  for (const mem of input.memories) {
    if (mem.lifecycle === "deleted") continue;
    if (mem.lifecycle === "archived" && !allowArchived) continue;
    if (input.spaceId && mem.spaceId !== input.spaceId) continue;

    const spaceName = input.spacesById.get(mem.spaceId)?.name ?? "";
    if (spaceHintFold !== null) {
      let spaceFold = foldedSpaceNameById.get(mem.spaceId);
      if (spaceFold === undefined) {
        spaceFold = foldSearchText(spaceName);
        foldedSpaceNameById.set(mem.spaceId, spaceFold);
      }
      if (!spaceFold.includes(spaceHintFold)) continue;
    }

    if (parsed.category && !matchesMemoryCategory(mem, parsed.category)) continue;

    const updatedMs = Date.parse(mem.updatedAt) || Date.parse(mem.createdAt) || 0;
    if (parsed.afterMs !== null && updatedMs < parsed.afterMs) continue;
    if (parsed.beforeMs !== null && updatedMs >= parsed.beforeMs) continue;

    const ocrText = input.ocrByMemoryId.get(mem.memoryId) ?? "";
    const fields = getEffectiveFields(mem);
    const frecency = input.frecencyByMemoryId?.get(mem.memoryId) ?? 0;
    const archivedPenalty = mem.lifecycle === "archived" ? 1 : 0;

    if (!freeFolded) {
      const previewSource = mem.userNote || ocrText || mem.location?.locationName || "";
      candidates.push({
        hit: {
          memory: mem,
          spaceName,
          score: 1,
          matchSource: "filter",
          excerpt: previewSource.slice(0, SEARCH_DEFAULT_EXCERPT_LENGTH),
          highlights: [],
        },
        tier: 0,
        archivedPenalty,
        frecency,
        updatedMs,
      });
      continue;
    }

    const titleNoteText = `${mem.title} ${mem.userNote}`.trim();
    const locationText = [
      mem.location?.locationName ?? "",
      mem.location?.businessDistrict ?? "",
      spaceName,
    ]
      .filter(Boolean)
      .join(" ");
    const tagFieldText = [
      fields.merchantOrPlace ?? "",
      fields.pickupOrVoucherCode ?? "",
      fields.amountPaid ?? "",
      fields.phoneNumber ?? "",
      ...(fields.implicitTags ?? []),
      ...(fields.actionConditions ?? []),
    ]
      .filter(Boolean)
      .join(" ");

    const titleNoteFold = foldSearchText(titleNoteText);
    const locationFold = foldSearchText(locationText);
    const tagFieldFold = foldSearchText(tagFieldText);
    const ocrFold = foldSearchText(ocrText);

    let score = 0;
    let tier = 3; // 0: title/note, 1: location/tags, 2: ocr, 3: pinyin
    let matchSource: MemoryMatchSource = "ocr";
    let excerptSource = titleNoteText || ocrText;

    // Direct folded phrase match
    if (titleNoteFold.includes(freeFolded)) {
      score += 24;
      tier = 0;
      matchSource = "title_note";
      excerptSource = mem.userNote || mem.title;
    } else if (locationFold.includes(freeFolded)) {
      score += 18;
      tier = 1;
      matchSource = "location";
      excerptSource = locationText;
    } else if (tagFieldFold.includes(freeFolded)) {
      score += 16;
      tier = 1;
      matchSource = "tags_fields";
      excerptSource = tagFieldText;
    } else if (ocrFold.includes(freeFolded)) {
      score += 14;
      tier = 2;
      matchSource = "ocr";
      excerptSource = ocrText;
    }

    // Expanded term & synonym scoring
    for (const term of expandedTerms) {
      const weight = term.length >= 2 ? 4 : 1;
      if (titleNoteFold.includes(term)) {
        score += weight * 2;
        if (tier > 0) {
          tier = 0;
          matchSource = "title_note";
          excerptSource = mem.userNote || mem.title;
        }
      } else if (locationFold.includes(term)) {
        score += weight * 1.5;
        if (tier > 1) {
          tier = 1;
          matchSource = "location";
          excerptSource = locationText;
        }
      } else if (tagFieldFold.includes(term)) {
        score += weight * 1.4;
        if (tier > 1) {
          tier = 1;
          matchSource = "tags_fields";
          excerptSource = tagFieldText;
        }
      } else if (ocrFold.includes(term)) {
        score += weight;
        if (tier > 2) {
          tier = 2;
          matchSource = "ocr";
          excerptSource = ocrText;
        }
      }
    }

    // Clean-room Pinyin fallback
    if (score === 0) {
      const pyTitle = matchPinyin(mem.title, parsed.freeText);
      const pyLoc = pyTitle ? null : matchPinyin(locationText, parsed.freeText);
      const pyNote = pyTitle || pyLoc ? null : matchPinyin(mem.userNote, parsed.freeText);
      const pyHit = pyTitle ?? pyLoc ?? pyNote;
      if (pyHit) {
        score = 10 - pyHit.rank * 2;
        tier = pyTitle ? 0 : 1;
        matchSource = "pinyin";
        excerptSource = pyTitle ? mem.title : pyLoc ? locationText : mem.userNote;
      }
    }

    if (score <= 0) continue;

    const ex = extractExcerpt(excerptSource, parsed.freeText);
    candidates.push({
      hit: {
        memory: mem,
        spaceName,
        score,
        matchSource,
        excerpt: ex.excerpt,
        highlights: ex.highlights,
      },
      tier,
      archivedPenalty,
      frecency,
      updatedMs,
    });
  }

  // Stratified stable sort: active ahead of archived, title/note ahead of OCR,
  // higher relevance score, then Frecency, then recency.
  candidates.sort((a, b) => {
    if (a.archivedPenalty !== b.archivedPenalty) return a.archivedPenalty - b.archivedPenalty;
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.hit.score !== b.hit.score) return b.hit.score - a.hit.score;
    if (a.frecency !== b.frecency) return b.frecency - a.frecency;
    return b.updatedMs - a.updatedMs;
  });

  return {
    parsedFilters: parsed.activeFilters,
    conflict: false,
    total: candidates.length,
    hits: candidates.slice(0, limit).map((c) => c.hit),
  };
}

export interface ExecuteUserMemorySearchOptions {
  query: string;
  spaceId?: string;
  includeArchived?: boolean;
  limit?: number;
}

export interface ExecuteUserMemorySearchResult extends SearchAccessibleMemoriesResult {
  query: string;
}

/**
 * Shared read-only memory search pipeline used by both REST (`GET /v1/memories/search`)
 * and remote MCP (`search_memories`) endpoints.
 */
export async function executeAccessibleMemorySearch(
  store: MemoraStore,
  userId: string,
  options: ExecuteUserMemorySearchOptions
): Promise<ExecuteUserMemorySearchResult> {
  const query = options.query.trim();
  const parsed = parseMemoryQuery(query);
  const includeArchived = Boolean(options.includeArchived) || parsed.includeArchived;
  const rawLimit = options.limit ?? SEARCH_DEFAULT_LIMIT;
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(SEARCH_MAX_LIMIT, Math.floor(rawLimit)))
    : SEARCH_DEFAULT_LIMIT;

  const accessible = await store.listAccessibleMemories(userId, {
    spaceId: options.spaceId,
    includeArchived,
    limit: SEARCH_CANDIDATE_FETCH_LIMIT,
  });
  const res = searchAccessibleMemories({
    memories: accessible.memories,
    spacesById: accessible.spacesById,
    ocrByMemoryId: accessible.ocrByMemoryId,
    query,
    spaceId: options.spaceId,
    includeArchived,
    limit,
  });

  return {
    query,
    parsedFilters: res.parsedFilters,
    conflict: res.conflict,
    total: res.total,
    hits: res.hits,
  };
}
