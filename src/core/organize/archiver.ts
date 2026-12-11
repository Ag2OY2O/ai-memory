import type { Layer } from '../types/categories.js';
/**
 * 归档器
 * 职责：把「强度已低于沉底阈值」的记忆移到 .archived/ 子目录。
 * 关键设计：
 * 1. **归档 ≠ 删除**——文件还在，仍可被强相关查询捞出来
 * 2. **用 rename 移动**——原子操作，不留半边状态
 * 3. **按类别挑系数**——身份/原则衰减慢，状态衰减快，各自用不同的 λ/α
 * 4. **归档后可召回**——检索权重 × 0.36
 * 触发时机：整理流程里跑，或手动调用。
 */
import { readdir, readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { recordFallback } from '../log.js';
import { parseMemoryFile, serializeMemory } from '../store/markdown.js';
import type { MemoryEntry } from '../types/index.js';
import { findCategory } from '../types/categories.js';
import { layeredStrength, DEFAULT_DECAY_PARAMS } from '../decay/powerlaw.js';
import { DEFAULT_ORGANIZE_CONFIG, type OrganizeConfig } from './config.js';
import { ladderVerdict, withDefaults as ladderDefaults } from '../a5/archive-ladder.js';

/** 归档决策 */
export interface ArchiveDecision {
  id: string;
  title: string;
  /** 当前强度 */
  strength: number;
  /** 天数 */
  days: number;
  /** 是否应归档 */
  archive: boolean;
  reason: string;
}

export interface ArchiveReport {
  scanned: number;
  archived: number;
  decisions: ArchiveDecision[];
  errors: string[];
}

/** 计算距上次更新的天数 */
export function daysSince(updated: string | undefined, now = Date.now()): number {
  if (!updated) return 0;
  const t = new Date(updated).getTime();
  if (!Number.isFinite(t)) return 0;
  return Math.max(0, (now - t) / 86400000);
}

/**
 * 评估一条记忆是否该归档。
 * 用层级化的幂律衰减（全局/项目系数不同），
 * 并按其类别取 λ/α。
 */
export function evaluateEntry(
  entry: MemoryEntry,
  now = Date.now(),
  cfg: OrganizeConfig = DEFAULT_ORGANIZE_CONFIG,
): ArchiveDecision {
  const days = daysSince(entry.updated, now);
  const cat = findCategory(entry.type);
  const lambda = cat?.lambda ?? DEFAULT_DECAY_PARAMS.lambda;
  const alpha = cat?.alpha ?? DEFAULT_DECAY_PARAMS.alpha;
  const layer = entry.layer === 'global' ? 'global' : 'project';
  const importance = entry.importance ?? 0.5;

  const strength = layeredStrength(importance, days, lambda, alpha, layer);
  const floor = DEFAULT_DECAY_PARAMS.floorThreshold;
  const archive = strength < floor && entry.status !== 'archived';

  return {
    id: entry.id,
    title: entry.title,
    strength,
    days,
    archive,
    reason: archive
      ? `强度 ${strength.toFixed(4)} < 阈值 ${floor}（${days.toFixed(0)} 天，${layer}）`
      : `强度 ${strength.toFixed(4)} ≥ 阈值（保留）`,
  };
}

/**
 * 归档一个目录里该沉底的记忆。
 * 流程：读所有活跃条目 → 逐条评估强度 → 达阈值的移到 .archived/
 */
export async function archiveDirectory(
  dir: string,
  layer: Layer,
  now = Date.now(),
  cfg: OrganizeConfig = DEFAULT_ORGANIZE_CONFIG,
): Promise<ArchiveReport> {
  const report: ArchiveReport = { scanned: 0, archived: 0, decisions: [], errors: [] };

  let files: string[] = [];
  try {
    files = (await readdir(dir)).filter(f => f.endsWith('.md'));
  } catch {
    return report;
  }

  const archiveDir = join(dir, cfg.archive.dirName);

  for (const f of files) {
    const srcPath = join(dir, f);
    let entry: MemoryEntry;
    try {
      const raw = await readFile(srcPath, 'utf8');
      entry = parseMemoryFile(raw, f.replace(/\.md$/, ''));
    } catch (e) {
      recordFallback('archive', '读取条目', '跳过', `${f}: ${String(e).slice(0, 80)}`, false);
      continue;
    }

    report.scanned++;
    const d = evaluateEntry(entry, now, cfg);
    report.decisions.push(d);
    if (!d.archive) continue;

    try {
      await mkdir(archiveDir, { recursive: true });
      // 先原地改状态，再 rename 移走（失败时至少状态是对的）
      const archived: MemoryEntry = { ...entry, status: 'archived', updated: entry.updated };
      await writeFile(srcPath, serializeMemory(archived), 'utf8');
      await rename(srcPath, join(archiveDir, f));
      report.archived++;
    } catch (e) {
      report.errors.push(`归档 ${f} 失败: ${String(e).slice(0, 100)}`);
      recordFallback('archive', '归档', '失败', e);
    }
  }

  return report;
}

/** 判断一次检索是否该去翻归档目录 */
export interface ArchiveSearchTrigger {
  /** 活跃结果数量 */
  activeCount: number;
  /** 期望返回条数（topK） */
  topK: number;
  /** 活跃结果最高分 */
  topScore: number;
  /** 查询文本 */
  query: string;
}

/** 时间回溯词（用户主动问历史时） */
const TEMPORAL_WORDS = ['最早', '最初', '以前', '之前', '当初', '一开始', '历史', '旧', '曾经'];
/** 显式要求翻归档 */
const EXPLICIT_WORDS = ['翻旧', '包括归档', '旧的也算', '全都算'];

/**
 * 四条触发条件，任一满足就搜归档。
 * 1. 活跃结果不足 topK 的 50%
 * 2. 最高分低于 0.4
 * 3. 查询含时间回溯词
 * 4. 用户显式要求
 */
export function shouldSearchArchive(t: ArchiveSearchTrigger): { search: boolean; reason: string } {
  if (t.activeCount === 0) {
    return { search: true, reason: '活跃池无结果' };
  }
  if (t.activeCount < t.topK * 0.5) {
    return { search: true, reason: `活跃结果 ${t.activeCount} < ${t.topK * 0.5}（topK 的一半）` };
  }
  if (t.topScore < 0.4) {
    return { search: true, reason: `最高分 ${t.topScore.toFixed(2)} < 0.4` };
  }
  if (TEMPORAL_WORDS.some(w => t.query.includes(w))) {
    return { search: true, reason: '查询含时间回溯词' };
  }
  if (EXPLICIT_WORDS.some(w => t.query.includes(w))) {
    return { search: true, reason: '用户显式要求翻归档' };
  }
  return { search: false, reason: '活跃结果充足，无需翻归档' };
}

/**
 * 归档条目的分数修正。
 * 【A5 第8/9条】有 archiveHardThinkCount → 走翻身阶梯（0.36/0.68/0.86，3 票转正权重 1）；
 * 无该字段的历史归档 → 回退固定 0.36（渐进迁移，不改存量）。
 */
export function applyArchiveWeight(
  score: number,
  cfg: OrganizeConfig = DEFAULT_ORGANIZE_CONFIG,
  hardThinkCount?: number,
): number {
  if (hardThinkCount === undefined) return score * cfg.archive.searchWeight;
  const { weight } = ladderVerdict({ archiveHardThinkCount: hardThinkCount }, ladderDefaults());
  return score * weight;
}
