/**
 * A5 · 归档翻身阶梯（ 第 8/9/10 条，）
 * 归档期累计硬想票数 → 翻池权重：
 * 0 票 ×0.36（吸收原 searchWeight）/ 1 票 ×0.68 / 2 票 ×0.86 / 3 票 → 转正回正池
 */

/** 默认阶梯（参数可配） */
export const LADDER_DEFAULTS = {
  /** 0 票权重（吸收原 searchWeight） */
  weights: [0.36, 0.68, 0.86] as number[],
  /** 转正所需票数（3 票；1 太偶然、4+ 拖沓） */
  promoteAt: 3,
} as const;

export interface LadderParams {
  weights: number[];
  promoteAt: number;
}

export function withDefaults(partial?: Partial<LadderParams>): LadderParams {
  const d = LADDER_DEFAULTS;
  return { weights: [...d.weights], promoteAt: d.promoteAt, ...(partial ?? {}) };
}

export interface LadderState {
  /** 归档期累计硬想票数（每轮去重） */
  archiveHardThinkCount: number;
}

export interface LadderVerdict {
  /** 翻池权重（已转正时为 1.0） */
  weight: number;
  /** 是否达到转正票 */
  promote: boolean;
  /** 当前阶梯级 0/1/2/3 */
  level: number;
}

/**
 * 由票数判定阶梯权重与转正。
 * 票 = 0/1/2 → 权重 weights[票]；票 ≥ promoteAt → 转正（weight 1）。
 * 棘轮：调用方传入的票数应已在写盘时只增不减，这里不减票。
 */
export function ladderVerdict(t: LadderState, p: LadderParams = withDefaults()): LadderVerdict {
  const n = Math.max(0, Math.floor(t.archiveHardThinkCount));
  if (n >= p.promoteAt) return { weight: 1, promote: true, level: p.promoteAt };
  const level = Math.min(n, p.weights.length - 1);
  return { weight: p.weights[level] ?? p.weights[p.weights.length - 1], promote: false, level };
}

/** 棘轮增量：本轮是否计票（每轮去重由调用方保证；这里只保证不减） */
export function bumpCount(current: number, shouldCount: boolean): number {
  return shouldCount ? Math.max(0, current) + 1 : Math.max(0, current);
}

/** 涨步序列（0.32→0.18→0.14，递减收敛），诊断用 */
export function ladderSteps(p: LadderParams = withDefaults()): number[] {
  // 权重间涨步 + 转正那步（1.0 − 最后权重），完整 0.32→0.18→0.14
  const w = [...p.weights, 1];
  const out: number[] = [];
  for (let i = 1; i < w.length; i++) out.push(Number((w[i] - w[i - 1]).toFixed(4)));
  return out;
}
