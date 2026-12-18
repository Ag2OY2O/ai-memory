/**
 * ai-memory 核心类型
 * - 一条记忆 = Markdown 结论段 + XML 原文块
 * - 冲突显式标注，不静默覆盖
 * - 索引是派生物，原文即真源
 */

/** 记忆类型：四类封闭枚举（借 Claude Code / Zcode） */
import type { Layer } from './categories.js';
export type MemoryType = 'user' | 'feedback' | 'project' | 'reference';

/** 记忆状态：四态（借 obsidian-mem 的 contested） */
export type MemoryStatus = 'active' | 'superseded' | 'contested' | 'archived';

/** 来源可信度分级 */
export type TrustLevel = 'user_stated' | 'agent_inferred' | 'external_copied';

/** 一条原文引用 */
export interface SourceBlock {
  /** 时间 ISO 日期 */
  at: string;
  /** 谁说的 */
  speaker: 'user' | 'agent' | 'external';
  /** 会话 id（可选） */
  session?: string;
  /** 原始会话消息序号范围（ C 坐标层，如 msg 12~15；不是蒸馏分段编号） */
  range?: string;
  /** 逐字原文 */
  content: string;
}

/** 一条记忆（对应一个 Markdown 文件或文件中的一个条目标题段） */
export interface MemoryEntry {
  id: string;
  type: MemoryType;
  status: MemoryStatus;
  trust: TrustLevel;
  title: string;
  /** 主张标识：同 key 才可能冲突 */
  claimKey?: string;
  /** 重要结论（Markdown 正文） */
  conclusion: string;
  /** 原文引用 */
  sources: SourceBlock[];
  /** 冲突对象 id */
  conflictsWith?: string[];
  /** 冲突被检索到的次数（触发 L3 问人） */
  conflictSeenCount?: number;
  /** 解决记录 */
  resolution?: { by: 'user' | 'model'; value: string; at: string };
  created: string;
  updated: string;
  /** 重要度 0-1 */
  importance?: number;
  /** 效用分（-1..1） */
  utility?: number;

  // ── 以下是蒸馏写入所需的扩展字段（ 加）──
  /** 层级：全局 or 项目 */
  layer?: Layer;
  /** 所属项目（layer=project 时） */
  project?: string;
  /** 适用条件（必填项，质量分占 25） */
  applicability?: string;
  /** 粒度（可选，不填不按粒度加权） */
  granularity?: 'planning' | 'functional' | 'atomic';
  /** 质量分 0-100 */
  quality?: number;
  /** 模型自评置信度——纯审计字段（）：禁止进入任何排序/合并/审判公式；
   * 用途 = 排查烂记忆时的优先级排序参考（自评高却质量差的条目优先人工看） */
  confidence?: number;
  /** 从哪个会话蒸馏来的 */
  distilledFrom?: string;

  // ── 被动 A/B 的统计数据（需求分的原材料）──
  /** 被召回次数 */
  recallCount?: number;
  /** 被召回后任务成功次数 */
  successCount?: number;
  /** A5 时钟分家：上次被硬想（读全文）的表观时间 ISO（拨表即折减，非真实时间） */
  lastRecalledAt?: string;
  /** A5 时钟分家：上次卡发出（注入模型上下文）的表观时间 ISO（与 lastRecalledAt 正交） */
  lastInjectedAt?: string;
  /** A5 证据账：卡发出后被硬想次数（ln 净账入参） */
  hardThinkCount?: number;
  /** A5 证据账：卡发出但未被硬想次数（ln 净账入参） */
  unseenCount?: number;
  /** A5 翻身阶梯：归档期累计硬想票数（每轮去重，棘轮只升不降） */
  archiveHardThinkCount?: number;
  /** writer 批次：融合追加次数（同一件事又一证据的追加计数） */
  fusedCount?: number;
  /** A5 转正记录：最近一次转正时间 ISO */
  revivedAt?: string;
  /** A5 转正记录：转正次数 */
  reviveCount?: number;
  /** 被合并进哪条 */
  mergedInto?: string;
  /** 从哪几条合并来 */
  mergedFrom?: string[];
  /** 标签（如 dsh-active-write） */
  tags?: string[];
  /** 最后写入者（dsm / user / distill / org） */
  lastWriter?: string;
}

/**
 * BM25F 字段（ 真 BM25F）
 * 每字段独立 dl_f/avgdl_f 与 b_f，字段级惩罚**取代**块级惩罚。
 * 字段权重：conclusion 1.0 / title 0.86 / applicability 0.68 /
 * claimKey 0.5 / sources 0.36。枚举字段（layer/type/trust/status）不进文本索引。
 */
export type ChunkField = 'conclusion' | 'title' | 'applicability' | 'claimKey' | 'sources';

/** 一个检索片段 */
export interface Chunk {
  /** 复合 id: hash(source:start:end:contentHash) */
  id: string;
  /** 文件路径（相对记忆根） */
  source: string;
  /** 最近的标题 */
  heading: string;
  headingLevel: number;
  startLine: number;
  endLine: number;
  /** 片段正文 */
  content: string;
  contentHash: string;
  /** 所属记忆 id（若能解析） */
  memoryId?: string;
  /**
   * 字段级内容（BM25F 用）。
   * 缺省表示该片段无字段级信息（退化走整块打分）。
   */
  fields?: Partial<Record<ChunkField, string>>;
}

/** 检索结果 */
export interface SearchHit {
  chunk: Chunk;
  /** 融合后的分数 */
  score: number;
  /** 来自哪些通道 */
  channels: string[];
  /** 文件是否仍然存在（防幽灵向量） */
  fileExists: boolean;
  /** 适用条件（decision 档复核用，来自 entryOf） */
  applicability?: string;
  /** decision 档复核备注 */
  decisionNote?: string;
  /** 适用条件门禁施加的分数系数（<1 表示与查询条件不匹配） */
  applicabilityFactor?: number;
}

/** 检索选项 */
export interface SearchOptions {
  /**
   * BM25 查询词按 idf 保留的上限（C，默认 14）。
   * 性能护栏：砍掉低 idf 常见词的查询开销，不是质量机制。
   */
  queryTopTerms?: number;
  /** 返回条数 */
  topK?: number;
  /** 每路召回的候选数 */
  poolSize?: number;
  /** 是否启用向量通道 */
  useVector?: boolean;
  /** 是否启用规则粗排 */
  useRuleRerank?: boolean;
  /** 最小向量相似度（防假阳性） */
  minVectorScore?: number;
  /** 限定记忆类型 */
  types?: MemoryType[];
  /** 限定状态 */
  statuses?: MemoryStatus[];
}
