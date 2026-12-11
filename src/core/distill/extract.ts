/**
 * 阶段一：抽取（三维打分）
 * 依据 45 期论文第 43 期 U-EHR 的做法：
 * 给每段内容打三维分（相关性/推进性/正确性，各 0-2，总分 0-6）
 */
import type { ExtractedCandidate, ExtractVerdict } from './types.js';

/** 判定阈值（可配置） */
export interface ExtractThresholds {
  positiveMin: number;  // 默认 5
  negativeMax: number;  // 默认 1
  maxScore: number;     // 默认 6
}

export const DEFAULT_EXTRACT_THRESHOLDS: ExtractThresholds = {
  positiveMin: 5,
  negativeMax: 1,
  maxScore: 6,
};

/** 总分 */
export function totalScore(c: ExtractedCandidate): number {
  const { relevance, progress, correctness } = c.score;
  return relevance + progress + correctness;
}

/**
 * 判定这条候选的去留。
 * 注意：返回 discard 不代表「内容无用」，只是「不够格进入记忆库」。
 */
export function judgeExtract(
  c: ExtractedCandidate,
  th: ExtractThresholds = DEFAULT_EXTRACT_THRESHOLDS,
): ExtractVerdict {
  const t = totalScore(c);
  if (t >= th.positiveMin) return 'positive';
  if (t <= th.negativeMax) return 'negative';
  return 'discard';
}

/** 批量筛选，返回分好类的候选 */
export function filterCandidates(
  candidates: ExtractedCandidate[],
  th: ExtractThresholds = DEFAULT_EXTRACT_THRESHOLDS,
): {
  positive: ExtractedCandidate[];
  negative: ExtractedCandidate[];
  discarded: ExtractedCandidate[];
} {
  const positive: ExtractedCandidate[] = [];
  const negative: ExtractedCandidate[] = [];
  const discarded: ExtractedCandidate[] = [];
  for (const c of candidates) {
    const v = judgeExtract(c, th);
    if (v === 'positive') positive.push(c);
    else if (v === 'negative') negative.push(c);
    else discarded.push(c);
  }
  return { positive, negative, discarded };
}
