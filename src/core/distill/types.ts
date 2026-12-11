import type { Layer } from '../types/categories.js';
/**
 * 蒸馏相关类型
 * 四阶段流水线：抽取 → 增益判断 → 质量打分 → 写入/拒绝
 * 依据：ai-memory/蒸馏规范.md
 */
import type { MemoryType } from '../types/index.js';

/** 抽取阶段：三维打分后的候选 */
export interface ExtractedCandidate {
  /** 内容原文 */
  content: string;
  /** 三维分：相关性 / 推进性 / 正确性，各 0-2 */
  score: { relevance: number; progress: number; correctness: number };
  /** 会话事件索引，用于回取原文 */
  eventIndex: number;
}

export type ExtractVerdict = 'positive' | 'negative' | 'discard';

/** 蒸馏模型产出的单条记忆 */
export interface DistilledItem {
  type: MemoryType;
  layer: Layer;
  title: string;
  conclusion: string;
  sources: Array<{ at: string; speaker: 'user' | 'agent' | 'external'; content: string }>;
  claimKey?: string;
  /** 适用条件（必填，质量分的 25 分） */
  applicability?: string;
  /** 粒度（可选字段，不填不按粒度加权） */
  granularity?: 'planning' | 'functional' | 'atomic';
  /** 模型自评质量分 0-100 */
  quality?: QualityScore;
  confidence?: number;
}

/** 质量分五维度（百分制） */
export interface QualityScore {
  total: number;
  applicability: number;  // 25
  evidence: number;       // 25
  clarity: number;        // 20
  trust: number;          // 15
  uniqueness: number;     // 15
}

export const QUALITY_WEIGHTS = {
  applicability: 25,
  evidence: 25,
  clarity: 20,
  trust: 15,
  uniqueness: 15,
} as const;

/** 阈值 */
export interface QualityThresholds {
  /** 低于此值拒绝写入 */
  projectMin: number;
  /** 达到此值才有资格写全局 */
  globalMin: number;
}

export const DEFAULT_THRESHOLDS: QualityThresholds = {
  projectMin: 68,
  globalMin: 86,
};

export type QualityVerdict =
  | { action: 'reject'; reason: string }
  | { action: 'project'; reason: string }
  | { action: 'global_candidate'; reason: string };
