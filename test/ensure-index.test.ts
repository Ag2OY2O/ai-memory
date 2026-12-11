import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, utimes, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ensureIndex, computeChunks, readChunkCache, writeChunkCache,
  chunkCachePath, CHUNK_CACHE_VERSION,
} from '../src/core/index/ensure-index.js';
import { scanMemoryFiles } from '../src/core/index/manager.js';
import { FtsIndex } from '../src/core/index/fts.js';

const dirs: string[] = [];
async function tmpRoot(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'aimem-idx-'));
  dirs.push(d);
  return d;
}

/** 写一个记忆文件（格式仿真实记忆） */
async function writeMemory(dir: string, name: string, body: string): Promise<string> {
  const p = join(dir, name);
  await writeFile(p, '---\nid: ' + name.replace(/\.md$/, '') + '\n---\n\n# 标题\n\n' + body + '\n', 'utf8');
  return p;
}

afterEach(async () => {
  while (dirs.length) {
    const d = dirs.pop() as string;
    await rm(d, { recursive: true, force: true });
  }
});

describe('索引持久化（ 增量切块 + 切块缓存）', () => {
  it('首次全量：文件被扫描并切块', async () => {
    const root = await tmpRoot();
    await writeMemory(root, 'a.md', '这是第一条记忆的正文内容。');
    const { cache, report } = await computeChunks(root);
    expect(report.files).toBe(1);
    expect(report.rebuilt).toBe(1);
    expect(report.reused).toBe(0);
    expect(report.chunks).toBeGreaterThan(0);
    expect(cache.version).toBe(CHUNK_CACHE_VERSION);
  });

  it('第二次调用：未变文件全部复用（慢层跳过）', async () => {
    const root = await tmpRoot();
    await writeMemory(root, 'a.md', '第一条记忆正文。');
    await writeMemory(root, 'b.md', '第二条记忆正文。');
    const first = await computeChunks(root);
    expect(first.report.rebuilt).toBe(2);

    // 第二次用第一轮的缓存
    const second = await computeChunks(root, {}, first.cache);
    expect(second.report.reused).toBe(2);
    expect(second.report.rebuilt).toBe(0);
  });

  it('文件变了：只重建那一个，其余复用', async () => {
    const root = await tmpRoot();
    const pa = await writeMemory(root, 'a.md', '第一条记忆正文。');
    await writeMemory(root, 'b.md', '第二条记忆正文。');
    const first = await computeChunks(root);

    // 改 a.md，并推进 mtime（否则同毫秒内改完可能 mtime 不变）
    await writeFile(pa, '---\nid: a\n---\n\n# 新标题\n\n改过的内容。\n', 'utf8');
    const st = await stat(pa);
    await utimes(pa, new Date(st.atimeMs + 2000), new Date(st.mtimeMs + 2000));

    const second = await computeChunks(root, {}, first.cache);
    expect(second.report.rebuilt).toBe(1);
    expect(second.report.reused).toBe(1);
  });

  it('文件被删除：从缓存剔除（removed 计数）', async () => {
    const root = await tmpRoot();
    const pa = await writeMemory(root, 'a.md', '第一条。');
    await writeMemory(root, 'b.md', '第二条。');
    const first = await computeChunks(root);
    await rm(pa);
    const second = await computeChunks(root, {}, first.cache);
    expect(second.report.removed).toBe(1);
    expect(second.cache.files.find((f) => f.relPath.endsWith('a.md'))).toBeUndefined();
  });

  it('缓存可落盘并读回', async () => {
    const root = await tmpRoot();
    await writeMemory(root, 'a.md', '正文。');
    const { cache } = await computeChunks(root);
    await writeChunkCache(root, cache);
    const back = await readChunkCache(root);
    expect(back).not.toBeNull();
    expect(back?.files).toHaveLength(1);
    expect(back?.files[0].chunks.length).toBeGreaterThan(0);
  });

  it('缓存文件不存在时读出 null', async () => {
    const root = await tmpRoot();
    expect(await readChunkCache(root)).toBeNull();
  });

  it('版本不符的缓存按无效处理（直接重建，不报错）', async () => {
    const root = await tmpRoot();
    await mkdir(join(root, '.index'), { recursive: true });
    await writeFile(chunkCachePath(root), JSON.stringify({ version: 999, files: [] }), 'utf8');
    expect(await readChunkCache(root)).toBeNull();
  });

  it('ensureIndex：两次调用第二次零重建，且索引可检索', async () => {
    const root = await tmpRoot();
    await writeMemory(root, 'a.md', '项目使用了 pnpm 管理依赖。');
    const fts1 = new FtsIndex(':memory:');
    const r1 = await ensureIndex(root, fts1);
    expect(r1.rebuilt).toBe(1);
    const hits1 = fts1.search('pnpm', 5);
    expect(hits1.length).toBeGreaterThan(0);
    fts1.close();

    const fts2 = new FtsIndex(':memory:');
    const r2 = await ensureIndex(root, fts2);
    expect(r2.rebuilt).toBe(0);
    expect(r2.reused).toBe(1);
    const hits2 = fts2.search('pnpm', 5);
    expect(hits2.length).toBeGreaterThan(0);
    fts2.close();
  });

  it('文件变短后旧片段不残留（先删该来源再插）', async () => {
    const root = await tmpRoot();
    const pa = await writeMemory(root, 'a.md', '原始内容里有一个很独特的词：紫貂。');
    const fts1 = new FtsIndex(':memory:');
    await ensureIndex(root, fts1);
    expect(fts1.search('紫貂', 5).length).toBeGreaterThan(0);
    fts1.close();

    await writeFile(pa, '---\nid: a\n---\n\n# 标题\n\n完全不同的内容。\n', 'utf8');
    const st = await stat(pa);
    await utimes(pa, new Date(st.atimeMs + 2000), new Date(st.mtimeMs + 2000));

    const fts2 = new FtsIndex(':memory:');
    await ensureIndex(root, fts2);
    expect(fts2.search('紫貂', 5).length).toBe(0);
    fts2.close();
  });
});

describe('范本等非记忆文件不进索引', () => {
  it('下划线前缀的 .md 文件被排除', async () => {
    const root = await tmpRoot();
    await writeMemory(root, 'a.md', '正常记忆。');
    await writeFile(join(root, '_memory-format.md'), '# 范本\n\nfrontmatter 字段清单……\n', 'utf8');
    const files = await scanMemoryFiles(root);
    expect(files.some((f) => f.relPath.includes('_memory-format'))).toBe(false);
    expect(files.some((f) => f.relPath.endsWith('a.md'))).toBe(true);
  });

  it('范本文件不产生切块', async () => {
    const root = await tmpRoot();
    await writeFile(join(root, '_memory-format.md'), '# 范本\n\n内容\n', 'utf8');
    const { cache, report } = await computeChunks(root);
    expect(report.files).toBe(0);
    expect(cache.files).toHaveLength(0);
  });
});
