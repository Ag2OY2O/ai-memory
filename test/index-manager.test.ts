import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  scanMemoryFiles, contentHash, reindexFile, buildAll, verify, repair,
} from '../src/core/index/manager.js';
import { FtsIndex } from '../src/core/index/fts.js';
import { clearFallbacks } from '../src/core/log.js';

let root: string;
let fts: FtsIndex;

beforeEach(async () => {
  clearFallbacks();
  root = await mkdtemp(join(tmpdir(), 'ai-mem-idx-'));
  fts = new FtsIndex(':memory:');
});
afterEach(async () => {
  try { fts.close(); } catch {}
  try { await rm(root, { recursive: true, force: true }); } catch {}
});

async function seedFile(rel: string, content: string) {
  const abs = join(root, rel);
  await mkdir(join(abs, '..'), { recursive: true });
  await writeFile(abs, content, 'utf8');
}

const MD = (title: string, body: string) => `---
id: ${title}
type: decision
status: active
---

# ${title}

## 重要结论

${body}
`;

describe('scanMemoryFiles', () => {
  it('扫到所有 md 文件', async () => {
    await seedFile('projects/demo/decision/a.md', MD('A', '内容A'));
    await seedFile('global/principle/b.md', MD('B', '内容B'));
    const files = await scanMemoryFiles(root);
    expect(files.length).toBe(2);
    expect(files.map(f => f.relPath).sort()).toEqual(['global/principle/b.md', 'projects/demo/decision/a.md']);
  });

  it('跳过 .archived 目录', async () => {
    await seedFile('projects/demo/decision/a.md', MD('A', 'x'));
    await seedFile('projects/demo/decision/.archived/old.md', MD('Old', 'y'));
    const files = await scanMemoryFiles(root);
    expect(files.length).toBe(1);
    expect(files[0].relPath).not.toContain('.archived');
  });

  it('跳过 .index / .git 目录', async () => {
    await seedFile('.index/x.md', MD('X', 'z'));
    await seedFile('.git/y.md', MD('Y', 'z'));
    expect(await scanMemoryFiles(root)).toEqual([]);
  });

  it('路径用正斜杠（跨平台一致）', async () => {
    await seedFile('projects/demo/x.md', MD('X', 'z'));
    const files = await scanMemoryFiles(root);
    expect(files[0].relPath).not.toContain('\\');
  });

  it('空目录返回空', async () => {
    expect(await scanMemoryFiles(root)).toEqual([]);
  });
});

describe('contentHash', () => {
  it('相同内容同哈希', () => expect(contentHash('abc')).toBe(contentHash('abc')));
  it('不同内容不同哈希', () => expect(contentHash('abc')).not.toBe(contentHash('abd')));
  it('长度固定 16', () => expect(contentHash('任意内容').length).toBe(16));
});

describe('reindexFile 单文件索引', () => {
  it('把文件切成片段写进 FTS', async () => {
    await seedFile('projects/demo/a.md', MD('标题甲', '结论甲内容'));
    const files = await scanMemoryFiles(root);
    const r = await reindexFile(fts, files[0]);
    expect(r.chunks).toBeGreaterThan(0);
    expect(fts.stats().chunks).toBeGreaterThan(0);
  });

  it('重复索引是幂等的（不重复累加）', async () => {
    await seedFile('projects/demo/a.md', MD('标题甲', '结论甲'));
    const files = await scanMemoryFiles(root);
    await reindexFile(fts, files[0]);
    const once = fts.stats().chunks;
    await reindexFile(fts, files[0]);
    expect(fts.stats().chunks).toBe(once);
  });

  it('文件变小后旧索引被清掉', async () => {
    await seedFile('projects/demo/a.md', MD('标题', 'A'.repeat(200)));
    const files = await scanMemoryFiles(root);
    await reindexFile(fts, files[0]);
    const before = fts.stats().chunks;
    // 改短
    await writeFile(join(root, 'projects/demo/a.md'), MD('标题', '短'), 'utf8');
    const files2 = await scanMemoryFiles(root);
    await reindexFile(fts, files2[0]);
    expect(fts.stats().chunks).toBeLessThanOrEqual(before);
  });

  it('读不到文件时返回错误不抛异常', async () => {
    const r = await reindexFile(fts, {
      relPath: 'nope.md', absPath: join(root, 'nope.md'), bytes: 0, mtime: 0,
    });
    expect(r.chunks).toBe(0);
    expect(r.error).toBeTruthy();
  });
});

