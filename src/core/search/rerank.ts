/**
 * 分级重排（Rerank）—— 可开关 / 可审批 / 模型自主判断 / 人为关闭后可提权
 * 设计要求：
 * 「重排模型融合进去，作为可人为开关/审批/模型自主判断启用/人为关掉后模型自主判断
 */
import type { SearchHit } from '../types/index.js';
import { recordFallback } from '../log.js';

export type RerankLevel = 'none' | 'rule' | 'vector' | 'cross' | 'decision' | 'llm';

/** 成本档位（越大越贵） */
const LEVEL_COST: Record<RerankLevel, number> = {
  none: 0, rule: 0, vector: 1, cross: 2, decision: 3, llm: 4,
};

export interface RerankConfig {
  /** 人为设定的最高允许档 */
  maxLevel: RerankLevel;
  /** 默认档位（模型未判断时使用） */
  defaultLevel: RerankLevel;
  /** 是否允许模型自主升级 */
  allowModelEscalation: boolean;
  /** 超过此档需要审批 */
  approvalThreshold: RerankLevel;
  /** 是否允许「人为关掉后模型提权」 */
  allowPrivilegeEscalation: boolean;
  /** 单次提权有效期（毫秒），过期自动回落 */
  escalationTtlMs: number;
}

export const DEFAULT_RERANK_CONFIG: RerankConfig = {
  maxLevel: 'cross',
  defaultLevel: 'rule',
  allowModelEscalation: true,
  approvalThreshold: 'cross',
  allowPrivilegeEscalation: true,
  escalationTtlMs: 5 * 60 * 1000,
};

/** 查询复杂度信号，用于模型自主判断 */
export interface QuerySignals {
  /** 查询长度 */
  length: number;
  /** 是否含疑问词/决策词（「哪个好」「该选」「为什么」） */
  isDecisionQuery: boolean;
  /** 候选数量 */
  candidateCount: number;
  /** 召回分数分布是否集中（集中=难分辨，需要精排） */
  scoreSpread: number;
}

/** 模型自主判断该用哪档 */
export function decideLevelByModel(sig: QuerySignals, cfg: RerankConfig): RerankLevel {
  if (!cfg.allowModelEscalation) return cfg.defaultLevel;

  const cap = (l: RerankLevel): RerankLevel =>
    LEVEL_COST[l] > LEVEL_COST[cfg.maxLevel] ? cfg.maxLevel : l;

  // 决策类查询 + 候选多 + 分数接近 → 值得精排
  if (sig.isDecisionQuery && sig.candidateCount >= 10 && sig.scoreSpread < 0.1) {
    return cap('cross');
  }
  // 长查询通常信息量大，值得精排
  if (sig.length > 30 && sig.candidateCount >= 15) return cap('cross');
  // 候选太少，精排没意义
  if (sig.candidateCount <= 3) return 'none';
  return cfg.defaultLevel;
}

/** 提权记录 */
interface EscalationGrant {
  level: RerankLevel;
  grantedAt: number;
  reason: string;
}

const grants = new Map<string, EscalationGrant>();

/**
 * 模型申请提权：当人为把档位关低，但模型判断当前查询需要更高档时调用。
 * 返回批准后的档位；未被允许则返回原档。
 */
export function requestEscalation(
  sessionId: string,
  desired: RerankLevel,
  reason: string,
  currentMax: RerankLevel,
  cfg: RerankConfig,
): { level: RerankLevel; escalated: boolean; note: string } {
  if (!cfg.allowPrivilegeEscalation) {
    return { level: currentMax, escalated: false, note: '提权已被禁用' };
  }
  if (LEVEL_COST[desired] <= LEVEL_COST[currentMax]) {
    return { level: currentMax, escalated: false, note: '无需提权' };
  }
  // 超过绝对上限，拒绝
  if (LEVEL_COST[desired] > LEVEL_COST[cfg.maxLevel]) {
    return { level: currentMax, escalated: false, note: `超过允许上限 ${cfg.maxLevel}` };
  }
  grants.set(sessionId, { level: desired, grantedAt: Date.now(), reason });
  return { level: desired, escalated: true, note: `已临时提权至 ${desired}：${reason}` };
}

