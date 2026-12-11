import { describe, it, expect } from 'vitest';
import {
  EXPLORATION_DEFAULTS, birthBonus, sleepBonus, explorationScore, explorationCeiling, explorationDefaults,
  IMPORTANCE_LOG_DEFAULTS, netEvidence, importanceDelta, applyDelta, eventsForDelta, importanceLogDefaults,
  LADDER_DEFAULTS, ladderVerdict, bumpCount, ladderSteps, ladderDefaults,
  checkConsistency, consistencySummary, isArchivedPath,
} from '../src/core/index.js';
import { parseMemoryFile, serializeMemory } from '../src/core/store/markdown.js';
import type { MemoryEntry } from '../src/core/types/index.js';

describe('A5-3 探索双通道（ 第3条）', () => {
  const p = explorationDefaults();
  it('E_b 出生峰值 0.12，只降不升', () => {
    expect(birthBonus(0, p)).toBeCloseTo(0.12, 3);
    expect(birthBonus(20, p)).toBeCloseTo(0.06, 3);   // 20 天半衰
    expect(birthBonus(100, p)).toBeCloseTo(0.02, 3);
    expect(birthBonus(30, p)).toBeLessThan(birthBonus(10, p));
  });
  it('E_s 基线归零，只升不降，渐近 0.18', () => {
    expect(sleepBonus(0, p)).toBeCloseTo(0, 6);
    expect(sleepBonus(50, p)).toBeCloseTo(0.09, 3);   // 50 天半程
    expect(sleepBonus(1000, p)).toBeLessThan(0.18);
    expect(sleepBonus(20, p)).toBeGreaterThan(sleepBonus(5, p));
  });
  it('总顶 ≤ 0.18，且新人/沉睡者取较大者', () => {
    expect(explorationCeiling(p)).toBeCloseTo(0.18, 6);
    const young = explorationScore(0, 0, p);
    expect(young.total).toBeCloseTo(young.birth, 6);
    const old = explorationScore(365, 365, p);
    expect(old.total).toBeCloseTo(old.sleep, 6);
    expect(young.total).toBeLessThanOrEqual(0.18);
    expect(old.total).toBeLessThanOrEqual(0.18);
  });
  it('参数可配（出生峰改 0.2）', () => {
    expect(birthBonus(0, explorationDefaults({ birthPeak: 0.2 }))).toBeCloseTo(0.2, 6);
    expect(EXPLORATION_DEFAULTS.birthPeak).toBe(0.12); // 默认不被污染
  });
});

describe('A5-4 ln 净账（ 第6条）', () => {
  const p = importanceLogDefaults();
  it('净账 E = 硬想 − 0.4×未硬想', () => {
    expect(netEvidence({ hardThink: 3, unseen: 2 }, p)).toBeCloseTo(3 - 0.8, 6);
    expect(IMPORTANCE_LOG_DEFAULTS.unseenWeight).toBe(0.4);
  });
  it('Δ = 0.25×sign(E)×ln(1+|E|)，E=0 中性', () => {
    expect(importanceDelta({ hardThink: 0, unseen: 0 }, p)).toBe(0);
    expect(importanceDelta({ hardThink: 1, unseen: 0 }, p)).toBeCloseTo(0.25 * Math.log(2), 6);
    expect(importanceDelta({ hardThink: 0, unseen: 5 }, p)).toBeLessThan(0);
  });
  it('硬想 1 票值未硬想 2.5 票（净账 1:2.5 反比）', () => {
    expect(netEvidence({ hardThink: 1, unseen: 0 }, p)).toBeCloseTo(1, 6);
    expect(netEvidence({ hardThink: 0, unseen: 2.5 }, p)).toBeCloseTo(-1, 6);
  });
  it('加出生 raw 线性累加，撞墙推到极远', () => {
    expect(applyDelta(0.306, { hardThink: 10, unseen: 0 }, p)).toBeCloseTo(0.306 + 0.25 * Math.log(11), 6);
    expect(eventsForDelta(1, p)).toBeCloseTo(Math.exp(1 / p.step) - 1, 6); // exp(4)−1≈53.6；平头距离对应更大 target
  });
  it('步长/权重可配', () => {
    expect(importanceDelta({ hardThink: 1, unseen: 0 }, importanceLogDefaults({ step: 0.5 }))).toBeCloseTo(0.5 * Math.log(2), 6);
  });
});

