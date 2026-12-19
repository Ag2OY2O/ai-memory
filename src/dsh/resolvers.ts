/**
 * DSH 接线 · 三个真实依赖实现
 * 把 adapter 的三个接口接到真实能力：
 * recall → core/search/hybridSearch（FtsIndex + EntryStore）
 */
import { readFile } from 'node:fs/promises';
import { FtsIndex } from '../core/index/fts.js';
import { EntryStore } from '../core/search/entry-store.js';
import { hybridSearch } from '../core/search/index.js';
import { parseMemoryFile } from '../core/store/markdown.js';
import { scanMemoryFiles } from '../core/index/manager.js';
import type { RecallDeps } from './recall-tools.js';
import type { VectorSearcher, Embedder as SearchEmbedder } from '../core/search/index.js';
import { LanceVectorStore } from '../core/index/lancedb.js';
import { resolveVectorDbPath } from '../core/index/vector-path.js';
import { Embedder, resolveConfig as resolveEmbedConfig } from '../core/index/embedder.js';
import { fillVectorIndex } from '../core/index/vector-index.js';
import type { PointerResolver, EvidencePointer, FlashbackContext, FlashbackCard } from './types.js';
import { fallbackTitle } from './types.js';
import { gateFlashback, gateFlashbackQuick, FlashbackThrottle, DEFAULT_FLASHBACK_CONFIG, type FlashbackConfig } from './flashback-recall.js';

/** 会话消息（最小形状，宿主按此注入即可） */
export interface SessionMessage {
  /** 消息序号（对应证据指针 msg） */
  index: number;
  /** 角色 */
  role: 'user' | 'assistant' | string;
  /** 原文 */
  content: string;
}

/** 证据指针回查：从注入的会话消息按序号取真实原文（模型只给坐标，工具取原文） */
export function createSessionResolver(messages: SessionMessage[]): PointerResolver {
  const byIndex = new Map(messages.map(m => [m.index, m]));
  return {
    async resolve(pointer: EvidencePointer): Promise<string[]> {
      const out: string[] = [];
      for (const i of pointer.msg) {
        const m = byIndex.get(i);
        if (!m) throw new Error('消息序号 ' + i + ' 不存在于会话 ' + pointer.session);
        out.push(m.role + ': ' + m.content);   // 逐字原文 + 角色前缀（可审计）
      }
      // quote 可选校验：序号错位时人/模型都能发现
      if (pointer.quote && !out.some(s => s.includes(pointer.quote!))) {
        throw new Error('quote 与序号指向的原文不符（可能序号错位）');
      }
      return out;
    },
  };
}

/** 真实检索依赖：有 embed 配置+向量库时启用向量通道，否则降级 BM25 */
export function createRecallDeps(
  memoryRoot: string,
  vectorOverride?: { vector: VectorSearcher; embedder: SearchEmbedder },
): RecallDeps {
  return {
    async wordSearch(query, topK) {
      return await search(memoryRoot, query, topK, false);
    },
    async mixedSearch(query, topK) {
      const vd = vectorOverride ?? await tryVectorDeps(memoryRoot);
      return await search(memoryRoot, query, topK, true, vd);
    },
    async hardRead(id) {
      const files = await scanMemoryFiles(memoryRoot);
      const hit = files.find(f => f.relPath.endsWith(id + '.md'));
      if (!hit) return undefined;
      return await readFile(hit.absPath, 'utf8');
    },
  };
}

/** 文件签名：relPath:mtime:bytes 排序拼接。轻量（只 stat，不读内容），用来判断要不要重建。 */
function filesSig(files: Array<{ relPath: string; mtime: number; bytes: number }>): string {
  return files.map(f => f.relPath + ':' + f.mtime + ':' + f.bytes).sort().join('|');
}

/** 索引 + 元数据缓存（按记忆根）：文件签名没变就复用内存实例，避免每轮/每次调用全量重建。 */
interface CachedIndex { sig: string; fts: FtsIndex; store: EntryStore }
const indexCache = new Map<string, CachedIndex>();
const indexInflight = new Map<string, Promise<CachedIndex>>();

/**
 * 取（或按文件签名重建）记忆根的 FTS 索引与元数据。
 * 命中缓存时只做 scanMemoryFiles（readdir + stat），不读文件/不切块/不建倒排。
 * 重建走 ensureIndex（增量切块缓存 + 内存倒排），并发同根请求去重。
 */
export async function getIndex(memoryRoot: string): Promise<CachedIndex> {
  const files = await scanMemoryFiles(memoryRoot);
  const sig = filesSig(files);
  const hit = indexCache.get(memoryRoot);
  if (hit && hit.sig === sig) return hit;
  const inflight = indexInflight.get(memoryRoot);
  if (inflight) return inflight;
  const p = (async () => {
    const fts = new FtsIndex(':memory:');
    const { ensureIndex } = await import('../core/index/ensure-index.js');
    await ensureIndex(memoryRoot, fts);
    const store = new EntryStore();
    await store.load(memoryRoot);
    const next = { sig, fts, store };
    indexCache.set(memoryRoot, next);
    return next;
  })();
  indexInflight.set(memoryRoot, p);
  try {
    return await p;
  } finally {
    indexInflight.delete(memoryRoot);
  }
}

/** 探测向量依赖：有 embed 配置才建向量库；失败降级 null（不抛，走 BM25） */
interface CachedVectorDeps { sig: string; embedder: Embedder; store: LanceVectorStore; vector: VectorSearcher }
const vectorDepsCache = new Map<string, CachedVectorDeps>();

