/**
 * 索引管理器 —— 把「记忆文件」变成「可检索索引」
 * 核心不变量（这是整套系统的地基）：
 * **文件是唯一真源，索引只是可重建的派生数据。**
 * 所以：
 * 1. 索引丢了能重建，记忆不会丢
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { recordFallback } from '../log.js';
import { chunkMarkdown, type ChunkOptions } from '../chunk/chunker.js';
import { CATEGORY_CHAIN } from '../types/categories.js';
import { FtsIndex } from './fts.js';
import type { Chunk } from '../types/index.js';
import { parseMemoryFile } from '../store/markdown.js';
import { checkConsistency, type ConsistencyIssue } from '../a5/consistency.js';

/** 一个记忆文件的信息 */
export interface FileInfo {
  /** 相对记忆根的路径（正斜杠） */
  relPath: string;
  /** 绝对路径 */
  absPath: string;
  /** 大小（字节） */
  bytes: number;
  /** 修改时间（毫秒） */
  mtime: number;
}

/** 索引构建报告 */
export interface BuildReport {
  /** 扫描到的文件数 */
  files: number;
  /** 产生的片段数 */
  chunks: number;
  /** 跳过的文件（读失败等） */
  skipped: string[];
  /** 耗时（毫秒） */
  elapsedMs: number;
  /** 错误 */
  errors: string[];
}

/** 一致性校验结果 */
export interface VerifyReport {
  /** 索引里的来源数 */
  indexedSources: number;
  /** 磁盘上的文件数 */
  diskFiles: number;
  /** 索引有但文件没了（幽灵） */
  ghostSources: string[];
  /** 文件有但索引里没有（漏索引） */
  missingSources: string[];
  /** A5 status↔目录残骸（active 却在 .archived/ 等） */
  statusIssues: ConsistencyIssue[];
  /** 一致（含索引↔文件与 status↔目录两轴） */
  consistent: boolean;
}

/** 扫描记忆根下的所有 .md 文件（跳过 .archived 与索引目录） */
export async function scanMemoryFiles(memoryRoot: string, opts: { includeArchived?: boolean } = {}): Promise<FileInfo[]> {
  const out: FileInfo[] = [];
  const SKIP = new Set(['.index', '.git', 'node_modules', '.audit']);
  if (!opts.includeArchived) SKIP.add('.archived');
  // 下划线前缀 = 非记忆文件（如 _memory-format.md 范本、_notes 等），不进索引
  const isMetaFile = (name: string): boolean => name.startsWith('_');

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 5) return;                  // 防深递归
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch { return; }

    for (const e of entries) {
      if (SKIP.has(e.name)) continue;
      const abs = join(dir, e.name);
      if (e.isDirectory()) {
        await walk(abs, depth + 1);
      } else if (e.name.endsWith('.md') && !isMetaFile(e.name)) {
        try {
          const st = await stat(abs);
          out.push({
            relPath: relative(memoryRoot, abs).replace(/\\/g, '/'),
            absPath: abs,
            bytes: st.size,
            mtime: st.mtimeMs,
          });
        } catch { /* 单文件失败跳过 */ }
      }
    }
  }

  await walk(memoryRoot, 0);
  return out;
}

/** 从文件内容算出内容哈希（用于判断是否变化） */
export function contentHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/**
 * 重建单个文件的索引。
 * 流程：读文件 → 切分 → 写入 FTS。
 * 先删该来源的旧索引，再插新的（幂等）。
 */
export async function reindexFile(
  fts: FtsIndex,
  file: FileInfo,
  chunkOpts: ChunkOptions = {},
): Promise<{ chunks: number; error?: string }> {
  try {
    const text = await readFile(file.absPath, 'utf8');
    const chunks = chunkMarkdown(text, file.relPath, chunkOpts);
    // 先清旧的（文件可能变短了）
    fts.deleteBySource(file.relPath);
    if (chunks.length) {
      fts.upsertMany(chunks.map(c => ({
        ...c,
        memoryId: c.memoryId,
      })));
    }
    return { chunks: chunks.length };
  } catch (e) {
    recordFallback('store', '索引单文件', '跳过', `${file.relPath}: ${String(e).slice(0, 80)}`, false);
    return { chunks: 0, error: String(e).slice(0, 120) };
  }
}

