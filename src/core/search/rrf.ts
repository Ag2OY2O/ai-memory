/**
 * RRF（Reciprocal Rank Fusion）融合与规则粗排
 * - 合并两路结果用 RRF：只看排名不看分数，不用调权重
 * - 粗排用规则：时间/重要度/来源可信/效用/冲突，零成本
 * - cross-encoder 与 LLM 重排为可选，默认关
 */
import type { Chunk, SearchHit } from '../types/index.js';

/** 单路检索结果 */
export interface ChannelResult {
  channel: string;
  items: Array<{ chunk: Chunk; score: number }>;
}

const RRF_K = 60;

/**
 * RRF 融合：score = Σ 1/(k + rank)
 * 排名从 1 开始，两路都靠前的自然胜出。
 */
export function rrfFuse(results: ChannelResult[], limit: number): SearchHit[] {
  const acc = new Map<string, { chunk: Chunk; score: number; channels: string[] }>();

  for (const r of results) {
    r.items.forEach((item, idx) => {
      const rank = idx + 1;
      const add = 1 / (RRF_K + rank);
      const cur = acc.get(item.chunk.id);
      if (cur) {
        cur.score += add;
        cur.channels.push(r.channel);
      } else {
        acc.set(item.chunk.id, { chunk: item.chunk, score: add, channels: [r.channel] });
      }
    });
  }

  const sorted = [...acc.values()].sort((a, b) => b.score - a.score).slice(0, limit);
  // 【修复】RRF 原始分数量级是 1/61≈0.016，与规则加成(0~0.3)不可比。
  // 归一化到 0-1，使两路信号真正可比，避免规则完全碾压检索相关性。
  const max = sorted[0]?.score ?? 1;
  return sorted.map(x => ({
    chunk: x.chunk,
    score: max > 0 ? x.score / max : 0,
    channels: x.channels,
    fileExists: true,
  }));
}

/** 规则粗排的信号 */
export interface RankSignals {
  updated?: string;
  importance?: number;
  utility?: number;
  trust?: 'user_stated' | 'agent_inferred' | 'external_copied';
  conflictSeenCount?: number;
}

export interface RankWeights {
  recency: number;
  importance: number;
  utility: number;
  trust: number;
  conflict: number;
}

export const DEFAULT_RANK_WEIGHTS: RankWeights = {
  recency: 0.2,
  importance: 0.3,
  utility: 0.3,
  trust: 0.15,
  conflict: 0.2,
};

const TRUST_SCORE = { user_stated: 1, agent_inferred: 0.6, external_copied: 0.3 };

/**
 * 规则粗排：把 RRF 分数与元数据信号加权。纯计算，零成本。
 */
export function ruleRerank(
  hits: SearchHit[],
  signalsOf: (hit: SearchHit) => RankSignals,
  weights: RankWeights = DEFAULT_RANK_WEIGHTS,
): SearchHit[] {
  const now = Date.now();
  return hits
    .map(hit => {
      const s = signalsOf(hit);
      let bonus = 0;
      // 【修复】新鲜度改用幂律形式，与遗忘曲线同族，不再用 30 天线性半衰
      // 1/(1+0.01·t)^1.0 —— t=0 时 1.0，t=30 时 0.77，t=365 时 0.22
      if (s.updated) {
        const days = Math.max(0, (now - new Date(s.updated).getTime()) / 86400000);
        bonus += weights.recency / Math.pow(1 + 0.01 * days, 1.0);
      }
      if (s.importance !== undefined) bonus += weights.importance * s.importance;
      if (s.utility !== undefined) bonus += weights.utility * s.utility;
      if (s.trust) bonus += weights.trust * TRUST_SCORE[s.trust];
      if (s.conflictSeenCount) bonus -= weights.conflict * Math.min(1, s.conflictSeenCount / 3);
      // 规则加成上限约 1.0（各权重之和），与归一化后的 RRF 分数同量级
      return { ...hit, score: hit.score + bonus };
    })
    .sort((a, b) => b.score - a.score);
}