async function tryVectorDeps(root: string): Promise<{ vector: VectorSearcher; embedder: SearchEmbedder } | null> {
  try {
    const files = await scanMemoryFiles(root);
    const sig = filesSig(files);
    const hit = vectorDepsCache.get(root);
    if (hit) {
      // 连接与 embedder 复用；只有文件签名变化才重跑增量填充
      if (hit.sig !== sig) {
        await fillVectorIndex(root, hit.embedder, hit.store);
        hit.sig = sig;
      }
      return { vector: hit.vector, embedder: hit.embedder };
    }
    const cfg = await resolveEmbedConfig(root);
    if (!cfg) return null;
    const embedder = new Embedder(cfg);
    const store = new LanceVectorStore(resolveVectorDbPath(root));
    const init = await store.init();
    if (!init.ok) return null;
    // 首轮/增量填充：表空或文件变化时 embed+upsert（未变文件靠缓存跳过，零 API）
    await fillVectorIndex(root, embedder, store);
    const vector: VectorSearcher = {
      async search(vec, limit) {
        const rows = await store.search(vec, limit);
        return rows.map(r => ({ chunkId: r.chunk.id, chunk: r.chunk, score: r.score }));
      },
    };
    vectorDepsCache.set(root, { sig, embedder, store, vector });
    return { vector, embedder };
  } catch {
    return null;
  }
}

async function search(
  root: string,
  query: string,
  topK: number,
  useVector: boolean,
  vd?: { vector: VectorSearcher; embedder: SearchEmbedder } | null,
  /** 复用缓存索引（闪回词表检测 + 检索共用一份）；省略则走 getIndex */
  index?: CachedIndex,
) {
  const { fts, store } = index ?? await getIndex(root);
  const r = await hybridSearch(query, {
    fts, memoryRoot: root,
    entryOf: (mid, src) => store.getBySource(src) ?? store.getById(mid),
    // 本地 rule 重排信号（零模型调用）：闪回与工具检索共用同一套元数据
    signalsOf: (mid) => {
      const e = store.getById(mid);
      if (!e) return {};
      return { importance: e.importance, utility: e.utility, conflictSeenCount: e.conflictSeenCount };
    },
    totalRecall: 100, baselineRate: 0.7,
    ...(useVector && vd ? { vector: vd.vector, embedder: vd.embedder } : {}),
  }, { topK, useVector });
  return r.hits.map(h => ({
    // chunk 可能没带 memoryId：按 source 回查元数据拿真 id（闪回卡要给硬想用）
    id: h.chunk.memoryId ?? store.getBySource(h.chunk.source)?.id ?? h.chunk.source,
    title: h.chunk.heading || fallbackTitle(h.chunk.content),
    conclusion: h.chunk.content.slice(0, 120),
    applicability: h.applicability,
  }));
}

/**
 * 闪回取卡：按当前用户消息检索 → 本地 rule 重排 → top6 索引卡。
 * 不传 message 时退回旧的「按 importance 取卡」——兼容无消息场景与既有测试。
 */
export function createFlashbackCards(
  memoryRoot: string,
  limit = 6,
  config: Partial<FlashbackConfig> = {},
): (message?: string) => Promise<FlashbackContext> {
  const cfg: FlashbackConfig = { ...DEFAULT_FLASHBACK_CONFIG, ...config, cardLimit: limit };
  // 节流状态在闭包内跨轮维护：被不注入判定拦截的轮不计窗口
  const throttle = new FlashbackThrottle(cfg);
  return async (message?: string) => {
    // 旧路径：无消息 → 按重要度取卡（保持既有行为）
    if (!message || !message.trim()) {
      const files = await scanMemoryFiles(memoryRoot);
      const ranked: Array<{ importance: number; card: FlashbackCard }> = [];
      for (const f of files) {
        const raw = await readFile(f.absPath, 'utf8');
        const e = parseMemoryFile(raw, f.relPath);
        if (e.status !== 'active') continue;
        ranked.push({
          importance: e.importance ?? 0.5,
          card: {
            id: e.id,
            title: (e.title || fallbackTitle(e.conclusion)).slice(0, 14),
            conclusion: e.conclusion.slice(0, 60),
            category: e.type as string,
            applicability: e.applicability,
          },
        });
      }
      ranked.sort((a, b) => b.importance - a.importance);
      return { cards: ranked.slice(0, cfg.cardLimit).map(x => x.card) };
    }

    // 快速拦截：空消息 / 功能句表（不需要建索引；被拦下的轮零成本）
    if (gateFlashbackQuick(message)) return { cards: [] };

    // 新路径：取缓存索引 → 词表检测 → 检索 → rule 重排 → top6
    try {
      const idx = await getIndex(memoryRoot);
      const gate = gateFlashback({ message, vocab: idx.fts.vocabulary(), queryLimit: cfg.queryLimit });
      // 拦截轮不调 decide（不计窗口）；放行轮按概率+窗口上下限决定是否真闪
      if (!gate.inject || !throttle.decide(true)) return { cards: [] };
      const hits = await search(memoryRoot, gate.queries.join(' '), cfg.cardLimit, false, null, idx);
      return {
        cards: hits.slice(0, cfg.cardLimit).map(h => ({
          id: h.id,
          title: h.title.slice(0, 14),
          conclusion: h.conclusion.slice(0, 60),
          applicability: h.applicability,
        })),
      };
    } catch (e) {
      // 闪回是纯增益注入：索引构建/检索失败降级为空卡，不让异常打断宿主会话
      console.debug('[flashback] 索引或检索失败，降级为空卡:', e);
      return { cards: [] };
    }
  };
}
