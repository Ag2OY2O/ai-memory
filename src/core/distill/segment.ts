/**
 * 会话原文编号切分（ 阶段2 /A 编号协议）
 * 规则：按角色交替分段编号 1..N；超 600 字在句末标点切、续段同角色前缀；
 * 代码块原子不切；600 字内无标点才硬切并记审计。
 * 为什么需要：蒸馏提示词已改 sources 只回编号数组，
 * 但 engine 的 parseItems 期望对象数组——提示词与解析器不同源，
 * 导致 bench 蒸馏全因「无原文依据」丢弃。本模块补齐编号协议闭环。
 */
import { recordFallback } from '../log.js';

/** 单段编号原文 */
export interface NumberedSegment {
  index: number;
  speaker: string;
  text: string;
}

/** 切分结果 */
export interface SegmentResult {
  numberedText: string;
  segments: NumberedSegment[];
  hardCuts: number;
}

/** 角色前缀正则：行首 user: / assistant: / 用户： / 助手： 等 */
// 支持行首角色前缀，也支持 bench 的「【第N轮 · 时间】用户：xxx」包裹格式
const ROLE_RE = /^(?:\s*【[^】]*】)?\s*((?:user|assistant|system|human|ai|助手|用户|模型|工具|tool))\s*[:：]\s*(.*)$/i;

/** 把 segment 的 speaker 映射到 SourceBlock 英文枚举 */
export function normalizeSpeaker(raw: string): 'user' | 'agent' | 'external' {
  const v = raw.trim().toLowerCase();
  if (v === 'user' || v === 'human' || v === '用户') return 'user';
  if (v === 'assistant' || v === 'ai' || v === '助手' || v === '模型' || v === 'tool' || v === '工具' || v === 'system') return 'agent';
  return 'external';
}

/** 单段最大字符数（：600 字左右） */
export const DEFAULT_SEGMENT_CHARS = 600;

/** 句末标点 */
const SENTENCE_END_RE = /[。！？!?；;]/;

/** 代码块围栏（运行时构造三反引号，避开源码反引号限制） */
const FENCE = String.fromCharCode(96).repeat(3);

/** 一行是否为代码块围栏行（简单 includes 判断，不用正则） */
function isFenceLine(line: string): boolean {
  const t = line.trim();
  return t.startsWith(FENCE) || t.startsWith('~~~');
}

/** 一段文本里是否有未闭合的代码块 */
function hasUnclosedFence(lines: string[]): boolean {
  let n = 0;
  for (const l of lines) if (isFenceLine(l)) n++;
  return n % 2 !== 0;
}

/** 找切点：600 字内句末标点；找不到就硬切 */
function findCut(text: string, maxChars: number): { pos: number; hard: boolean } {
  const limit = Math.min(maxChars, text.length);
  let effective = limit;
  const lines = text.slice(0, limit).split('\n');
  if (hasUnclosedFence(lines)) {
    const fenceEnd = text.indexOf('\n' + FENCE, limit);
    if (fenceEnd >= 0) effective = Math.min(text.length, fenceEnd + FENCE.length + 1);
  }
  const scoped = text.slice(0, effective);
  for (let i = scoped.length - 1; i >= Math.floor(effective * 0.5); i--) {
    if (SENTENCE_END_RE.test(scoped[i])) return { pos: i + 1, hard: false };
  }
  return { pos: effective, hard: true };
}

/** 把过长正文切成多片，每片带同角色前缀 */
function splitLong(
  speaker: string, text: string, maxChars: number,
  out: Array<{ speaker: string; text: string }>,
): number {
  let rest = text;
  let hardCuts = 0;
  while (rest.length > maxChars) {
    const cut = findCut(rest, maxChars);
    if (cut.hard) hardCuts++;
    out.push({ speaker, text: rest.slice(0, cut.pos).trim() });
    rest = rest.slice(cut.pos).trim();
  }
  if (rest) out.push({ speaker, text: rest });
  return hardCuts;
}

/** 切分会话原文并编号 */
export function segmentConversation(
  conversation: string,
  maxChars = DEFAULT_SEGMENT_CHARS,
): SegmentResult {
  const rawLines = conversation.split(/\r?\n/);
  const messages: Array<{ speaker: string; text: string }> = [];
  let current: { speaker: string; lines: string[] } | null = null;

  const flush = () => {
    if (!current) return;
    const text = current.lines.join('\n').trim();
    if (text) messages.push({ speaker: current.speaker, text });
    current = null;
  };

  for (const line of rawLines) {
    const m = ROLE_RE.exec(line);
    if (m) {
      flush();
      current = { speaker: m[1], lines: m[2] ? [m[2]] : [] };
    } else if (current) {
      current.lines.push(line);
    } else {
      current = { speaker: 'user', lines: [line] };
    }
  }
  flush();

  const pieces: Array<{ speaker: string; text: string }> = [];
  let hardCuts = 0;
  for (const msg of messages) {
    if (msg.text.length > maxChars) {
      hardCuts += splitLong(msg.speaker, msg.text, maxChars, pieces);
    } else {
      pieces.push(msg);
    }
  }

  if (hardCuts > 0) {
    recordFallback('distill', '原文切分', '无标点硬切',
      '共 ' + hardCuts + ' 段超过 ' + maxChars + ' 字且无句末标点，已硬切', true);
  }

  const segments: NumberedSegment[] = pieces.map((p, i) => ({
    index: i + 1,
    speaker: p.speaker,
    text: p.text,
  }));
  const numberedText = segments
    .map((s) => '[' + s.index + '] ' + s.speaker + ': ' + s.text)
    .join('\n');

  return { numberedText, segments, hardCuts };
}

/** 按编号还原原文；非法编号记 warning 并跳过 */
export function resolveSegments(
  ids: number[],
  segments: NumberedSegment[],
): { resolved: NumberedSegment[]; invalid: number[] } {
  const byIndex = new Map(segments.map((s) => [s.index, s]));
  const resolved: NumberedSegment[] = [];
  const invalid: number[] = [];
  for (const id of ids) {
    const s = byIndex.get(id);
    if (s) resolved.push(s);
    else invalid.push(id);
  }
  if (invalid.length) {
    recordFallback('distill', 'sources 编号', '跳过非法编号',
      '编号 ' + invalid.join(',') + ' 不存在（可选 1~' + segments.length + '），请只使用原文中的编号', true);
  }
  return { resolved, invalid };
}