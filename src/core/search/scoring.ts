/**
 * 检索打分的完整实现
 * 这是之前缺失的一环：重要度和强度定义了、算了，但没接进检索。
 * 最终打分公式：
 */
import { layeredStrength } from '../decay/powerlaw.js';
import { findCategory } from '../types/categories.js';
import type { MemoryEntry } from '../types/index.js';
import { explorationScore, withDefaults as explorationDefaults, type ExplorationParams } from '../a5/exploration.js';

/** 打分权重（全部可配置） */
export interface ScoringWeights {
  /** 相似度权重 */
  similarity: number;
  /** 需求分权重 */
  utility: number;
  /** UCB 探索系数 */
  exploration: number;
  /** 强度权重 */
  strength: number;
  /** 信任度权重 */
  trust: number;
  /** 冲突惩罚系数（每次冲突扣多少） */
  conflictPenalty: number;
}

export const DEFAULT_SCORING_WEIGHTS: ScoringWeights = {
  similarity: 0.33,
  utility: 0.67,
  exploration: 0.15,
  strength: 0.25,
  trust: 0.10,
  conflictPenalty: 0.068,
};

/** 打分的中间量（便于诊断） */
export interface ScoreBreakdown {
  similarity: number;
  utility: number;
  exploration: number;
  strength: number;
  trust: number;
  conflict: number;
  total: number;
  /** 强度原始值（0-1） */
  strengthRaw: number;
  /** 需求分原始值（-1..1） */
  utilityRaw: number;
  /** 探索分来源：'a5'=双通道 / 'legacy'=旧 UCB（无 A5 数据时回退） */
  explorationSource?: 'a5' | 'legacy';
}

const TRUST_SCORE: Record<string, number> = {
  user_stated: 1,
  agent_inferred: 0.6,
  external_copied: 0.3,
};

/**
 * 计算需求分（边际帮助）。
 * 需求分 = 该条成功率 − 同类基线成功率
 * 无召回记录时记 0（中性，不是惩罚）
 */
export function computeUtility(
  recallCount: number,
  successCount: number,
  baselineRate: number,
): number {
  if (recallCount <= 0) return 0;
  const rate = successCount / recallCount;
  return Math.max(-1, Math.min(1, rate - baselineRate));
}

/**
 * 计算 UCB 探索项。
 * UCB = c × √(ln(总召回+1) / (该条召回+1))
 * - 用得少的条目分高（给它机会）
 * - 用得多的分低（不再需要额外曝光）
 * - 总召回增长时，探索项整体变高（样本多了更敢探索）
 */
export function computeExploration(
  itemRecallCount: number,
  totalRecallCount: number,
  coefficient = DEFAULT_SCORING_WEIGHTS.exploration,
): number {
  const n = Math.max(0, itemRecallCount);
  const N = Math.max(0, totalRecallCount);
  // 【A5 取代即清理】旧 UCB √(lnN/n) 已作废（单调死地+库大失控，）；
  // 保留此函数仅为无 A5 字段的历史记忆回退，新数据一律走 computeExplorationA5。
  return coefficient * Math.sqrt(Math.log(N + 2) / (n + 1));
}

/**
 * A5 探索双通道（ 第3条）：E_b 头彩（出生日算）+ E_s 翻身（上次发卡算）。
 * 返回 null 表示缺 A5 数据 → 调用方回退旧 UCB（渐进迁移，不破坏存量）。
 */
export function computeExplorationA5(
  entry: Partial<MemoryEntry> | undefined,
  now = Date.now(),
  params?: Partial<ExplorationParams>,
): number | null {
  if (!entry?.created) return null;
  const born = new Date(entry.created).getTime();
  if (!Number.isFinite(born)) return null;
  const daysBirth = Math.max(0, (now - born) / 86400000);
  // 上次发卡缺失 = 从未发出 → 用出生日作基线（E_s 从 0 起，符合「曝光者不领补贴」）
  const injectedRaw = entry.lastInjectedAt ? new Date(entry.lastInjectedAt).getTime() : born;
  const daysCard = Number.isFinite(injectedRaw) ? Math.max(0, (now - injectedRaw) / 86400000) : daysBirth;
  return explorationScore(daysBirth, daysCard, explorationDefaults(params)).total;
}

/**
 * 计算记忆的当前强度（幂律衰减 + 层级系数）。
 */
export function computeStrength(entry: Partial<MemoryEntry>, now = Date.now()): number {
  const updated = entry.updated;
  let days = 0;
  if (updated) {
    const t = new Date(updated).getTime();
    if (Number.isFinite(t)) days = Math.max(0, (now - t) / 86400000);
  }
  const cat = entry.type ? findCategory(entry.type) : undefined;
  const lambda = cat?.lambda ?? 0.01;
  const alpha = cat?.alpha ?? 1.0;
  const layer = entry.layer === 'global' ? 'global' : 'project';
  const importance = entry.importance ?? 0.5;
  return layeredStrength(importance, days, lambda, alpha, layer);
}

/**
 * 完整打分。
 * @param similarity 归一化后的相似度分（0-1，来自 RRF）
 * @param entry 记忆元数据（可能缺失，缺就用中性值）
 * @param totalRecall 同类总召回次数（算 UCB 用）
 * @param baselineRate 同类基线成功率
 */
export function computeScore(
  similarity: number,
  entry: Partial<MemoryEntry> | undefined,
  opts: {
    totalRecall?: number;
    baselineRate?: number;
    now?: number;
    weights?: ScoringWeights;
  } = {},
): ScoreBreakdown {
  const w = opts.weights ?? DEFAULT_SCORING_WEIGHTS;
  const now = opts.now ?? Date.now();

  const sim = Math.max(0, Math.min(1, similarity));
  const recallCount = entry?.recallCount ?? 0;
  const successCount = entry?.successCount ?? 0;

  const utilityRaw = computeUtility(recallCount, successCount, opts.baselineRate ?? 0.7);
  // A5 探索分：有 created 字段走 E_b/E_s 双通道（构造有界 ≤0.18）；
  // 无 A5 字段的历史记忆回退旧 UCB（渐进迁移，不改存量排序）。
  const a5Exploration = entry ? computeExplorationA5(entry, now) : null;
  const explorationSource: 'a5' | 'legacy' = a5Exploration === null ? 'legacy' : 'a5';
  const exploration = a5Exploration === null
    ? computeExploration(recallCount, opts.totalRecall ?? 100, w.exploration)
    : a5Exploration * w.exploration;
  const strengthRaw = entry ? computeStrength(entry, now) : 0.5;
  const trustRaw = TRUST_SCORE[entry?.trust ?? 'agent_inferred'] ?? 0.6;
  const conflictCount = entry?.conflictSeenCount ?? 0;
  // 冲突惩罚是乘法：分数 × (1 - 系数 × 次数)，封底 0.55
  const conflictFactor = Math.max(0.55, 1 - w.conflictPenalty * conflictCount);

  const base =
    w.similarity * sim +
    w.utility * utilityRaw +
    exploration +
    w.strength * strengthRaw +
    w.trust * trustRaw;

  const total = base * conflictFactor;

  return {
    similarity: w.similarity * sim,
    utility: w.utility * utilityRaw,
    exploration,
    strength: w.strength * strengthRaw,
    trust: w.trust * trustRaw,
    conflict: total - base,
    total,
    strengthRaw,
    utilityRaw,
    explorationSource,
  };
}

/**
 * 按总分排序。
 */
export function rankByScore<T extends { breakdown: ScoreBreakdown }>(items: T[]): T[] {
  return [...items].sort((a, b) => b.breakdown.total - a.breakdown.total);
}
