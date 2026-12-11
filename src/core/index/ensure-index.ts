/**
 * 增量索引与切块缓存（ 索引持久化）
 * 地基不变量（manager.ts 原有）：**文件是唯一真源，索引只是可重建的派生数据**。
 * 本模块不改变这个地位：缓存丢了能重建，记忆不会丢；不一致时以文件为准。
 * 增量判据：mtime + size 双条件，**不用内容哈希**——mtime 变即重切，哈希是多余 IO。
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { recordFallback } from '../log.js';
import { chunkMarkdown, type ChunkOptions } from '../chunk/chunker.js';
import { scanMemoryFiles, type FileInfo } from './manager.js';
import type { Chunk } from '../types/index.js';

/** 缓存文件目录（相对记忆根） */
export const INDEX_DIR = '.index';
/** 切块缓存文件名 */
export const CHUNKS_FILE = 'chunks.json';

/** 缓存格式版本（结构变了升版本，旧缓存直接丢弃重建） */
export const CHUNK_CACHE_VERSION = 1;

/** 单个文件的元信息与切块结果 */
export interface FileCacheEntry {
  /** 相对记忆根的路径 */
  relPath: string;
  /** 修改时间（毫秒） */
  mtime: number;
  /** 文件大小（字节） */
  bytes: number;
  /** 该文件切出的片段 */
  chunks: Chunk[];
}

/** 切块缓存文件结构 */
export interface ChunkCache {
  version: number;
  /** 生成时间（ISO） */
  at: string;
  files: FileCacheEntry[];
}

/** 增量构建报告 */
export interface EnsureReport {
  /** 磁盘上的文件数 */
  files: number;
  /** 复用了缓存的文件数（未变） */
  reused: number;
  /** 重新切块的文件数（新增或已变） */
  rebuilt: number;
  /** 从缓存里剔除的文件数（已删除） */
  removed: number;
  /** 片段总数 */
  chunks: number;
  /** 耗时（毫秒） */
  elapsedMs: number;
  /** 错误 */
  errors: string[];
}

/** 缓存文件路径 */
export function chunkCachePath(memoryRoot: string): string {
  return join(memoryRoot, INDEX_DIR, CHUNKS_FILE);
}

/** 读缓存（文件不存在或版本不符返回 null） */
export async function readChunkCache(memoryRoot: string): Promise<ChunkCache | null> {
  try {
    const raw = await readFile(chunkCachePath(memoryRoot), 'utf8');
    const obj = JSON.parse(raw) as ChunkCache;
    if (!obj || obj.version !== CHUNK_CACHE_VERSION || !Array.isArray(obj.files)) return null;
    return obj;
  } catch {
    return null;
  }
}

/** 写缓存 */
export async function writeChunkCache(memoryRoot: string, cache: ChunkCache): Promise<void> {
  try {
    await mkdir(join(memoryRoot, INDEX_DIR), { recursive: true });
    await writeFile(chunkCachePath(memoryRoot), JSON.stringify(cache), 'utf8');
  } catch (e) {
    recordFallback('store', '索引缓存', '写失败', e instanceof Error ? e.message : String(e), false);
  }
}

/** 判断文件是否变了（mtime + size 双条件） */
function changed(entry: FileCacheEntry | undefined, f: FileInfo): boolean {
  if (!entry) return true;
  return entry.mtime !== f.mtime || entry.bytes !== f.bytes;
}

/**
 * 计算增量切块结果。
 * @param memoryRoot 记忆根
 * @param opts 切块选项
 * @param prev 上一轮缓存（无则全量重建）
 * @returns 新缓存 + 报告
 */
export async function computeChunks(
  memoryRoot: string,
  opts: { chunk?: ChunkOptions } = {},
  prev?: ChunkCache | null,
): Promise<{ cache: ChunkCache; report: EnsureReport }> {
  const t0 = Date.now();
  const report: EnsureReport = {
    files: 0, reused: 0, rebuilt: 0, removed: 0, chunks: 0, elapsedMs: 0, errors: [],
  };

  const files = await scanMemoryFiles(memoryRoot);
  report.files = files.length;

  const prevMap = new Map<string, FileCacheEntry>();
  for (const e of prev?.files ?? []) prevMap.set(e.relPath, e);

  const out: FileCacheEntry[] = [];
  const seen = new Set<string>();

  for (const f of files) {
    seen.add(f.relPath);
    const old = prevMap.get(f.relPath);
    if (!changed(old, f)) {
      // 未变：复用已存切块（慢层跳过）
      report.reused++;
      out.push(old as FileCacheEntry);
      report.chunks += (old as FileCacheEntry).chunks.length;
      continue;
    }
    // 变了或新增：重新切块
    try {
      const text = await readFile(f.absPath, 'utf8');
      const chunks = chunkMarkdown(text, f.relPath, opts.chunk);
      out.push({ relPath: f.relPath, mtime: f.mtime, bytes: f.bytes, chunks });
      report.rebuilt++;
      report.chunks += chunks.length;
    } catch (e) {
      report.errors.push(f.relPath + ': ' + String(e).slice(0, 100));
      report.rebuilt++;
    }
  }

  // 磁盘上已消失的文件：从缓存剔除
  for (const e of prev?.files ?? []) {
    if (!seen.has(e.relPath)) report.removed++;
  }

  const cache: ChunkCache = {
    version: CHUNK_CACHE_VERSION,
    at: new Date().toISOString(),
    files: out,
  };
  report.elapsedMs = Date.now() - t0;
  return { cache, report };
}

/**
 * 统一索引入口 —— CLI / harness 工具 / DSH 适配层共用一套。
 * 流程：读缓存 → 增量切块 → 写缓存 → 用全部 chunks 在内存重建倒排表（快层）。
 * @param memoryRoot 记忆根
 * @param fts 目标索引（内存实例）
 * @param opts 切块选项
 */
export async function ensureIndex(
  memoryRoot: string,
  fts: { upsertMany(chunks: Chunk[]): void; deleteBySource(source: string): void },
  opts: { chunk?: ChunkOptions } = {},
): Promise<EnsureReport> {
  const prev = await readChunkCache(memoryRoot);
  const { cache, report } = await computeChunks(memoryRoot, opts, prev);

  // 快层：全部 chunks 在内存重建倒排表
  // 先清空该来源再插入，保证「文件变短」时旧片段不残留
  for (const entry of cache.files) {
    fts.deleteBySource(entry.relPath);
    if (entry.chunks.length) fts.upsertMany(entry.chunks);
  }

  await writeChunkCache(memoryRoot, cache);
  return report;
}
