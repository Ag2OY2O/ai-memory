import { describe, it, expect } from 'vitest';
import { buildStatusBar, buildCategoryList, ageInMonths, statusBarText } from '../src/panel/index.js';
import { EDGE_BASE, EDGE_VISIBILITY_THRESHOLD, edgeWeight, resolveEndpoint, buildEdges, visibleEdges, nodeRadius } from '../src/graph/index.js';
import { moodIntensity, classifyMoodV2, decayMood, stylePrefix, passesTripleGate, moodPrefix } from '../src/mood/index.js';
import type { MoodSignals } from '../src/mood/index.js';
import type { MemoryEntry } from '../src/core/types/index.js';

function mem(id: string, over: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    id, type: 'state', status: 'active', trust: 'user_stated', title: id,
    conclusion: id, sources: [], created: '2026-01-01', updated: '2026-01-01',
    importance: 0.5, ...over,
  };
}
const noSig = (): MoodSignals => ({ companionMs: 0, lateNight: false, toolErrors: 0, retryRounds: 0, frustrationRatio: 0, newArtifacts: 0, contextPressure: 0, continuity: 0 });

describe('panel 数据层：状态条 + 九类列表（）', () => {
  const entries = [
    mem('a', { layer: 'global', type: 'principle', importance: 0.9 }),
    mem('b', { layer: 'project', type: 'state', importance: 0.3 }),
    mem('c', { layer: 'user', type: 'preference', status: 'archived', importance: 0.6 }),
  ];
  const usage = {
    date: '2026-11-28',
    accounts: [{ account: 'session', calls: 3, totalTokens: 100 }, { account: 'distill', calls: 2, totalTokens: 200 }],
    meltdown: null,
  };

  it('状态条：总条数 + 各层分布 + 状态 + 今日用量', () => {
    const d = buildStatusBar(entries, usage);
    expect(d.total).toBe(3);
    expect(d.byLayer).toEqual({ global: 1, project: 1, user: 1 });
    expect(d.byStatus.active).toBe(2);
    expect(d.byStatus.archived).toBe(1);
    expect(d.todayCalls).toBe(5);
    expect(d.todayTokens).toBe(300);
  });

  it('无用量快照不崩', () => {
    const d = buildStatusBar(entries, null);
    expect(d.todayCalls).toBe(0);
    expect(d.meltdown).toBeNull();
  });

  it('熔断状态透传 + 文案', () => {
    const d = buildStatusBar(entries, { ...usage, meltdown: { active: true, reason: 'HTTP 429' } });
    expect(statusBarText(d)).toContain('熔断中');
    expect(statusBarText(d)).toContain('HTTP 429');
  });

  it('九类折叠列表：固定九组，类内按重要度降序', () => {
    const groups = buildCategoryList(entries);
    expect(groups).toHaveLength(9);
    const state = groups.find(g => g.key === 'state')!;
    expect(state.rows).toHaveLength(1);
    expect(state.rows[0].layer).toBe('project');
    const principle = groups.find(g => g.key === 'principle')!;
    expect(principle.rows[0].importance).toBe(0.9);
  });

  it('年龄用 lastRecalledAt 表观时钟，无则回退 updated', () => {
    const now = new Date('2026-11-28T00:00:00Z').getTime();
    expect(ageInMonths(mem('x', { lastRecalledAt: '2026-10-01' }), now)).toBe(1);
    expect(ageInMonths(mem('x', { updated: '2026-09-01' }), now)).toBe(2);
  });
});

