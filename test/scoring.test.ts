import { describe, it, expect } from 'vitest';
import {
  computeUtility, computeExploration, computeStrength, computeScore, rankByScore,
  DEFAULT_SCORING_WEIGHTS,
} from '../src/core/search/scoring.js';
import type { MemoryEntry } from '../src/core/types/index.js';

function mkEntry(over: Partial<MemoryEntry> = {}): Partial<MemoryEntry> {
  return {
    type: 'decision', layer: 'project', importance: 0.8,
    updated: new Date().toISOString().slice(0, 10),
    trust: 'user_stated', recallCount: 10, successCount: 8,
    ...over,
  };
}

describe('computeUtility 需求分', () => {
  it('成功率高于基线为正', () => {
    expect(computeUtility(10, 9, 0.7)).toBeCloseTo(0.2, 5);
  });
  it('成功率低于基线为负', () => {
    expect(computeUtility(10, 5, 0.7)).toBeCloseTo(-0.2, 5);
  });
  it('等于基线为 0', () => {
    expect(computeUtility(10, 7, 0.7)).toBeCloseTo(0, 5);
  });
  it('无召回记录时为 0（中性，不是惩罚）', () => {
    expect(computeUtility(0, 0, 0.7)).toBe(0);
  });
  it('结果被夹在 -1~1', () => {
    expect(computeUtility(10, 10, 0)).toBe(1);
    expect(computeUtility(10, 0, 1)).toBe(-1);
  });
});

describe('computeExploration UCB', () => {
  it('没用过的条目探索分最高', () => {
    const fresh = computeExploration(0, 100);
    const used = computeExploration(50, 100);
    expect(fresh).toBeGreaterThan(used);
  });

  it('用得越多探索分越低', () => {
    const a = computeExploration(1, 100);
    const b = computeExploration(10, 100);
    const c = computeExploration(100, 100);
    expect(a).toBeGreaterThan(b);
    expect(b).toBeGreaterThan(c);
  });

  it('总召回越多，探索项整体越高', () => {
    expect(computeExploration(5, 1000)).toBeGreaterThan(computeExploration(5, 10));
  });

  it('系数可配置', () => {
    const a = computeExploration(0, 100, 0.3);
    const b = computeExploration(0, 100, 0.15);
    expect(a).toBeCloseTo(b * 2, 5);
  });
});

describe('computeStrength 强度', () => {
  it('刚更新的记忆强度高', () => {
    const s = computeStrength(mkEntry());
    expect(s).toBeGreaterThan(0.6);
  });

  it('很久没更新的强度低', () => {
    const old = new Date(Date.now() - 1000 * 86400000).toISOString().slice(0, 10);
    const s = computeStrength(mkEntry({ updated: old }));
    expect(s).toBeLessThan(0.3);
  });

  it('重要度高时强度更高', () => {
    const hi = computeStrength(mkEntry({ importance: 0.95 }));
    const lo = computeStrength(mkEntry({ importance: 0.2 }));
    expect(hi).toBeGreaterThan(lo);
  });

  it('全局比项目衰减慢', () => {
    const old = new Date(Date.now() - 500 * 86400000).toISOString().slice(0, 10);
    const g = computeStrength(mkEntry({ updated: old, layer: 'global' }));
    const p = computeStrength(mkEntry({ updated: old, layer: 'project' }));
    expect(g).toBeGreaterThan(p);
  });

  it('永不归零', () => {
    const ancient = '2000-01-01';
    expect(computeStrength(mkEntry({ updated: ancient }))).toBeGreaterThan(0);
  });
});

describe('computeScore 完整打分', () => {
  it('总分是各分量合成', () => {
    const b = computeScore(1.0, mkEntry());
    expect(b.total).toBeGreaterThan(0);
    expect(b.similarity).toBeCloseTo(0.33, 2);
  });

  it('相似度高 → 总分高', () => {
    const hi = computeScore(1.0, mkEntry());
    const lo = computeScore(0.2, mkEntry());
    expect(hi.total).toBeGreaterThan(lo.total);
  });

  it('重要度高 + 新鲜 → 比重要度低的排前', () => {
    const fresh = computeScore(0.8, mkEntry({ importance: 0.95 }));
    const stale = computeScore(0.8, mkEntry({ importance: 0.2 }));
    expect(fresh.total).toBeGreaterThan(stale.total);
  });

  it('强度参与打分：同样重要度，新的胜过旧的', () => {
    const old = new Date(Date.now() - 800 * 86400000).toISOString().slice(0, 10);
    const now = computeScore(0.8, mkEntry());
    const past = computeScore(0.8, mkEntry({ updated: old }));
    expect(now.strength).toBeGreaterThan(past.strength);
    expect(now.total).toBeGreaterThan(past.total);
  });

  it('需求分参与打分：用得好的胜过用得差的', () => {
    const good = computeScore(0.8, mkEntry({ recallCount: 10, successCount: 10 }), { baselineRate: 0.7 });
    const bad = computeScore(0.8, mkEntry({ recallCount: 10, successCount: 3 }), { baselineRate: 0.7 });
    expect(good.utility).toBeGreaterThan(bad.utility);
    expect(good.total).toBeGreaterThan(bad.total);
  });

  it('UCB 让新记忆有机会：零召回的条目不被压死', () => {
    const fresh = computeScore(0.8, mkEntry({ recallCount: 0, successCount: 0 }));
    const veteran = computeScore(0.8, mkEntry({ recallCount: 100, successCount: 75 }), { totalRecall: 1000 });
    expect(fresh.exploration).toBeGreaterThan(veteran.exploration);
  });

  it('冲突惩罚降低总分', () => {
    const clean = computeScore(0.8, mkEntry({ conflictSeenCount: 0 }));
    const conflicted = computeScore(0.8, mkEntry({ conflictSeenCount: 3 }));
    expect(conflicted.total).toBeLessThan(clean.total);
  });

  it('冲突惩罚有封底（不会归零）', () => {
    const b = computeScore(0.8, mkEntry({ conflictSeenCount: 100 }));
    expect(b.total).toBeGreaterThan(0);
  });

  it('来源可信影响总分', () => {
    const u = computeScore(0.8, mkEntry({ trust: 'user_stated' }));
    const e = computeScore(0.8, mkEntry({ trust: 'external_copied' }));
    expect(u.trust).toBeGreaterThan(e.trust);
  });

  it('没有元数据时用中性值不崩', () => {
    const b = computeScore(0.8, undefined);
    expect(b.total).toBeGreaterThan(0);
    expect(Number.isFinite(b.total)).toBe(true);
  });
});

describe('rankByScore 排序', () => {
  it('按总分降序', () => {
    const items = [
      { id: 'a', breakdown: { total: 0.3 } },
      { id: 'b', breakdown: { total: 0.9 } },
      { id: 'c', breakdown: { total: 0.6 } },
    ] as any[];
    expect(rankByScore(items).map((x: any) => x.id)).toEqual(['b', 'c', 'a']);
  });
});

describe('权重可配置', () => {
  it('改权重会改变排序', () => {
    const entry = mkEntry({ importance: 0.95 });
    // 默认权重
    const def = computeScore(0.5, entry);
    // 只留相似度
    const simOnly = computeScore(0.5, entry, {
      weights: { ...DEFAULT_SCORING_WEIGHTS, utility: 0, strength: 0, trust: 0, exploration: 0 },
    });
    expect(def.total).not.toBeCloseTo(simOnly.total, 3);
  });
});
