import { describe, it, expect } from 'vitest';
import { FtsIndex } from '../src/core/index/fts-lite.js';
import {
  normalizeScores, minMaxNormalize, rankNormalize, normalizeHits,
  DEFAULT_CROWDED_GAP, DEFAULT_CROWDED_RATIO,
} from '../src/core/search/normalize.js';
import type { SearchHit, Chunk } from '../src/core/types/index.js';

function chunk(id: string, content: string): Chunk {
  return {
    id, source: id + '.md', heading: 'h', headingLevel: 2,
    startLine: 1, endLine: 2, content, contentHash: 'x',
  };
}

describe('4b-2 查询词 idf 过滤（C）', () => {
  it('全局 df 统计：词出现在多少片段', () => {
    const fts = new FtsIndex(':memory:');
    fts.upsertMany([
      { ...chunk('a', 'pnpm 迁移'), id: 'a' },
      { ...chunk('b', 'pnpm 更快'), id: 'b' },
      { ...chunk('c', 'npm 迁移'), id: 'c' },
    ]);
    // pnpm 出现在 2 个片段，npm 出现在 1 个
    expect(fts.idf('pnpm')).toBeLessThan(fts.idf('npm'));
    expect(fts.docCount).toBe(3);
  });

  it('不存在的词 idf 最高（未登录词最稀有）', () => {
    const fts = new FtsIndex(':memory:');
    fts.upsert({ ...chunk('a', '常见词'), id: 'a' });
    expect(fts.docCount).toBe(1);
    expect(fts.idf('从未出现')).toBeGreaterThan(fts.idf('常见词'));
  });

  it('词数不超过上限时全部保留', () => {
    const fts = new FtsIndex(':memory:');
    fts.upsert({ ...chunk('a', 'pnpm'), id: 'a' });
    const terms = ['pnpm', 'npm', 'yarn'];
    expect(fts.filterQueryTerms(terms, 14)).toEqual(terms);
  });

  it('超上限时按 idf 保留 top-N（低 idf 的常见词被丢弃）', () => {
    const fts = new FtsIndex(':memory:');
    // 建 10 条都含「常见」——它 idf 最低
    const rows = [];
    for (let i = 0; i < 10; i++) {
      rows.push({ ...chunk('c' + i, '常见 pnpm' + i), id: 'c' + i });
    }
    fts.upsertMany(rows);
    const terms = ['常见', 'pnpm', 'npm', 'yarn', 'pnpm0'];
    const kept = fts.filterQueryTerms(terms, 2);
    expect(kept.length).toBe(2);
    expect(kept).not.toContain('常见');
  });

  it('过滤结果保持原顺序', () => {
    const fts = new FtsIndex(':memory:');
    fts.upsert({ ...chunk('a', '罕见词 pnpm'), id: 'a' });
    const kept = fts.filterQueryTerms(['pnpm', '罕见词'], 1);
    expect(kept[0]).toBe('pnpm');
  });

  it('idf 相同的词按词本身排序（确定性）', () => {
    const fts = new FtsIndex(':memory:');
    fts.upsert({ ...chunk('a', 'aaa bbb'), id: 'a' });
    // aaa 与 bbb 都只出现 1 次 -> idf 相同 -> 按词本身排序，aaa 在前
    const kept = fts.filterQueryTerms(['bbb', 'aaa'], 1);
    expect(kept).toEqual(['aaa']);
  });
});

describe('4b-3 查询内归一化（D）', () => {
  it('min-max：映射到 0~1', () => {
    expect(minMaxNormalize([10, 5, 0])).toEqual([1, 0.5, 0]);
  });

  it('min-max 的 span=0 保护：全同分不产生 NaN', () => {
    const out = minMaxNormalize([3, 3, 3]);
    expect(out.every((v) => Number.isFinite(v))).toBe(true);
    expect(out).toEqual([1, 1, 1]);
  });

  it('rank-based：按名次递减', () => {
    const out = rankNormalize([5, 4, 3], 3);
    expect(out[0]).toBeCloseTo(1, 6);
    expect(out[1]).toBeCloseTo(2 / 3, 6);
    expect(out[2]).toBeCloseTo(1 / 3, 6);
  });

  it('auto：候选 < 4 用 rank', () => {
    const r = normalizeScores([10, 9, 8], 'auto');
    expect(r.strategy).toBe('rank');
    expect(r.values[0]).toBe(1);
  });

  it('auto：两条候选用 rank（结构失真优先）', () => {
    const r = normalizeScores([10, 3], 'auto');
    expect(r.strategy).toBe('rank');
    // rank 公式：1 - (rank-1)/候选数 -> [1, 0.5]
    expect(r.values[0]).toBeCloseTo(1, 6);
    expect(r.values[1]).toBeCloseTo(0.5, 6);
  });

  it('min-max：两条候选变成 [1, 0]（规格说的结构失真形态）', () => {
    // 这正是 auto 要避开的情况：min-max 会把第二条压成 0
    expect(minMaxNormalize([10, 3])).toEqual([1, 0]);
  });


  it('auto：区分度可用时用 min-max（保信息）', () => {
    // 归一化后相邻间距都 >= 0.02 -> 不拥挤 -> min-max
    const r = normalizeScores([100, 75, 50, 25], 'auto');
    expect(r.strategy).toBe('minmax');
    expect(r.values[0]).toBe(1);
    expect(r.values[3]).toBe(0);
  });

  it('auto：全同分（span=0）用 rank 避免除零', () => {
    const r = normalizeScores([5, 5, 5, 5], 'auto');
    expect(r.strategy).toBe('rank');
    expect(r.values.every((v) => Number.isFinite(v))).toBe(true);
  });

  it('配置锁定：minmax / rank 强制生效', () => {
    expect(normalizeScores([10, 1, 0, 0], 'minmax').strategy).toBe('minmax');
    expect(normalizeScores([10, 1, 0, 0], 'rank').strategy).toBe('rank');
  });

  it('拥挤阈值默认值：间距 0.02、占比 0.5', () => {
    expect(DEFAULT_CROWDED_GAP).toBe(0.02);
    expect(DEFAULT_CROWDED_RATIO).toBe(0.5);
  });

  it('normalizeHits 保持原顺序并替换分数', () => {
    const hits = [
      { chunk: chunk('a', 'x'), score: 10 } as SearchHit,
      { chunk: chunk('b', 'y'), score: 0 } as SearchHit,
    ];
    const r = normalizeHits(hits, 'minmax');
    expect(r.hits[0].score).toBe(1);
    expect(r.hits[1].score).toBe(0);
    expect(r.hits[0].chunk.id).toBe('a');
  });

  it('空候选不报错', () => {
    const r = normalizeScores([], 'auto');
    expect(r.values).toEqual([]);
  });
});
