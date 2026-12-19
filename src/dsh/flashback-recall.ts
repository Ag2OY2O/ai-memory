/**
 * DSH 会话适配层 · 闪回取卡的纯逻辑（不含宿主接口、不碰 DSH 内核）
 * 规格见 docs/TODO.md F1（准据 ARCHIVE-2026-11.md:50-82 含 11-18 裁决）。
 * 两块：不注入判定（≤14B 快速预筛 + 功能句表 + 词表检测）、双层节流。
 */
import { tokenize } from '../core/index/fts-lite.js';

/** 档位表：1.0 无窗口；其余按固定窗口 + 上下限 + 前瞻强制 */
export interface FlashbackTier {
  rate: 1 | 0.86 | 0.68;
  window: number;
  max: number;
  min: number;
}

export const FLASHBACK_TIERS: FlashbackTier[] = [
  { rate: 1, window: 0, max: 0, min: 0 },
  { rate: 0.86, window: 14, max: 12, min: 6 },
  { rate: 0.68, window: 8, max: 6, min: 3 },
];

export interface FlashbackConfig {
  /** 标称闪回率档位；对外说明用有效值（0.86→0.823、0.68→0.649） */
  tier: 1 | 0.86 | 0.68;
  /** 索引卡上限，默认 6 */
  cardLimit: number;
  /** 检索词数上限，默认 6（查询侧另有 top-14 idf 兜底） */
  queryLimit: number;
}

export const DEFAULT_FLASHBACK_CONFIG: FlashbackConfig = {
  tier: 0.68, cardLimit: 6, queryLimit: 6,
};

/** 找不到档位时回落到 DEFAULT 指定的档位（按 rate 查，不依赖表格顺序），不抛错打断会话 */
export function tierOf(cfg: FlashbackConfig): FlashbackTier {
  return FLASHBACK_TIERS.find(t => t.rate === cfg.tier)
    ?? FLASHBACK_TIERS.find(t => t.rate === DEFAULT_FLASHBACK_CONFIG.tier)
    ?? FLASHBACK_TIERS[FLASHBACK_TIERS.length - 1];
}

/** 默认功能句表三类：纯确认 / 纯情绪 / 纯放权（可配置覆盖） */
export const DEFAULT_FUNCTIONAL_PHRASES: string[] = [
  '好', '行', 'ok', '好啊', '可以', '可以啊', '我觉得可以', '就这样', '收到',
  '干得不错', '厉害啊', '你怎么这么笨', '怎么老做错', 'wocao', '牛逼',
  '按你的思路来', '你看着办', '随你', '你决定',
];

function normalizePhrase(s: string): string {
  // 用 Unicode 属性覆盖全部标点与符号，避免漏掉书名号/破折号/全角符号等。
  // 注意：纯标点/符号/emoji 消息归一后为空串，isFunctionalMessage 视为功能句（不闪回）
  return s.replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
}

/** 功能句表命中：整句归一后等于表中某条 */
export function isFunctionalMessage(text: string, phrases: string[] = DEFAULT_FUNCTIONAL_PHRASES): boolean {
  const clean = normalizePhrase(text);
  if (!clean) return true;
  return phrases.some(p => normalizePhrase(p) === clean);
}

export interface FlashbackGateInput {
  message: string;
  /** 库词汇表（FtsLite.vocabulary()），空表 = 库里没记忆 */
  vocab: Set<string>;
  customPhrases?: string[];
  queryLimit?: number;
}

export interface FlashbackGateResult {
  inject: boolean;
  reason: string;
  /** 按标点切分的检索段；注入时直接 join 成一个 query 交给 BM25 */
  queries: string[];
  /** ≤14B 快速通道预筛命中（只做便宜长度筛，不否决） */
  fastTrack: boolean;
}

/**
 * 快速拦截（不需要库词汇表）：空消息 / 功能句表。
 * 放在建索引之前调用——被拦下的轮零索引成本。返回 null 表示放行到完整判定。
 */
export function gateFlashbackQuick(
  message: string,
  customPhrases: string[] = DEFAULT_FUNCTIONAL_PHRASES,
): string | null {
  const raw = (message ?? '').trim();
  if (!raw) return '空消息';
  if (isFunctionalMessage(raw, customPhrases)) return '功能句表命中';
  return null;
}

/**
 * 不注入判定 + 消息切分。
 * 顺序：空消息 → ≤14B 快速预筛（记录但不否决）→ 功能句表 → 切分 → 词表检测。
 * 词表检测用 tokenize 后的 term 与库词汇表求交，全不命中才判「几乎零信息密度」。
 */
export function gateFlashback(input: FlashbackGateInput): FlashbackGateResult {
  const raw = (input.message ?? '').trim();
  const base = { queries: [] as string[], fastTrack: false };
  if (!raw) return { ...base, inject: false, reason: '空消息' };

  // ≤14 字节：快速通道预筛（先过长度、仍走后面的定性检测器，不否决）
  const bytes = Buffer.byteLength(raw, 'utf8');
  const fastTrack = bytes <= 14;

  if (isFunctionalMessage(raw, input.customPhrases ?? DEFAULT_FUNCTIONAL_PHRASES)) {
    return { ...base, fastTrack, inject: false, reason: '功能句表命中' };
  }

  const queries = raw.split(/[，。；？！\n\r]+/u).map(s => s.trim()).filter(Boolean);
  const limit = input.queryLimit ?? DEFAULT_FLASHBACK_CONFIG.queryLimit;
  const used = queries.slice(0, limit);
  const tokens = tokenize(raw);
  const hit = input.vocab.size > 0 && tokens.some(t => input.vocab.has(t));
  if (!hit) return { ...base, queries: used, fastTrack, inject: false, reason: '无库词命中' };

  return { ...base, queries: used, fastTrack, inject: true, reason: fastTrack ? '快速通道放行' : '常规放行' };
}

/** 双层节流：概率档 + 固定窗口上下限（拦截轮不计窗口） */
export class FlashbackThrottle {
  private windowRound = 0;
  private windowFlash = 0;

  constructor(
    private cfg: FlashbackConfig = DEFAULT_FLASHBACK_CONFIG,
    private rng: () => number = Math.random,
  ) {}

  /** 该轮是否闪回。isInjectable=false（被不注入判定拦下）时不计窗口 */
  decide(isInjectable: boolean): boolean {
    if (!isInjectable) return false;
    const tier = tierOf(this.cfg);
    // 1.0 档必闪、不设窗口：计数器不推进是有意的（progress 保持 0），
    // 不表示窗口失效——该档本就没有窗口约束
    if (tier.rate === 1) return true;

    this.windowRound++;
    const remainingIncludingThis = tier.window - this.windowRound + 1;
    let flash: boolean;
    if (this.windowFlash >= tier.max) flash = false;
    else if (this.windowFlash + remainingIncludingThis <= tier.min) flash = true;
    else flash = this.rng() < tier.rate;
    if (flash) this.windowFlash++;
    if (this.windowRound >= tier.window) { this.windowRound = 0; this.windowFlash = 0; }
    return flash;
  }

  /** 诊断用：当前窗口进度 */
  get progress(): { round: number; flash: number } {
    return { round: this.windowRound, flash: this.windowFlash };
  }

  reset(): void { this.windowRound = 0; this.windowFlash = 0; }
}