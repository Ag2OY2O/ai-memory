/**
 * Embedding 客户端
 * HTTP 实现：core/llm/client.ts 的 embedding 请求
 * 兼容说明（ 迁移）：
 */
import { loadModelConfig, roleOf } from '../config/providers.js';
import { embed as llmEmbed, estimateTokens } from '../llm/client.js';
import { recordFallback } from '../log.js';

export interface EmbedderConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 维度（bge-m3 是 1024） */
  dimension?: number;
  timeoutMs?: number;
}

/**
 * 解析 embed 角色配置。
 * @param memoryRoot 记忆根目录（找 .env）。不传则只查环境变量与共享库 kb.env。
 * @returns 没有配置时返回 null（调用方降级到纯 BM25）
 */
export async function resolveConfig(memoryRoot?: string): Promise<EmbedderConfig | null> {
  const cfg = await loadModelConfig({ memoryRoot });
  const rc = roleOf(cfg, 'embed');
  if (!rc) return null;
  return { baseUrl: rc.baseUrl, apiKey: rc.apiKey, model: rc.model };
}

/** @deprecated 配置已统一，保留仅为兼容。等价于 resolveConfig */
export async function loadConfigFromKbEnv(): Promise<EmbedderConfig | null> {
  return resolveConfig();
}

/** @deprecated 配置已统一，保留仅为兼容。等价于 resolveConfig */
export function loadConfigFromEnv(): EmbedderConfig | null {
  const key = process.env.AI_MEMORY_EMBED_KEY;
  const base = process.env.AI_MEMORY_EMBED_BASE;
  const model = process.env.AI_MEMORY_EMBED_MODEL;
  // 本地模型无 key 也可用：只要 baseUrl + model（key 为空则不发 Authorization 头）。
  if (base && model) return { baseUrl: base, apiKey: key ?? '', model };
  return null;
}

/**
 * Embedding 客户端。
 * 保留了旧名 SiliconFlowEmbedder 的别名——但内部已与 provider 无关，
 * 换任何 OpenAI 兼容的 embedding 服务都不用改这里。
 */
export class Embedder {
  private cfg: EmbedderConfig;
  private cache = new Map<string, number[]>();

  constructor(cfg: EmbedderConfig) { this.cfg = cfg; }

  /** 转成 llm/client 需要的 RoleConfig 形状 */
  private roleCfg() {
    return {
      role: 'embed' as const,
      provider: 'custom',
      model: this.cfg.model,
      baseUrl: this.cfg.baseUrl,
      apiKey: this.cfg.apiKey,
      api: 'openai' as const,
    };
  }

  async embed(text: string): Promise<number[]> {
    // 简单缓存：同样文本不重复请求
    const hit = this.cache.get(text);
    if (hit) return hit;

    const r = await llmEmbed(this.roleCfg(), text, this.cfg.timeoutMs ?? 30000);
    if (!r.ok) {
      recordFallback('vector', 'embedding API', '不可用', new Error(r.error), false);
      throw new Error(r.error);
    }
    const vec = r.data[0];
    if (!vec?.length) throw new Error('响应中没有 embedding 字段');
    if (this.cache.size < 500) this.cache.set(text, vec);
    return vec;
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    if (!texts.length) return [];
    const r = await llmEmbed(this.roleCfg(), texts, (this.cfg.timeoutMs ?? 30000) * 2);
    if (!r.ok) {
      recordFallback('vector', 'embedding API', '不可用', new Error(r.error), false);
      throw new Error(r.error);
    }
    return r.data;
  }
}

/** 旧名别名，保持向后兼容 */
export { Embedder as SiliconFlowEmbedder };

/** 连通性测试 */
export async function testConnection(cfg: EmbedderConfig): Promise<{ ok: boolean; dim?: number; error?: string; ms?: number }> {
  const t0 = Date.now();
  try {
    const e = new Embedder({ ...cfg, timeoutMs: 15000 });
    const v = await e.embed('连通性测试');
    return { ok: true, dim: v.length, ms: Date.now() - t0 };
  } catch (err) {
    recordFallback('vector', 'embedding API', '不可用', err);
    return { ok: false, error: String(err).slice(0, 200), ms: Date.now() - t0 };
  }
}

export { estimateTokens };
