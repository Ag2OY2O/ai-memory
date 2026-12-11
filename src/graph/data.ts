/**
 * graph 数据层 · 四类边 + 可见性阈值 + 端点解析（，）
 * 纯函数：MemoryEntry[] + related 链接 → 可渲染的边集合。不含力导向布局/UI。
 * 布局坐标缓存（.index/graph-positions.json）留接线层。
 */
import type { MemoryEntry } from '../core/types/index.js';

/** 边类型（四类） */
export type EdgeKind = 'related' | 'conflict' | 'mergedInto' | 'supersededBy';

/** 类型基准权重（，参数可配） */
export const EDGE_BASE: Record<EdgeKind, number> = {
  related: 1.0,
  conflict: 1.2,
  mergedInto: 0.8,
  supersededBy: 0.8,
};

/** 可见性阈值 */
export const EDGE_VISIBILITY_THRESHOLD = 0.76;

export interface GraphEdge {
  a: string;
  b: string;
  kind: EdgeKind;
  weight: number;
  /** 是否通过可见性阈值 */
  visible: boolean;
}

/** 边权重 = 类型基准 × 两端重要度均值 */
export function edgeWeight(kind: EdgeKind, impA: number, impB: number, base = EDGE_BASE): number {
  return base[kind] * ((impA + impB) / 2);
}

/** 端点解析：沿 mergedInto 链走到最终有效节点；成环时停在当前（不死循环） */
export function resolveEndpoint(
  id: string,
  mergedInto: (id: string) => string | undefined,
): string {
  let cur = id;
  const seen = new Set<string>([cur]);
  for (;;) {
    const next = mergedInto(cur);
    if (!next || seen.has(next)) return cur;
    seen.add(next);
    cur = next;
  }
}

/**
 * 从记忆条目构造四类边。
 * - conflictsWith / mergedInto / supersededBy 直接取 frontmatter 的 id 数组
 * - related 从外部传入（.links/related.jsonl 解析结果），端点沿 mergedInto 链解析
 */
export function buildEdges(
  entries: MemoryEntry[],
  relatedLinks: Array<{ a: string; b: string; confidence?: number }>,
  opts: { threshold?: number; includeInvisible?: boolean } = {},
): GraphEdge[] {
  const thr = opts.threshold ?? EDGE_VISIBILITY_THRESHOLD;
  const byId = new Map(entries.map(e => [e.id, e]));
  const imp = (id: string): number => byId.get(id)?.importance ?? 0.5;
  const mergedInto = (id: string): string | undefined => byId.get(id)?.mergedInto;
  const edges: GraphEdge[] = [];
  const push = (a: string, b: string, kind: EdgeKind) => {
    if (a === b) return;   // 解析后塌成自环的边丢弃
    const weight = edgeWeight(kind, imp(a), imp(b));
    edges.push({ a, b, kind, weight, visible: weight >= thr });
  };

  for (const e of entries) {
    for (const c of e.conflictsWith ?? []) push(e.id, c, 'conflict');
    if (e.mergedInto) push(e.id, e.mergedInto, 'mergedInto');
    if (e.status === 'superseded') {
      // supersededBy 不转移：保留原端点，图上被取代者半透
      const successor = [...byId.values()].find(x => (x.mergedFrom ?? []).includes(e.id));
      if (successor) push(e.id, successor.id, 'supersededBy');
    }
  }

  for (const l of relatedLinks) {
    // related 端点沿 mergedInto 链解析（supersededBy 不转移）
    push(resolveEndpoint(l.a, mergedInto), resolveEndpoint(l.b, mergedInto), 'related');
  }

  return opts.includeInvisible ? edges : edges.filter(e => e.visible);
}

/** 只取可见边（默认视图） */
export function visibleEdges(edges: GraphEdge[]): GraphEdge[] {
  return edges.filter(e => e.visible);
}

/** 节点半径映射（重要度 0.3~1.0 → 8~24px），供 UI 直接用 */
export function nodeRadius(importance: number): number {
  const v = Math.max(0.3, Math.min(1, importance));
  return 8 + (v - 0.3) / 0.7 * 16;
}