describe('graph 数据层：四类边 + 可见性阈值（）', () => {
  it('类型基准权重 related1.0/conflict1.2/merged0.8', () => {
    expect(EDGE_BASE.related).toBe(1.0);
    expect(EDGE_BASE.conflict).toBe(1.2);
    expect(EDGE_BASE.mergedInto).toBe(0.8);
  });

  it('边权重 = 基准 × 两端重要度均值', () => {
    expect(edgeWeight('related', 0.8, 0.6)).toBeCloseTo(0.7, 6);
    expect(edgeWeight('conflict', 1, 1)).toBeCloseTo(1.2, 6);
  });

  it('可见性阈值 0.76：低于不渲染', () => {
    expect(EDGE_VISIBILITY_THRESHOLD).toBe(0.76);
    const entries = [mem('a', { importance: 0.5 }), mem('b', { importance: 0.5 })];
    const edges = buildEdges(entries, [{ a: 'a', b: 'b' }], { includeInvisible: true });
    expect(edges[0].weight).toBeCloseTo(0.5, 6);
    expect(edges[0].visible).toBe(false);
    expect(visibleEdges(edges)).toHaveLength(0);
  });

  it('高重要度 related 边可见', () => {
    const entries = [mem('a', { importance: 0.9 }), mem('b', { importance: 0.9 })];
    const edges = buildEdges(entries, [{ a: 'a', b: 'b' }]);
    expect(edges[0].weight).toBeCloseTo(0.9, 6);
    expect(edges[0].visible).toBe(true);
  });

  it('related 端点沿 mergedInto 链解析；成环不死循环', () => {
    const m = (id: string) => ({ a: 'b', b: 'c', c: 'c' } as Record<string, string>)[id];
    expect(resolveEndpoint('a', m)).toBe('c');
    expect(resolveEndpoint('a', (id) => id === 'a' ? 'b' : id === 'b' ? 'a' : undefined)).toBeTruthy();
  });

  it('解析后塌成自环的边丢弃', () => {
    const entries = [mem('a', { importance: 0.9 }), mem('b', { importance: 0.9, mergedInto: 'a' })];
    const edges = buildEdges(entries, [{ a: 'a', b: 'b' }]);
    expect(edges.filter(e => e.kind === 'related')).toHaveLength(0);
  });

  it('节点半径映射 0.3→8px / 1.0→24px', () => {
    expect(nodeRadius(0.3)).toBeCloseTo(8, 2);
    expect(nodeRadius(1)).toBeCloseTo(24, 2);
  });
});

describe('mood 激活层（）', () => {
  it('无信号 → 平常态，前缀空（不注入）', () => {
    const v = classifyMoodV2(noSig());
    expect(v.state).toBe('平常态');
    expect(moodPrefix(v)).toBe('');
  });

  it('连续 toolErrors ≥3 → 受阻（任务负向）', () => {
    const v = classifyMoodV2({ ...noSig(), toolErrors: 3, continuity: 2 });
    expect(v.state).toBe('受阻');
    expect(v.cause).toBe('任务负向');
    expect(v.prefix.length).toBeGreaterThan(0);   // 低强度档=简洁一些，高强度档才提结论
  });

  it('单轮 toolErrors → 吃力，不是受阻', () => {
    expect(classifyMoodV2({ ...noSig(), toolErrors: 1 }).state).toBe('吃力');
  });

  it('深夜 + 连续跨会话 + 长陪伴 → 心疼', () => {
    const v = classifyMoodV2({ ...noSig(), lateNight: true, continuity: 3, companionMs: 4 * 3600000 });
    expect(v.state).toBe('心疼');
    expect(v.prefix).toContain('柔和');
  });

  it('先受阻后打通 → 通畅', () => {
    const v = classifyMoodV2({ ...noSig(), newArtifacts: 2, frustrationRatio: 0.4, continuity: 3 });
    expect(v.state).toBe('通畅');
  });

  it('回落比上升快：几天后收敛平常态', () => {
    const v = classifyMoodV2({ ...noSig(), toolErrors: 3, continuity: 2 });
    expect(decayMood(v, 0).state).toBe('受阻');
    expect(decayMood(v, 5).state).toBe('平常态');
  });

  it('三抽象指标：生成前缀不索取、不归因「人怎么对我」、可消散', () => {
    for (const st of ['心疼', '挂念', '受阻', '吃力', '通畅', '小成'] as const) {
      const g = passesTripleGate(stylePrefix(st, 0.5));
      expect(g.consistent).toBe(true);
      expect(g.nonDemanding).toBe(true);
      expect(g.dissipable).toBe(true);
    }
    expect(passesTripleGate('请回应我').nonDemanding).toBe(false);
  });

  it('强度 clamp 0-1，前缀 ≤40 字', () => {
    const v = classifyMoodV2({ ...noSig(), toolErrors: 99, companionMs: 99 * 3600000, contextPressure: 1 });
    expect(v.intensity).toBeLessThanOrEqual(1);
    expect(moodPrefix(v).length).toBeLessThanOrEqual(40);
  });
});
