/**
 * 记忆级聚合（4b-1，B 命中率乘子的同层机制）
 * 问题：一条记忆被切成多个 chunk，各 chunk 独立命中 → 同一条记忆在结果里出现多次。
 * 这是**既有行为**（切块的天然结果），不是 BM25F 引入的。
 */
import type { SearchHit } from '../types/index.js';

/** 多 chunk 惩罚系数 β */
export const MULTI_CHUNK_BETA = 0.26;

/** 命中率乘子的下限/上限（B） */
export const HIT_RATIO_FLOOR = 0.70;
export const HIT_RATIO_CEIL = 1.30;

/** 一个记忆的聚合结果 */
export interface MemoryGroup {
  /** 记忆标识：优先 memoryId，退化用 source 路径 */
  memoryKey: string;
  /** 聚合后的记忆级分数 */
  score: number;
  /** 命中的全部 chunk（按分数降序） */
  hits: SearchHit[];
  /** 命中的 chunk 数 */
  chunkCount: number;
  /** 命中的不同查询词数 */
  hitWords: number;
}

/** 聚合选项 */
export interface AggregateOptions {
  /** 查询词总数（去重后）。1 = 单词查询，命中率乘子不生效 */
  totalWords?: number;
  /** 多 chunk 惩罚系数（默认 0.26） */
  beta?: number;
  /**
   * 取某 chunk 命中的查询词集合（用于命中率乘子的 n_hit）。
   * 不提供则 n_hit 退化为 chunk 数（保守，不高估）。
   */
  hitWordsOf?: (hit: SearchHit) => string[] | undefined;
}

/** 从 chunk 取记忆标识 */
export function memoryKeyOf(chunk: { memoryId?: string; source: string }): string {
  return chunk.memoryId || chunk.source;
}

/**
 * 计算命中率乘子（B）。
 * @param hitWords 该记忆命中的不同查询词数
 * @param totalWords 查询词总数
 */
export function hitRatioMultiplier(hitWords: number, totalWords: number): number {
  if (totalWords <= 1) return 1.0;
  const ratio = Math.min(1, Math.max(0, hitWords / totalWords));
  const raw = HIT_RATIO_FLOOR + (HIT_RATIO_CEIL - HIT_RATIO_FLOOR) * ratio;
  return Math.min(HIT_RATIO_CEIL, Math.max(HIT_RATIO_FLOOR, raw));
}

/**
 * 记忆级聚合：把同记忆的多个 chunk 合并成一条。
 * @param hits chunk 级命中（已按分数降序）
 * @param opts 聚合选项
 */
export function aggregateByMemory(
  hits: SearchHit[],
  opts: AggregateOptions = {},
): MemoryGroup[] {
  const beta = opts.beta ?? MULTI_CHUNK_BETA;
  const groups = new Map<string, MemoryGroup & { wordSet: Set<string> }>();

  for (const h of hits) {
    const key = memoryKeyOf(h.chunk);
    let g = groups.get(key);
    if (!g) {
      g = { memoryKey: key, score: 0, hits: [], chunkCount: 0, hitWords: 0, wordSet: new Set<string>() };
      groups.set(key, g);
    }
    g.hits.push(h);
    g.chunkCount += 1;
    g.score += h.score;
    // 命中词：多 chunk 的词集取**并集**（同一记忆命中不同词，n_hit 才算得准）
    const words = opts.hitWordsOf?.(h);
    if (words?.length) {
      for (const w of words) g.wordSet.add(w);
    } else {
      // 无命中词信息：按 chunk 计（保守，不高估）
      g.wordSet.add(h.chunk.id);
    }
  }

  const out: MemoryGroup[] = [];
  for (const g of groups.values()) {
    // 多 chunk 惩罚（除法形态）
    const penalty = 1 + beta * (g.chunkCount - 1);
    let score = g.score / penalty;
    // 命中率乘子
    if (opts.totalWords !== undefined && opts.totalWords > 1) {
      score *= hitRatioMultiplier(g.wordSet.size, opts.totalWords);
    }
    g.hits.sort((a, b) => b.score - a.score);
    const hitWords = g.wordSet.size;
    out.push({ memoryKey: g.memoryKey, score, hits: g.hits, chunkCount: g.chunkCount, hitWords });
  }

  out.sort((a, b) => b.score - a.score);
  return out;
}