describe('A5-5 翻身阶梯（ 第8-10条）', () => {
  const p = ladderDefaults();
  it('0/1/2 票 → 0.36/0.68/0.86', () => {
    expect(ladderVerdict({ archiveHardThinkCount: 0 }, p).weight).toBeCloseTo(0.36, 6);
    expect(ladderVerdict({ archiveHardThinkCount: 1 }, p).weight).toBeCloseTo(0.68, 6);
    expect(ladderVerdict({ archiveHardThinkCount: 2 }, p).weight).toBeCloseTo(0.86, 6);
  });
  it('3 票转正，权重 1', () => {
    const v = ladderVerdict({ archiveHardThinkCount: 3 }, p);
    expect(v.promote).toBe(true);
    expect(v.weight).toBe(1);
  });
  it('涨步递减 0.32→0.18→0.14', () => {
    const steps = ladderSteps(p);
    expect(steps[0]).toBeCloseTo(0.32, 2);
    expect(steps[1]).toBeCloseTo(0.18, 2);
    expect(steps[2]).toBeCloseTo(0.14, 2);
    expect(steps[0]).toBeGreaterThan(steps[1]);
    expect(steps[1]).toBeGreaterThan(steps[2]);
  });
  it('棘轮只升不降（不投票时票数不减）', () => {
    expect(bumpCount(2, false)).toBe(2);
    expect(bumpCount(2, true)).toBe(3);
    expect(bumpCount(-5, false)).toBe(0);
  });
  it('阶梯可配', () => {
    expect(LADDER_DEFAULTS.promoteAt).toBe(3);
    expect(ladderVerdict({ archiveHardThinkCount: 2 }, ladderDefaults({ promoteAt: 2 })).promote).toBe(true);
  });
});

describe('A5-6 status↔目录一致性（ 第11条）', () => {
  it('路径在 .archived/ 下的判定', () => {
    expect(isArchivedPath('projects/p/lesson/.archived/x.md')).toBe(true);
    expect(isArchivedPath('projects/p/lesson/x.md')).toBe(false);
    expect(isArchivedPath('.archived/x.md')).toBe(true);
  });
  it('active 却在归档 = 迁移残骸', () => {
    const issues = checkConsistency([
      { id: 'm1', relPath: 'projects/p/lesson/.archived/x.md', status: 'active' },
    ]);
    expect(issues).toHaveLength(1);
    expect(issues[0].kind).toBe('active-in-archived');
    expect(issues[0].suggestion).toContain('重放转正事务');
  });
  it('archived 却在主库 = 归档残骸', () => {
    const issues = checkConsistency([
      { id: 'm2', relPath: 'projects/p/lesson/x.md', status: 'archived' },
    ]);
    expect(issues[0].kind).toBe('archived-outside-archived');
  });
  it('正常位置不报问题', () => {
    const issues = checkConsistency([
      { id: 'a', relPath: 'projects/p/lesson/x.md', status: 'active' },
      { id: 'b', relPath: 'projects/p/lesson/.archived/y.md', status: 'archived' },
    ]);
    expect(issues).toHaveLength(0);
    expect(consistencySummary(issues).ok).toBe(true);
  });
  it('汇总双类计数', () => {
    const s = consistencySummary(checkConsistency([
      { id: 'a', relPath: 'x/.archived/a.md', status: 'active' },
      { id: 'b', relPath: 'x/b.md', status: 'archived' },
    ]));
    expect(s.activeInArchived).toBe(1);
    expect(s.archivedOutside).toBe(1);
    expect(s.ok).toBe(false);
  });
});

describe('A5-1 时钟字段序列化往返（ 第1条）', () => {
  it('新字段写盘后能读回，旧记忆无这些字段仍兼容', () => {
    const entry: MemoryEntry = {
      id: 'm1', type: 'user', status: 'active', trust: 'user_stated',
      title: '标题', conclusion: '结论', sources: [],
      created: '2026-11-26', updated: '2026-11-26',
      lastRecalledAt: '2026-11-25', lastInjectedAt: '2026-11-24',
      hardThinkCount: 3, unseenCount: 2, archiveHardThinkCount: 1,
      revivedAt: '2026-11-20', reviveCount: 1,
    };
    const back = parseMemoryFile(serializeMemory(entry), 'm1');
    expect(back.lastRecalledAt).toBe('2026-11-25');
    expect(back.lastInjectedAt).toBe('2026-11-24');
    expect(back.hardThinkCount).toBe(3);
    expect(back.unseenCount).toBe(2);
    expect(back.archiveHardThinkCount).toBe(1);
    expect(back.revivedAt).toBe('2026-11-20');
    expect(back.reviveCount).toBe(1);
  });
});