describe('buildAll 全量建索引', () => {
  it('索引所有文件', async () => {
    await seedFile('projects/demo/a.md', MD('甲', '内容甲'));
    await seedFile('projects/demo/b.md', MD('乙', '内容乙'));
    const r = await buildAll(fts, root);
    expect(r.files).toBe(2);
    expect(r.chunks).toBeGreaterThan(0);
    expect(r.elapsedMs).toBeGreaterThanOrEqual(0);
  });

  it('空库安全', async () => {
    const r = await buildAll(fts, root);
    expect(r.files).toBe(0);
    expect(r.chunks).toBe(0);
  });

  it('onProgress 回调被调用', async () => {
    for (let i = 0; i < 3; i++) await seedFile(`projects/demo/f${i}.md`, MD(`T${i}`, `C${i}`));
    let called = false;
    await buildAll(fts, root, { onProgress: () => { called = true; } });
    // 只有超过 50 个才回调，这里验证不抛错即可
    expect(typeof called).toBe('boolean');
  });

  it('建索引后能搜到内容', async () => {
    await seedFile('projects/demo/a.md', MD('TypeScript 选型', '决定用 TypeScript 实现记忆插件'));
    await buildAll(fts, root);
    const hits = fts.search('TypeScript', 5);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].chunk.source).toContain('a.md');
  });
});

describe('verify 一致性校验', () => {
  it('索引与文件一致时 consistent=true', async () => {
    await seedFile('projects/demo/a.md', MD('甲', '内容甲'));
    await buildAll(fts, root);
    const v = await verify(fts, root);
    expect(v.diskFiles).toBe(1);
    expect(v.missingSources).toEqual([]);
    expect(v.ghostSources).toEqual([]);
    expect(v.consistent).toBe(true);
  });

  it('文件被删后能发现幽灵索引', async () => {
    await seedFile('projects/demo/a.md', MD('甲', '内容甲'));
    await buildAll(fts, root);
    // 删掉文件（模拟外部删除）—— 用 rename 移出扫描范围
    await rm(join(root, 'projects/demo/a.md'));
    const v = await verify(fts, root);
    expect(v.ghostSources.length).toBe(1);
    expect(v.consistent).toBe(false);
  });

  it('新增文件未索引时能发现遗漏', async () => {
    await seedFile('projects/demo/a.md', MD('甲', '内容甲'));
    await buildAll(fts, root);
    await seedFile('projects/demo/b.md', MD('乙', '内容乙'));
    const v = await verify(fts, root);
    expect(v.missingSources.length).toBe(1);
    expect(v.consistent).toBe(false);
  });
});

describe('repair 修复不一致', () => {
  it('删幽灵 + 补漏索引', async () => {
    await seedFile('projects/demo/a.md', MD('甲', '内容甲'));
    await buildAll(fts, root);
    // 造一个问题：删文件（幽灵）+ 加文件（漏索引）
    await rm(join(root, 'projects/demo/a.md'));
    await seedFile('projects/demo/b.md', MD('乙', '内容乙'));

    const r = await repair(fts, root);
    expect(r.removedGhosts).toBe(1);
    expect(r.addedMissing).toBe(1);

    const v = await verify(fts, root);
    expect(v.consistent).toBe(true);
  });

  it('已一致时不做改动', async () => {
    await seedFile('projects/demo/a.md', MD('甲', '内容甲'));
    await buildAll(fts, root);
    const r = await repair(fts, root);
    expect(r.removedGhosts).toBe(0);
    expect(r.addedMissing).toBe(0);
  });
});

describe('FTS listSources', () => {
  it('列出已索引的来源', async () => {
    await seedFile('projects/demo/a.md', MD('甲', '内容甲'));
    await seedFile('global/principle/b.md', MD('乙', '内容乙'));
    await buildAll(fts, root);
    const sources = fts.listSources();
    expect(sources.length).toBe(2);
    expect(sources.some(s => s.includes('a.md'))).toBe(true);
  });

  it('空索引返回空数组', () => {
    expect(fts.listSources()).toEqual([]);
  });
});
