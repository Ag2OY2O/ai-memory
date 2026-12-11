/**
 * writer 批次 · 记住搬运路径（ 第7阶段，）
 * 「记住」工具最后一步：按 frontmatter 的 layer/type 现算 categoryPath，
 * preview-global/ 下 → global/类/
 */
import { createHash } from 'node:crypto';
import { categoryPath, findCategory, fallbackCategory } from '../types/categories.js';
import type { Layer } from '../types/categories.js';
import type { MemoryEntry } from '../types/index.js';

/** 搬运来源：preview-global/ 下 = 全局候选；根下 = 项目候选 */
export type RelocateOrigin = 'preview-global' | 'root';

export interface RelocatePlan {
  /** 目标相对路径（正斜杠） */
  targetRel: string;
  /** 最终落点层级 */
  layer: Layer;
  /** 目标文件名（含 .md） */
  fileName: string;
}

/**
 * 按 entry 的 layer/type 现算目标路径（单一信息源 = categoryPath，不另写一套）。
 * origin=preview-global 且 layer=global → global/类/；否则按 layer 走 categoryPath。
 */
export function planRelocate(
  entry: MemoryEntry,
  projectName: string,
  origin: RelocateOrigin,
): RelocatePlan {
  const cat = findCategory(entry.type) ?? fallbackCategory();
  // preview-global 下的一律按 global 落（ 第7阶段）；root 下按 layer 字段
  const layer: Layer = origin === 'preview-global' ? 'global' : (entry.layer ?? 'project');
  const relDir = categoryPath(layer, projectName, cat.key).replace(/\\/g, '/');
  const fileName = entry.id + '.md';
  return { targetRel: relDir + '/' + fileName, layer, fileName };
}

/**
 * EEXIST 重铸 id：目标已存在时的兜底（概率≈0，但纪律要求）。
 * 用原 id + 目标路径 + freshness 派生新 id，确定性可复现（审计友好）。
 */
export function recastId(entry: MemoryEntry, targetRel: string, fresh: string): string {
  const h = createHash('sha256')
    .update(entry.id + '|' + targetRel + '|' + fresh)
    .digest('hex')
    .slice(0, 6);
  return entry.id + '_r' + h;
}

/**
 * 生成 EEXIST 后的新 entry（重铸 id + 改 frontmatter），冻结正文不动。
 * 与 fusion-guard 一致：只动 id / distilledFrom 等元数据，title/conclusion/sources 不改。
 */
export function recastOnExist(
  entry: MemoryEntry,
  targetRel: string,
  fresh: string,
): { entry: MemoryEntry; plan: RelocatePlan } {
  const newId = recastId(entry, targetRel, fresh);
  const next: MemoryEntry = { ...entry, id: newId };
  // 用新 id 重算路径（文件名随 id 变）
  const plan: RelocatePlan = {
    targetRel: targetRel.replace(/[^/]+$/, newId + '.md'),
    layer: entry.layer ?? 'project',
    fileName: newId + '.md',
  };
  return { entry: next, plan };
}
