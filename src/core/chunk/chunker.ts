/**
 * 流式 Markdown 分段器。
 * 不变量：行号精确（回源依赖）；XML <source> 块原子不可切；
 * 结论段独立成 chunk；全程流式，处理完即释放。
 */
import { createHash } from 'node:crypto';
import type { Chunk, ChunkField } from '../types/index.js';

const HEADING_RE = /^(#{1,6})\s+(.+)$/;

/** 记忆文件的区块标题（正文结构由 store/markdown.ts 定义） */
const CONCLUSION_HEADING = '重要结论';

/**
 * 从 frontmatter 文本取一个标量字段（applicability / claimKey）。
 * applicability 在 frontmatter 里是带引号的字符串，claimKey 是裸值。
 */
function frontmatterField(text: string, key: string): string | undefined {
  if (!text.startsWith('---')) return undefined;
  const end = text.indexOf('\n---', 3);
  if (end < 0) return undefined;
  const fm = text.slice(3, end);
  for (const line of fm.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    if (line.slice(0, colon).trim() !== key) continue;
    let v = line.slice(colon + 1).trim();
    if (v.length >= 2 && v.charAt(0) === String.fromCharCode(34) && v.charAt(v.length - 1) === String.fromCharCode(34)) {
      v = v.slice(1, -1);
    }
    return v || undefined;
  }
  return undefined;
}
const SOURCE_OPEN_RE = /^\s*<source\b[^>]*>/;
const SOURCE_CLOSE_RE = /^\s*<\/source>\s*$/;

/** 惰性逐行扫描：语义等价于 split(/\r?\n/)，但不物化整份数组 */
export function* iterLines(text: string): Generator<string> {
  let start = 0;
  for (;;) {
    const nl = text.indexOf('\n', start);
    if (nl === -1) { yield text.slice(start); return; }
    let end = nl;
    if (end > start && text.charCodeAt(end - 1) === 13) end--;
    yield text.slice(start, end);
    start = nl + 1;
  }
}

function hash16(s: string): string {
  return createHash('sha256').update(s).digest('hex').slice(0, 16);
}

export function computeChunkId(source: string, start: number, end: number, contentHash: string): string {
  return hash16(`markdown:${source}:${start}:${end}:${contentHash}`);
}

/** CJK 友好切点：中文没有空格，优先在句号/分号/逗号处断 */
function findCjkBreak(text: string, maxChars: number): number {
  if (text.length <= maxChars) return text.length;
  const window = text.slice(0, maxChars);
  // 优先级：段落 > 句末标点 > 分号 > 逗号 > 空格
  const candidates = [
    window.lastIndexOf('\n\n'),
    Math.max(window.lastIndexOf('。'), window.lastIndexOf('！'), window.lastIndexOf('？')),
    Math.max(window.lastIndexOf('；'), window.lastIndexOf(';')),
    Math.max(window.lastIndexOf('，'), window.lastIndexOf(',')),
    window.lastIndexOf(' '),
  ];
  for (const c of candidates) {
    if (c > maxChars * 0.5) return c + 1; // 找到合理断点
  }
  return maxChars;
}

export interface ChunkOptions {
  maxChars?: number;
  maxChunks?: number;
  overlapLines?: number;
  /** 是否保护 XML 块（默认 true） */
  protectXml?: boolean;
}

/** 一段待处理的内容，带类型标记 */
interface Segment {
  lines: string[];
  startLine: number;
  kind: 'heading-body' | 'xml-block' | 'conflict';
}

/**
 * 按 Markdown 标题切分，同时把 XML <source> 块当原子单元。
 */
export function chunkMarkdown(text: string, source: string, opts: ChunkOptions = {}): Chunk[] {
  const maxChars = opts.maxChars ?? 2000;
  const maxChunks = opts.maxChunks ?? Number.MAX_SAFE_INTEGER;
  const overlapLines = opts.overlapLines ?? 0;
  const protectXml = opts.protectXml !== false;

  const chunks: Chunk[] = [];
  let curTitle = '';
  let curLevel = 0;
  /** 当前所在区块（BM25F 字段判定） */
  let curSection: 'title' | 'conclusion' | 'other' = 'other';

  /** 结论段内容（缓冲，段落结束才完整） */
  let pendingConclusion = '';
  let buf: string[] = [];
  let bufStart = 1;
  let lineNo = 0;
  let inXml = false;
  let xmlBuf: string[] = [];
  let xmlStart = 0;
  let lastLines: string[] = [];

  /**
   * 当前区块的字段内容。
   * - 结论段 → conclusion（权重最高的字段）
   * - title → 归给**第一个** chunk（结论段所在的那个），避免索引膨胀
   */
  const sectionFields = (): Partial<Record<ChunkField, string>> | undefined => {
    const out: Partial<Record<ChunkField, string>> = {};
    if (curSection === 'conclusion') out.conclusion = pendingConclusion;
    return Object.keys(out).length ? out : undefined;
  };

  /** BM25F 字段级内容（本文件共享） */
  const fileFields: Partial<Record<ChunkField, string>> = {};
  const applicability = frontmatterField(text, 'applicability');
  if (applicability) fileFields.applicability = applicability;
  const claimKey = frontmatterField(text, 'claimKey');
  if (claimKey) fileFields.claimKey = claimKey;

  /**
   * 发出一个片段。
   * @param fields 该片段自带的字段内容（结论段=conclusion，XML 块=sources）
   */
  const emit = (content: string, start: number, end: number,
    fields?: Partial<Record<ChunkField, string>>) => {
    const trimmed = content.trim();
    if (!trimmed || chunks.length >= maxChunks) return;
    const ch = hash16(trimmed);
    const merged: Partial<Record<ChunkField, string>> = { ...fileFields, ...(fields ?? {}) };
    // 字段为空则不记该字段（BM25F 跳过空字段）
    for (const k of Object.keys(merged) as ChunkField[]) {
      if (!merged[k]) delete merged[k];
    }
    chunks.push({
      id: computeChunkId(source, start, end, ch),
      source, heading: curTitle, headingLevel: curLevel,
      startLine: start, endLine: end,
      content: trimmed, contentHash: ch,
      ...(Object.keys(merged).length ? { fields: merged } : {}),
    });
  };

  /** 把 buf 按 maxChars 切开（CJK 友好），逐块 emit */
  const flushBuf = () => {
    if (!buf.length) return;
    let block = buf.join('\n');
    // 结论段：整段内容作为 conclusion 字段（BM25F 权重最高的字段）
    if (curSection === 'conclusion') pendingConclusion = block.trim();
    let line = bufStart;
    while (block.length > maxChars && chunks.length < maxChunks) {
      const cut = findCjkBreak(block, maxChars);
      const part = block.slice(0, cut);
      const nl = (part.match(/\n/g) || []).length;
      emit(part, line, line + nl, sectionFields());
      line += nl + 1;
      block = block.slice(cut).trimStart();
      if (!block) break;   // 避免尾随为空时仍循环
    }
    if (block.trim() && chunks.length < maxChunks) {
      const nl = (block.match(/\n/g) || []).length;
      emit(block, line, line + nl, sectionFields());
    }
    lastLines = buf.slice(-overlapLines);
    buf = [];
  };

  for (const raw of iterLines(text)) {
    lineNo++;

    // --- XML 块状态机：进入后整块收集，遇闭合才退出 ---
    if (protectXml && !inXml && SOURCE_OPEN_RE.test(raw)) {
      flushBuf();
      inXml = true;
      xmlBuf = [raw];
      xmlStart = lineNo;
      continue;
    }
    if (inXml) {
      xmlBuf.push(raw);
      if (SOURCE_CLOSE_RE.test(raw)) {
        inXml = false;
        const whole = xmlBuf.join('\n');
        // 整块作为一个原子 chunk；若超长，按行切但每片保留 XML 标签
        if (whole.length <= maxChars) {
          emit(whole, xmlStart, lineNo, { sources: whole });
        } else {
          const openTag = xmlBuf[0];
          let acc: string[] = [];
          let accStart = xmlStart + 1;
          for (let i = 1; i < xmlBuf.length - 1; i++) {
            acc.push(xmlBuf[i]);
            if (acc.join('\n').length > maxChars - 200) {
              const part = openTag + '\n' + acc.join('\n') + '\n</source>';
              emit(part, accStart, accStart + acc.length - 1, { sources: part });
              acc = [];
              accStart = xmlStart + i + 1;
            }
          }
          if (acc.length) {
            const part = openTag + '\n' + acc.join('\n') + '\n</source>';
            emit(part, accStart, lineNo, { sources: part });
          }
        }
        xmlBuf = [];
      }
      continue;
    }

    // --- 标题：切分点 ---
    const m = HEADING_RE.exec(raw);
    if (m) {
      flushBuf();
      if (chunks.length >= maxChunks) return chunks;
      curTitle = m[2].trim();
      curLevel = m[1].length;
      // BM25F 方案C：**每个字段独立成 chunk**（字段=检索单元）
      // - 一级标题（# 标题）→ title 字段，单独成 chunk
      // - 「## 重要结论」段 → conclusion 字段，单独成 chunk
      // - 其余段落 → 无字段文本（正文兜底到 sources）
      if (curLevel === 1) {
        // title 独立成 chunk：内容就是标题文本本身
        emit(curTitle, lineNo, lineNo, { title: curTitle });
        curSection = 'other';
      } else if (curTitle === CONCLUSION_HEADING) {
        curSection = 'conclusion';
      } else {
        curSection = 'other';
      }
      bufStart = lineNo;
      buf = overlapLines > 0 ? [...lastLines] : [];
      continue;
    }

    buf.push(raw);
  }

  // 收尾：未闭合的 XML 也要处理（防文件截断导致丢失）
  if (inXml && xmlBuf.length) {
    const whole = xmlBuf.join('\n');
    emit(whole, xmlStart, lineNo, { sources: whole });
  }
  flushBuf();
  return chunks;
}
