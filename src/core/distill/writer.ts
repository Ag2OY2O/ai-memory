/**
 * 阶段四：写入器
 * 把蒸馏产出的条目写成分散的 .md 文件，按分类目录组织。
 * 目录规则：
 */
import { mkdir, writeFile, readdir, readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { recordFallback } from '../log.js';
import { categoryPath, findCategory, fallbackCategory } from '../types/categories.js';
import { serializeMemory, parseMemoryFile } from '../store/markdown.js';
import { assertTrustUnchanged } from '../store/trust-guard.js';
import type { MemoryEntry } from '../types/index.js';
import type { DistilledItem } from './types.js';

/** 容量阈值 */
export const CAPACITY = {
  /** 项目单类最多几个 md */
  projectCategoryLimit: 68,
  /** 全局单类最多几个 md */
  globalCategoryLimit: 86,
  userCategoryLimit: 30,
  /** 单文件最大 KB */
  singleFileLimitKB: 6.8,
} as const;

export interface WriteContext {
  /** 记忆根目录 */
  memoryRoot: string;
  /** 当前项目名 */
  projectName: string;
  /** 今天 YYYY-MM-DD */
  today: string;
  /** 从哪个会话蒸馏来 */
  sessionId?: string;
}

export interface WriteOutcome {
  ok: boolean;
  /** 写入的文件相对路径 */
  path?: string;
  /** 是新建还是追加到已有 */
  action: 'created' | 'appended' | 'skipped';
  reason?: string;
}

/** 同毫秒内的自增序列，防止 id 碰撞 */
let idSeq = 0;

/** 生成记忆 id：日期_时分秒_序号_短哈希 */
export function makeMemoryId(today: string, title: string): string {
  idSeq = (idSeq + 1) % 1000;
  const h = createHash('sha256').update(title + Date.now() + ':' + idSeq + ':' + Math.random()).digest('hex').slice(0, 6);
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  return `mem_${today.replace(/-/g, '')}_${hh}${mm}${ss}_${String(idSeq).padStart(3, '0')}_${h}`;
}

/** 生成安全的文件名（避免中文与特殊字符） */
export function makeFileName(id: string): string {
  return `${id}.md`;
}

/** 检查某目录下已有多少 md 文件 */
export async function countFiles(dir: string): Promise<number> {
  try {
    const files = await readdir(dir);
    return files.filter(f => f.endsWith('.md')).length;
  } catch {
    return 0;
  }
}

/** 在目录里找同 title 的已有文件 */
export async function findByTitle(dir: string, title: string): Promise<string | null> {
  try {
    const files = (await readdir(dir)).filter(f => f.endsWith('.md'));
    for (const f of files) {
      try {
        const raw = await readFile(join(dir, f), 'utf8');
        const entry = parseMemoryFile(raw, f.replace(/\.md$/, ''));
        if (entry.title.trim() === title.trim()) return join(dir, f);
      } catch { /* 单个文件解析失败不影响其他 */ }
    }
  } catch { /* 目录不存在 */ }
  return null;
}

/** 把 DistilledItem 转成 MemoryEntry */
export function toMemoryEntry(
  item: DistilledItem,
  ctx: WriteContext,
  quality: number,
): MemoryEntry {
  const id = makeMemoryId(ctx.today, item.title);
  return {
    id,
    type: item.type,
    status: 'active',
    trust: item.sources.some(s => s.speaker === 'user') ? 'user_stated'
         : item.sources.some(s => s.speaker === 'external') ? 'external_copied'
         : 'agent_inferred',
    title: item.title,
    claimKey: item.claimKey,
    conclusion: item.conclusion,
    sources: item.sources,
    created: ctx.today,
    updated: ctx.today,
    layer: item.layer,
    project: item.layer === 'project' ? ctx.projectName : undefined, // user 层无 projectName（归属轴非项目轴）
    applicability: item.applicability,
    granularity: item.granularity,
    quality,
    confidence: item.confidence,
    distilledFrom: ctx.sessionId,
    recallCount: 0,
    successCount: 0,
  };
}

/**
 * 写入一条蒸馏产物。
 * 三种结果：
 * created —— 新建文件
 * appended —— 找到同 title 的已有条目，追加 sources（不覆盖结论）
 * skipped —— 容量超限或写入失败
 */
export async function writeDistilledItem(
  item: DistilledItem,
  quality: number,
  ctx: WriteContext,
): Promise<WriteOutcome> {
  const cat = findCategory(item.type) ?? fallbackCategory();
  const relDir = categoryPath(item.layer, ctx.projectName, cat.key).replace(/\\/g, '/');
  const absDir = join(ctx.memoryRoot, relDir);

  try {
    await mkdir(absDir, { recursive: true });
  } catch (e) {
    recordFallback('store', '建目录', '失败', e);
    return { ok: false, action: 'skipped', reason: `无法创建目录 ${relDir}` };
  }

  // ── 容量检查 ──
  const existingCount = await countFiles(absDir);
  const limit = item.layer === 'global' ? CAPACITY.globalCategoryLimit
      : item.layer === 'user' ? CAPACITY.userCategoryLimit
      : CAPACITY.projectCategoryLimit;
  if (existingCount >= limit) {
    recordFallback('store', '容量检查', '跳过写入',
      `${relDir} 已有 ${existingCount} 条，达到上限 ${limit}，需要先整理`);
    return {
      ok: false, action: 'skipped',
      reason: `${relDir} 已达容量上限 ${limit}，需先整理`,
    };
  }

  // ── 查重：同 title 已存在则追加 sources ──
  const existingPath = await findByTitle(absDir, item.title);
  if (existingPath) {
    try {
      const raw = await readFile(existingPath, 'utf8');
      const entry = parseMemoryFile(raw, 'existing');
      // 追加新的 sources（去重：同 content 不重复加）
      const has = new Set(entry.sources.map(s => s.content.trim()));
      const newOnes = item.sources.filter(s => !has.has(s.content.trim()));
      if (!newOnes.length) {
        return { ok: true, action: 'skipped', reason: '内容完全重复，无需追加' };
      }
      const trustBefore = entry.trust;   // trust 快照（修补层②）
      entry.sources = [...entry.sources, ...newOnes];
      entry.updated = ctx.today;
      // 质量分取较高者
      entry.quality = Math.max(entry.quality ?? 0, quality);
      // trust 不可变校验：任何更新路径不得改变「谁说的」
      assertTrustUnchanged(entry.id, trustBefore, entry.trust, '蒸馏追加 sources');

      await writeFile(existingPath, serializeMemory(entry), 'utf8');
      // 统一返回相对路径，与 created 分支一致
      const rel = existingPath.slice(ctx.memoryRoot.length).replace(/^[\\/]+/, '').replace(/\\/g, '/');
      return { ok: true, path: rel, action: 'appended' };
    } catch (e) {
      recordFallback('store', '追加', '失败', e);
      return { ok: false, action: 'skipped', reason: String(e).slice(0, 100) };
    }
  }

  // ── 新建 ──
  const entry = toMemoryEntry(item, ctx, quality);
  const fileName = makeFileName(entry.id);
  const absPath = join(absDir, fileName);
  try {
    await writeFile(absPath, serializeMemory(entry), 'utf8');
    // 统一用正斜杠，跨平台一致
    return { ok: true, path: `${relDir}/${fileName}`.replace(/\\/g, '/'), action: 'created' };
  } catch (e) {
    recordFallback('store', '写入', '失败', e);
    return { ok: false, action: 'skipped', reason: String(e).slice(0, 100) };
  }
}

/** 批量写入（单条失败不影响其他） */
export async function writeDistilledItems(
  items: Array<{ item: DistilledItem; quality: number }>,
  ctx: WriteContext,
): Promise<WriteOutcome[]> {
  const out: WriteOutcome[] = [];
  for (const { item, quality } of items) {
    out.push(await writeDistilledItem(item, quality, ctx));
  }
  return out;
}
