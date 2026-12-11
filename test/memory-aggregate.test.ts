import { describe, it, expect } from 'vitest';
import {
  aggregateByMemory, hitRatioMultiplier, memoryKeyOf,
  MULTI_CHUNK_BETA, HIT_RATIO_FLOOR, HIT_RATIO_CEIL,
} from '../src/core/search/memory-aggregate.js';
import type { SearchHit } from '../src/core/types/index.js';

/** 造一个 chunk 命中 */
function hit(memoryId: string, score: number, words?: string[]): SearchHit {
  return {
    chunk: { id: memoryId + ':' + score, source: memoryId + '.md', heading: 'h', headingLevel: 2, startLine: 1, endLine: 2, content: '内容', contentHash: 'x', memoryId },
    score,
    ...(words ? { hitWords: words } : {}),
  } as SearchHit;
}

describe('记忆级聚合 4b-1', () => {
  it('常量：β=0.26，命中率乘子区间 0.70~1.30', () => {
    expect(MULTI_CHUNK_BETA).toBe(0.26);
    expect(HIT_RATIO_FLOOR).toBe(0.70);
    expect(HIT_RATIO_CEIL).toBe(1.30);
  });

  it('记忆标识优先 memoryId，退化用 source', () => {
    expect(memoryKeyOf({ memoryId: 'm1', source: 'a.md' })).toBe('m1');
    expect(memoryKeyOf({ source: 'a.md' })).toBe('a.md');
  });

  it('同记忆多 chunk 合成一条，k=1 不惩罚', () => {
    const g = aggregateByMemory([hit('m1', 0.5)]);
    expect(g).toHaveLength(1);
    expect(g[0].score).toBeCloseTo(0.5, 6);
    expect(g[0].chunkCount).toBe(1);
  });

  it('k=2 时除法惩罚：0.745/(1+0.26) = 0.590', () => {
    const g = aggregateByMemory([hit('m1', 0.535), hit('m1', 0.210)]);
    expect(g).toHaveLength(1);
    expect(g[0].score).toBeCloseTo(0.745 / (1 + 0.26), 6);
    expect(g[0].chunkCount).toBe(2);
  });

  it('k=3 时惩罚更重：0.745/(1+0.26×2)', () => {
    const g = aggregateByMemory([hit('m1', 0.288), hit('m1', 0.247), hit('m1', 0.210)]);
    expect(g[0].score).toBeCloseTo(0.745 / (1 + 0.26 * 2), 6);
    expect(g[0].chunkCount).toBe(3);
  });

  it('不同记忆各成一条，按记忆级分降序', () => {
    const g = aggregateByMemory([
      hit('m1', 0.5), hit('m1', 0.2),
      hit('m2', 0.4),
    ]);
    expect(g).toHaveLength(2);
    expect(g[0].memoryKey).toBe('m1');
    expect(g[1].memoryKey).toBe('m2');
  });

  it('保留全部命中 chunk（方案A：多字段命中信号不丢）', () => {
    const g = aggregateByMemory([hit('m1', 0.5), hit('m1', 0.2), hit('m1', 0.1)]);
    expect(g[0].hits).toHaveLength(3);
    // 组内按分数降序
    expect(g[0].hits[0].score).toBeCloseTo(0.5, 6);
  });

  it('命中率乘子：单词查询（n_total=1）不生效', () => {
    expect(hitRatioMultiplier(1, 1)).toBe(1.0);
  });

  it('命中率乘子：ratio=0.5 处恰好 ×1.00（内建中点）', () => {
    expect(hitRatioMultiplier(1, 2)).toBeCloseTo(1.0, 6);
  });

  it('命中率乘子：全命中 ×1.30，零命中 ×0.70', () => {
    expect(hitRatioMultiplier(2, 2)).toBeCloseTo(1.30, 6);
    expect(hitRatioMultiplier(0, 2)).toBeCloseTo(0.70, 6);
  });

  it('命中率乘子被 clamp 在 [0.70, 1.30]', () => {
    expect(hitRatioMultiplier(5, 2)).toBeLessThanOrEqual(1.30);
    expect(hitRatioMultiplier(0, 5)).toBeGreaterThanOrEqual(0.70);
  });

  it('聚合时应用命中率乘子（n_hit 由命中词并集算出）', () => {
    // 两条 chunk 分别命中 pnpm 与 npm → 并集 2 词
    const g = aggregateByMemory(
      [hit('m1', 0.5, ['pnpm']), hit('m1', 0.2, ['npm'])],
      { totalWords: 2, hitWordsOf: (h) => h.hitWords },
    );
    const base = 0.7 / (1 + 0.26);
    expect(g[0].score).toBeCloseTo(base * 1.30, 6);   // 两词全命中 → ×1.30
    expect(g[0].hitWords).toBe(2);
  });

  it('无命中词信息时 n_hit 退化为 chunk 数（保守，不高估）', () => {
    const g = aggregateByMemory(
      [hit('m1', 0.5), hit('m1', 0.2)],
      { totalWords: 2, hitWordsOf: () => undefined },
    );
    expect(g[0].hitWords).toBe(2);
  });
});
