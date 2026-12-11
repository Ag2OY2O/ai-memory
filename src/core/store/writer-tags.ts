/**
 * 写入者标签
 * 设计要点：由 DSH 本体调用的改/写操作，要在记忆条目上留
 * `dsh-active-write` 标签，方便区分「谁写的」。
 */
import type { MemoryEntry } from '../types/index.js';

/** 写入者身份 */
export type WriterKind = 'dsh' | 'user' | 'distill' | 'organizer' | 'cli';

/** 各写入者对应的标签（只有 dsh 需要特殊标记） */
export const WRITER_TAGS: Record<WriterKind, string[] | null> = {
  dsh: ['dsh-active-write'],
  user: null,          // 用户手写的不用标
  distill: null,       // 蒸馏产物靠 distilledFrom 字段区分
  organizer: null,     // 整理产物靠 mergedFrom/mergedInto 区分
  cli: null,
};

/**
 * 给记忆打上写入者标记。
 * @param entry 记忆条目
 * @param writer 谁在写
 * @returns 新条目（不修改原对象）
 */
export function markWriter(entry: MemoryEntry, writer: WriterKind): MemoryEntry {
  const tags = new Set(entry.tags ?? []);
  const add = WRITER_TAGS[writer];
  if (add) for (const t of add) tags.add(t);
  return { ...entry, tags: [...tags], lastWriter: writer };
}

/** 判断是否是 DSH 写入的 */
export function isDshWritten(entry: MemoryEntry): boolean {
  return (entry.tags ?? []).includes('dsh-active-write') || entry.lastWriter === 'dsh';
}

/** 去掉 DSH 写入标记（比如用户接手后） */
export function clearDshMark(entry: MemoryEntry): MemoryEntry {
  const tags = (entry.tags ?? []).filter(t => t !== 'dsh-active-write');
  return { ...entry, tags };
}
