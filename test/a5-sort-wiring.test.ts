import { describe, it, expect } from 'vitest';
import { computeScore, computeExplorationA5 } from '../src/core/search/scoring.js';
import { applyArchiveWeight } from '../src/core/organize/archiver.js';
import { DEFAULT_ORGANIZE_CONFIG } from '../src/core/organize/config.js';
import type { MemoryEntry } from '../src/core/types/index.js';

const now = new Date('2026-11-27T00:00:00Z').getTime();
function mk(over: Partial<MemoryEntry> = {}): Partial<MemoryEntry> {
  return {
    type: 'state', layer: 'project', importance: 0.5, trust: 'user_stated',
    updated: '2026-11-27', recallCount: 5, successCount: 3, ...over,
  };
}

describe('A5 排序接线：探索分双通道', () => {
  it('无 created → computeExplorationA5 返回 null（回退旧 UCB）', () => {
    expect(computeExplorationA5(mk(), now)).toBeNull();
  });
  it('有 created → 走 E_b/E_s，返回 0~0.18', () => {
    const s = computeExplorationA5(mk({ created: '2026-11-27' }), now);
    expect(s).not.toBeNull();
    expect(s!).toBeGreaterThan(0);
    expect(s!).toBeLessThanOrEqual(0.18);
  });
  it('无 A5 字段的打分走 legacy，不破坏存量', () => {
    const b = computeScore(0.8, mk(), { now });
    expect(b.explorationSource).toBe('legacy');
  });
  it('有 created 的打分走 a5', () => {
    const b = computeScore(0.8, mk({ created: '2026-11-27' }), { now });
    expect(b.explorationSource).toBe('a5');
  });
  it('沉睡老记忆的探索分高于刚出生（E_s 翻身 > E_b 头彩尾巴）', () => {
    const fresh = computeExplorationA5(mk({ created: '2026-11-27', lastInjectedAt: '2026-11-27' }), now)!;
    const old = computeExplorationA5(mk({ created: '2025-01-01', lastInjectedAt: '2025-01-01' }), now)!;
    expect(old).toBeGreaterThan(fresh);
  });
});

describe('A5 排序接线：归档翻身阶梯', () => {
  const base = 1.0;
  it('无票数 → 回退固定 0.36', () => {
    expect(applyArchiveWeight(base, DEFAULT_ORGANIZE_CONFIG)).toBeCloseTo(0.36, 6);
  });
  it('0/1/2 票 → 0.36/0.68/0.86', () => {
    expect(applyArchiveWeight(base, DEFAULT_ORGANIZE_CONFIG, 0)).toBeCloseTo(0.36, 6);
    expect(applyArchiveWeight(base, DEFAULT_ORGANIZE_CONFIG, 1)).toBeCloseTo(0.68, 6);
    expect(applyArchiveWeight(base, DEFAULT_ORGANIZE_CONFIG, 2)).toBeCloseTo(0.86, 6);
  });
  it('3 票转正 → 权重 1.0', () => {
    expect(applyArchiveWeight(base, DEFAULT_ORGANIZE_CONFIG, 3)).toBe(1);
  });
  it('棘轮：票数不减时权重不降', () => {
    expect(applyArchiveWeight(base, DEFAULT_ORGANIZE_CONFIG, 2)).toBeGreaterThan(applyArchiveWeight(base, DEFAULT_ORGANIZE_CONFIG, 0));
  });
});
