/**
 * 自进化 A · 类型迁移 12 条边（，）
 * 判据可用性铁律：只用可被动观测量（真实时间戳差 / 计数器 / 指针存在 / 状态字段 / 人工显式动作）。
 * 不用「任务成功/失败」「效果好坏」「是否受益」。自进化不产生对错，只重排角色。
 */
import type { MemoryEntry } from '../types/index.js';

export interface MigrationSignals {
  /** 距 created 的真实天数 */
  ageDays: number;
  /** 距 updated 的真实天数（state→knowledge 用） */
  staleDays: number;
  /** 近 60/90/180 天硬想次数（分别给，调用方按边取） */
  hardThink60: number;
  hardThink90: number;
  hardThink180: number;
  /** 该条 evidence 计数（sources 条数或外部计数） */
  evidence: number;
  /** 同 claimKey 归并组的 lesson 条数 / 组内 evidence 总和 */
  groupLessonCount: number;
  groupEvidence: number;
  /** 同 claimKey 出现次数 + 相邻间隔（天） */
  claimCount: number;
  claimIntervalDays: number;
  /** 未决冲突数 */
  openConflicts: number;
  /** 是否被冲突判负 / 用户 negate（人工显式动作） */
  conflictLost: boolean;
  negated: boolean;
  /** 是否有非本人来源佐证（trust=external_copied） */
  externalCorroborated: boolean;
  /** 是否被新证据推翻但未达 supersede 标准 */
  outdatedByEvidence: boolean;
}

export interface MigrationVerdict {
  from: string;
  to: string;
  direction: '升' | '降';
  /** 是否触发迁移 */
  migrate: boolean;
  /** 可审计的证据串（人话 + 数值） */
  evidence: string;
}

type Edge = (e: MemoryEntry, s: MigrationSignals) => Omit<MigrationVerdict, 'from' | 'to' | 'direction'> | null;

/** 12 条边（6 对双向），每条证据全可观测 */
const EDGES: Array<{ from: string; to: string; direction: '升' | '降'; test: Edge }> = [
  { from: 'decision', to: 'convention', direction: '升', test: (_e, s) =>
    s.ageDays >= 90 && s.evidence >= 8 && s.hardThink60 >= 3 && s.openConflicts === 0
      ? { migrate: true, evidence: '创建≥90天+evidence≥8+近60天硬想≥3+无未决冲突' } : null },
  { from: 'convention', to: 'decision', direction: '降', test: (_e, s) =>
    s.hardThink90 === 0 || s.conflictLost
      ? { migrate: true, evidence: '近90天零硬想 或 冲突判负' } : null },
  { from: 'lesson', to: 'principle', direction: '升', test: (_e, s) =>
    s.groupLessonCount >= 3 ? { migrate: true, evidence: '同claimKey组 lesson≥3条' } : null },
  { from: 'principle', to: 'lesson', direction: '降', test: (_e, s) =>
    s.conflictLost || (s.hardThink180 === 0 && s.openConflicts > 0)
      ? { migrate: true, evidence: '冲突判负 或 180天零硬想且有反例' } : null },
  { from: 'lesson', to: 'method', direction: '升', test: (_e, s) =>
    s.groupLessonCount >= 3 && s.groupEvidence >= 8 && s.openConflicts === 0
      ? { migrate: true, evidence: '组内lesson≥3+evidence≥8+近90天零冲突' } : null },
  { from: 'method', to: 'lesson', direction: '降', test: (_e, s) =>
    s.hardThink180 === 0 && (s.conflictLost || s.negated)
      ? { migrate: true, evidence: '近180天零硬想 且（冲突判负或被negate）' } : null },
  { from: 'state', to: 'knowledge', direction: '升', test: (_e, s) =>
    s.staleDays >= 90 && s.externalCorroborated
      ? { migrate: true, evidence: 'updated 90天未变+非本人来源佐证' } : null },
  { from: 'knowledge', to: 'state', direction: '降', test: (_e, s) =>
    s.outdatedByEvidence ? { migrate: true, evidence: '被新证据推翻未达supersede' } : null },
  { from: 'state', to: 'preference', direction: '升', test: (_e, s) =>
    s.claimCount >= 3 && s.claimIntervalDays > 7
      ? { migrate: true, evidence: '同claimKey≥3次且相邻间隔>7天' } : null },
  { from: 'preference', to: 'state', direction: '降', test: (_e, s) =>
    s.claimCount <= 1 || s.staleDays >= 180
      ? { migrate: true, evidence: '单次出现 或 ≥180天无重复' } : null },
  { from: 'preference', to: 'identity', direction: '升', test: (_e, s) =>
    s.ageDays >= 180 && s.hardThink180 >= 10 && s.openConflicts === 0
      ? { migrate: true, evidence: '≥180天+硬想≥10+零冲突' } : null },
  { from: 'identity', to: 'preference', direction: '降', test: (_e, s) =>
    s.negated || s.conflictLost ? { migrate: true, evidence: '用户明确否定 或 冲突判负' } : null },
];

export const MIGRATION_EDGE_COUNT = EDGES.length;

/**
 * 判定一条记忆是否触发类型迁移。
 * 边条件可能重叠（如 lesson→principle 与 lesson→method 都含 groupLessonCount≥3），
 * 故按「证据条件更具体者优先」排序：命中边中取证据串最长（条件最多）的那条，
 * 让三条件的 method 胜过两条件的 principle；identity 不向外迁已由边表保证。
 */
export function evaluateMigration(entry: MemoryEntry, s: MigrationSignals): MigrationVerdict | null {
  const type = entry.type as string;
  let best: MigrationVerdict | null = null;
  for (const edge of EDGES) {
    if (edge.from !== type) continue;
    const v = edge.test(entry, s);
    if (!v) continue;
    const verdict = { from: edge.from, to: edge.to, direction: edge.direction, ...v };
    // 同命中时「升」优先于「降」（成长先于衰退）：preference 既满足升 identity
    // 又满足降 state 时，优先给成长机会。证据串长度作次排序键（更具体边优先）。
    if (!best || (verdict.direction === '升' && best.direction === '降') ||
        (verdict.direction === best.direction && verdict.evidence.length > best.evidence.length)) best = verdict;
  }
  return best;
}

/** 30 天冷却：迁移后该条不得再迁（用真实时间戳，不用拨表） */
export function inCooldown(lastMigrationAt: string | undefined, now = Date.now(), days = 30): boolean {
  if (!lastMigrationAt) return false;
  const t = new Date(lastMigrationAt).getTime();
  return Number.isFinite(t) && (now - t) / 86400000 < days;
}
