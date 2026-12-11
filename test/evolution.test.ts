import { describe, it, expect } from 'vitest';
import {
  MIGRATION_EDGE_COUNT, evaluateMigration, inCooldown,
  PARAM_ADAPT, newAdaptState, opportunityReady, changeRatio, requestAdapt,
  consumeOpportunity, proposalExpired, approveProposal, discardProposal,
  median, dispersion, evaluateFactors, actionableFactors,
} from '../src/core/index.js';
import type { MemoryEntry } from '../src/core/types/index.js';
import type { MigrationSignals, FactorInputs } from '../src/core/index.js';

function mem(type: string): MemoryEntry {
  return {
    id: 'm1', type: type as MemoryEntry['type'], status: 'active', trust: 'user_stated',
    title: 'T', conclusion: 'C', sources: [], created: '2026-01-01', updated: '2026-01-01',
  };
}
const sig = (over: Partial<MigrationSignals> = {}): MigrationSignals => ({
  ageDays: 0, staleDays: 0, hardThink60: 0, hardThink90: 0, hardThink180: 0,
  evidence: 0, groupLessonCount: 0, groupEvidence: 0, claimCount: 0, claimIntervalDays: 0,
  openConflicts: 0, conflictLost: false, negated: false,
  externalCorroborated: false, outdatedByEvidence: false, ...over,
});

describe('自进化 A：类型迁移 12 条边（）', () => {
  it('边表 12 条（6 对双向）', () => {
    expect(MIGRATION_EDGE_COUNT).toBe(12);
  });

  it('decision→convention 升：四条件齐备才触发', () => {
    expect(evaluateMigration(mem('decision'), sig({ ageDays: 90, evidence: 8, hardThink60: 3 }))?.to).toBe('convention');
    expect(evaluateMigration(mem('decision'), sig({ ageDays: 90, evidence: 8, hardThink60: 2 }))).toBeNull();
    expect(evaluateMigration(mem('decision'), sig({ ageDays: 90, evidence: 8, hardThink60: 3, openConflicts: 1 }))).toBeNull();
  });

  it('convention→decision 降：零硬想或冲突判负', () => {
    expect(evaluateMigration(mem('convention'), sig({ hardThink90: 0 }))?.direction).toBe('降');
    expect(evaluateMigration(mem('convention'), sig({ conflictLost: true }))?.to).toBe('decision');
  });

  it('lesson→principle 升：同组 lesson≥3', () => {
    expect(evaluateMigration(mem('lesson'), sig({ groupLessonCount: 3 }))?.to).toBe('principle');
  });

  it('lesson→method 升：三条件且不用成功率（铁律）', () => {
    expect(evaluateMigration(mem('lesson'), sig({ groupLessonCount: 3, groupEvidence: 8 }))?.to).toBe('method');
    // evidence 不够 8 → 不满足 method 三条件，退回两条件的 principle 边（重叠边取更具体者）
    expect(evaluateMigration(mem('lesson'), sig({ groupLessonCount: 3, groupEvidence: 7 }))?.to).toBe('principle');
  });

  it('state→knowledge 升：90天未变+外部佐证；identity 不向外迁', () => {
    expect(evaluateMigration(mem('state'), sig({ staleDays: 90, externalCorroborated: true }))?.to).toBe('knowledge');
    expect(evaluateMigration(mem('identity'), sig({ negated: true }))?.to).toBe('preference'); // 只有降级出口
  });

  it('preference→identity 升：180天+硬想10+零冲突', () => {
    expect(evaluateMigration(mem('preference'), sig({ ageDays: 180, hardThink180: 10 }))?.to).toBe('identity');
    // 硬想不够 10 → 不满足 identity 升边；claimCount=0 命中「单次出现→降 state」边（规格真实行为）
    expect(evaluateMigration(mem('preference'), sig({ ageDays: 180, hardThink180: 9 }))?.to).toBe('state');
  });

  it('每条约判定都带可审计证据串', () => {
    const v = evaluateMigration(mem('decision'), sig({ ageDays: 90, evidence: 8, hardThink60: 3 }));
    expect(v?.evidence).toContain('≥90');
    expect(v?.evidence.length).toBeGreaterThan(5);
  });

  it('30 天冷却（真实时间戳）', () => {
    const now = new Date('2026-11-29T00:00:00Z').getTime();
    expect(inCooldown('2026-11-20', now)).toBe(true);
    expect(inCooldown('2026-10-01', now)).toBe(false);
    expect(inCooldown(undefined, now)).toBe(false);
  });
});

