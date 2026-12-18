/**
 * 检索编排 v3：多路召回 → RRF → 分级重排 → 校验 → Top-K
 * 不变量：
 * - 文件是唯一真源，检索结果必校验文件存在（防幽灵向量）
 * - 任何通道/档位失败都降级并留日志，绝不静默、绝不整体失败
 * - 全程只碰 chunk，不读整份文件
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { SearchHit, SearchOptions } from '../types/index.js';
import { FtsIndex } from '../index/fts.js';
import { rrfFuse, ruleRerank, type ChannelResult, type RankSignals } from './rrf.js';
import { aggregateByMemory, memoryKeyOf } from './memory-aggregate.js';
import { computeSignals, evaluateRecall, fuseExpansion, DEFAULT_RECALL_GATE, RECALL_GATE_POLICY, type GateCandidate } from './recall-gate.js';
import { normalizeHits, type NormStrategy } from './normalize.js';
import { tokenize } from '../index/fts-lite.js';
import { applyApplicabilityGate } from './applicability.js';
import { computeScore, type ScoringWeights, type ScoreBreakdown, DEFAULT_SCORING_WEIGHTS } from './scoring.js';
import type { MemoryEntry } from '../types/index.js';
import { recordFallback } from '../log.js';
import {
  applyRerank, decideLevelByModel, resolveLevel, needsApproval,
  DEFAULT_RERANK_CONFIG, type RerankLevel, type RerankConfig, type RerankExecutor, type QuerySignals,
} from './rerank.js';

export interface VectorSearcher {
  search(vector: number[], limit: number): Promise<Array<{ chunkId: string; chunk: any; score: number }>>;
}

export interface Embedder {
  embed(text: string): Promise<number[]>;
}

export interface HybridSearchDeps {
  fts: FtsIndex;
  memoryRoot: string;
  vector?: VectorSearcher;
  embedder?: Embedder;
  signalsOf?: (memoryId?: string) => RankSignals;
  /**
   * 取记忆元数据（重要度、强度、统计等）。
   * 两个参数都给：memoryId 可能为空，source 相对路径更可靠。
   */
  entryOf?: (memoryId: string | undefined, source: string | undefined) => Partial<MemoryEntry> | undefined;
  /** 归一化策略（D，默认 auto） */
  normStrategy?: NormStrategy;
  /** 拥挤间距阈值（归一化判据，默认 0.02） */
  normCrowdedGap?: number;
  /** 拥挤段占比阈值（归一化判据，默认 0.5） */
  normCrowdedRatio?: number;
  /** BM25 查询词按 idf 保留的上限（C，默认 14） */
  queryTopTerms?: number;
  /** 多 chunk 惩罚系数（4b-1，默认 0.26） */
  multiChunkBeta?: number;
  /** 召回充分性门控配置（，默认开启） */
  recallGate?: typeof DEFAULT_RECALL_GATE;
  /** 同类总召回次数（算 UCB） */
  totalRecall?: number;
  /** 同类基线成功率 */
  baselineRate?: number;
  /** 打分权重 */
  scoringWeights?: ScoringWeights;
  rerankExec?: RerankExecutor;
  rerankConfig?: RerankConfig;
  sessionId?: string;
  onApprovalNeeded?: (level: RerankLevel, reason: string) => Promise<boolean>;
}

const DEFAULTS = {
  topK: 8, poolSize: 20, useVector: true, useRuleRerank: true, minVectorScore: 0.55,
};

function inferSignals(query: string, candidateCount: number, hits: SearchHit[]): QuerySignals {
  const decisionWords = /哪个|该选|应该|为什么|比较|对比|选型|推荐|好不好|行不行|值不值/;
  const scores = hits.map(h => h.score);
  const spread = scores.length > 1 ? Math.max(...scores) - Math.min(...scores) : 0;
  return {
    length: query.length,
    isDecisionQuery: decisionWords.test(query),
    candidateCount,
    scoreSpread: spread,
  };
}

