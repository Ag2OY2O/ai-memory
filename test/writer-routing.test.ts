import { describe, it, expect } from 'vitest';
import { route, isWriteDecision, planRelocate, recastId, recastOnExist } from '../src/core/index.js';
import type { MemoryEntry } from '../src/core/types/index.js';

const base = {
  layer: 'project' as const, capacityFull: false,
  claimConflict: false, sameMatter: false,
};
const entry: MemoryEntry = {
  id: 'mem_001', type: 'convention', status: 'active', trust: 'user_stated',
  title: '约定', conclusion: '结论', sources: [], created: '2026-11-27', updated: '2026-11-27',
};

describe('writer 批次：三级分流决策（ 第6/7阶段）', () => {
  it('项目层直写 / user 层直写', () => {
    expect(route(base).decision).toBe('write-project');
    expect(route({ ...base, layer: 'user' }).decision).toBe('write-user');
  });

  it('容量满 → pending（压过一切其他条件）', () => {
    expect(route({ ...base, layer: 'global', verdict: 'pass', capacityFull: true }).decision).toBe('pending');
    expect(route({ ...base, claimConflict: true, capacityFull: true }).decision).toBe('pending');
  });

  it('冲突 → conflict，不直写', () => {
    expect(route({ ...base, claimConflict: true }).decision).toBe('conflict');
  });

  it('同一件事 → fuse', () => {
    expect(route({ ...base, sameMatter: true }).decision).toBe('fuse');
  });

  it('global 未审 → trial；reject → 降级 project；pass → write-global', () => {
    expect(route({ ...base, layer: 'global' }).decision).toBe('trial');
    expect(route({ ...base, layer: 'global', verdict: 'reject' }).decision).toBe('write-project');
    expect(route({ ...base, layer: 'global', verdict: 'pass' }).decision).toBe('write-global');
  });

  it('优先级：容量满 > 冲突 > 同一件事 > 层级', () => {
    expect(route({ ...base, layer: 'global', verdict: 'pass', capacityFull: true, claimConflict: true, sameMatter: true }).decision).toBe('pending');
    expect(route({ ...base, claimConflict: true, sameMatter: true }).decision).toBe('conflict');
    expect(route({ ...base, sameMatter: true, verdict: 'pass', layer: 'global' }).decision).toBe('fuse');
  });

  it('isWriteDecision 只有三种 write', () => {
    expect(isWriteDecision('write-global')).toBe(true);
    expect(isWriteDecision('write-project')).toBe(true);
    expect(isWriteDecision('write-user')).toBe(true);
    expect(isWriteDecision('fuse')).toBe(false);
    expect(isWriteDecision('pending')).toBe(false);
    expect(isWriteDecision('trial')).toBe(false);
    expect(isWriteDecision('conflict')).toBe(false);
  });
});

describe('writer 批次：记住搬运路径（ 第7阶段）', () => {
  it('preview-global → global/类/', () => {
    const p = planRelocate(entry, 'p1', 'preview-global');
    expect(p.layer).toBe('global');
    expect(p.targetRel).toBe('global/convention/mem_001.md');
  });

  it('root + project → projects/项目/类/', () => {
    const p = planRelocate({ ...entry, layer: 'project' }, 'p1', 'root');
    expect(p.targetRel).toBe('projects/p1/convention/mem_001.md');
  });

  it('root + user → user/类/', () => {
    const p = planRelocate({ ...entry, layer: 'user' }, 'p1', 'root');
    expect(p.targetRel).toBe('user/convention/mem_001.md');
  });

  it('EEXIST 重铸 id：确定性、带 _r 后缀、正文冻结', () => {
    const id1 = recastId(entry, 'global/convention/mem_001.md', 'fresh1');
    const id2 = recastId(entry, 'global/convention/mem_001.md', 'fresh1');
    expect(id1).toBe(id2);
    expect(id1).toContain('_r');
    const r = recastOnExist(entry, 'global/convention/mem_001.md', 'fresh1');
    expect(r.entry.id).toBe(id1);
    expect(r.entry.title).toBe(entry.title);
    expect(r.entry.conclusion).toBe(entry.conclusion);
    expect(r.plan.targetRel).toContain(id1 + '.md');
  });

  it('不同 fresh 派生不同 id', () => {
    expect(recastId(entry, 'x', 'a')).not.toBe(recastId(entry, 'x', 'b'));
  });
});
