/**
 * related 互链存储（ 第 5 条 / 第 5 条定）
 * 语义：查重复核四选一里「related」= **相关但不融合**——两条记忆有关联、内容有区别，
 * 合在一起会互相污染，所以不合并，用互链保持关联可追溯。
 */
import { mkdir, appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { recordFallback } from '../log.js';

/** 一条 related 关系 */
export interface RelatedLink {
  /** 端点 A 的记忆 id */
  a: string;
  /** 端点 B 的记忆 id */
  b: string;
  /** 判定置信度（0~1） */
  confidence: number;
  /** 来源：merge-review 复核判定 */
  source: string;
  /** 判定策略版本（审计用） */
  policy?: string;
  /** 写入时间（ISO） */
  at?: string;
}

/** 写回结果 */
export interface RelatedWriteResult {
  /** 本次传入的条数 */
  submitted: number;
  /** 实际写入的条数（去掉重复与无效） */
  written: number;
  /** 因已存在而跳过的条数 */
  duplicated: number;
  /** 因端点不存在而丢弃的条数 */
  invalid: number;
  /** 写失败原因 */
  error?: string;
}

/** links 目录（相对记忆根） */
export const LINKS_DIR = '.links';
/** links 文件名 */
export const LINKS_FILE = 'related.jsonl';

/** links 文件路径 */
export function relatedPath(memoryRoot: string): string {
  return join(memoryRoot, LINKS_DIR, LINKS_FILE);
}

/**
 * 无向对的规范键（a,b 与 b,a 同键）。
 * 查重、比对都用它，避免同一对被写成两条。
 */
export function pairKey(a: string, b: string): string {
  return a < b ? a + '\u0000' + b : b + '\u0000' + a;
}

/**
 * 读全部已有关系（用于查重）。
 * 文件不存在返回空数组；损坏行跳过并记降级日志（不因一行坏数据整批失败）。
 */
export async function readRelated(memoryRoot: string): Promise<RelatedLink[]> {
  let raw = '';
  try {
    raw = await readFile(relatedPath(memoryRoot), 'utf8');
  } catch {
    return [];
  }
  const out: RelatedLink[] = [];
  const lines = raw.split(/\r?\n/).filter((l) => l.trim());
  for (const line of lines) {
    try {
      const obj = JSON.parse(line) as RelatedLink;
      if (obj && typeof obj.a === 'string' && typeof obj.b === 'string') out.push(obj);
    } catch {
      recordFallback('store', 'related 链接', '跳过坏行', line.slice(0, 80), false);
    }
  }
  return out;
}

/** 判断端点是否有效（非空、且两端正） */
function validLink(l: RelatedLink): boolean {
  return !!l.a && !!l.b && l.a !== l.b;
}

/**
 * 追加写入相关关系。
 * - **写入前查重**：双向键已存在则跳过（幂等）
 * - **端点校验**：调用方传入的 exists 判定端点是否存在；不存在则丢弃并计数
 * - **批量语义**：全部成功才追加；任一条出错则整批不写（下次整理重来）
 * @param memoryRoot 记忆根目录
 * @param links 待写关系
 * @param exists 端点存在性判定（默认都存在）
 */
export async function writeRelated(
  memoryRoot: string,
  links: RelatedLink[],
  exists?: (id: string) => boolean | Promise<boolean>,
): Promise<RelatedWriteResult> {
  const result: RelatedWriteResult = { submitted: links.length, written: 0, duplicated: 0, invalid: 0 };
  if (!links.length) return result;

  try {
    const existing = await readRelated(memoryRoot);
    const seen = new Set(existing.map((l) => pairKey(l.a, l.b)));

    const fresh: RelatedLink[] = [];
    for (const l of links) {
      if (!validLink(l)) { result.invalid++; continue; }
      if (exists) {
        const okA = await exists(l.a);
        const okB = await exists(l.b);
        if (!okA || !okB) { result.invalid++; continue; }
      }
      const key = pairKey(l.a, l.b);
      if (seen.has(key)) { result.duplicated++; continue; }
      seen.add(key);
      fresh.push(l);
    }

    if (!fresh.length) return result;

    const dir = join(memoryRoot, LINKS_DIR);
    await mkdir(dir, { recursive: true });
    const at = new Date().toISOString();
    const payload = fresh
      .map((l) => JSON.stringify({ at, ...l }))
      .join('\n') + '\n';
    await appendFile(relatedPath(memoryRoot), payload, 'utf8');
    result.written = fresh.length;
    return result;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    recordFallback('store', 'related 链接', '写入失败', msg.slice(0, 160), true);
    return { ...result, error: msg.slice(0, 160) };
  }
}

/**
 * 解析端点：沿 mergedInto 链走到最终有效节点。
 * supersededBy **不转移**（被取代的记忆仍独立存在，图上半透，关联保留）。
 * @param id 原始 id
 * @param mergedIntoOf 取某 id 的 mergedInto 目标（无则 undefined）
 * @returns 最终有效 id（无环时必然收敛）
 */
export function resolveEndpoint(
  id: string,
  mergedIntoOf: (id: string) => string | undefined,
): string {
  let cur = id;
  const seen = new Set<string>();
  for (;;) {
    if (seen.has(cur)) return cur;          // 环保护：返回当前点，不无限循环
    seen.add(cur);
    const next = mergedIntoOf(cur);
    if (!next || next === cur) return cur;
    cur = next;
  }
}

/**
 * 读出用于建边的关联（已解析端点）。
 * 悬空端点（目标记忆已不存在）跳过并计数。
 */
export interface ResolvedRelated {
  a: string;
  b: string;
  confidence: number;
  source: string;
}

export async function resolvedRelated(
  memoryRoot: string,
  mergedIntoOf: (id: string) => string | undefined,
  exists?: (id: string) => boolean | Promise<boolean>,
): Promise<{ edges: ResolvedRelated[]; dangling: number }> {
  const links = await readRelated(memoryRoot);
  const edges: ResolvedRelated[] = [];
  let dangling = 0;
  for (const l of links) {
    const a = resolveEndpoint(l.a, mergedIntoOf);
    const b = resolveEndpoint(l.b, mergedIntoOf);
    if (a === b) continue;                  // 解析后同体（一条边塌成自环）→ 丢弃
    if (exists) {
      const okA = await exists(a);
      const okB = await exists(b);
      if (!okA || !okB) { dangling++; continue; }
    }
    edges.push({ a, b, confidence: l.confidence, source: l.source });
  }
  return { edges, dangling };
}
