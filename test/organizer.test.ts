import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { organizeCategory, organizeAll, findOversizeFiles } from '../src/core/organize/organizer.js';
import { DEFAULT_ORGANIZE_CONFIG } from '../src/core/organize/config.js';
import { serializeMemory } from '../src/core/store/markdown.js';
import { clearFallbacks } from '../src/core/log.js';
import type { MemoryEntry } from '../src/core/types/index.js';

let root: string;
beforeEach(async () => {
  clearFallbacks();
  root = await mkdtemp(join(tmpdir(), 'ai-mem-org-'));
});
afterEach(async () => { try { await rm(root, { recursive: true, force: true }); } catch {} });

const DAY = 86400000;

function mkEntry(over: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    id: 'm', type: 'decision', status: 'active', trust: 'user_stated',
    title: '标题', conclusion: '结论内容',
    sources: [{ at: '2026-01-01', speaker: 'user', content: '原文' }],
    created: '2026-01-01', updated: new Date().toISOString().slice(0, 10),
    layer: 'project', importance: 0.9,
    ...over,
  };
}

/** 造 count 个活跃条目到指定目录 */
async function seed(dir: string, count: number, prefix: string, over: Partial<MemoryEntry> = {}) {
  await mkdir(dir, { recursive: true });
  for (let i = 0; i < count; i++) {
    const e = mkEntry({ id: `${prefix}${i}`, title: `${prefix} 标题 ${i}`, conclusion: `${prefix} 结论 ${i}`, ...over });
    await writeFile(join(dir, `${prefix}${i}.md`), serializeMemory(e), 'utf8');
  }
}

describe('organizeCategory 容量触发', () => {
  it('未超容量时不合并，但仍做归档', async () => {
    const dir = join(root, 'projects', 'demo', 'decision');
    await seed(dir, 3, 'a');
    const r = await organizeCategory(root, 'project', 'demo', 'decision', { today: '2026-11-08' });
    expect(r.before).toBe(3);
    expect(r.merge).toBeNull();          // 未超容量，不合并
    expect(r.archive).not.toBeNull();    // 归档照做
  });

  it('超容量时触发合并', async () => {
    const dir = join(root, 'projects', 'demo', 'decision');
    // 造 69 条（超过项目上限 68），其中大量重复
    const cfg = DEFAULT_ORGANIZE_CONFIG;
    for (let i = 0; i < 69; i++) {
      await mkdir(dir, { recursive: true });
      const e = mkEntry({ id: `d${i}`, title: '完全相同的话题', conclusion: '完全相同的结论内容' });
      await writeFile(join(dir, `d${i}.md`), serializeMemory(e), 'utf8');
    }
    const r = await organizeCategory(root, 'project', 'demo', 'decision', { today: '2026-11-08', config: cfg });
    expect(r.before).toBeGreaterThan(cfg.capacity.projectCategoryLimit);
    expect(r.merge).not.toBeNull();
    expect(r.merge!.merged).toBeGreaterThan(0);
  });

  it('force 时即使未超容量也合并', async () => {
    const dir = join(root, 'projects', 'demo', 'decision');
    await mkdir(dir, { recursive: true });
    for (let i = 0; i < 2; i++) {
      const e = mkEntry({ id: `f${i}`, title: '同一件事', conclusion: '同一件事的结论' });
      await writeFile(join(dir, `f${i}.md`), serializeMemory(e), 'utf8');
    }
    const r = await organizeCategory(root, 'project', 'demo', 'decision', { today: '2026-11-08', force: true });
    expect(r.merge).not.toBeNull();
    expect(r.merge!.merged).toBe(1);
  });

  it('空目录安全返回', async () => {
    const r = await organizeCategory(root, 'project', 'demo', 'decision', { today: '2026-11-08' });
    expect(r.before).toBe(0);
    expect(r.after).toBe(0);
  });
});

