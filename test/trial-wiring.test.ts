import { describe, it, expect, vi, beforeEach } from 'vitest';

// 审判固定 reject：验证降级条目真的进 accepted（消费方会写）
vi.mock('../src/core/trial/judge.js', () => ({
  runTrial: vi.fn(async () => ({ tier: 'decision', verdict: 'reject', confidence: 0.9, answers: [], escalated: false, reason: 'test reject' })),
}));

// LLM 两段式：第一段返回查询、第二段返回一条 global 候选
let calls = 0;
vi.mock('../src/core/distill/llm.js', () => ({
  resolveLlmConfig: vi.fn(async () => ({ source: 'custom', model: 'm', baseUrl: 'http://x', apiKey: '' })),
  extractJson: (t: string) => { try { return JSON.parse(t); } catch { return null; } },
  callLlm: vi.fn(async () => {
    calls++;
    if (calls === 1) return { ok: true, content: '{"queries":[]}' };
    return { ok: true, content: JSON.stringify({ items: [{
      type: 'knowledge', layer: 'global', title: '测试结论', conclusion: '这是一条测试结论',
      sources: [{ at: '2026-12-03', speaker: 'user', content: '原话' }, { at: '2026-12-03', speaker: 'agent', content: '补充' }],
      applicability: '测试场景', claimKey: 'k1',
    }] }) };
  }),
}));

import { runDistill } from '../src/core/distill/engine.js';

beforeEach(() => { calls = 0; });

describe('审判接线：输出真的影响写入', () => {
  it('reject → 降级为 project 并进入 accepted（可被消费方写入）', async () => {
    const r = await runDistill({
      conversation: '用户：记住这条测试结论。',
      projectName: '测试项目',
      today: '2026-12-03',
      llm: { source: 'custom', model: 'm', baseUrl: 'http://x', apiKey: '' } as never,
      retriever: { search: async () => [] },
      thresholds: { projectMin: 0, globalMin: 0 },
      force: true,
    });
    expect(r.ok).toBe(true);
    expect(r.accepted.length).toBe(1);
    expect(r.accepted[0].item.layer).toBe('project');
    expect(r.accepted[0].trialReason).toBe('test reject');
  });

  it('同 claimKey 异结论 → 冲突条目降级写项目（route 生效且不丢信息）', async () => {
    const r = await runDistill({
      conversation: '用户：记住这条测试结论。',
      projectName: '测试项目',
      today: '2026-12-03',
      llm: { source: 'custom', model: 'm', baseUrl: 'http://x', apiKey: '' } as never,
      retriever: { search: async () => [] },
      thresholds: { projectMin: 0, globalMin: 0 },
      force: true,
      hasClaimKeyConflict: async () => true,
    });
    expect(r.ok).toBe(true);
    expect(r.rejected.length).toBe(0);
    expect(r.accepted.length).toBe(1);
    expect(r.accepted[0].item.layer).toBe('project');
    expect(r.accepted[0].trialReason).toContain('冲突');
  });
});