export interface ScoredHit extends SearchHit {
  /**
   * 同记忆的其他命中 chunk（记忆级聚合 4b-1 保留）。
   * 主条目是分数最高的那个；这里是其余命中——多字段命中的证据。
   */
  memoryHits?: SearchHit[];
  /** 打分明细（便于诊断「为什么这条排前面」） */
  breakdown?: ScoreBreakdown;
}

export async function hybridSearch(
  query: string,
  deps: HybridSearchDeps,
  opts: SearchOptions = {},
): Promise<{ hits: ScoredHit[]; rerank: { level: RerankLevel; note?: string }; scored: boolean }> {
  const o = { ...DEFAULTS, ...opts };
  const cfg = deps.rerankConfig ?? DEFAULT_RERANK_CONFIG;
  const channels: ChannelResult[] = [];

  // 1) BM25 通道
  // 查询词按 idf 保留 top-14（C，仅 BM25 生效——向量通道整串 embed 不拆）
  const bmTerms = deps.fts.filterQueryTerms(tokenize(query), o.queryTopTerms ?? deps.queryTopTerms ?? 14);
  try {
    const bm = deps.fts.search(bmTerms.length ? bmTerms.join(' ') : query, o.poolSize);
    if (bm.length) channels.push({ channel: 'bm25', items: bm });
    else recordFallback('bm25', 'BM25 通道', '无结果', '查询未命中任何片段', false);
  } catch (e) {
    recordFallback('bm25', 'BM25 通道', '禁用', e);
  }

  // 1.5) 召回充分性门控：两轮有界扩检 + 加权 RRF 融合
  let gateNote: string | undefined;
  {
    const gateCfg = deps.recallGate ?? DEFAULT_RECALL_GATE;
    if (gateCfg.enabled && channels.length) {
      const bmIdx = channels.findIndex(x => x.channel === 'bm25');
      if (bmIdx >= 0) {
        const phase0Items = channels[bmIdx].items;
        const phase0Ids = new Set(phase0Items.map(x => x.chunk.id));
        let currentItems = phase0Items;
        const notes: string[] = [];

        for (let round = 0; round < Math.min(2, gateCfg.maxExpandRounds); round++) {
          const cand: GateCandidate[] = currentItems.map((x, i) => ({
            score: x.score,
            hitWords: (x as { hitWords?: string[] }).hitWords,
          }));
          const signals = computeSignals(cand, new Set(bmTerms).size);
          const decision = evaluateRecall(signals, gateCfg);

          if (decision.verdict === 'hopeless') {
            notes.push('无救(' + decision.policy + ')');
            break;
          }
          if (decision.verdict === 'keep') break;

          // 需要扩检（expand1/expand2）：纯本地扩池重召回
          try {
            const expanded = deps.fts.search(
              bmTerms.length ? bmTerms.join(' ') : query, decision.suggestedPool);
            if (expanded.length > currentItems.length) {
              // 原池名次 = 当前名次；新池（phase0 之外的）本地名次从 1 起
              const known = currentItems.map((x, i) => ({
                id: x.chunk.id, localRank: i + 1,
              }));
              const fresh = expanded
                .filter(x => !phase0Ids.has(x.chunk.id))
                .map((x, i) => ({ id: x.chunk.id, localRank: i + 1 }));
              // 本批没有 API 重排阶段（phase0 是纯 BM25），按定稿退化为统一本地名次融合
              const fused = fuseExpansion(known, fresh, false, gateCfg);
              const byId = new Map(expanded.map(x => [x.chunk.id, x]));
              currentItems = fused
                .map(f => byId.get(f.id))
                .filter((x): x is NonNullable<typeof x> => !!x);
              notes.push('扩' + (round + 1) + '(pool' + decision.suggestedPool + ')');
            } else {
              notes.push('扩' + (round + 1) + '无新增');
              break;
            }
          } catch (e) {
            recordFallback('bm25', '召回门控', '扩检失败降级', e);
            break;
          }
        }

        channels[bmIdx] = { channel: 'bm25', items: currentItems };
        if (notes.length) gateNote = notes.join('+') + '/' + RECALL_GATE_POLICY;
      }
    }
  }
  // 2) 向量通道
  if (o.useVector) {
    if (!deps.vector || !deps.embedder) {
      const why = !deps.vector ? '缺少向量库' : '缺少向量模型';
      recordFallback('vector', '向量通道', '仅 BM25', why, false);
    } else {
      try {
        const vec = await deps.embedder.embed(query);
        const vs = await deps.vector.search(vec, o.poolSize);
        const items = vs.filter(v => v.score >= o.minVectorScore).map(v => ({ chunk: v.chunk, score: v.score }));
        if (items.length) channels.push({ channel: 'vector', items });
        else recordFallback('vector', '向量通道', '无有效结果', `全部低于阈值 ${o.minVectorScore}`, false);
      } catch (e) {
        recordFallback('vector', '向量通道', '仅 BM25', e);
      }
    }
  }

  if (!channels.length) {
    recordFallback('bm25', '全部通道', '空结果', '所有召回通道均无结果');
    return { hits: [], rerank: { level: 'none', note: '无召回结果' }, scored: false };
  }

  // 3) RRF 融合
  let hits = rrfFuse(channels, o.poolSize);

  // 4) 规则粗排
  if (o.useRuleRerank && deps.signalsOf) {
    hits = ruleRerank(hits, (h) => deps.signalsOf!(h.chunk.memoryId));
  }

  // 4.5) 记忆级聚合（4b-1）：同记忆多 chunk → 一条，保留全部命中 chunk
  // memoryScore = (Σ chunkScore) / (1 + 0.26×(k-1)) × 命中率乘子
  // 放在完整打分之前——记忆级分才是正确的「相似度分量」输入
  const qTokens = tokenize(query);
  const totalWords = new Set(qTokens).size;
  const groups = aggregateByMemory(hits, {
    totalWords,
    beta: deps.multiChunkBeta,
    hitWordsOf: (h) => (h as { hitWords?: string[] }).hitWords,
  });
  // **真正去重**：每条记忆只保留分数最高的那个 chunk 作为结果条目，
  // 其余命中 chunk 挂到 memoryHits（保留「多字段命中」信号，供展示与判断）。
  hits = groups.map((g) => {
    const top = g.hits[0];
    const rest = g.hits.slice(1);
    return {
      ...top,
      score: g.score,
      ...(rest.length ? { memoryHits: rest } : {}),
    };
  });

  // 4.55) 适用条件回填 + 门禁（纯计算、只降不排除）
  // 先回填到 hit 上：RRF 产出的 hit 不带 applicability，下游工具卡/CLI 依赖它
  if (deps.entryOf) {
    hits = hits.map(h => {
      if (h.applicability !== undefined) return h;
      const app = deps.entryOf!(h.chunk.memoryId, h.chunk.source)?.applicability;
      return app ? { ...h, applicability: app } : h;
    });
  }
  hits = applyApplicabilityGate(hits, query, (h) => h.applicability);

  // 4.6) 查询内归一化（4b-3，D）：min-max / rank-based 双实现 + auto 分派
  // 必须在查询内做——跨查询的绝对分数不可比
  const normStrategy = (deps.normStrategy ?? 'auto') as NormStrategy;
  const norm = normalizeHits(hits, normStrategy, {
    crowdedGap: deps.normCrowdedGap,
    crowdedRatio: deps.normCrowdedRatio,
  });
  hits = norm.hits;

  // 5) 决定档位
  const sig = inferSignals(query, hits.length, hits);
  let level: RerankLevel = decideLevelByModel(sig, cfg);
  const modelLevel = level;
  if (deps.sessionId) level = resolveLevel(deps.sessionId, level, cfg);

  if (needsApproval(level, cfg) && deps.onApprovalNeeded) {
    const ok = await deps.onApprovalNeeded(level, `${level} 重排会产生额外成本`);
    if (!ok) {
      recordFallback('rerank', level, cfg.defaultLevel, '用户拒绝审批', false);
      level = cfg.defaultLevel;
    }
  }

  // 6.5) 完整打分：把重要度、强度、需求分、UCB 都算进去
  // 只有调用方提供了 entryOf 才启用（否则退回 RRF 分数）
  let scored = false;
  let scoredHits: ScoredHit[] = hits.map(h => ({ ...h }));
  if (deps.entryOf) {
    scored = true;
    scoredHits = hits.map(h => {
      const entry = deps.entryOf!(h.chunk.memoryId, h.chunk.source);
      const breakdown = computeScore(h.score, entry, {
        totalRecall: deps.totalRecall,
        baselineRate: deps.baselineRate,
        weights: deps.scoringWeights ?? DEFAULT_SCORING_WEIGHTS,
      });
      return { ...h, score: breakdown.total, breakdown };
    });
    scoredHits.sort((a, b) => b.score - a.score);
  }

  // 6.6) 重排：用 reranker 分数替换「相似度分量」，重算总分
  // 顺序很重要 —— 必须在完整打分之后，否则分数会被冲掉
  let rerankNote: string | undefined;
  let rerankLevel: RerankLevel = 'none';
  // 只有配置允许 cross 档，且提供了执行器，才真的跑重排
  const crossAllowed = cfg.maxLevel === 'cross' || cfg.maxLevel === 'llm';
  if (deps.rerankExec && deps.rerankExec.crossRerank && crossAllowed) {
    try {
      const before = scoredHits.map(h => h.chunk.id);
      const reranked = await deps.rerankExec.crossRerank!(query, scoredHits);
      if (reranked.length) {
        // 建立 id → reranker 分数
        const rmap = new Map(reranked.map((h, i) => [h.chunk.id, { score: h.score, rank: i }]));
        // 归一化 reranker 分数到 0~1（用最大最小）
        const rawScores = [...rmap.values()].map(v => v.score);
        const mx = Math.max(...rawScores, 1e-9);
        const mn = Math.min(...rawScores, 0);
        const span = mx - mn || 1;

        scoredHits = scoredHits.map(h => {
          const r = rmap.get(h.chunk.id);
          if (!r) return h;
          const normSim = (r.score - mn) / span;   // 归一化到 0~1
          const entry = deps.entryOf!(h.chunk.memoryId, h.chunk.source);
          const nb = computeScore(normSim, entry, {
            totalRecall: deps.totalRecall,
            baselineRate: deps.baselineRate,
            weights: deps.scoringWeights ?? DEFAULT_SCORING_WEIGHTS,
          });
          return { ...h, score: nb.total, breakdown: nb };
        });
        scoredHits.sort((a, b) => b.score - a.score);
        rerankLevel = 'cross';
      }
    } catch (e) {
      recordFallback('rerank', 'cross-encoder', '保持原序', e);
    }
  }

  // 7) 校验文件存在 + Top-K
  const final = scoredHits
    .map(h => ({ ...h, fileExists: existsSync(join(deps.memoryRoot, h.chunk.source)) }))
    .filter(h => h.fileExists)
    .slice(0, o.topK);

  const ghost = hits.filter(h => !existsSync(join(deps.memoryRoot, h.chunk.source))).length;
  if (ghost > 0) {
    recordFallback('store', '检索结果', `剔除 ${ghost} 条幽灵条目`, '文件已不存在，索引待清理');
  }

  return { hits: final, rerank: { level: rerankLevel !== 'none' ? rerankLevel : level, note: rerankNote ?? gateNote }, scored };
}
