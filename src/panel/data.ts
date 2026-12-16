/**
 * panel 数据层 · 状态条 + 九类折叠列表（，）
 * 纯函数：MemoryEntry[] + 用量快照 → 展示数据。不含 UI 渲染、不碰 DSH profile。
 * 挂顶栏「🧠记忆」页签需批准（改配置）；本模块只备数据。
 * 状态条：总条数 / 各层分布（global·project·user）/ 今日用量 / 熔断状态
 * 列表：按九类折叠分组，每条 title + 层级徽章 + 重要度 + 年龄 + 状态
 */
import { CATEGORY_CHAIN } from '../core/types/categories.js';
import { type JournalEntry, journalColor, type JournalColor } from '../core/guard/important-log.js';
import type { Layer } from '../core/types/categories.js';
import type { MemoryEntry } from '../core/types/index.js';

/** 今日用量快照（由 guard.getLedger.summary 提供，此处只定义消费形状） */
export interface UsageSnapshot {
  date: string;
  accounts: Array<{
    account: string;
    calls: number;
    totalTokens: number;
    /** 命中前缀缓存的 token；老快照没有此字段 */
    cachedTokens?: number;
  }>;
  meltdown: { active: boolean; reason: string } | null;
}

export interface StatusBarData {
  total: number;
  byLayer: Record<Layer, number>;
  byStatus: { active: number; archived: number; contested: number; superseded: number };
  todayCalls: number;
  todayTokens: number;
  /** 今日命中的缓存 token 合计 */
  todayCachedTokens: number;
  /** 缓存命中率 0..1；无用量时为 0 */
  cacheHitRate: number;
  meltdown: { active: boolean; reason: string } | null;
}

/** 状态条聚合 */
export function buildStatusBar(entries: MemoryEntry[], usage: UsageSnapshot | null): StatusBarData {
  const byLayer: Record<Layer, number> = { global: 0, project: 0, user: 0 };
  const byStatus = { active: 0, archived: 0, contested: 0, superseded: 0 };
  for (const e of entries) {
    byLayer[e.layer ?? 'project']++;
    if (e.status === 'active' || e.status === 'archived' || e.status === 'contested' || e.status === 'superseded') {
      byStatus[e.status]++;
    }
  }
  const todayCalls = usage?.accounts.reduce((s, a) => s + a.calls, 0) ?? 0;
  const todayTokens = usage?.accounts.reduce((s, a) => s + a.totalTokens, 0) ?? 0;
  const todayCachedTokens = usage?.accounts.reduce((s, a) => s + (a.cachedTokens ?? 0), 0) ?? 0;
  return {
    total: entries.length, byLayer, byStatus,
    todayCalls, todayTokens,
    todayCachedTokens,
    // 逐账已各自夹紧过，求和后 cached <= total 恒成立；此处夹紧是双保险，
    // 防上游快照被手改或来自旧版本时算出大于 100% 的命中率
    cacheHitRate: todayTokens > 0 ? Math.min(todayCachedTokens, todayTokens) / todayTokens : 0,
    meltdown: usage?.meltdown ?? null,
  };
}

export interface ListRow {
  id: string;
  title: string;
  layer: Layer;
  importance: number;
  /** 年龄（距 lastRecalledAt 的月数，向下取整；无时钟字段则用 updated） */
  ageMonths: number;
  status: string;
}

export interface CategoryGroup {
  key: string;
  cn: string;
  rows: ListRow[];
}

/** 年龄（月）：距上次硬想（表观时钟），无则距 updated */
export function ageInMonths(e: MemoryEntry, now = Date.now()): number {
  const raw = e.lastRecalledAt ?? e.updated;
  const t = new Date(raw).getTime();
  if (!Number.isFinite(t)) return 0;
  return Math.max(0, Math.floor((now - t) / (30 * 86400000)));
}

/** 九类折叠列表（固定九类顺序，空类也返回分组，便于 UI 渲染空态） */
export function buildCategoryList(entries: MemoryEntry[], now = Date.now()): CategoryGroup[] {
  return CATEGORY_CHAIN.map(cat => ({
    key: cat.key,
    cn: cat.cn,
    rows: entries
      .filter(e => (e.type as string) === cat.key)
      .map(e => ({
        id: e.id,
        title: e.title,
        layer: (e.layer ?? 'project') as Layer,
        importance: e.importance ?? 0.5,
        ageMonths: ageInMonths(e, now),
        status: e.status,
      }))
      .sort((a, b) => b.importance - a.importance),   // 类内按重要度降序
  }));
}

/** 重要日志行（面板「重要日志」栏用）：error 红、warn 黄、info 默认 */
export interface JournalRow extends JournalEntry {
  color: JournalColor;
}

export function buildJournalView(entries: JournalEntry[]): JournalRow[] {
  return entries
    .slice()
    .sort((a, b) => a.at.localeCompare(b.at))
    .map(e => ({ ...e, color: journalColor(e.level) }));
}

/** 头部状态条文案（人话，可配 locale） */
export function statusBarText(d: StatusBarData): string {
  const melt = d.meltdown?.active ? '熔断中（' + d.meltdown.reason + '）' : '正常';
  // 按取整后的百分比判断是否展示：极低命中率（如 0.4%）会取整成 0%，
  // 若仍展示「命中 0%」反而误导，与「没数据就省略」同一个意图
  const hitPct = Math.round(d.cacheHitRate * 100);
  const cache = hitPct > 0 ? '（缓存命中 ' + hitPct + '%）' : '';
  return '共 ' + d.total + ' 条 · global ' + d.byLayer.global + ' / project ' + d.byLayer.project +
    ' / user ' + d.byLayer.user + ' · 今日 ' + d.todayCalls + ' 次 / ' + d.todayTokens + ' token' +
    cache + ' · ' + melt;
}
