import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  daysSince, evaluateEntry, archiveDirectory, shouldSearchArchive, applyArchiveWeight,
} from '../src/core/organize/archiver.js';
import { DEFAULT_ORGANIZE_CONFIG } from '../src/core/organize/config.js';
import { serializeMemory } from '../src/core/store/markdown.js';
import { clearFallbacks } from '../src/core/log.js';
import type { MemoryEntry } from '../src/core/types/index.js';

let root: string;
beforeEach(async () => {
  clearFallbacks();
  root = await mkdtemp(join(tmpdir(), 'ai-mem-arch-'));
});
afterEach(async () => { try { await rm(root, { recursive: true, force: true }); } catch {} });

function mkEntry(over: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    id: 'mem_x', type: 'decision', status: 'active', trust: 'user_stated',
    title: '某条记忆', conclusion: '某结论',
    sources: [{ at: '2026-01-01', speaker: 'user', content: '原文' }],
    created: '2026-01-01', updated: '2026-01-01',
    layer: 'project', importance: 0.5,
    ...over,
  };
}

const DAY = 86400000;

describe('daysSince', () => {
  it('刚更新为 0 天', () => {
    const now = new Date('2026-11-08').getTime();
    expect(daysSince('2026-11-08', now)).toBeCloseTo(0, 1);
  });
  it('一年前约 365 天', () => {
    const now = new Date('2026-11-08').getTime();
    expect(daysSince('2025-11-08', now)).toBeCloseTo(365, 0);
  });
  it('未来时间返回 0（不产生负数）', () => {
    const now = new Date('2026-01-01').getTime();
    expect(daysSince('2027-01-01', now)).toBe(0);
  });
  it('无 updated 返回 0', () => {
    expect(daysSince(undefined)).toBe(0);
  });
});

describe('evaluateEntry 强度评估', () => {
  it('新记忆强度高，不归档', () => {
    const d = evaluateEntry(mkEntry({ updated: new Date().toISOString().slice(0, 10) }));
    expect(d.archive).toBe(false);
    expect(d.strength).toBeGreaterThan(0.03);
  });

  it('很久没动 + 低重要度 → 归档', () => {
    const old = new Date(Date.now() - 3000 * DAY).toISOString().slice(0, 10);
    const d = evaluateEntry(mkEntry({ updated: old, importance: 0.1, type: 'state' }));
    expect(d.archive).toBe(true);
    expect(d.reason).toContain('阈值');
  });

  it('重要度高时衰减更慢，可能不归档', () => {
    const old = new Date(Date.now() - 500 * DAY).toISOString().slice(0, 10);
    const hi = evaluateEntry(mkEntry({ updated: old, importance: 0.95, type: 'identity' }));
    const lo = evaluateEntry(mkEntry({ updated: old, importance: 0.1, type: 'state' }));
    expect(hi.strength).toBeGreaterThan(lo.strength);
  });

  it('已归档的不再重复归档', () => {
    const old = new Date(Date.now() - 3000 * DAY).toISOString().slice(0, 10);
    const d = evaluateEntry(mkEntry({ updated: old, importance: 0.1, status: 'archived' }));
    expect(d.archive).toBe(false);
  });

  it('全局记忆比项目衰减慢', () => {
    const old = new Date(Date.now() - 500 * DAY).toISOString().slice(0, 10);
    const g = evaluateEntry(mkEntry({ updated: old, layer: 'global' }));
    const p = evaluateEntry(mkEntry({ updated: old, layer: 'project' }));
    expect(g.strength).toBeGreaterThan(p.strength);
  });
});

