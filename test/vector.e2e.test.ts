import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SiliconFlowEmbedder, resolveConfig, testConnection, type EmbedderConfig } from '../src/core/index/embedder.js';
import { LanceVectorStore, chunkToRow } from '../src/core/index/lancedb.js';
import { clearFallbacks, recentFallbacks } from '../src/core/log.js';
import type { Chunk } from '../src/core/types/index.js';

let cfg: EmbedderConfig | null = null;
let embedder: SiliconFlowEmbedder | null = null;
let store: LanceVectorStore;
let dir: string;

beforeAll(async () => {
  clearFallbacks();
  cfg = await resolveConfig();
  if (cfg) embedder = new SiliconFlowEmbedder(cfg);
  dir = await mkdtemp(join(tmpdir(), 'ai-memory-vec-'));
  store = new LanceVectorStore(dir, 'test_chunks');
  await store.init();
});

afterAll(async () => {
  store?.close();
  try { await rm(dir, { recursive: true, force: true }); } catch {}
});

function mkChunk(id: string, content: string, heading = 'section'): Chunk {
  return { id, source: 'a.md', heading, headingLevel: 2, startLine: 1, endLine: 5, content, contentHash: 'h' };
}

describe.skipIf(!process.env.RUN_VECTOR_E2E)('向量端到端（需 RUN_VECTOR_E2E=1）', () => {
  it('embedding API 连通', async () => {
    expect(cfg, '未找到硅基流动配置').toBeTruthy();
    const r = await testConnection(cfg!);
    expect(r.ok).toBe(true);
    expect(r.dim).toBeGreaterThan(0);
    console.log(`[e2e] 连通 ok，维度=${r.dim}，耗时=${r.ms}ms`);
  }, 30000);

  it('写入向量并能语义检索到相关内容', async () => {
    const texts = [
      { id: 'c1', text: '记忆插件使用 TypeScript 实现', heading: '技术选型' },
      { id: 'c2', text: '用户喜欢吃白面馒头', heading: '偏好' },
      { id: 'c3', text: '数据库用 SQLite 存储索引', heading: '技术选型' },
    ];
    const vecs = await embedder!.embedBatch(texts.map(t => t.text));
    expect(vecs.length).toBe(3);

    const rows = texts.map((t, i) => chunkToRow(mkChunk(t.id, t.text, t.heading), vecs[i]));
    const w = await store.upsert(rows);
    expect(w.written).toBe(3);

    const stats = await store.stats();
    expect(stats.rows).toBeGreaterThanOrEqual(3);

    // 用「用什么语言写的」查询，应命中 c1（语义相近），而非 c2（无关）
    const qv = await embedder!.embed('这个项目用什么编程语言');
    const hits = await store.search(qv, 3);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].chunk.id).toBe('c1');
  }, 60000);

  it('按来源删除生效', async () => {
    const before = await store.stats();
    const n = await store.deleteBySource('a.md');
    const after = await store.stats();
    expect(n).toBeGreaterThan(0);
    expect(after.rows).toBeLessThan(before.rows);
  }, 15000);
});

describe('无向量配置时的降级', () => {
  it('配置缺失时 resolveConfig 返回 null 或有效配置', async () => {
    const c = await resolveConfig();
    // 要么有配置，要么明确返回 null（不抛错）
    expect(c === null || typeof c.baseUrl === 'string').toBe(true);
  });

  it('API 不可达时 testConnection 返回 ok=false 并留痕', async () => {
    clearFallbacks();
    const r = await testConnection({ baseUrl: 'http://127.0.0.1:1/nonexistent', apiKey: 'x', model: 'y' });
    expect(r.ok).toBe(false);
    expect(recentFallbacks().some(e => e.component === 'vector')).toBe(true);
  }, 20000);

  it('未初始化时 search 返回空而非抛错', async () => {
    const s = new LanceVectorStore(join(tmpdir(), 'never-created-db'), 'x');
    const r = await s.search([0.1, 0.2], 5);
    expect(r).toEqual([]);
  });
});
