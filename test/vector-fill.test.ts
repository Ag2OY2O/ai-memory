import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fillVectorIndex, LanceVectorStore, vectorCachePath } from '../src/core/index.js';

// LanceDB 是可选依赖：未安装时整组跳过（开源仓库默认不装）
async function lanceAvailable(): Promise<boolean> {
  try { await import('@lancedb/lancedb'); return true; } catch { return false; }
}
const HAS_LANCE = await lanceAvailable();

const dirs: string[] = [];
afterEach(async () => { while (dirs.length) await rm(dirs.pop() as string, { recursive: true, force: true }); });
async function root(): Promise<string> { const d = await mkdtemp(join(tmpdir(), 'aimem-vfill-')); dirs.push(d); return d; }
const md = (id: string) => '---\nid: ' + id + '\ntype: state\nstatus: active\ntrust: user_stated\nimportance: 0.8\ncreated: 2026-11-30\nupdated: 2026-11-30\n---\n\n# ' + id + '\n\n## 重要结论\n沈知夏 24 岁，全名沈知夏\n';

/** mock embedder：按文本关键词生成确定性向量（不用真 API） */
function mockEmbed() {
  let calls = 0;
  return {
    embed: async (text: string): Promise<number[]> => {
      calls++;
      const v = [0, 0, 0];
      if (text.includes('沈知夏') || text.includes('全名')) v[0] = 1;
      if (text.includes('24')) v[1] = 1;
      if (text.includes('结论') || text.includes('重要')) v[2] = 1;
      return v.some(x => x) ? v : [0.1, 0.1, 0.1];
    },
    get count() { return calls; },
  };
}

describe.skipIf(!HAS_LANCE)('向量索引填充（LanceDB 可选依赖）', () => {
  it('首轮填充：切块→embed→upsert，search 能召回', async () => {
    const r = await root();
    const dir = join(r, 'global', 'state');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'm1.md'), md('m1'), 'utf8');
    const store = new LanceVectorStore(join(r, '.index', 'vectors'));
    const emb = mockEmbed();
    const report = await fillVectorIndex(r, emb, store);
    expect(report.files).toBe(1);
    expect(report.embedded).toBe(1);
    expect(report.vectorsWritten).toBeGreaterThan(0);
    expect(emb.count).toBeGreaterThan(0);
    const hits = await store.search([1, 0, 0], 5);
    expect(hits.length).toBeGreaterThan(0);
  });

  it('增量：未变文件跳过 embed（零 API）', async () => {
    const r = await root();
    const dir = join(r, 'global', 'state');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'm1.md'), md('m1'), 'utf8');
    const store = new LanceVectorStore(join(r, '.index', 'vectors'));
    const emb = mockEmbed();
    const first = await fillVectorIndex(r, emb, store);
    const afterFirst = emb.count;
    const second = await fillVectorIndex(r, emb, store);
    expect(second.embedded).toBe(0);
    expect(second.skipped).toBe(1);
    expect(emb.count).toBe(afterFirst);   // 没有再调 embed
  });

  it('force=true 忽略缓存重 embed', async () => {
    const r = await root();
    const dir = join(r, 'global', 'state');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'm1.md'), md('m1'), 'utf8');
    const store = new LanceVectorStore(join(r, '.index', 'vectors'));
    const emb = mockEmbed();
    await fillVectorIndex(r, emb, store);
    const before = emb.count;
    const r2 = await fillVectorIndex(r, emb, store, { force: true });
    expect(r2.embedded).toBe(1);
    expect(emb.count).toBeGreaterThan(before);
  });

  it('embed 抛错不崩，记录 failed 并继续', async () => {
    const r = await root();
    const dir = join(r, 'global', 'state');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'm1.md'), md('m1'), 'utf8');
    const store = new LanceVectorStore(join(r, '.index', 'vectors'));
    const report = await fillVectorIndex(r, { embed: async () => { throw new Error('429'); } }, store);
    expect(report.failed).toBe(1);
  });

  it('缓存落 .index/vector-cache.json', async () => {
    const r = await root();
    const dir = join(r, 'global', 'state');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'm1.md'), md('m1'), 'utf8');
    await fillVectorIndex(r, mockEmbed(), new LanceVectorStore(join(r, '.index', 'vectors')));
    const { readFile } = await import('node:fs/promises');
    const cache = JSON.parse(await readFile(vectorCachePath(r), 'utf8'));
    expect(cache.version).toBe(1);
    expect(cache.files['global/state/m1.md']).toBeTruthy();
  });
});
