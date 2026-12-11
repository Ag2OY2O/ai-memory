/**
 * Rerank 客户端
 * HTTP 实现：core/llm/client.ts 的 rerank 请求
 * 实测（，硅基流动 bge-reranker-v2-m3）：
 */
import { loadModelConfig, roleOf } from '../config/providers.js';
import { rerank as llmRerank } from '../llm/client.js';
import { recordFallback } from '../log.js';
import type { SearchHit } from '../types/index.js';

export interface RerankConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
}

/** 默认模型（与共享库保持一致，实测判别最锐利的 0 元款） */
export const DEFAULT_RERANK_MODEL = 'BAAI/bge-reranker-v2-m3';

/**
 * 解析 rerank 角色配置。
 * @param memoryRoot 记忆根目录（找 .env）。不传则只查环境变量与共享库 kb.env。
 * @returns 没有配置时返回 null（调用方降级到纯规则排序）
 */
export async function resolveRerankConfig(memoryRoot?: string): Promise<RerankConfig | null> {
  const cfg = await loadModelConfig({ memoryRoot });
  const rc = roleOf(cfg, 'rerank');
  if (!rc) return null;
  return { baseUrl: rc.baseUrl, apiKey: rc.apiKey, model: rc.model };
}

/** @deprecated 配置已统一，保留仅为兼容 */
export async function loadRerankConfig(): Promise<RerankConfig | null> {
  return resolveRerankConfig();
}

/** @deprecated 配置已统一，保留仅为兼容 */
export function loadRerankConfigFromEnv(): RerankConfig | null {
  const key = process.env.AI_MEMORY_RERANK_KEY ?? process.env.AI_MEMORY_EMBED_KEY;
  const base = process.env.AI_MEMORY_RERANK_BASE ?? process.env.AI_MEMORY_EMBED_BASE;
  const model = process.env.AI_MEMORY_RERANK_MODEL ?? DEFAULT_RERANK_MODEL;
  // 本地重排服务（Infinity / Xinference / TEI）无 key 也可用。
  if (base) return { baseUrl: base, apiKey: key ?? '', model };
  return null;
}

/**
 * 调一次重排 API。
 * @returns 每条文档的相关性分数（与 documents 顺序一致）
 */
export async function rerankScores(
  cfg: RerankConfig,
  query: string,
  documents: string[],
): Promise<number[]> {
  if (!documents.length) return [];

  const r = await llmRerank(
    {
      role: 'rerank',
      provider: 'custom',
      model: cfg.model,
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      api: 'rerank',
    },
    { query, documents, topN: documents.length, timeoutMs: cfg.timeoutMs ?? 30000 },
  );

  if (!r.ok) throw new Error(r.error);

  const out = new Array<number>(documents.length).fill(0);
  for (const item of r.data) {
    if (item.index >= 0 && item.index < out.length) out[item.index] = item.score;
  }
  return out;
}

/**
 * 把 SearchHit 数组按 reranker 分数重排。
 * 这是一个可直接注入 hybridSearch 的 crossRerank 实现。
 * 失败时返回原顺序并留降级日志。
 */
export function createCrossRerank(cfg: RerankConfig) {
  return async (query: string, hits: SearchHit[]): Promise<SearchHit[]> => {
    if (!hits.length) return hits;
    try {
      // 用片段内容当文档；标题也带上（标题通常信息密度高）
      const docs = hits.map(h => {
        const head = h.chunk.heading ? `${h.chunk.heading}\n` : '';
        return (head + h.chunk.content).slice(0, 2000);
      });
      const scores = await rerankScores(cfg, query, docs);

      return hits
        .map((h, i) => ({ ...h, score: scores[i] ?? 0 }))
        .sort((a, b) => b.score - a.score);
    } catch (e) {
      recordFallback('rerank', 'cross-encoder', '保持原序', e);
      return hits;
    }
  };
}
