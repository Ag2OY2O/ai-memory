import type { Layer } from '../types/categories.js';
/**
 * 幂律衰减。
 *   strength = importance / (1 + λ·t)^α
 * t 为距上次被想起的天数。恒大于 0，永不归零；被想起一次就重置 t。
 */

/** 衰减参数 —— 全部可配置，待与设计确认后定稿 */
export interface DecayParams {
  /** λ 衰减速率：越大掉得越快。默认 0.01 */
  lambda: number;
  /** α 衰减指数：越大前期越陡、尾部越平。默认 1.0 */
  alpha: number;
  /** 沉底阈值：strength 低于此值时移出常规注入（但不删除） */
  floorThreshold: number;
  /** 重要度上限（与 importance/coefficients.ts 的 IMPORTANCE_MAX 保持一致） */
  maxImportance: number;
  /** @deprecated 重要度调整已移到 importance/coefficients.ts，此字段不再生效 */
  recallBoost?: number;
}

/**
 * 默认参数
 * λ=0.01, α=1.0 的实际曲线：
 * 0天 100% → 30天 76.9% → 90天 52.6% → 180天 35.7% → 365天 21.5% → 730天 12%
 * 选择理由：一年后还剩约两成，不会把旧事忘光；一个月内的事基本不受影响。
 * 全部可在配置文件里覆盖，不必改代码。
 */
export const DEFAULT_DECAY_PARAMS: DecayParams = {
  lambda: 0.01,
  alpha: 1.0,
  floorThreshold: 0.03,
  maxImportance: 0.95,
  recallBoost: 0,
};

/**
 * 计算当前强度
 * @param importance 初始重要度 0-1
 * @param daysSinceLastRecall 距上次被想起的天数（可为小数）
 * @param params 衰减参数
 */
export function powerLawStrength(
  importance: number,
  daysSinceLastRecall: number,
  params: DecayParams = DEFAULT_DECAY_PARAMS,
): number {
  const t = Math.max(0, daysSinceLastRecall);
  const imp = Math.max(0, Math.min(params.maxImportance, importance));
  // strength = importance / (1 + λ·t)^α
  const denom = Math.pow(1 + params.lambda * t, params.alpha);
  return imp / denom;
}

/** 是否应该沉底（低于阈值） */
export function shouldArchive(strength: number, params: DecayParams = DEFAULT_DECAY_PARAMS): boolean {
  return strength < params.floorThreshold;
}

/**
 * 被动折减双档
 * 天数定义：days = now − lastRecalledAt（表观年龄——该字段存的是把真实年龄
 * 折减后反推的表观时间戳；每次事件「拨表即折减」，updated 不再兼职时钟）。
 * reward 索引卡被硬想（模型投票「值得读全文」）：天数 × 6/7 ← 奖励回血，稳态 6 周期
 * punish 索引卡发出未被硬想（当轮终局）：天数 × 8/7 ← 催老，全系统首个 >1 系数
 * 为什么翻转惩罚：能进检索池的分本身就高，只奖不罚 = 正反馈复利 = 几家独大；
 * 8/7 切断「被召回→回血→更容易被召回」的富人通路，让召回未用本身成为负证据。
 * 显式肯/否（emphasize/negate）走重要度系数通道（±1.086/0.934），不在本轴。
 * 旧三挡（5/6·6/7·7/8）作废归档。
 */
export type RecallKind = 'reward' | 'punish';

/** 双档折减系数（可配置） */
export const RECALL_DECAY_FACTORS: Record<RecallKind, number> = {
  reward: 6 / 7,
  punish: 8 / 7,
};

/**
 * 折减一次表观年龄（不清零；惩罚档使年龄增长）
 * @param daysSinceLastRecall 当前表观天数（now − lastRecalledAt）
 * @param kind 事件档位
 * @param factors 折减系数（可覆盖）
 */
export function onRecall(
  daysSinceLastRecall: number,
  kind: RecallKind = 'reward',
  factors: Record<RecallKind, number> = RECALL_DECAY_FACTORS,
): { days: number; factor: number } {
  const t = Math.max(0, daysSinceLastRecall);
  const factor = factors[kind] ?? RECALL_DECAY_FACTORS[kind];
  return { days: t * factor, factor };
}

/**
 * 带层级的强度计算（全局 / 项目各一套系数）
 * 公式：
 * 全局：0.88 × 重要度 / (1 + 0.76λ×天数)^(0.92α)
 * 项目：0.86 × 重要度 / (1 + 0.92λ×天数)^(0.94α)
 * 注：powerLawStrength 保留纯公式语义（不带层级系数），
 * 这个函数是它的层级增强版，两者并存便于对比与测试。
 */
export interface LayerCoeff {
  /** 初始强度上限 */
  init: number;
  /** λ 的缩放系数 */
  lambda: number;
  /** α 的缩放系数 */
  alpha: number;
}

export const LAYER_COEFFS: Record<Layer, LayerCoeff> = {
  global: { init: 0.88, lambda: 0.76, alpha: 0.92 },
  project: { init: 0.86, lambda: 0.92, alpha: 0.94 },
  // user 层三件套（ 稿，三值均介于 global/project 之间）
  user: { init: 0.87, lambda: 0.80, alpha: 0.93 },
};

export function layeredStrength(
  importance: number,
  daysSinceLastRecall: number,
  lambda: number,
  alpha: number,
  layer: Layer = 'project',
  coeffs: Record<Layer, LayerCoeff> = LAYER_COEFFS,
): number {
  const c = coeffs[layer];
  const t = Math.max(0, daysSinceLastRecall);
  const imp = Math.max(0, Math.min(1, importance));
  return (c.init * imp) / Math.pow(1 + c.lambda * lambda * t, c.alpha * alpha);
}

/**
 * 批量计算并给出建议动作
 * 用于后台整理时判断哪些该沉底、哪些该保留。
 */
export interface DecayCandidate {
  id: string;
  importance: number;
  daysSinceLastRecall: number;
}

export interface DecayResult {
  id: string;
  strength: number;
  action: 'keep' | 'archive';
}

export function evaluateAll(
  items: DecayCandidate[],
  params: DecayParams = DEFAULT_DECAY_PARAMS,
): DecayResult[] {
  return items.map(it => {
    const s = powerLawStrength(it.importance, it.daysSinceLastRecall, params);
    return { id: it.id, strength: s, action: shouldArchive(s, params) ? 'archive' : 'keep' };
  });
}

/**
 * 参数影响预览（供讨论用）
 * 给定参数，列出 0/30/90/365/730 天的剩余强度。
 */
export function previewCurve(
  importance: number,
  params: DecayParams = DEFAULT_DECAY_PARAMS,
): Array<{ days: number; strength: number; pct: string }> {
  const points = [0, 7, 30, 90, 180, 365, 730];
  return points.map(d => {
    const s = powerLawStrength(importance, d, params);
    return { days: d, strength: s, pct: (s * 100).toFixed(1) + '%' };
  });
}
