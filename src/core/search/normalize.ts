/**
 * 查询内归一化（4b-3，D）
 * 关键约束（E）：**归一化必须在查询内做**——
 * 跨查询的绝对分数不可比，禁止用绝对阈值判定。
 * span=0 保护（F 核验项②）：全同分时 min=max，span=0，
 * min-max 会得到 NaN —— 必须显式处理。
 */
import type { SearchHit } from '../types/index.js';

/** 归一化策略 */
export type NormStrategy = 'auto' | 'minmax' | 'rank';

/**
 * 归一化可配项（全部可覆盖，默认值见下）
 * - strategy：auto（按拥挤度自动分派）/ minmax / rank（手动锁定）
 * - crowdedGap：归一化后相邻名次间距小于它算「挤在一起」
 * 默认 0.02——含义是「100 个名次里挤了约 2 个的量级」，
 * 低于此值的间距在浮点尺度上已难区分（min-max 失效的真正症状）
 * - crowdedRatio：拥挤段占比超过它就判归一化失效
 * 默认 0.5——「过半相邻名次挤在一起」
 */
export interface NormOptions {
  /** 策略（默认 auto） */
  strategy?: NormStrategy;
  /** 拥挤间距阈值（默认 0.02） */
  crowdedGap?: number;
  /** 拥挤段占比阈值（默认 0.5） */
  crowdedRatio?: number;
}

/** 拥挤间距阈值默认值 */
export const DEFAULT_CROWDED_GAP = 0.02;

/** 拥挤段占比阈值默认值 */
export const DEFAULT_CROWDED_RATIO = 0.5;

/** 归一化结果 */
export interface NormalizedScores {
  /** 归一化后的分数（与输入顺序一一对应） */
  values: number[];
  /** 实际使用的策略 */
  strategy: Exclude<NormStrategy, 'auto'>;
  /** 判定理由（审计用） */
  reason: string;
}

/** min-max 归一化（span=0 时全给 1——同分即等价，取满值不留零） */
export function minMaxNormalize(scores: number[]): number[] {
  if (!scores.length) return [];
  const min = Math.min(...scores);
  const max = Math.max(...scores);
  const span = max - min;
  if (span <= 0) return scores.map(() => 1);
  return scores.map((s) => (s - min) / span);
}

/**
 * rank-based 归一化。
 * @param scores 原始分（必须已按分数降序，名次由此确定）
 * @param count 候选数（默认取 scores.length）
 */
export function rankNormalize(scores: number[], count?: number): number[] {
  const n = count ?? scores.length;
  if (!n) return [];
  return scores.map((_, i) => 1 - i / n);
}

/**
 * auto 分派：按候选数与离群程度选策略。
 * @param scores 原始分（必须已按分数降序）
 * @param strategy 配置策略（auto 时自动分派）
 */
export function normalizeScores(
  scores: number[],
  strategy: NormStrategy = 'auto',
  opts: { crowdedGap?: number; crowdedRatio?: number } = {},
): NormalizedScores {
  if (!scores.length) {
    return { values: [], strategy: 'minmax', reason: '空候选' };
  }

  const gapThreshold = opts.crowdedGap ?? DEFAULT_CROWDED_GAP;
  const ratioThreshold = opts.crowdedRatio ?? DEFAULT_CROWDED_RATIO;

  if (strategy === 'minmax') {
    return { values: minMaxNormalize(scores), strategy: 'minmax', reason: '配置锁定 min-max' };
  }
  if (strategy === 'rank') {
    return { values: rankNormalize(scores), strategy: 'rank', reason: '配置锁定 rank' };
  }

  // auto
  const n = scores.length;
  if (n < 4) {
    return {
      values: rankNormalize(scores, n),
      strategy: 'rank',
      reason: '候选 ' + n + ' < 4，结构失真优先用 rank',
    };
  }

  const max = scores[0];
  const min = scores[n - 1];
  const span = max - min;
  // span=0 -> 全同分，没有真实差距 -> rank（保结构，同时避免除零）
  if (span <= 0) {
    return {
      values: rankNormalize(scores, n),
      strategy: 'rank',
      reason: '全同分（span=0），用 rank 避免除零',
    };
  }

  // 判据 A：拥挤段占比——min-max 归一化后，相邻名次间距过小的段占比
  // （不用「首名/span」：那个比值在分数非负时恒 >= 1，永远判离群，min-max 成死代码）
  const mm = minMaxNormalize(scores);
  const gaps: number[] = [];
  for (let i = 1; i < mm.length; i++) gaps.push(mm[i - 1] - mm[i]);
  const crowded = gaps.filter((g) => g < gapThreshold).length;
  const crowdedRatio = gaps.length ? crowded / gaps.length : 0;
  if (crowdedRatio > ratioThreshold) {
    return {
      values: rankNormalize(scores, n),
      strategy: 'rank',
      reason: '拥挤段占比 ' + crowdedRatio.toFixed(3) + ' > ' + ratioThreshold
        + '（min-max 已压扁区分度），用 rank 抹平',
    };
  }

  return {
    values: mm,
    strategy: 'minmax',
    reason: '区分度可用（拥挤段占比 ' + crowdedRatio.toFixed(3) + '），保信息用 min-max',
  };
}

/**
 * 对一批命中做查询内归一化，返回新分数（保持原顺序）。
 * @param hits 命中（必须已按分数降序）
 * @param strategy 策略（默认 auto）
 */
export function normalizeHits(
  hits: SearchHit[],
  strategy: NormStrategy = 'auto',
  opts: { crowdedGap?: number; crowdedRatio?: number } = {},
): { hits: SearchHit[]; strategy: Exclude<NormStrategy, 'auto'>; reason: string } {
  const scores = hits.map((h) => h.score);
  const { values, strategy: used, reason } = normalizeScores(scores, strategy, opts);
  return {
    hits: hits.map((h, i) => ({ ...h, score: values[i] })),
    strategy: used,
    reason,
  };
}
