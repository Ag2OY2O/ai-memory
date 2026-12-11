/**
 * writer 批次 · 融合追加冻结区守卫（ 第4阶段，）
 * 判「同一件事又一证据」→ 只许往库内已有文件**原文区**追加被选段落 + updated + 计数；
 * **冻结区禁改**：title / conclusion / sources 已有内容 / type / layer / claimKey / created。
 */
import type { MemoryEntry } from '../types/index.js';

/** 融合追加允许改的字段（其余一律冻结） */
export const FUSION_MUTABLE_FIELDS = ['sources', 'updated', 'quality', 'fusedCount'] as const;
export type FusionMutableField = typeof FUSION_MUTABLE_FIELDS[number];

/** 冻结字段（明确列出，便于审计展示「哪些不能改」） */
export const FUSION_FROZEN_FIELDS = [
  'id', 'title', 'conclusion', 'type', 'layer', 'claimKey', 'created', 'trust',
] as const;

/**
 * 检查融合追加是否越界改了冻结字段。
 * @returns 被非法改动的字段名数组（空数组 = 合规）
 */
export function fusionViolations(oldEntry: MemoryEntry, next: MemoryEntry): string[] {
  const bad: string[] = [];
  for (const f of FUSION_FROZEN_FIELDS) {
    if (JSON.stringify(oldEntry[f]) !== JSON.stringify(next[f])) bad.push(f);
  }
  // sources 只允许追加，不允许删改：旧的每条必须原样保留在前缀
  const oldSources = JSON.stringify(oldEntry.sources);
  const nextSources = JSON.stringify(next.sources.slice(0, oldEntry.sources.length));
  if (oldSources !== nextSources) bad.push('sources-modified');
  return bad;
}

/**
 * 执行一次合规的融合追加（纯函数，不改入参）。
 * 只追加新 sources + updated + quality 取高 + fusedCount+1；冻结字段原样带回。
 */
export function fuseAppend(
  oldEntry: MemoryEntry,
  newSources: MemoryEntry['sources'],
  today: string,
  quality = oldEntry.quality ?? 0,
): MemoryEntry {
  const has = new Set(oldEntry.sources.map(s => s.content.trim()));
  const fresh = newSources.filter(s => !has.has(s.content.trim()));
  const next: MemoryEntry = {
    ...oldEntry,
    sources: [...oldEntry.sources, ...fresh],
    updated: today,
    quality,
    fusedCount: (oldEntry.fusedCount ?? 0) + (fresh.length ? 1 : 0),
  };
  const bad = fusionViolations(oldEntry, next);
  if (bad.length) throw new Error('融合追加越界改了冻结字段：' + bad.join(', '));
  return next;
}
