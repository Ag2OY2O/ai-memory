/**
 * 重要度调整系数
 * 三套信号，各用不同系数：
 * 客观（任务成败）：1.066 / 0.932 —— 乘学习率
 */

/** 重要度上下限（开区间，避免永久消失或永不衰减） */
export const IMPORTANCE_MIN = 0.05;
export const IMPORTANCE_MAX = 0.95;

/** 基准重要度（新写入的记忆） */
export const IMPORTANCE_BASE = 0.5;

export interface Coefficients {
  /** 客观：任务成功 */
  success: number;
  /** 客观：任务失败 */
  fail: number;
  /** 主观：用户强调 */
  emphasize: number;
  /** 主观：用户否认 */
  negate: number;
  /** 冲突胜出 */
  conflictWin: number;
  /** 冲突失败 */
  conflictLose: number;
}

export const DEFAULT_COEFFICIENTS: Coefficients = {
  success: 1.066,
  fail: 0.932,
  emphasize: 1.086,
  negate: 0.934,
  conflictWin: 1.10,
  conflictLose: 0.90,
};

/**
 * 学习率半衰点：召回多少次后学习率降到 1/2。
 * 5→6（设计 ，与基线平滑 k=6 同值——⚠ 数值统一但语义不同：
 * 这里 = 单事件权重衰减速度，k = 先验伪观测数。注册表收编时保留两个名字，标注「刻意同值」。
 * 此前「k=5 与学习率半衰点同源」的说法作废——实际同源的是 6。）
 */
export const LEARNING_HALF_POINT = 6;

/**
 * 学习率 = 1 / (1 + n/halfPoint)
 * n=0 → 1.00（全新，调整完全生效）
 * n=6 → 0.50
 * n=18 → 0.25
 * n=100→ 0.057
 * 作用：样本越多，单次结果对重要度的影响越小。
 */
export function learningRate(recallCount: number, halfPoint = LEARNING_HALF_POINT): number {
  const n = Math.max(0, recallCount);
  const h = halfPoint > 0 ? halfPoint : LEARNING_HALF_POINT;
  return 1 / (1 + n / h);
}

/**
 * 把基准系数按学习率缩放成实际系数。
 * 例：成功系数 1.066，学习率 0.5
 * 实际 = 1 + (1.066-1) × 0.5 = 1.033
 */
export function scaleByLearning(baseCoeff: number, lr: number): number {
  return 1 + (baseCoeff - 1) * lr;
}

/**
 * 连续 N 次的系数：基准的 (N+1)/2 次方
 * N=1 → 基准^1（等于单次，不会重复放大）
 * N=3 → 基准^2
 * N=5 → 基准^3
 */
export function consecutiveCoeff(baseCoeff: number, n: number): number {
  if (n <= 0) return 1;
  const exp = (n + 1) / 2;
  return Math.pow(baseCoeff, exp);
}

/** 把重要度 clamp 到合法区间 */
export function clampImportance(v: number): number {
  if (!Number.isFinite(v)) return IMPORTANCE_BASE;
  return Math.max(IMPORTANCE_MIN, Math.min(IMPORTANCE_MAX, v));
}