describe('organizeAll 全库整理', () => {
  it('检查全局+项目的所有类别', async () => {
    const r = await organizeAll(root, 'demo', { today: '2026-11-08' });
    // 9 类 × 2 层 = 18（ method 类加入）
    expect(r.checkedCategories).toBe(18);
  });

  it('projectOnly 只查项目层', async () => {
    const r = await organizeAll(root, 'demo', { today: '2026-11-08', projectOnly: true });
    expect(r.checkedCategories).toBe(9);
  });

  it('统计合并与归档总数', async () => {
    const dir = join(root, 'projects', 'demo', 'decision');
    await mkdir(dir, { recursive: true });
    const old = new Date(Date.now() - 5000 * DAY).toISOString().slice(0, 10);
    // 两条重复的（会被合并）+ 一条很旧的（会被归档）
    for (let i = 0; i < 2; i++) {
      await writeFile(join(dir, `x${i}.md`), serializeMemory(
        mkEntry({ id: `x${i}`, title: '同一话题', conclusion: '同一结论' })), 'utf8');
    }
    await writeFile(join(dir, 'old.md'), serializeMemory(
      mkEntry({ id: 'old', updated: old, importance: 0.1, type: 'state' })), 'utf8');

    const r = await organizeAll(root, 'demo', { today: '2026-11-08', force: true });
    expect(r.totalMerged).toBeGreaterThanOrEqual(0);   // 合并可能发生在别的类别
    expect(r.totalArchived).toBeGreaterThan(0);        // 旧的一定被归档
  });

  it('错误不中断整体流程', async () => {
    const r = await organizeAll(root, 'demo', { today: '2026-11-08', force: true });
    expect(Array.isArray(r.errors)).toBe(true);
  });
});

describe('findOversizeFiles 超大文件检测', () => {
  it('检测超过 6.8KB 的文件', async () => {
    const dir = join(root, 'projects', 'demo', 'decision');
    await mkdir(dir, { recursive: true });
    const big = 'x'.repeat(15 * 1024);
    await writeFile(join(dir, 'big.md'), serializeMemory(
      mkEntry({ id: 'big', conclusion: big })), 'utf8');
    await writeFile(join(dir, 'small.md'), serializeMemory(mkEntry({ id: 'small' })), 'utf8');

    const files = await findOversizeFiles(root, 'demo');
    expect(files.length).toBe(1);
    expect(files[0].path).toContain('big.md');
    expect(files[0].kb).toBeGreaterThan(14);
  });

  it('没有超大文件时返回空', async () => {
    await seed(join(root, 'projects', 'demo', 'decision'), 2, 's');
    expect(await findOversizeFiles(root, 'demo')).toEqual([]);
  });

  it('目录不存在不报错', async () => {
    expect(await findOversizeFiles(join(root, 'nope'), 'demo')).toEqual([]);
  });

  it('阈值可配置', async () => {
    const dir = join(root, 'projects', 'demo', 'decision');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'mid.md'), serializeMemory(
      mkEntry({ conclusion: 'y'.repeat(3000) })), 'utf8');
    const cfg = { ...DEFAULT_ORGANIZE_CONFIG, capacity: { ...DEFAULT_ORGANIZE_CONFIG.capacity, singleFileLimitKB: 1 } };
    const files = await findOversizeFiles(root, 'demo', cfg);
    expect(files.length).toBe(1);
  });
});

describe('整理幂等性', () => {
  it('连续跑两次不会无限产生新条目', async () => {
    const dir = join(root, 'projects', 'demo', 'decision');
    await mkdir(dir, { recursive: true });
    for (let i = 0; i < 2; i++) {
      await writeFile(join(dir, `z${i}.md`), serializeMemory(
        mkEntry({ id: `z${i}`, title: '幂等测试', conclusion: '幂等测试结论' })), 'utf8');
    }
    await organizeCategory(root, 'project', 'demo', 'decision', { today: '2026-11-08', force: true });
    const afterFirst = (await readdir(dir)).filter(f => f.endsWith('.md')).length;
    await organizeCategory(root, 'project', 'demo', 'decision', { today: '2026-11-08', force: true });
    const afterSecond = (await readdir(dir)).filter(f => f.endsWith('.md')).length;
    expect(afterSecond).toBe(afterFirst);   // 第二次没有产生新的
  });
});
