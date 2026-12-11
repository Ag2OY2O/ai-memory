/**
 * 重要度调整器
 * 所有信号都收敛到这一个出口：改重要度。
 * 区别只在「用哪套系数、要不要乘学习率」。
 */
import {
  clampImportance, DEFAULT_COEFFICIENTS, learningRate, scaleByLearning,
  consecutiveCoeff, type Coefficients,
} from './coefficients.js';

/** 调整来源 */
export type ImportanceSignal =
  | { kind: 'objective'; success: boolean; recallCount: number }
  | { kind: 'subjective'; emphasized: boolean }
  | { kind: 'conflict'; won: boolean }
  | { kind: 'consecutive'; successes: number };

export interface AdjustResult {
  before: number;
  after: number;
  coeff: number;
  reason: string;
  /** 是否被 clamp 截断 */
  clamped: boolean;
}

/**
 * 应用一次重要度调整。
 * 规则：
 * - objective（任务成败）：乘学习率，样本越多影响越小
 * - subjective（用户强调/否认）：不乘学习率，直接生效
 * - conflict（冲突胜负）：不乘学习率，直接生效
 * - consecutive（连续 N 次）：用 (N+1)/2 次方，不再乘学习率
 */
export function adjustImportance(
  current: number,
  signal: ImportanceSignal,
  coeffs: Coefficients = DEFAULT_COEFFICIENTS,
): AdjustResult {
  const before = clampImportance(current);
  let coeff = 1;
  let reason = '';

  switch (signal.kind) {
    case 'objective': {
      const lr = learningRate(signal.recallCount);
      const base = signal.success ? coeffs.success : coeffs.fail;
      coeff = scaleByLearning(base, lr);
      reason = `任务${signal.success ? '成功' : '失败'}（学习率 ${lr.toFixed(3)}）`;
      break;
    }
    case 'subjective': {
      coeff = signal.emphasized ? coeffs.emphasize : coeffs.negate;
      reason = `用户${signal.emphasized ? '强调' : '否认'}`;
      break;
    }
    case 'conflict': {
      coeff = signal.won ? coeffs.conflictWin : coeffs.conflictLose;
      reason = `冲突${signal.won ? '胜出' : '失败'}`;
      break;
    }
    case 'consecutive': {
      const base = signal.successes > 0 ? coeffs.success : coeffs.fail;
      coeff = consecutiveCoeff(base, Math.abs(signal.successes));
      reason = `连续 ${Math.abs(signal.successes)} 次${signal.successes > 0 ? '成功' : '失败'}`;
      break;
    }
  }

  const raw = before * coeff;
  const after = clampImportance(raw);
  return {
    before, after, coeff,
    reason,
    clamped: Math.abs(raw - after) > 1e-9,
  };
}

/**
 * 从累计统计推算重要度（替代逐次调整的另一种路径）。
 * 效用 = 该条成功率 − 同类基线成功率
 * 新重要度 = 旧重要度 × (1 + utilityCoeffRange × 效用)
 */
export function adjustByUtility(
  current: number,
  successCount: number,
  recallCount: number,
  baselineSuccessRate: number,
  utilityCoeffRange = 0.35,
): AdjustResult {
  const before = clampImportance(current);
  if (recallCount <= 0) {
    return { before, after: before, coeff: 1, reason: '无召回记录', clamped: false };
  }
  const rate = successCount / recallCount;
  const utility = Math.max(-1, Math.min(1, rate - baselineSuccessRate));
  const coeff = 1 + utilityCoeffRange * utility;
  const raw = before * coeff;
  const after = clampImportance(raw);
  return {
    before, after, coeff,
    reason: `效用 ${utility.toFixed(3)}（成功率 ${(rate * 100).toFixed(0)}% vs 基线 ${(baselineSuccessRate * 100).toFixed(0)}%）`,
    clamped: Math.abs(raw - after) > 1e-9,
  };
}

/**
 * 初始化重要度（写入时用）。
 * raw = base + typeWeight×类型系数 + sourceWeight×来源系数 + qualityWeight×质量偏移
 * 重要度 = MIN + (MAX-MIN) × sigmoid(raw × SLOPE)
 * 用 sigmoid 避免触顶触底。
 * 参数定稿：base 0.5→0.306、斜率 3→2.68、typeWeight 0.25→0.186。
 * 368 家族：0.306/2.68 为设计幸运数字排列组合（非推导值）；tw 缩到 0.186 是防
 * 「base 压下去又被 tw 抬回饱和段」——类型话语权 1.24×来源（主导但不碾压）。
 * 效果（实算）：identity 亲述 q88 出生 0.845→~0.83、state 外部 q68 0.421→~0.47，
 * 工作点落 sigmoid 灵敏中段，跨度 0.372。
 */
export const IMPORTANCE_BASE_PARAMS = { base: 0.306, typeWeight: 0.186, sourceWeight: 0.15, qualityWeight: 0.10, slope: 2.68 };
export function initialImportance(input: {
  typeCoeff: number;      // -1 ~ +1（八类 typeCoeff 字段，categories.ts）
  sourceCoeff: number;    // -1 ~ +1（用户亲述 +1，推断 0，外部转载 -1）
  qualityScore: number;   // 0~100
  base?: number;
  typeWeight?: number;
  sourceWeight?: number;
  qualityWeight?: number;
  slope?: number;
}): number {
  const base = input.base ?? IMPORTANCE_BASE_PARAMS.base;
  const tw = input.typeWeight ?? IMPORTANCE_BASE_PARAMS.typeWeight;
  const sw = input.sourceWeight ?? IMPORTANCE_BASE_PARAMS.sourceWeight;
  const qw = input.qualityWeight ?? IMPORTANCE_BASE_PARAMS.qualityWeight;
  const slope = input.slope ?? IMPORTANCE_BASE_PARAMS.slope;

  // 质量分映射到 -1~+1（77=双阈值中位为零点，23=满量程距离：上界恰 100 分、下界 54 分以下截断）
  const qNorm = Math.max(-1, Math.min(1, (input.qualityScore - 77) / 23));

  const raw = base + tw * input.typeCoeff + sw * input.sourceCoeff + qw * qNorm;
  const sig = 1 / (1 + Math.exp(-raw * slope));
  return clampImportance(0.05 + 0.90 * sig);
}
