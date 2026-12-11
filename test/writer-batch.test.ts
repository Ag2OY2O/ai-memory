import { describe, it, expect } from 'vitest';
import {
  FUSION_MUTABLE_FIELDS, FUSION_FROZEN_FIELDS, fusionViolations, fuseAppend,
  STAGE_PHASES, DEFAULT_LEASE_MS, newStage, acquireLease, isLeaseExpired,
  heartbeat, completePhase, resumePhase, isOrphan,
} from '../src/core/index.js';
import { parseMemoryFile, serializeMemory } from '../src/core/store/markdown.js';
import type { MemoryEntry } from '../src/core/types/index.js';

const now = new Date('2026-11-27T00:00:00Z');
function entry(over: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    id: 'm1', type: 'preference', status: 'active', trust: 'user_stated',
    title: '原结论', conclusion: '冻结结论', claimKey: 'k1', layer: 'project',
    sources: [{ at: '2026-11-20', speaker: 'user', content: '原文1' }],
    created: '2026-11-20', updated: '2026-11-20', ...over,
  };
}
const src = (c: string) => ({ at: '2026-11-27', speaker: 'user' as const, content: c });

describe('writer 批次：融合追加冻结区守卫（ 第4阶段）', () => {
  it('冻结字段清单完整（正文冻结六铁律第1条）', () => {
    expect(FUSION_FROZEN_FIELDS).toContain('title');
    expect(FUSION_FROZEN_FIELDS).toContain('conclusion');
    expect(FUSION_FROZEN_FIELDS).toContain('trust');
    expect(FUSION_MUTABLE_FIELDS).toContain('sources');
  });

  it('只追加 sources + updated → 无违规', () => {
    const old = entry();
    const next = { ...old, sources: [...old.sources, src('新证据')], updated: '2026-11-27' };
    expect(fusionViolations(old, next)).toEqual([]);
  });

  it('改 title / conclusion / trust → 报违规', () => {
    const old = entry();
    expect(fusionViolations(old, { ...old, title: '换了' })).toContain('title');
    expect(fusionViolations(old, { ...old, conclusion: '改了' })).toContain('conclusion');
    expect(fusionViolations(old, { ...old, trust: 'external_copied' })).toContain('trust');
  });

  it('删改旧 sources → 报 sources-modified', () => {
    const old = entry();
    const next = { ...old, sources: [src('被篡改的原文')] };
    expect(fusionViolations(old, next)).toContain('sources-modified');
  });

  it('fuseAppend 只追加新证据，计数 +1，冻结区不变', () => {
    const old = entry();
    const r = fuseAppend(old, [src('原文1'), src('新证据')], '2026-11-27', 90);
    expect(r.sources).toHaveLength(2);         // 去重：原文1 不重复
    expect(r.fusedCount).toBe(1);
    expect(r.title).toBe(old.title);
    expect(r.conclusion).toBe(old.conclusion);
    expect(r.trust).toBe(old.trust);
  });

  it('重复证据不追加，计数不增', () => {
    const r = fuseAppend(entry(), [src('原文1')], '2026-11-27');
    expect(r.sources).toHaveLength(1);
    expect(r.fusedCount).toBe(0);
  });

  it('fusedCount 写盘后能读回', () => {
    const e = { ...entry(), fusedCount: 2 };
    const back = parseMemoryFile(serializeMemory(e), 'm1');
    expect(back.fusedCount).toBe(2);
  });
});

describe('writer 批次：stage.json lease/断点（ 第7阶段）', () => {
  it('十阶段序列，初始 trigger 无租约', () => {
    const s = newStage('s1', now);
    expect(STAGE_PHASES).toHaveLength(10);
    expect(s.phase).toBe('trigger');
    expect(s.lease).toBeNull();
    expect(DEFAULT_LEASE_MS).toBe(30 * 60 * 1000);
  });

  it('取得租约后同会话可重入，他人被拒', () => {
    const s = newStage('s1', now);
    const a = acquireLease(s, 's1', now);
    expect(a.ok).toBe(true);
    expect(a.stage.lease?.sessionId).toBe('s1');
    const b = acquireLease(a.stage, 's2', now);
    expect(b.ok).toBe(false);
    expect(b.reason).toContain('s1');
  });

  it('租约过期后他人可抢', () => {
    const a = acquireLease(newStage('s1', now), 's1', now);
    const later = new Date(now.getTime() + DEFAULT_LEASE_MS + 1000);
    expect(isLeaseExpired(a.stage.lease!, later)).toBe(true);
    expect(acquireLease(a.stage, 's2', later).ok).toBe(true);
  });

  it('心跳续租延长 expiresAt', () => {
    const a = acquireLease(newStage('s1', now), 's1', now);
    const hb = heartbeat(a.stage, new Date(now.getTime() + 1000));
    expect(new Date(hb.lease!.expiresAt).getTime()).toBeGreaterThan(new Date(a.stage.lease!.expiresAt).getTime());
  });

  it('阶段推进 + 断点续跑：completed 不重复', () => {
    let s = newStage('s1', now);
    s = completePhase(s, 'trigger', now);
    expect(s.phase).toBe('directory');
    s = completePhase(s, 'trigger', new Date(now.getTime() + 1000));
    expect(s.completed.filter(x => x === 'trigger')).toHaveLength(1);
    expect(resumePhase(s)).toBe('directory');
  });

  it('孤儿判定：过期 + 无租约 = 孤儿；done 永不为孤儿', () => {
    const s = newStage('s1', now);
    const muchLater = new Date(now.getTime() + 25 * 60 * 60 * 1000);
    expect(isOrphan(s, muchLater)).toBe(true);
    const done: typeof s = { ...s, phase: 'done' };
    expect(isOrphan(done, muchLater)).toBe(false);
  });
});
