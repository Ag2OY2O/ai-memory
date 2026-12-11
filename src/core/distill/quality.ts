/**
 * 阶段三：质量打分与阈值判定
 * 五维度百分制：
 * 双阈值（与容量阈值同数字，好记）：
 */
import {
  QUALITY_WEIGHTS, DEFAULT_THRESHOLDS,
  type DistilledItem, type QualityScore, type QualityThresholds, type QualityVerdict,
} from './types.js';

/** 从模型给的分数校准（防止模型给不合理的分） */
export function normalizeQuality(raw: Partial<QualityScore>): QualityScore {
  const clamp = (v: number | undefined, max: number): number =>
    Math.max(0, Math.min(max, typeof v === 'number' && Number.isFinite(v) ? v : 0));

  const applicability = clamp(raw.applicability, QUALITY_WEIGHTS.applicability);
  const evidence = clamp(raw.evidence, QUALITY_WEIGHTS.evidence);
  const clarity = clamp(raw.clarity, QUALITY_WEIGHTS.clarity);
  const trust = clamp(raw.trust, QUALITY_WEIGHTS.trust);
  const uniqueness = clamp(raw.uniqueness, QUALITY_WEIGHTS.uniqueness);

  const total = Math.round(applicability + evidence + clarity + trust + uniqueness);
  return { total, applicability, evidence, clarity, trust, uniqueness };
}

/**
 * 代码可直接判定的两项（不交给模型，省调用且可靠）：
 * - 依据分：sources 数量，对数饱和曲线（稿，替代旧三档阶梯）
 * score = floor(25 × ln(1+n) / ln(1+N0))，N0=5 封顶
 * n=1→9 n=2→15 n=3→19 n=4→22 n>=5→25
 * 门槛数学（floor 取整刻意保留）：单源 9 + 其余四维满 75 = 84 < 86 → 孤证默认丧失全局资格；
 * 双源 15 → 90 ≥ 86 → 交叉验证刚好入围。第 2 条证据信息增量最大（孤证不立→双证），
 * 第 5 条后边际趋零。round 会让单源得 10（85 离 86 差 1 分太脆），floor 留 2 分安全边际。
 * - 去重分：由调用方传入相似度
 */
export const EVIDENCE_N0 = 5;
export function scoreEvidence(sources: DistilledItem['sources']): number {
  const n = sources?.length ?? 0;
  if (n <= 0) return 0;
  const score = Math.floor(QUALITY_WEIGHTS.evidence * Math.log(1 + n) / Math.log(1 + EVIDENCE_N0));
  return Math.min(QUALITY_WEIGHTS.evidence, score);
}

export function scoreUniqueness(maxSimilarity: number): number {
  // 相似度 <0.86 满分；0.86~1.0 线性扣到 0
  if (!Number.isFinite(maxSimilarity) || maxSimilarity < 0.86) return QUALITY_WEIGHTS.uniqueness;
  const ratio = (maxSimilarity - 0.86) / 0.14;
  return Math.max(0, Math.round(QUALITY_WEIGHTS.uniqueness * (1 - Math.min(1, ratio))));
}

/** 来源可信分 */
export function scoreTrust(trust: 'user_stated' | 'agent_inferred' | 'external_copied' | undefined): number {
  switch (trust) {
    case 'user_stated': return QUALITY_WEIGHTS.trust;
    case 'agent_inferred': return Math.round(QUALITY_WEIGHTS.trust * 0.67);
    case 'external_copied': return Math.round(QUALITY_WEIGHTS.trust * 0.4);
    default: return Math.round(QUALITY_WEIGHTS.trust * 0.67);
  }
}

/** 结论是否空话 */
const EMPTY_PHRASES = [/要认真/, /要注意/, /需谨慎/, /多加小心/, /保持关注/, /^注意/, /^记得/];
export function scoreClarity(conclusion: string): number {
  const text = (conclusion ?? '').trim();
  if (!text) return 0;
  // 空话扣满
  if (EMPTY_PHRASES.some(re => re.test(text))) return 0;
  // 太短也扣分（少于 10 字基本说不清）
  if (text.length < 10) return Math.round(QUALITY_WEIGHTS.clarity * 0.4);
  return QUALITY_WEIGHTS.clarity;
}

/** 适用条件分 */
export function scoreApplicability(applicability: string | undefined): number {
  const t = (applicability ?? '').trim();
  if (!t) return 0;                       // 没写 = 0 分（这是必填项）
  if (t.length < 5) return Math.round(QUALITY_WEIGHTS.applicability * 0.5); // 太敷衍
  return QUALITY_WEIGHTS.applicability;
}

/**
 * 组装完整质量分：五项全部由代码计算（依据/去重/可信/结论明确/适用条件）。
 * 注：模型自评（buildQualitySelfCheckPrompt）未接入，自评分不可信故不采用。
 */
export function assembleQuality(
  item: DistilledItem,
  maxSimilarity: number,
  trust: 'user_stated' | 'agent_inferred' | 'external_copied',
): QualityScore {
  const evidence = scoreEvidence(item.sources);
  const uniqueness = scoreUniqueness(maxSimilarity);
  const trustScore = scoreTrust(trust);
  const clarity = scoreClarity(item.conclusion);
  const applicability = scoreApplicability(item.applicability);

  const total = Math.round(evidence + uniqueness + trustScore + clarity + applicability);
  return { total, applicability, evidence, clarity, trust: trustScore, uniqueness };
}

/**
 * 按阈值判定去向。
 */
export function judgeQuality(
  score: QualityScore,
  th: QualityThresholds = DEFAULT_THRESHOLDS,
): QualityVerdict {
  if (score.total < th.projectMin) {
    return { action: 'reject', reason: `质量分 ${score.total} < ${th.projectMin}，不准入` };
  }
  if (score.total < th.globalMin) {
    return { action: 'project', reason: `质量分 ${score.total}，只准写项目记忆` };
  }
  return { action: 'global_candidate', reason: `质量分 ${score.total} ≥ ${th.globalMin}，可提交审判` };
}
