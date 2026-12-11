/**
 * 向量索引填充——补上「向量表从未被写入」的缺口。
 * 链路：扫描记忆文件 → chunkMarkdown → embed 每块 → LanceVectorStore.upsert。
 * 增量：按 (relPath, mtime, size) 缓存，未变文件跳过 embed（省 API）。
 * embedder 注入（不 import 内核），mock 可单测；真实 embedding 需有额度 provider。
 * 缓存 .index/vector-cache.json（与 chunk 缓存同目录，结构独立）。
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chunkMarkdown } from '../chunk/chunker.js';
import { scanMemoryFiles, type FileInfo } from './manager.js';
import { LanceVectorStore, type VectorRow } from './lancedb.js';
import { recordFallback } from '../log.js';

export interface EmbedLike { embed(text: string): Promise<number[]> }

interface VectorCacheEntry { mtime: number; bytes: number }
export interface VectorCache { version: 1; files: Record<string, VectorCacheEntry> }

const CACHE_VERSION = 1;
export function vectorCachePath(root: string): string {
  return join(root, '.index', 'vector-cache.json');
}

async function loadCache(root: string): Promise<VectorCache> {
  try {
    const o = JSON.parse(await readFile(vectorCachePath(root), 'utf8')) as VectorCache;
    return o?.version === CACHE_VERSION && o.files ? o : { version: 1, files: {} };
  } catch {
    return { version: 1, files: {} };
  }
}

async function saveCache(root: string, cache: VectorCache): Promise<void> {
  try {
    await mkdir(join(root, '.index'), { recursive: true });
    await writeFile(vectorCachePath(root), JSON.stringify(cache), 'utf8');
  } catch (e) {
    recordFallback('vector', '缓存写盘', '失败', e);
  }
}

function fileChanged(f: FileInfo, c: VectorCacheEntry | undefined): boolean {
  return !c || c.mtime !== f.mtime || c.bytes !== f.bytes;
}

export interface FillReport {
  files: number;
  embedded: number;
  skipped: number;
  failed: number;
  vectorsWritten: number;
  note?: string;
}

/**
 * 填充向量索引：只处理变化文件；embed 失败降级（不抛），已写入的留着。
 * force=true 忽略缓存全量重 embed。
 */
export async function fillVectorIndex(
  root: string,
  embedder: EmbedLike,
  store: LanceVectorStore,
  opts: { force?: boolean; maxChunksPerFile?: number } = {},
): Promise<FillReport> {
  const report: FillReport = { files: 0, embedded: 0, skipped: 0, failed: 0, vectorsWritten: 0 };
  const cache = await loadCache(root);
  const files = await scanMemoryFiles(root);

  for (const f of files) {
    report.files++;
    if (!opts.force && !fileChanged(f, cache.files[f.relPath])) {
      report.skipped++;
      continue;
    }
    try {
      const raw = await readFile(f.absPath, 'utf8');
      const chunks = chunkMarkdown(raw, f.relPath, { maxChunks: opts.maxChunksPerFile });
      const rows: VectorRow[] = [];
      for (const c of chunks) {
        const vector = await embedder.embed(c.content);
        if (!vector.length) continue;
        rows.push({
          chunkId: c.id, source: c.source, heading: c.heading,
          startLine: c.startLine, endLine: c.endLine,
          content: c.content, memoryId: c.memoryId, vector,
        });
      }
      // 先删旧向量再写新的（幂等）——顺序反了会把刚写的删掉
      await store.deleteBySource(f.relPath);
      if (rows.length) {
        const r = await store.upsert(rows);
        report.vectorsWritten += r.written;
        if (r.note) report.note = r.note;
      }
      cache.files[f.relPath] = { mtime: f.mtime, bytes: f.bytes };
      report.embedded++;
    } catch (e) {
      report.failed++;
      recordFallback('vector', '填充索引', '失败', f.relPath + ': ' + String(e).slice(0, 100));
    }
  }

  await saveCache(root, cache);
  return report;
}