/**
 * 全量构建索引。
 * 用于：首次安装、索引损坏后重建、或用户手动触发。
 */
export async function buildAll(
  fts: FtsIndex,
  memoryRoot: string,
  opts: { chunk?: ChunkOptions; onProgress?: (done: number, total: number) => void } = {},
): Promise<BuildReport> {
  const t0 = Date.now();
  const report: BuildReport = { files: 0, chunks: 0, skipped: [], elapsedMs: 0, errors: [] };

  const files = await scanMemoryFiles(memoryRoot);
  report.files = files.length;

  for (let i = 0; i < files.length; i++) {
    const r = await reindexFile(fts, files[i], opts.chunk);
    report.chunks += r.chunks;
    if (r.error) report.errors.push(`${files[i].relPath}: ${r.error}`);
    if (opts.onProgress && (i + 1) % 50 === 0) opts.onProgress(i + 1, files.length);
  }

  report.elapsedMs = Date.now() - t0;
  return report;
}

/**
 * 一致性校验：对比索引里的来源与磁盘上的文件。
 * 两种问题：
 * 幽灵（ghost）：索引里有，但文件没了 → 检索会返回不存在的路径
 * 漏索引（missing）：文件有，但索引里没有 → 搜不到
 */
export async function verify(
  fts: FtsIndex,
  memoryRoot: string,
): Promise<VerifyReport> {
  const diskFiles = await scanMemoryFiles(memoryRoot);
  const diskSet = new Set(diskFiles.map(f => f.relPath));

  // 从 FTS 取出所有已索引的来源
  let indexed: string[] = [];
  try {
    const rows = fts.listSources?.() ?? [];
    indexed = rows;
  } catch (e) {
    recordFallback('bm25', '读取索引来源', '失败', e);
  }
  const indexedSet = new Set(indexed);

  const ghostSources = indexed.filter(s => !diskSet.has(s));
  const missingSources = [...diskSet].filter(s => !indexedSet.has(s));

  // A5 status↔目录一致性（ 第11条）：需含 .archived/（scanMemoryFiles 默认跳过）
  const allFilesForStatus = await scanMemoryFiles(memoryRoot, { includeArchived: true });
  const statusIssues = checkConsistency(await Promise.all(
    allFilesForStatus.map(async f => {
      try {
        const raw = await readFile(f.absPath, 'utf8');
        const entry = parseMemoryFile(raw, f.relPath);
        return { id: entry.id, relPath: f.relPath, status: entry.status };
      } catch {
        return null;
      }
    }),
  ).then(xs => xs.filter((x): x is NonNullable<typeof x> => x !== null)));

  return {
    indexedSources: indexed.length,
    diskFiles: diskFiles.length,
    ghostSources,
    missingSources,
    statusIssues,
    consistent: ghostSources.length === 0 && missingSources.length === 0 && statusIssues.length === 0,
  };
}

/** 修复不一致：删幽灵、补漏索引 */
export async function repair(
  fts: FtsIndex,
  memoryRoot: string,
  opts: { chunk?: ChunkOptions } = {},
): Promise<{ removedGhosts: number; addedMissing: number }> {
  const v = await verify(fts, memoryRoot);

  for (const g of v.ghostSources) {
    try { fts.deleteBySource(g); } catch { /* 忽略 */ }
  }

  let added = 0;
  const files = await scanMemoryFiles(memoryRoot);
  for (const f of files) {
    if (v.missingSources.includes(f.relPath)) {
      const r = await reindexFile(fts, f, opts.chunk);
      if (!r.error) added++;
    }
  }

  return { removedGhosts: v.ghostSources.length, addedMissing: added };
}
