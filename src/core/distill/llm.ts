/**
 * 外部模型客户端（蒸馏 / 审判用）
 * 它们不像会话里的 agent 那样能调工具查库——所以插件必须先检索好资料再喂给它们。
 * 见设计 提醒。
 * 配置来源（ 迁移后）：
 * 'auto' —— 走配置层（providers.ts 的 distill / judge 角色，兜底到 llm）
 */
import { loadModelConfig, roleOf, resolveSourceModel } from '../config/providers.js';
import { chat as llmChat } from '../llm/client.js';
import { recordFallback } from '../log.js';

export interface LlmConfig {
  source: 'dsh' | 'custom' | 'auto';
  /** source=custom 时必填 */
  baseUrl?: string;
  apiKey?: string;
  /** 模型名，两种来源都需要 */
  model: string;
  timeoutMs?: number;
  /** 温度，蒸馏建议低（0.2） */
  temperature?: number;
}

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LlmResult {
  ok: boolean;
  content: string;
  error?: string;
  /** usage 一路从 provider 上溯，cachedTokens 用于观测前缀缓存命中率 */
  usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number; cachedTokens?: number };
}

/**
 * 从配置层解析角色配置。
 * @param role 'distill' 或 'judge'（有兜底到 llm）
 * @param memoryRoot 记忆根目录（可选，主 .env 在插件根）
 * @returns 无法解析时返回 null
 */
export async function resolveLlmConfig(
  role: 'distill' | 'judge' = 'distill',
  memoryRoot?: string,
): Promise<LlmConfig | null> {
  const cfg = await loadModelConfig({ memoryRoot });

  // SOURCE 三档：auto（免费会话模型优先）/ session（强制会话）/ configured（强制配置）
  const source = role === 'judge' ? cfg.sourceTiers.judge : cfg.sourceTiers.distill;
  const configured = roleOf(cfg, 'llm');

  const resolved = resolveSourceModel({
    source,
    configured,
    sessionModel: cfg.sessionModel,
    freeSuffixes: cfg.freeSuffixes,
  });
  if (!resolved) return null;

  // 会话模型 → 走 DSH 通道（宿主注入，当前未实现）
  if (resolved.fromSession) {
    return { source: 'dsh', model: resolved.model };
  }

  // 配置模型 → 构造 custom LlmConfig
  if (!configured?.baseUrl) return null;
  return {
    source: 'auto',
    baseUrl: configured.baseUrl,
    apiKey: configured.apiKey,
    model: resolved.model,
  };
}

/** 从环境变量解析配置（custom 模式，兼容旧行为） */
export function resolveCustomConfig(): LlmConfig | null {
  const baseUrl = process.env.AI_MEMORY_LLM_BASE;
  const apiKey = process.env.AI_MEMORY_LLM_KEY;
  const model = process.env.AI_MEMORY_LLM_MODEL;
  // 本地模型（Ollama / llama.cpp / vLLM）通常不需要 apiKey：baseUrl+model 即可。
  if (baseUrl && model) {
    return { source: 'custom', baseUrl, apiKey, model };
  }
  return null;
}

/**
 * 调用外部模型（OpenAI 兼容接口）。
 * 失败不抛异常，返回 ok:false 并留降级日志。
 */
export async function callLlm(
  cfg: LlmConfig,
  messages: LlmMessage[],
  opts: { jsonMode?: boolean } = {},
): Promise<LlmResult> {
  // dsh 协议：需要宿主注入，当前未接入
  if (cfg.source === 'dsh') {
    const msg = 'dsh 协议（复用会话模型）需宿主注入实现，当前未接入';
    recordFallback('distill', '模型调用', '跳过', msg);
    return { ok: false, content: '', error: msg };
  }

  if (!cfg.baseUrl) {
    const msg = '未配置 baseUrl（source=custom/auto 时必须能解析出地址）';
    recordFallback('distill', '模型调用', '跳过', msg);
    return { ok: false, content: '', error: msg };
  }

  const r = await llmChat(
    {
      role: 'llm',
      provider: 'custom',
      model: cfg.model,
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey ?? '',
      api: 'openai',
    },
    {
      messages,
      temperature: cfg.temperature ?? 0.2,
      jsonMode: opts.jsonMode,
      timeoutMs: cfg.timeoutMs ?? 90000,
    },
  );

  if (!r.ok) {
    recordFallback('distill', '模型调用', '失败', r.error);
    return { ok: false, content: '', error: r.error };
  }

  const u = r.usage;
  return {
    ok: true,
    content: r.data.content,
    usage: u ? {
      promptTokens: u.promptTokens,
      completionTokens: u.completionTokens,
      totalTokens: u.totalTokens,
      // 只在确实报了缓存时才写入该键：显式写 undefined 会让
      // 下游用 in 判断「是否报过缓存」时误判
      ...(u.cachedTokens !== undefined ? { cachedTokens: u.cachedTokens } : {}),
    } : undefined,
  };
}

/** 从模型输出里抽出 JSON（模型常带说明文字或代码围栏） */
export function extractJson(text: string): unknown | null {
  if (!text) return null;
  // 先试直接解析
  try { return JSON.parse(text); } catch {}
  // 去代码围栏
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) {
    try { return JSON.parse(fenced[1].trim()); } catch {}
  }
  // 找第一个 { 到最后一个 }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(text.slice(start, end + 1)); } catch {}
  }
  return null;
}
