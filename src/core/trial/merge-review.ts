/**
 * 合并复核 —— 灰色地带交给决策模型判「逻辑关联」
 * 两级漏斗（待办C）：
 * 字面 jaccard 粗筛（免费，全量）
 */
import { loadModelConfig, roleOf } from '../config/providers.js';
import { decide } from '../llm/client.js';
import { recordFallback } from '../log.js';
import { textSimilarity } from '../organize/similarity.js';

export type RelationVerdict = 'same' | 'related' | 'different' | 'unrelated';

export interface MergeReviewInput {
  a: { title: string; conclusion: string };
  b: { title: string; conclusion: string };
}

export interface MergeReviewResult {
  verdict: RelationVerdict;
  confidence: number;
  /** 字面相似度（粗筛分数，供审计对照） */
  literalScore: number;
}

/** 灰色地带下限：低于此不浪费决策模型调用 */
export const GRAY_ZONE_LOW = 0.30;

/** 判定标准（实测调优过的问法，） */
const CRITERIA = {
  same: '同一主张，只是换了说法（可合并成一条，信息不丢）',
  related: '相关但不融合：A 与 B 有关联、内容有区别，不合并，互链保持关联',
  different: '同一主题但情境不同（都保留，各自适用条件不同）',
  unrelated: '完全无关',
};

/**
 * 对灰色地带的两条记忆做语义判定。
 * @returns null = 决策模型不可用或调用失败（调用方走保守路径：不合并）
 */
export async function reviewMergeCandidate(
  input: MergeReviewInput,
  opts: { cfg?: import('../config/providers.js').ModelConfig; memoryRoot?: string; timeoutMs?: number } = {},
): Promise<MergeReviewResult | null> {
  const cfg = opts.cfg ?? (await loadModelConfig({ memoryRoot: opts.memoryRoot }));
  const rc = roleOf(cfg, 'decision');
  if (!rc) {
    recordFallback('merge', '决策模型复核', '跳过', 'decision 角色未配置');
    return null;
  }

  const literalScore = textSimilarity(
    input.a.title + ' ' + input.a.conclusion,
    input.b.title + ' ' + input.b.conclusion,
  );

  const r = await decide(rc, {
    state: '记忆 A：' + input.a.title + '\n' + input.a.conclusion + '\n\n记忆 B：' + input.b.title + '\n' + input.b.conclusion,
    questions: [{
      id: 'relation',
      type: 'choice',
      criteria: CRITERIA,
    }],
    timeoutMs: opts.timeoutMs ?? 30000,
  });

  if (!r.ok) {
    recordFallback('merge', '决策模型复核', '失败→保守不合并', r.error);
    return null;
  }

  const a = r.data[0];
  const verdict = a.choice as RelationVerdict;
  if (!['same', 'related', 'different', 'unrelated'].includes(verdict)) {
    recordFallback('merge', '决策模型复核', '未知判定→保守不合并', 'choice=' + String(a.choice));
    return null;
  }

  return { verdict, confidence: a.confidence, literalScore };
}

/**
 * 批量复核：一组灰色地带候选对。
 * 串行调用（决策模型快，558ms/次，无需并发）。
 */
export async function reviewBatch(
  pairs: Array<{ a: { title: string; conclusion: string }; b: { title: string; conclusion: string } }>,
  opts: { cfg?: import('../config/providers.js').ModelConfig; memoryRoot?: string } = {},
): Promise<Array<MergeReviewResult | null>> {
  const out: Array<MergeReviewResult | null> = [];
  for (const pair of pairs) {
    out.push(await reviewMergeCandidate(pair, opts));
  }
  return out;
}
