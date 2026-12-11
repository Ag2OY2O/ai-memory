/**
 * decision 档重排 —— 决策模型复核相关性与适用性
 * 六档之一（G）：cross（bge 粗排）之后、llm 之前。
 * 对 rerank 后的 topN 候选逐个判定（决策模型，~558ms/个）：
 */
import { loadModelConfig, roleOf, type ModelConfig, type RoleName } from '../config/providers.js';
import { decide } from '../llm/client.js';
import { recordFallback } from '../log.js';
import type { SearchHit } from '../types/index.js';

/** 权重系数（判定 → 分数乘子） */
const WEIGHT = {
  IRRELEVANT: 0.1,   // 不相关
  NOT_APPLICABLE: 0.4, // 相关但适用条件不满足
};

/** rerank 分数低于此的候选不送审（省调用） */
const MIN_SCORE_TO_REVIEW = 0.05;

export interface DecisionReviewDeps {
  cfg?: ModelConfig;
  memoryRoot?: string;
  timeoutMs?: number;
  /** 从 hit 反查记忆元数据（取 applicability） */
  entryOf?: (memoryId: string | undefined, source: string | undefined) => { applicability?: string } | undefined;
  /** 用哪个模型角色做决策档（本地模型可挂任意 role；默认 decision） */
  role?: RoleName;
}

/**
 * 创建 decision 档复核器（注入 RerankExecutor.decisionReview）。
 */
export function createDecisionReview(deps: DecisionReviewDeps = {}) {
  return async (query: string, hits: SearchHit[]): Promise<SearchHit[]> => {
    if (!hits.length) return hits;

    const cfg = deps.cfg ?? (await loadModelConfig({ memoryRoot: deps.memoryRoot }));
    const role = deps.role ?? 'decision';
    const rc = roleOf(cfg, role);
    if (!rc) {
      recordFallback('rerank', 'decision 档', '跳过', role + ' 角色未配置');
      return hits;
    }

    const out: SearchHit[] = [];
    for (const hit of hits) {
      // 低分候选不值得送审
      if ((hit.score ?? 0) < MIN_SCORE_TO_REVIEW) { out.push(hit); continue; }

      const head = hit.chunk.heading ? hit.chunk.heading + '\n' : '';
      const applicability = hit.applicability ?? deps.entryOf?.(hit.chunk.memoryId, hit.chunk.source)?.applicability;
      const state = [
        '【查询】' + query,
        '【候选记忆】' + (head + hit.chunk.content).slice(0, 500),
        applicability ? '【适用条件】' + applicability : '【适用条件】（未标注）',
      ].join('\n');

      const r = await decide(rc, {
        state,
        questions: [
          {
            id: 'relevant',
            type: 'choice',
            criteria: {
              yes: '这条记忆与查询内容相关（能提供信息或依据）',
              no: '与查询无关',
            },
          },
          ...(applicability ? [{
            id: 'applicable',
            type: 'choice' as const,
            criteria: {
              yes: '适用条件在当前查询情境下满足',
              no: '适用条件不满足（情境不匹配）',
            },
          }] : []),
        ],
        timeoutMs: deps.timeoutMs ?? 30000,
      });

      if (!r.ok) {
        // 判定失败：保守保留原分
        recordFallback('rerank', 'decision 复核', '失败→保留原分', r.error);
        out.push(hit);
        continue;
      }

      const relevant = r.data.find(x => x.id === 'relevant');
      const applicable = r.data.find(x => x.id === 'applicable');

      let weight = 1;
      if (relevant && relevant.choice === 'no') weight = WEIGHT.IRRELEVANT;
      else if (applicable && applicable.choice === 'no') weight = WEIGHT.NOT_APPLICABLE;

      out.push({
        ...hit,
        applicability,
        score: (hit.score ?? 0) * weight,
        decisionNote: relevant?.choice === 'no'
          ? '决策模型判不相关'
          : applicable?.choice === 'no'
            ? '适用条件不满足（×0.4）'
            : undefined,
      });
    }

    return out.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  };
}
