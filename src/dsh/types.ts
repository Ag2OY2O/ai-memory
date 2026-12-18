/**
 * DSH 会话适配层 · 类型契约
 * 与 core/harness（插件内置极简 Harness，给蒸馏/审计模型用）严格区分：
 * 本模块服务「DSH 会话模型」——词排回忆 / 混检回忆 / 硬想 / 记住。
 * 工具名两套不可混用（「工具名严格区隔」）。
 */

import type { Layer } from '../core/types/categories.js';

/** 注入消息的 source kind（format v4 要求每条注入消息自带 kind，否则拒绝） */
export const FLASHBACK_SOURCE_KIND = 'ai-memory:flashback' as const;

/** 闪回卡：一条值得在下一轮重新提醒的记忆 */
export interface FlashbackCard {
  /** 记忆 id（去重键） */
  id: string;
  /** 卡面标题（≤14 字，保底截结论） */
  title: string;
  /** 结论摘要（一句话） */
  conclusion: string;
  /** 类别 key（展示用，可选） */
  category?: string;
  /** 适用条件（可选，渲染时截断到 20 字） */
  applicability?: string;
}

/** 心情前缀（ 搭车注入，≤40 字） */
export interface MoodPrefix {
  /** 心情种类，如 focused / stuck */
  kind: string;
  /** ≤40 字的前缀文本 */
  text: string;
}

/** 闪回上下文渲染输入 */
export interface FlashbackContext {
  cards: FlashbackCard[];
  mood?: MoodPrefix;
}

/** 一条查重/回忆命中（会话侧看到的索引卡，含标题+适用条件+结论摘要） */
export interface RecallHit {
  /** 记忆 id —— 硬想的输入 */
  id: string;
  /** 标题 */
  title: string;
  /** 结论摘要 */
  conclusion: string;
  /** 适用条件（可选） */
  applicability?: string;
}

/** .tool 执行结果（与 core/harness ToolResult 同形，便于复用渲染思路） */
export interface SessionToolResult {
  /** 给模型看的文本 */
  content: string;
  isError?: boolean;
}

/** 证据指针（会话侧原文来源）——模型只给坐标，工具在写入时回查会话历史 */
export interface EvidencePointer {
  /** 会话 id */
  session: string;
  /** 原始会话的消息序号（不是蒸馏分段编号） */
  msg: number[];
  /** 可选短引文，人工核对防序号错位 */
  quote?: string;
}

/** 回查器：把证据指针还原成真实原文 */
export interface PointerResolver {
  /** 返回逐字原文；序号不存在时抛错或返回 undefined */
  resolve(pointer: EvidencePointer): Promise<string[]>;
}

/** claimBasis：会话侧默认 inferred，模型可显式升级 */
export type ClaimBasis = 'inferred' | 'stated' | 'verified';

/** 「记住」工具入参 */
export interface RememberArgs {
  /** 九类之一 */
  type: string;
  /** 层级，默认 project */
  layer?: Layer;
  /** 标题（≤14 字上限；缺失时截结论兜底，不是硬校验） */
  title?: string;
  /** 结论正文 */
  conclusion: string;
  /** 适用条件（必填且非占位） */
  applicability: string;
  /** 证据指针数组（至少一条） */
  pointers: EvidencePointer[];
  /** 主张标识：同 key 异结论应走审判，不该直写 */
  claimKey?: string;
  /** 凭信级别，默认 inferred */
  claimBasis?: ClaimBasis;
}

/** 拦截器检查项 */
export type InterceptorId =
  | 'format-read' | 'dedup-done' | 'hard-read-done'
  | 'applicability' | 'pointer-valid' | 'single-conclusion' | 'claimkey-conflict';

/** 拦截结果：逐条列出缺什么、怎么补（不是「错误：不合规」） */
export interface InterceptorFinding {
  id: InterceptorId;
  ok: boolean;
  /** 怎么补（ok=true 时可为空） */
  hint?: string;
}

/** 会话侧工具调用状态（每轮清零，独立计数） */
export interface SessionToolState {
  /** 本会话是否读过范本 */
  formatRead: boolean;
  /** 本轮词排回忆调用数（≤8） */
  wordRecallCount: number;
  /** 本轮混检回忆调用数（≤3） */
  mixedRecallCount: number;
  /** 本轮硬想读过的记忆 id（去重） */
  hardReadIds: Set<string>;
}

export function newSessionToolState(): SessionToolState {
  return { formatRead: false, wordRecallCount: 0, mixedRecallCount: 0, hardReadIds: new Set() };
}

/** 查重额度常量 */
export const RECALL_BUDGET = { wordMax: 8, mixedMax: 3 } as const;

/** 每次检索命中第一条必硬想；读取上限 = max(2, floor(总查重数×1.5)) */
export function readLimit(totalSearches: number): number {
  return Math.max(2, Math.floor(totalSearches * 1.5));
}

/** 标题上限 14 字；缺失时截结论前 14 字兜底（DESIGN L857） */
export const TITLE_LIMIT = 14;

export function fallbackTitle(conclusion: string): string {
  const clean = conclusion.replace(/\s+/g, ' ').trim();
  return clean.length <= TITLE_LIMIT ? clean : clean.slice(0, TITLE_LIMIT);
}
