/**
 * 适用条件门禁（纯计算，零 API 调用）
 *
 * 问题：applicability 此前只参与写入校验/序列化/展示，检索时没有把它和当前查询比对。
 * 结果是一条写了「仅黑色场景」的经验，在「红色背包」查询下照样被召回。
 *
 * 策略（只降权、不排除，避免误伤）：
 * - applicability 为空 → 不动（不惩罚没写条件的旧记忆）
 * - 与查询有词交集 → 不降，轻微加分
 * - 零交集且文本含强限定词（仅/只/必须/限）→ 强降 0.4
 * - 零交集且无强限定词 → 轻降 0.75
 */
import { tokenize } from '../index/fts-lite.js';
import type { SearchHit } from '../types/index.js';

/** 文本自带的强约束标记，不需要外部词典 */
export const STRONG_MARKERS = ['仅', '只', '必须', '限', '限于', '仅限', '仅在', '只在', '不适', '不能'];

export const WEAK_FACTOR = 0.75;
export const STRONG_FACTOR = 0.4;
export const OVERLAP_BONUS_CAP = 0.1;

export interface ApplicabilityEffect {
  factor: number;
  overlap: number;
  strong: boolean;
}

/** 计算某条适用条件对当前查询的分数系数 */
export function applicabilityFactor(query: string, applicability: string | undefined): ApplicabilityEffect {
  const text = (applicability ?? '').trim();
  if (!text) return { factor: 1, overlap: 0, strong: false };
  const q = new Set(tokenize(query));
  const aTokens = tokenize(text);
  const overlap = aTokens.filter(t => q.has(t)).length;
  if (overlap > 0) {
    return { factor: 1 + Math.min(OVERLAP_BONUS_CAP, overlap * 0.03), overlap, strong: false };
  }
  const strong = STRONG_MARKERS.some(m => text.includes(m));
  return { factor: strong ? STRONG_FACTOR : WEAK_FACTOR, overlap: 0, strong };
}

/**
 * 对一批命中施加适用条件门禁（记忆级，每条只算一次）。
 * applicabilityOf 由调用方提供（命中自带或从 entryOf 取）。
 */
export function applyApplicabilityGate(
  hits: SearchHit[],
  query: string,
  applicabilityOf: (hit: SearchHit) => string | undefined,
): SearchHit[] {
  return hits
    .map(hit => {
      const eff = applicabilityFactor(query, applicabilityOf(hit));
      if (eff.factor === 1) return hit;
      return { ...hit, score: hit.score * eff.factor, applicabilityFactor: eff.factor };
    })
    .sort((a, b) => b.score - a.score);
}