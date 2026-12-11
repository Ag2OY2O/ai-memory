/**
 * Markdown 记忆文件读写
 * ---
 * id: mem_xxx
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { MemoryEntry, MemoryType, MemoryStatus, TrustLevel, SourceBlock } from '../types/index.js';

const SOURCE_RE = /<source\s+([^>]*)>([\s\S]*?)<\/source>/g;
const ATTR_RE = /(\w+)="([^"]*)"/g;

function parseAttrs(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  let m: RegExpExecArray | null;
  while ((m = ATTR_RE.exec(s))) out[m[1]] = m[2];
  ATTR_RE.lastIndex = 0;
  return out;
}

/** 解析 YAML frontmatter（简化版，只处理字符串/字符串数组/数字） */
function parseFrontmatter(raw: string): { meta: Record<string, unknown>; body: string } {
  if (!raw.startsWith('---\n')) return { meta: {}, body: raw };
  const end = raw.indexOf('\n---', 4);
  if (end === -1) return { meta: {}, body: raw };
  const fm = raw.slice(4, end);
  const body = raw.slice(end + 4).replace(/^\n/, '');
  const meta: Record<string, unknown> = {};
  for (const line of fm.split('\n')) {
    const i = line.indexOf(':');
    if (i === -1) continue;
    const k = line.slice(0, i).trim();
    let v = line.slice(i + 1).trim();
    if (!k) continue;
    if (v.startsWith('[') && v.endsWith(']')) {
      meta[k] = v.slice(1, -1).split(',').map(s => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
    } else if (/^-?\d+(\.\d+)?$/.test(v)) {
      meta[k] = Number(v);
    } else if (v === 'null') {
      meta[k] = null;
    } else {
      meta[k] = v.replace(/^["']|["']$/g, '');
    }
  }
  return { meta, body };
}

/** 解析一个 .md 文件为 MemoryEntry */
export function parseMemoryFile(raw: string, fallbackId: string): MemoryEntry {
  const { meta, body } = parseFrontmatter(raw);

  // 标题
  const titleMatch = body.match(/^#\s+(.+)$/m);
  const title = titleMatch ? titleMatch[1].trim() : fallbackId;

  // 结论段：从 "## 重要结论" 到下一个 "##"
  const conclMatch = body.match(/##\s*重要结论\s*\n([\s\S]*?)(?=\n##\s|$)/);
  const conclusion = conclMatch ? conclMatch[1].trim() : '';

  // 原文块
  const sources: SourceBlock[] = [];
  let m: RegExpExecArray | null;
  while ((m = SOURCE_RE.exec(body))) {
    const a = parseAttrs(m[1]);
    sources.push({
      at: a.at ?? '',
      speaker: (a.speaker as SourceBlock['speaker']) ?? 'user',
      session: a.session,
      range: a.range,
      content: m[2].replace(/^\s+|\s+$/g, ''),
    });
  }
  SOURCE_RE.lastIndex = 0;

  return {
    id: String(meta.id ?? fallbackId),
    type: (meta.type as MemoryType) ?? 'reference',
    status: (meta.status as MemoryStatus) ?? 'active',
    trust: (meta.trust as TrustLevel) ?? 'agent_inferred',
    title,
    claimKey: meta.claimKey as string | undefined,
    conclusion,
    sources,
    conflictsWith: meta.conflictsWith as string[] | undefined,
    conflictSeenCount: meta.conflictSeenCount as number | undefined,
    resolution: meta.resolution as MemoryEntry['resolution'],
    created: String(meta.created ?? new Date().toISOString().slice(0, 10)),
    updated: String(meta.updated ?? new Date().toISOString().slice(0, 10)),
    importance: meta.importance as number | undefined,
    utility: meta.utility as number | undefined,
    layer: meta.layer as 'global' | 'project' | undefined,
    project: meta.project as string | undefined,
    applicability: meta.applicability as string | undefined,
    granularity: meta.granularity as 'planning' | 'functional' | 'atomic' | undefined,
    quality: meta.quality as number | undefined,
    confidence: meta.confidence as number | undefined,
    distilledFrom: meta.distilledFrom as string | undefined,
    recallCount: meta.recallCount as number | undefined,
    successCount: meta.successCount as number | undefined,
    lastRecalledAt: meta.lastRecalledAt as string | undefined,
    lastInjectedAt: meta.lastInjectedAt as string | undefined,
    hardThinkCount: meta.hardThinkCount as number | undefined,
    unseenCount: meta.unseenCount as number | undefined,
    archiveHardThinkCount: meta.archiveHardThinkCount as number | undefined,
    fusedCount: meta.fusedCount as number | undefined,
    revivedAt: meta.revivedAt as string | undefined,
    reviveCount: meta.reviveCount as number | undefined,
    mergedInto: meta.mergedInto as string | undefined,
    mergedFrom: meta.mergedFrom as string[] | undefined,
    tags: meta.tags as string[] | undefined,
    lastWriter: meta.lastWriter as string | undefined,
  };
}

/** 序列化 MemoryEntry 为 .md 文本 */
export function serializeMemory(entry: MemoryEntry): string {
  const fm: string[] = ['---'];
  fm.push(`id: ${entry.id}`);
  fm.push(`type: ${entry.type}`);
  fm.push(`status: ${entry.status}`);
  fm.push(`trust: ${entry.trust}`);
  if (entry.claimKey) fm.push(`claimKey: ${entry.claimKey}`);
  if (entry.conflictsWith?.length) fm.push(`conflictsWith: [${entry.conflictsWith.join(', ')}]`);
  if (entry.conflictSeenCount) fm.push(`conflictSeenCount: ${entry.conflictSeenCount}`);
  if (entry.importance !== undefined) fm.push(`importance: ${entry.importance}`);
  if (entry.utility !== undefined) fm.push(`utility: ${entry.utility}`);
  if (entry.layer) fm.push(`layer: ${entry.layer}`);
  if (entry.project) fm.push(`project: ${entry.project}`);
  if (entry.applicability) fm.push(`applicability: "${entry.applicability.replace(/"/g, '\\"')}"`);
  if (entry.granularity) fm.push(`granularity: ${entry.granularity}`);
  if (entry.quality !== undefined) fm.push(`quality: ${entry.quality}`);
  if (entry.confidence !== undefined) fm.push(`confidence: ${entry.confidence}`);
  if (entry.distilledFrom) fm.push(`distilledFrom: ${entry.distilledFrom}`);
  if (entry.recallCount !== undefined) fm.push(`recallCount: ${entry.recallCount}`);
  if (entry.successCount !== undefined) fm.push(`successCount: ${entry.successCount}`);
  if (entry.lastRecalledAt) fm.push(`lastRecalledAt: ${entry.lastRecalledAt}`);
  if (entry.lastInjectedAt) fm.push(`lastInjectedAt: ${entry.lastInjectedAt}`);
  if (entry.hardThinkCount !== undefined) fm.push(`hardThinkCount: ${entry.hardThinkCount}`);
  if (entry.unseenCount !== undefined) fm.push(`unseenCount: ${entry.unseenCount}`);
  if (entry.archiveHardThinkCount !== undefined) fm.push(`archiveHardThinkCount: ${entry.archiveHardThinkCount}`);
  if (entry.fusedCount !== undefined) fm.push(`fusedCount: ${entry.fusedCount}`);
  if (entry.revivedAt) fm.push(`revivedAt: ${entry.revivedAt}`);
  if (entry.reviveCount !== undefined) fm.push(`reviveCount: ${entry.reviveCount}`);
  if (entry.mergedInto) fm.push(`mergedInto: ${entry.mergedInto}`);
  if (entry.mergedFrom?.length) fm.push(`mergedFrom: [${entry.mergedFrom.join(', ')}]`);
  if (entry.tags?.length) fm.push(`tags: [${entry.tags.join(', ')}]`);
  if (entry.lastWriter) fm.push(`lastWriter: ${entry.lastWriter}`);
  fm.push(`created: ${entry.created}`);
  fm.push(`updated: ${entry.updated}`);
  fm.push('---', '');

  const parts: string[] = [`# ${entry.title}`, '', '## 重要结论', '', entry.conclusion, ''];
  if (entry.conflictsWith?.length) {
    parts.push(':warning: **存在冲突未决**：与 ' + entry.conflictsWith.join('、') + ' 相互矛盾，两种说法都在保留，未静默覆盖。', '');
  }
  if (entry.sources.length) {
    parts.push('## 会话原文', '');
    for (const s of entry.sources) {
      const attrs = [`at="${s.at}"`, `speaker="${s.speaker}"`];
      if (s.session) attrs.push(`session="${s.session}"`);
      if (s.range) attrs.push(`range="${s.range}"`);
      parts.push(`<source ${attrs.join(' ')}>`, '    ' + s.content, '</source>', '');
    }
  }
  return fm.join('\n') + parts.join('\n');
}

/** 读取记忆文件 */
export async function readMemoryFile(path: string): Promise<MemoryEntry> {
  const raw = await readFile(path, 'utf8');
  const fallback = path.split(/[\\/]/).pop()?.replace(/\.md$/, '') ?? 'unknown';
  return parseMemoryFile(raw, fallback);
}

/** 写入记忆文件（自动建目录） */
export async function writeMemoryFile(root: string, relPath: string, entry: MemoryEntry): Promise<string> {
  const full = join(root, relPath);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, serializeMemory(entry), 'utf8');
  return full;
}
