import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, readFile, readdir, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  writeDistilledItem, writeDistilledItems, makeMemoryId, makeFileName,
  countFiles, findByTitle, toMemoryEntry, CAPACITY,
} from '../src/core/distill/writer.js';
import { clearFallbacks, recentFallbacks } from '../src/core/log.js';
import type { DistilledItem } from '../src/core/distill/types.js';
import type { WriteContext } from '../src/core/distill/writer.js';

let root: string;
let ctx: WriteContext;

beforeEach(async () => {
  clearFallbacks();
  root = await mkdtemp(join(tmpdir(), 'ai-mem-writer-'));
  ctx = { memoryRoot: root, projectName: '测试项目', today: '2026-11-06', sessionId: 's1' };
});
afterEach(async () => { try { await rm(root, { recursive: true, force: true }); } catch {} });

function mkItem(over: Partial<DistilledItem> = {}): DistilledItem {
  return {
    type: 'decision',
    layer: 'project',
    title: '用 TypeScript 实现',
    conclusion: '选择 TS 因为要复用 DSH 类型定义。',
    applicability: '仅当目标平台支持 Node 22 时',
    sources: [{ at: '2026-11-06', speaker: 'user', content: '用最优解' }],
    ...over,
  };
}

describe('id 与文件名生成', () => {
  it('id 含日期和短哈希', () => {
    const id = makeMemoryId('2026-11-06', '标题');
    expect(id).toMatch(/^mem_20261106_\d{6}_\d{3}_[a-f0-9]{6}$/);
  });
  it('文件名是 id + .md', () => {
    expect(makeFileName('mem_x')).toBe('mem_x.md');
  });
  it('两次生成 id 不同（防碰撞）', () => {
    expect(makeMemoryId('2026-11-06', '同标题')).not.toBe(makeMemoryId('2026-11-06', '同标题'));
  });
});

describe('写入：新建', () => {
  it('项目记忆写到 projects/<项目>/<类>/', async () => {
    const r = await writeDistilledItem(mkItem(), 90, ctx);
    expect(r.ok).toBe(true);
    expect(r.action).toBe('created');
    expect(r.path).toContain('projects/测试项目/decision/');
  });

  it('全局记忆写到 global/<类>/', async () => {
    const r = await writeDistilledItem(mkItem({ layer: 'global' }), 90, ctx);
    expect(r.action).toBe('created');
    expect(r.path).toContain('global/decision/');
  });

  it('文件内容含 frontmatter 与原文块', async () => {
    const r = await writeDistilledItem(mkItem(), 90, ctx);
    const content = await readFile(join(root, r.path!), 'utf8');
    expect(content).toContain('type: decision');
    expect(content).toContain('applicability:');
    expect(content).toContain('quality: 90');
    expect(content).toContain('<source');
    expect(content).toContain('用最优解');
  });

  it('目录自动创建', async () => {
    const r = await writeDistilledItem(mkItem({ type: 'lesson' }), 80, ctx);
    expect(r.path).toContain('lesson');
    const files = await readdir(join(root, 'projects', '测试项目', 'lesson'));
    expect(files.length).toBe(1);
  });

  it('未知 type 归入 state（八类兜底，没有 misc）', async () => {
    const r = await writeDistilledItem(mkItem({ type: 'unknown' as never }), 80, ctx);
    expect(r.path).toContain('/state/');
  });
});

describe('写入：查重与追加', () => {
  it('同 title 不新建，追加 sources', async () => {
    const first = await writeDistilledItem(mkItem(), 80, ctx);
    const second = await writeDistilledItem(
      mkItem({ sources: [{ at: '2026-11-07', speaker: 'user', content: '第二条依据' }] }),
      85, ctx,
    );
    expect(first.action).toBe('created');
    expect(second.action).toBe('appended');
    const content = await readFile(join(root, second.path!), 'utf8');
    expect(content).toContain('用最优解');
    expect(content).toContain('第二条依据');
  });

  it('sources 完全重复时跳过', async () => {
    await writeDistilledItem(mkItem(), 80, ctx);
    const r = await writeDistilledItem(mkItem(), 85, ctx);
    expect(r.action).toBe('skipped');
    expect(r.reason).toContain('重复');
  });

  it('追加时质量分取较高者', async () => {
    await writeDistilledItem(mkItem(), 70, ctx);
    const r = await writeDistilledItem(
      mkItem({ sources: [{ at: '2026-11-07', speaker: 'user', content: '新依据' }] }),
      95, ctx,
    );
    const content = await readFile(join(root, r.path!), 'utf8');
    expect(content).toContain('quality: 95');
  });
});

describe('容量检查', () => {
  it('项目类超 68 条拒绝写入', async () => {
    const dir = join(root, 'projects', '测试项目', 'decision');
    await mkdir(dir, { recursive: true });
    for (let i = 0; i < CAPACITY.projectCategoryLimit; i++) {
      await writeFile(join(dir, `f${i}.md`), '---\nid: x\n---\n# t\n', 'utf8');
    }
    const r = await writeDistilledItem(mkItem({ title: '新条目' }), 90, ctx);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('容量');
    expect(recentFallbacks().some(e => e.component === 'store')).toBe(true);
  });

  it('全局类上限是 86', async () => {
    expect(CAPACITY.globalCategoryLimit).toBe(86);
    expect(CAPACITY.projectCategoryLimit).toBe(68);
  });
});

describe('工具函数', () => {
  it('countFiles 只数 md', async () => {
    const dir = join(root, 'x');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'a.md'), '', 'utf8');
    await writeFile(join(dir, 'b.txt'), '', 'utf8');
    expect(await countFiles(dir)).toBe(1);
  });

  it('countFiles 目录不存在返回 0', async () => {
    expect(await countFiles(join(root, 'nope'))).toBe(0);
  });

  it('findByTitle 能找回已有文件', async () => {
    const r = await writeDistilledItem(mkItem(), 80, ctx);
    const dir = join(root, 'projects/测试项目/decision');
    const found = await findByTitle(dir, '用 TypeScript 实现');
    expect(found).toBeTruthy();
  });

  it('findByTitle 找不到返回 null', async () => {
    expect(await findByTitle(join(root, 'x'), '不存在')).toBeNull();
  });
});

describe('批量写入', () => {
  it('单条失败不影响其他', async () => {
    const results = await writeDistilledItems([
      { item: mkItem({ title: 'A' }), quality: 90 },
      { item: mkItem({ title: 'B' }), quality: 90 },
    ], ctx);
    expect(results.length).toBe(2);
    expect(results.every(r => r.ok)).toBe(true);
  });
});

describe('toMemoryEntry 字段映射', () => {
  it('用户来源映射为 user_stated', () => {
    const e = toMemoryEntry(mkItem(), ctx, 90);
    expect(e.trust).toBe('user_stated');
  });
  it('外部来源映射为 external_copied', () => {
    const e = toMemoryEntry(mkItem({ sources: [{ at: '', speaker: 'external', content: 'x' }] }), ctx, 90);
    expect(e.trust).toBe('external_copied');
  });
  it('初始召回与成功计数为 0', () => {
    const e = toMemoryEntry(mkItem(), ctx, 90);
    expect(e.recallCount).toBe(0);
    expect(e.successCount).toBe(0);
  });
  it('项目条记录 project 字段', () => {
    const e = toMemoryEntry(mkItem(), ctx, 90);
    expect(e.project).toBe('测试项目');
  });
  it('全局条不记 project', () => {
    const e = toMemoryEntry(mkItem({ layer: 'global' }), ctx, 90);
    expect(e.project).toBeUndefined();
  });
});
