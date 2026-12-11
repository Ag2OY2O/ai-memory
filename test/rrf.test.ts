import { describe, it, expect } from 'vitest';
import { rrfFuse, ruleRerank, DEFAULT_RANK_WEIGHTS } from '../src/core/search/rrf.js';
import type { Chunk, SearchHit } from '../src/core/types/index.js';

function mkChunk(id: string): Chunk {
  return { id, source: 'a.md', heading: 'h', headingLevel: 2, startLine: 1, endLine: 2, content: 'c', contentHash: 'x' };
}
function mkHits(ids: string[]): SearchHit[] {
  return ids.map((id, i) => ({ chunk: mkChunk(id), score: 1 / (i + 1), channels: [], fileExists: true }));
}

describe('RRF 融合', () => {
  it('两路都出现的条目排最前', () => {
    const r = rrfFuse([
      { channel: 'bm25', items: [{ chunk: mkChunk('A'), score: 10 }, { chunk: mkChunk('B'), score: 8 }, { chunk: mkChunk('C'), score: 6 }] },
      { channel: 'vec', items: [{ chunk: mkChunk('C'), score: 0.9 }, { chunk: mkChunk('A'), score: 0.8 }] },
    ], 10);
    // A 在两路都有（rank1 + rank2），C 也在两路（rank3 + rank1）
    expect(['A', 'C']).toContain(r[0].chunk.id);
    expect(r.map(x => x.chunk.id)).toContain('B');
  });

  it('只看排名不看原始分数（分数差异不影响）', () => {
    const r1 = rrfFuse([{ channel: 'a', items: [{ chunk: mkChunk('X'), score: 1000 }, { chunk: mkChunk('Y'), score: 1 }] }], 10);
    const r2 = rrfFuse([{ channel: 'a', items: [{ chunk: mkChunk('X'), score: 2 }, { chunk: mkChunk('Y'), score: 1 }] }], 10);
    expect(r1.map(x => x.chunk.id)).toEqual(r2.map(x => x.chunk.id));
  });

  it('记录来源通道', () => {
    const r = rrfFuse([
      { channel: 'bm25', items: [{ chunk: mkChunk('A'), score: 1 }] },
      { channel: 'vec', items: [{ chunk: mkChunk('A'), score: 1 }] },
    ], 10);
    expect(r[0].channels).toContain('bm25');
    expect(r[0].channels).toContain('vec');
  });

  it('limit 生效', () => {
    const items = Array.from({ length: 20 }, (_, i) => ({ chunk: mkChunk(`c${i}`), score: 1 }));
    expect(rrfFuse([{ channel: 'a', items }], 5).length).toBe(5);
  });

  it('空输入返回空', () => {
    expect(rrfFuse([], 10)).toEqual([]);
  });
});

describe('规则粗排', () => {
  const base = mkHits(['A', 'B', 'C']);

  it('重要度高者靠前（基础分相同时）', () => {
    const same = mkHits(['A', 'B', 'C']);
    same.forEach(h => h.score = 0.5);  // 打平检索分数，只看规则
    const out = ruleRerank(same, (h) => ({ importance: h.chunk.id === 'C' ? 1 : 0 }));
    expect(out[0].chunk.id).toBe('C');
  });

  it('检索分数明显更高时仍能胜出（规则不碾压相关性）', () => {
    const hits = mkHits(['A', 'B']);
    hits[0].score = 1.0;   // A 检索分最高
    hits[1].score = 0.1;   // B 检索分低但重要度高
    const out = ruleRerank(hits, (h) => ({ importance: h.chunk.id === 'B' ? 1 : 0 }));
    expect(out[0].chunk.id).toBe('A');
  });

  it('来源可信 user_stated 优于 external_copied', () => {
    const same = mkHits(['A', 'B']);
    same[0].score = same[1].score; // 打平基础分
    const out = ruleRerank(same, (h) => ({ trust: h.chunk.id === 'A' ? 'external_copied' : 'user_stated' }));
    expect(out[0].chunk.id).toBe('B');
  });

  it('冲突次数扣分', () => {
    const same = mkHits(['A', 'B']);
    same.forEach(h => h.score = 0.5);
    const out = ruleRerank(same, (h) => ({ conflictSeenCount: h.chunk.id === 'A' ? 3 : 0 }));
    expect(out[0].chunk.id).toBe('B');
  });

  it('新鲜度：较新者加分', () => {
    const same = mkHits(['A', 'B']);
    same.forEach(h => h.score = 0.5);
    const now = new Date().toISOString().slice(0, 10);
    const old = '2020-01-01';
    const out = ruleRerank(same, (h) => ({ updated: h.chunk.id === 'A' ? old : now }));
    expect(out[0].chunk.id).toBe('B');
  });

  it('权重可调', () => {
    const same = mkHits(['A', 'B']);
    same.forEach(h => h.score = 0.5);
    const out = ruleRerank(
      same,
      (h) => ({ importance: h.chunk.id === 'A' ? 1 : 0, trust: h.chunk.id === 'A' ? 'external_copied' : 'user_stated' }),
      { ...DEFAULT_RANK_WEIGHTS, importance: 10, trust: 0 },
    );
    expect(out[0].chunk.id).toBe('A');
  });
});