/** 取当前生效档位（含提权是否过期） */
export function resolveLevel(sessionId: string, base: RerankLevel, cfg: RerankConfig): RerankLevel {
  const g = grants.get(sessionId);
  if (!g) return base;
  if (Date.now() - g.grantedAt >= cfg.escalationTtlMs) {
    grants.delete(sessionId);
    return base;
  }
  return LEVEL_COST[g.level] > LEVEL_COST[base] ? g.level : base;
}

/** 需要审批的档位 */
export function needsApproval(level: RerankLevel, cfg: RerankConfig): boolean {
  return LEVEL_COST[level] > LEVEL_COST[cfg.approvalThreshold];
}

/** 重排执行器接口（由外部注入，避免核心依赖具体模型） */
export interface RerankExecutor {
  crossRerank?: (query: string, hits: SearchHit[]) => Promise<SearchHit[]>;
  llmRerank?: (query: string, hits: SearchHit[]) => Promise<SearchHit[]>;
  vectorRerank?: (query: string, hits: SearchHit[]) => Promise<SearchHit[]>;
  /** decision 档：决策模型判「与查询相关吗 + applicability 匹配吗」，按判定加权 */
  decisionReview?: (query: string, hits: SearchHit[]) => Promise<SearchHit[]>;
}

/**
 * 按档位执行重排。任何一档失败都回落到上一档，绝不整体失败。
 */
export async function applyRerank(
  level: RerankLevel,
  query: string,
  hits: SearchHit[],
  exec: RerankExecutor,
): Promise<{ hits: SearchHit[]; appliedLevel: RerankLevel; note?: string }> {
  if (level === 'none' || !hits.length) return { hits, appliedLevel: 'none' };

  try {
    switch (level) {
      case 'llm':
        if (exec.llmRerank) return { hits: await exec.llmRerank(query, hits), appliedLevel: 'llm' };
        // 没有 LLM 执行器则回落
        if (exec.crossRerank) {
        recordFallback('rerank', 'llm', 'cross', 'LLM 执行器不可用');
        return { hits: await exec.crossRerank(query, hits), appliedLevel: 'cross', note: 'LLM 不可用，已回落 cross' };
      }
        return { hits, appliedLevel: 'rule', note: 'LLM/cross 均不可用，保持规则序' };
      case 'cross':
        if (exec.crossRerank) return { hits: await exec.crossRerank(query, hits), appliedLevel: 'cross' };
        return { hits, appliedLevel: 'rule', note: 'cross-encoder 不可用，保持规则序' };
      case 'decision':
        // decision 档 = cross 粗排 + 决策模型复核；cross 不可用则直接决策模型复核
        if (exec.decisionReview) {
          let work = hits;
          let note: string | undefined;
          if (exec.crossRerank) {
            const cr = await exec.crossRerank(query, hits);
            work = cr;
          } else {
            note = 'cross 不可用，决策模型直接复核';
          }
          const dr = await exec.decisionReview(query, work);
          return { hits: dr, appliedLevel: 'decision', note };
        }
        // decision 执行器不可用回落 cross
        if (exec.crossRerank) {
          recordFallback('rerank', 'decision', 'cross', 'decisionReview 不可用');
          return { hits: await exec.crossRerank(query, hits), appliedLevel: 'cross', note: 'decision 不可用，回落 cross' };
        }
        return { hits, appliedLevel: 'rule', note: 'decision/cross 均不可用，保持规则序' };
      case 'vector':
        if (exec.vectorRerank) return { hits: await exec.vectorRerank(query, hits), appliedLevel: 'vector' };
        return { hits, appliedLevel: 'rule', note: '向量重排不可用，保持规则序' };
      case 'rule':
      default:
        return { hits, appliedLevel: 'rule' };
    }
  } catch (e) {
    recordFallback('rerank', level, 'rule', e);
    return { hits, appliedLevel: 'rule', note: `重排失败已回落：${String(e).slice(0, 80)}` };
  }
}
