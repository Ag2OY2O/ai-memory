import { describe, it, expect, beforeEach } from 'vitest';
import {
  applyRerank, decideLevelByModel, requestEscalation, resolveLevel, needsApproval,
  DEFAULT_RERANK_CONFIG, type RerankExecutor,
} from '../src/core/search/rerank.js';
import { clearFallbacks, recentFallbacks } from '../src/core/log.js';
import type { Chunk, SearchHit } from '../src/core/types/index.js';

function mkHit(id: string, score: number): SearchHit {
  const chunk: Chunk = { id, source: 'a.md', heading: 'h', headingLevel: 2, startLine: 1, endLine: 2, content: 'c', contentHash: 'x' };
  return { chunk, score, channels: [], fileExists: true };
}

beforeEach(() => clearFallbacks());

describe('档位判定', () => {
  it('候选很少时用 none', () => {
    const l = decideLevelByModel({ length: 5, isDecisionQuery: false, candidateCount: 2, scoreSpread: 0.5 }, DEFAULT_RERANK_CONFIG);
    expect(l).toBe('none');
  });

  it('决策类+候选多+分数接近 → 升到 cross', () => {
    const l = decideLevelByModel({ length: 10, isDecisionQuery: true, candidateCount: 12, scoreSpread: 0.01 }, DEFAULT_RERANK_CONFIG);
    expect(l).toBe('cross');
  });

  it('长查询+候选多 → 升到 cross', () => {
    const l = decideLevelByModel({ length: 40, isDecisionQuery: false, candidateCount: 20, scoreSpread: 0.5 }, DEFAULT_RERANK_CONFIG);
    expect(l).toBe('cross');
  });

  it('不允许模型自主时使用默认档', () => {
    const cfg = { ...DEFAULT_RERANK_CONFIG, allowModelEscalation: false };
    const l = decideLevelByModel({ length: 40, isDecisionQuery: true, candidateCount: 20, scoreSpread: 0 }, cfg);
    expect(l).toBe(cfg.defaultLevel);
  });

  it('不越过 maxLevel 上限', () => {
    const cfg = { ...DEFAULT_RERANK_CONFIG, maxLevel: 'rule' as const };
    const l = decideLevelByModel({ length: 40, isDecisionQuery: true, candidateCount: 20, scoreSpread: 0 }, cfg);
    expect(l).toBe('rule');
  });
});

describe('审批判定', () => {
  it('超过阈值需审批', () => {
    expect(needsApproval('cross', { ...DEFAULT_RERANK_CONFIG, approvalThreshold: 'rule' })).toBe(true);
  });
  it('低于阈值不需审批', () => {
    expect(needsApproval('rule', { ...DEFAULT_RERANK_CONFIG, approvalThreshold: 'cross' })).toBe(false);
  });
});

describe('提权机制', () => {
  it('允许时可提权', () => {
    const r = requestEscalation('s1', 'cross', '决策查询', 'rule', DEFAULT_RERANK_CONFIG);
    expect(r.escalated).toBe(true);
    expect(r.level).toBe('cross');
  });

  it('禁止时不可提权', () => {
    const cfg = { ...DEFAULT_RERANK_CONFIG, allowPrivilegeEscalation: false };
    const r = requestEscalation('s2', 'cross', 'x', 'rule', cfg);
    expect(r.escalated).toBe(false);
  });

  it('超上限拒绝提权', () => {
    const cfg = { ...DEFAULT_RERANK_CONFIG, maxLevel: 'vector' as const };
    const r = requestEscalation('s3', 'llm', 'x', 'rule', cfg);
    expect(r.escalated).toBe(false);
  });

  it('提权在 TTL 内有效', () => {
    requestEscalation('s4', 'cross', 'x', 'rule', DEFAULT_RERANK_CONFIG);
    expect(resolveLevel('s4', 'rule', DEFAULT_RERANK_CONFIG)).toBe('cross');
  });

  it('提权过期后回落', () => {
    const cfg = { ...DEFAULT_RERANK_CONFIG, escalationTtlMs: 0 };
    requestEscalation('s5', 'cross', 'x', 'rule', cfg);
    expect(resolveLevel('s5', 'rule', cfg)).toBe('rule');
  });
});

describe('重排执行与降级', () => {
  const hits = [mkHit('A', 1), mkHit('B', 0.5)];

  it('none 不做任何事', async () => {
    const r = await applyRerank('none', 'q', hits, {});
    expect(r.appliedLevel).toBe('none');
    expect(r.hits).toBe(hits);
  });

  it('cross 有执行器时生效', async () => {
    const exec: RerankExecutor = {
      crossRerank: async (_q, hs) => [...hs].reverse(),
    };
    const r = await applyRerank('cross', 'q', hits, exec);
    expect(r.appliedLevel).toBe('cross');
    expect(r.hits[0].chunk.id).toBe('B');
  });

  it('cross 无执行器时回落到 rule 并记日志', async () => {
    const r = await applyRerank('cross', 'q', hits, {});
    expect(r.appliedLevel).toBe('rule');
    expect(r.note).toContain('不可用');
  });

  it('llm 无执行器时有 cross 则回落 cross', async () => {
    const exec: RerankExecutor = { crossRerank: async (_q, hs) => hs };
    const r = await applyRerank('llm', 'q', hits, exec);
    expect(r.appliedLevel).toBe('cross');
    expect(recentFallbacks().some(e => e.from === 'llm' && e.to === 'cross')).toBe(true);
  });

  it('执行器抛错时回落 rule 并留痕', async () => {
    const exec: RerankExecutor = { crossRerank: async () => { throw new Error('boom'); } };
    const r = await applyRerank('cross', 'q', hits, exec);
    expect(r.appliedLevel).toBe('rule');
    expect(recentFallbacks().some(e => e.component === 'rerank')).toBe(true);
  });
});
