/**
 * A5 · 重要度 ln 净账（ 第 6 条，）
 * 净账 E = 硬想次数 − 0.4 × 未硬想次数
 * 增量 Δ = 0.25 × sign(E) × ln(1 + |E|)，直接加出生 raw，**不套 sigmoid**
 */

/** 默认参数 */
export const IMPORTANCE_LOG_DEFAULTS = {
  /** 未硬想权重 −0.4（硬想 1 票 = 未硬想 2.5 票） */
  unseenWeight: 0.4,
  /** ln 步长 0.25 */
  step: 0.25,
  /** 出生 raw 工作点（用于 preview，非硬编码进公式） */
  birthRaw: 0.306,
} as const;

export interface ImportanceLogParams {
  unseenWeight: number;
  step: number;
  birthRaw: number;
}

export function withDefaults(partial?: Partial<ImportanceLogParams>): ImportanceLogParams {
  return { ...IMPORTANCE_LOG_DEFAULTS, ...(partial ?? {}) };
}

/** 一次事件账：硬想与未硬想计数 */
export interface EvidenceTally {
  /** 卡发出后被硬想（读全文）的次数 */
  hardThink: number;
  /** 卡发出但未被硬想（当轮终局）的次数 */
  unseen: number;
}

/** 净账 E = 硬想 − 0.4×未硬想 */
export function netEvidence(t: EvidenceTally, p: ImportanceLogParams = withDefaults()): number {
  return t.hardThink - p.unseenWeight * t.unseen;
}

/**
 * 重要度增量 Δ = step × sign(E) × ln(1+|E|)。
 * E=0 → 0（中性，无事件不拨动）。
 */
export function importanceDelta(t: EvidenceTally, p: ImportanceLogParams = withDefaults()): number {
  const e = netEvidence(t, p);
  if (e === 0) return 0;
  return p.step * Math.sign(e) * Math.log(1 + Math.abs(e));
}

/** 把增量加到出生 raw 上（线性累加，不套 sigmoid、不 clamp——clamp 留给使用方） */
export function applyDelta(raw: number, t: EvidenceTally, p: ImportanceLogParams = withDefaults()): number {
  return raw + importanceDelta(t, p);
}

/**
 * 撞墙距离预览：净账要多少票才让 Δ 达到给定值（证明「推到 10¹¹ 外」）。
 * 解 step×ln(1+E)=target → E = exp(target/step) − 1。
 */
export function eventsForDelta(target: number, p: ImportanceLogParams = withDefaults()): number {
  return Math.exp(target / p.step) - 1;
}
