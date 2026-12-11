/**
 * A5 · 探索双通道（ 第 3 条，）
 * E_b 头彩：出生即峰值、只降不升，20 天半衰、100 天归零
 * E_b = peak / (1 + decay × 距出生天)
 */

/** 默认参数（ 定值推导档案） */
export const EXPLORATION_DEFAULTS = {
  /** E_b 峰值 0.12 ≈ 相似度满额 0.33 的 1/3 */
  birthPeak: 0.12,
  /** E_b 0.05/天 → 半衰 20 天、100 天归零 */
  birthDecay: 0.05,
  /** E_s 顶 0.18 → 双通道和上限（实测 max 0.1789） */
  sleepTop: 0.18,
  /** E_s 0.02/天 → 50 天半程 */
  sleepSlope: 0.02,
} as const;

export interface ExplorationParams {
  birthPeak: number;
  birthDecay: number;
  sleepTop: number;
  sleepSlope: number;
}

/** 合并默认值与覆盖（只覆盖传入键） */
export function withDefaults(partial?: Partial<ExplorationParams>): ExplorationParams {
  return { ...EXPLORATION_DEFAULTS, ...(partial ?? {}) };
}

/** E_b 头彩：只降不升，t=0 取峰值 */
export function birthBonus(daysSinceBirth: number, p: ExplorationParams = withDefaults()): number {
  const t = Math.max(0, daysSinceBirth);
  return p.birthPeak / (1 + p.birthDecay * t);
}

/** E_s 翻身：基线归零（t=0→0），只升不降，渐近 top */
export function sleepBonus(daysSinceLastCard: number, p: ExplorationParams = withDefaults()): number {
  const t = Math.max(0, daysSinceLastCard);
  return p.sleepTop * (1 - 1 / (1 + p.sleepSlope * t));
}

/**
 * 双通道合计（互斥人群，取较大者用于打分）。
 * 构造上界 = max(birthPeak, sleepTop) = 0.18；实测全域 max≈0.1789。
 */
export function explorationScore(
  daysSinceBirth: number,
  daysSinceLastCard: number,
  p: ExplorationParams = withDefaults(),
): { total: number; birth: number; sleep: number } {
  const birth = birthBonus(daysSinceBirth, p);
  const sleep = sleepBonus(daysSinceLastCard, p);
  return { total: Math.max(birth, sleep), birth, sleep };
}

/** 全域上界（用于断言「不超过 0.18」，不是 cap——构造有界无需截断） */
export function explorationCeiling(p: ExplorationParams = withDefaults()): number {
  return Math.max(p.birthPeak, p.sleepTop);
}
