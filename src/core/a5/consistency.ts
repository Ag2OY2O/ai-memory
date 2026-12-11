/**
 * A5 · status↔目录一致性校验（ 第 11 条，）
 * 检查 active 的记忆却住在 .archived/（迁移残骸）——这类文件检索不到，
 * 是翻转/转正事务中途失败的残留。本模块只报问题 + 生成修复动作，
 */

import type { MemoryStatus } from '../types/index.js';

/** 一条记忆的位置线索（由调用方从文件路径 + frontmatter 提供） */
export interface LocationProbe {
  /** 记忆 id（诊断用） */
  id: string;
  /** 相对记忆根的路径（正斜杠） */
  relPath: string;
  /** frontmatter 里的 status */
  status: MemoryStatus;
}

export interface ConsistencyIssue {
  id: string;
  relPath: string;
  status: MemoryStatus;
  kind: 'active-in-archived' | 'archived-outside-archived';
  /** 建议的修复动作（人话，供审计/接线层执行） */
  suggestion: string;
}

/** 路径是否位于 .archived/ 目录下（任意深度；正斜杠统一） */
export function isArchivedPath(relPath: string): boolean {
  const parts = relPath.replace(/\\/g, '/').split('/');
  return parts.includes('.archived');
}

/**
 * 一致性检查：两种残骸
 * active + 在 .archived/ → 迁移残骸（转正事务失败，本该回正池）
 * archived + 不在 .archived/ → 归档残骸（归档事务失败，本该沉底）
 */
export function checkConsistency(probes: LocationProbe[]): ConsistencyIssue[] {
  const issues: ConsistencyIssue[] = [];
  for (const p of probes) {
    const inArchived = isArchivedPath(p.relPath);
    if (p.status === 'active' && inArchived) {
      issues.push({
        ...p, kind: 'active-in-archived',
        suggestion: '重放转正事务：status=active 却住在 .archived/，应 rename 回 categoryPath 并重建索引',
      });
    } else if (p.status === 'archived' && !inArchived) {
      issues.push({
        ...p, kind: 'archived-outside-archived',
        suggestion: '重放归档事务：status=archived 却在主库，应移入同类目 .archived/ 并重建索引',
      });
    }
  }
  return issues;
}

/** 汇总（给 doctor / panel 显示） */
export function consistencySummary(issues: ConsistencyIssue[]): {
  ok: boolean; total: number; activeInArchived: number; archivedOutside: number;
} {
  return {
    ok: issues.length === 0,
    total: issues.length,
    activeInArchived: issues.filter(i => i.kind === 'active-in-archived').length,
    archivedOutside: issues.filter(i => i.kind === 'archived-outside-archived').length,
  };
}