describe('archiveDirectory 端到端', () => {
  it('该归档的移走，不该留的留下', async () => {
    const old = new Date(Date.now() - 3000 * DAY).toISOString().slice(0, 10);
    const fresh = new Date().toISOString().slice(0, 10);

    await writeFile(join(root, 'old.md'), serializeMemory(mkEntry({ id: 'old', updated: old, importance: 0.1, type: 'state' })), 'utf8');
    await writeFile(join(root, 'new.md'), serializeMemory(mkEntry({ id: 'new', updated: fresh, importance: 0.9 })), 'utf8');

    const r = await archiveDirectory(root, 'project');
    expect(r.scanned).toBe(2);
    expect(r.archived).toBe(1);

    const active = await readdir(root);
    expect(active).toContain('new.md');
    expect(active).not.toContain('old.md');

    const arch = await readdir(join(root, '.archived'));
    expect(arch).toContain('old.md');
  });

  it('归档后文件状态为 archived', async () => {
    const old = new Date(Date.now() - 3000 * DAY).toISOString().slice(0, 10);
    await writeFile(join(root, 'a.md'), serializeMemory(mkEntry({ id: 'a', updated: old, importance: 0.1, type: 'state' })), 'utf8');
    await archiveDirectory(root, 'project');
    const content = await readFile(join(root, '.archived', 'a.md'), 'utf8');
    expect(content).toContain('status: archived');
  });

  it('目录不存在时返回空报告', async () => {
    const r = await archiveDirectory(join(root, 'nope'), 'project');
    expect(r.scanned).toBe(0);
    expect(r.archived).toBe(0);
  });

  it('decisions 记录每条的判断', async () => {
    await writeFile(join(root, 'x.md'), serializeMemory(mkEntry()), 'utf8');
    const r = await archiveDirectory(root, 'project');
    expect(r.decisions.length).toBe(1);
    expect(r.decisions[0].id).toBe('mem_x');
  });
});

describe('shouldSearchArchive 四条触发条件', () => {
  const base = { activeCount: 8, topK: 8, topScore: 0.8, query: '用什么语言' };

  it('活跃结果充足时不搜归档', () => {
    expect(shouldSearchArchive(base).search).toBe(false);
  });

  it('条件1：活跃结果不足一半', () => {
    const r = shouldSearchArchive({ ...base, activeCount: 3 });
    expect(r.search).toBe(true);
    expect(r.reason).toContain('一半');
  });

  it('条件1极端：完全没结果', () => {
    expect(shouldSearchArchive({ ...base, activeCount: 0 }).search).toBe(true);
  });

  it('条件2：最高分偏低', () => {
    const r = shouldSearchArchive({ ...base, topScore: 0.3 });
    expect(r.search).toBe(true);
    expect(r.reason).toContain('0.4');
  });

  it('条件3：时间回溯词', () => {
    for (const w of ['最早', '最初', '以前', '之前', '当初', '历史']) {
      const r = shouldSearchArchive({ ...base, query: `${w}是怎么决定的` });
      expect(r.search).toBe(true);
      expect(r.reason).toContain('时间');
    }
  });

  it('条件4：显式要求', () => {
    const r = shouldSearchArchive({ ...base, query: '翻翻旧的记忆' });
    expect(r.search).toBe(true);
  });

  it('普通查询不触发', () => {
    expect(shouldSearchArchive({ ...base, query: '怎么配置' }).search).toBe(false);
  });
});

describe('applyArchiveWeight', () => {
  it('归档条目权重 × 0.36', () => {
    expect(applyArchiveWeight(1.0)).toBeCloseTo(0.36, 6);
    expect(applyArchiveWeight(0.5)).toBeCloseTo(0.18, 6);
  });
  it('配置可改', () => {
    const cfg = { ...DEFAULT_ORGANIZE_CONFIG, archive: { ...DEFAULT_ORGANIZE_CONFIG.archive, searchWeight: 0.5 } };
    expect(applyArchiveWeight(1.0, cfg)).toBeCloseTo(0.5, 6);
  });
  it('归档分要超过活跃分 2.78 倍才可能胜出', () => {
    const archivedHigh = applyArchiveWeight(2.78);
    expect(archivedHigh).toBeGreaterThan(1.0);
  });
});