describe('自进化 C：参数自适应机会与幅度（）', () => {
  const now = new Date('2026-11-29T00:00:00Z');

  it('初始 1 次机会，≤1% 直接生效', () => {
    const s = newAdaptState();
    expect(opportunityReady(s, now)).toBe(true);
    const o = requestAdapt(s, [{ key: 'k', from: 100, to: 100.5 }], '小幅', now);
    expect(o.kind).toBe('apply');
    const s2 = consumeOpportunity(s, o, now);
    expect(s2.opportunity).toBe(0);
  });

  it('一次机会可改多参数（全 ≤1% 一起生效）', () => {
    const o = requestAdapt(newAdaptState(), [
      { key: 'a', from: 100, to: 100.5 }, { key: 'b', from: 50, to: 50.4 },
    ], '批量', now);
    expect(o.kind).toBe('apply');
    if (o.kind === 'apply') expect(o.changes).toHaveLength(2);
  });

  it('>1% ≤3% 转提案，机会扣 1', () => {
    const s = newAdaptState();
    const o = requestAdapt(s, [{ key: 'k', from: 100, to: 102 }], '中幅', now);
    expect(o.kind).toBe('proposal');
    const s2 = consumeOpportunity(s, o, now);
    expect(s2.opportunity).toBe(0);
    expect(s2.proposal).not.toBeNull();
  });

  it('>3% 拒绝（重设计须人工论证）', () => {
    expect(requestAdapt(newAdaptState(), [{ key: 'k', from: 100, to: 105 }], '大幅', now).kind).toBe('reject');
  });

  it('提案上限 1：有提案时不再请求', () => {
    const s = consumeOpportunity(newAdaptState(), requestAdapt(newAdaptState(), [{ key: 'k', from: 100, to: 102 }], 'x', now), now);
    const o = requestAdapt(s, [{ key: 'j', from: 10, to: 10.05 }], 'y', now);
    expect(o.kind).toBe('reject');
    expect(o.kind === 'reject' && o.reason).toContain('提案');
  });

  it('14 天冷却：未到不就绪，到了就绪', () => {
    const s: Parameters<typeof opportunityReady>[0] = { lastTuneAt: '2026-11-20T00:00:00Z', opportunity: 0, proposal: null };
    expect(opportunityReady(s, now)).toBe(false);
    expect(opportunityReady(s, new Date('2026-12-04T00:00:00Z'))).toBe(true);
  });

  it('提案 14 天不审批自动作废；作废不退机会', () => {
    const s = consumeOpportunity(newAdaptState(), requestAdapt(newAdaptState(), [{ key: 'k', from: 100, to: 102 }], 'x', now), now);
    expect(proposalExpired(s, new Date('2026-12-13T00:00:00Z'))).toBe(true);
    const done = approveProposal(s, now);
    expect(done.proposal).toBeNull();
    expect(done.opportunity).toBe(0);
    expect(discardProposal(s).opportunity).toBe(0);
  });

  it('changeRatio 防除零', () => {
    expect(changeRatio(0, 0.5)).toBe(0.5);
    expect(changeRatio(100, 101)).toBeCloseTo(0.01, 6);
    expect(PARAM_ADAPT.directMaxRatio).toBe(0.01);
  });
});

describe('自进化 C：八因子代码评估（）', () => {
  const base: FactorInputs = {
    theoreticalTouchDays: 100, actualActiveMedianDays: 100,
    archived90: 5, added90: 20,
    hardThinkCount: 5, exposureCount: 20,
    conflictLinks: 1, categoryTotal: 20,
    evidenceValues: [2, 5, 9, 12],
    qualityValues: [70, 75, 80, 90], qualityMin: 68,
    fileCount: 20, capacityLimit: 68,
    fusionCount: 2, distillCount: 20,
  };

  it('八项齐全', () => {
    expect(evaluateFactors(base)).toHaveLength(8);
  });

  it('中位数与 MAD', () => {
    expect(median([1, 2, 3, 4])).toBe(2.5);
    expect(dispersion([2, 4, 6, 8])).toBe(2);
  });

  it('正常输入全正常', () => {
    expect(evaluateFactors(base).every(f => f.direction === '正常')).toBe(true);
  });

  it('归档率过高 → 偏高（参数问题）', () => {
    const f = evaluateFactors({ ...base, archived90: 30, added90: 20 });
    expect(f[1].direction).toBe('偏高');
    expect(f[1].kind).toBe('parameter');
  });

  it('冲突密度过高 → 分类问题（不是参数问题）', () => {
    const f = evaluateFactors({ ...base, conflictLinks: 10 });
    expect(f[3].direction).toBe('偏高');
    expect(f[3].kind).toBe('classification');
  });

  it('evidence 极端集中 → 分类问题', () => {
    const f = evaluateFactors({ ...base, evidenceValues: [8, 8, 8, 8] });
    expect(f[4].kind).toBe('classification');
  });

  it('重复率过高 → 分类问题', () => {
    const f = evaluateFactors({ ...base, fusionCount: 15 });
    expect(f[7].kind).toBe('classification');
  });

  it('actionableFactors 只取可调参的异常项', () => {
    const f = evaluateFactors({ ...base, archived90: 30, conflictLinks: 10 });
    const a = actionableFactors(f);
    expect(a.some(x => x.id === 2)).toBe(true);    // 归档率参数问题
    expect(a.some(x => x.id === 4)).toBe(false);   // 冲突密度分类问题排除
  });

  it('每项都带代码理由（timeout 回退文案）与数值证据', () => {
    for (const f of evaluateFactors(base)) {
      expect(f.reason.length).toBeGreaterThan(3);
      expect(Object.keys(f.evidence).length).toBeGreaterThan(0);
    }
  });
});
