/**
 * 模型调用层
 * 按协议分发：openai / rerank / systemone / dsh
 * 不硬编码任何 provider —— 全部从 ModelConfig 的 RoleConfig 取
 */
import { recordFallback } from '../log.js';
import { guardedFetch, type AccountKind } from '../guard/index.js';
import type { ApiProtocol, RoleConfig, ModelConfig, RoleName } from '../config/providers.js';
import { roleOf } from '../config/providers.js';
import { decideViaChat } from './decide-local.js';

/** 统一调用结果 */
export type CallResult<T> =
  | { ok: true; data: T; usage?: TokenUsage }
  | { ok: false; error: string; status?: number };

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

/** 粗估 token（不引 tokenizer 依赖，宁可高估） */
export function estimateTokens(text: string): number {
  // 中文约 1 字符 1 token，英文约 4 字符 1 token
  // 简单做法：CJK 字符计数 + 非 CJK 字符数/4
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    // CJK 统一表意文字 + 扩展
    if ((code >= 0x4e00 && code <= 0x9fff) ||
        (code >= 0x3400 && code <= 0x4dbf) ||
        (code >= 0x3000 && code <= 0x303f)) {
      cjk++;
    } else {
      other++;
    }
  }
  return Math.ceil(cjk + other / 4);
}

/**
 * 认证头：key 为空就不发 Authorization。
 * 本地模型（Ollama / llama.cpp / vLLM / Infinity）通常无需鉴权；
 * 发一个空的 `Bearer ` 反而会被严格的服务判 401。
 */
function authHeaders(cfg: { apiKey?: string }): Record<string, string> {
  return cfg.apiKey && cfg.apiKey.trim()
    ? { Authorization: 'Bearer ' + cfg.apiKey.trim() }
    : {};
}

/** 通用 POST 原始实现（超时与错误包装）——不直接调用，一律走 postJson 过护栏 */
async function postJsonRaw(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  timeoutMs = 60000,
): Promise<CallResult<unknown>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}: ${text.slice(0, 200)}`, status: res.status };
    }
    try {
      return { ok: true, data: JSON.parse(text) };
    } catch {
      return { ok: false, error: `响应不是 JSON: ${text.slice(0, 120)}`, status: res.status };
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: msg.includes('abort') ? `超时 ${timeoutMs}ms` : msg };
  } finally {
    clearTimeout(timer);
  }
}

/** 从 URL 推断调用类别（记账标签的类别段） */
export function callKind(url: string): string {
  if (url.includes('/chat/completions')) return 'chat';
  if (url.includes('/embeddings')) return 'embed';
  if (url.includes('/rerank')) return 'rerank';
  return 'decision';
}

/** 从 URL 取主机名（解析失败则截断原文，仅用于记账标签） */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url.slice(0, 40);
  }
}

/**
 * 通用 POST —— 全库唯一的 API 出口，统一过护栏（§1.2）。
 * 三件事在出口做一次，调用点不必各写一遍（单一信息源）：
 * ① token 估算：body 序列化后 estimateTokens（宁可高估），用于单次上限与日 token 预检
 * ② 记账标签：按 URL 推断类别 + 主机名，形如 chat@api.siliconflow.cn
 * ③ 账别：省略则取 withAccount 上下文，再省略落会话账（蒸馏/评测入口包一层即可）
 */
async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  timeoutMs = 60000,
  account?: AccountKind,
  docCount?: number,
): Promise<CallResult<unknown>> {
  const bodyText = JSON.stringify(body) ?? "";
  const label = callKind(url) + '@' + hostOf(url);
  const r = await guardedFetch({
    label,
    account,
    estimatedTokens: estimateTokens(bodyText),
    docCount,
    execute: () => postJsonRaw(url, body, headers, timeoutMs),
  });
  return r as CallResult<unknown>;
}

/** 拼 URL（处理 baseUrl 已带/不带路径的情况） */
function joinUrl(base: string, path: string): string {
  const b = base.replace(/\/+$/, '');
  const p = path.replace(/^\/+/, '');
  return `${b}/${p}`;
}

// ─────────────────────────────────────────────
// 协议 1：openai（chat/completions + embeddings）
// ─────────────────────────────────────────────

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatOptions {
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  jsonMode?: boolean;
  tools?: unknown[];
  timeoutMs?: number;
}

/** OpenAI 兼容的 chat */
export async function chat(
  cfg: RoleConfig,
  opts: ChatOptions,
): Promise<CallResult<{ content: string; toolCalls?: unknown[] }>> {
  if (cfg.api === 'dsh') {
    return { ok: false, error: 'ds h协议需由宿主注入实现，当前未接入' };
  }
  const url = joinUrl(cfg.baseUrl, 'chat/completions');
  const body: Record<string, unknown> = {
    model: cfg.model,
    messages: opts.messages,
  };
  if (opts.temperature !== undefined) body.temperature = opts.temperature;
  if (opts.maxTokens !== undefined) body.max_tokens = opts.maxTokens;
  if (opts.jsonMode) body.response_format = { type: 'json_object' };
  if (opts.tools?.length) body.tools = opts.tools;

  const r = await postJson(url, body, authHeaders(cfg), opts.timeoutMs);
  if (!r.ok) return r;

  const j = r.data as {
    choices?: Array<{ message?: { content?: string; tool_calls?: unknown[] } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  };
  const msg = j.choices?.[0]?.message;
  if (!msg) return { ok: false, error: '响应里没有 choices[0].message' };

  return {
    ok: true,
    data: { content: msg.content ?? '', toolCalls: msg.tool_calls },
    usage: j.usage ? {
      promptTokens: j.usage.prompt_tokens ?? 0,
      completionTokens: j.usage.completion_tokens ?? 0,
      totalTokens: j.usage.total_tokens ?? 0,
    } : undefined,
  };
}

/** OpenAI 兼容的 embeddings */
export async function embed(
  cfg: RoleConfig,
  input: string | string[],
  timeoutMs = 60000,
): Promise<CallResult<number[][]>> {
  const url = joinUrl(cfg.baseUrl, 'embeddings');
  const r = await postJson(url, { model: cfg.model, input }, authHeaders(cfg), timeoutMs);
  if (!r.ok) return r;

  const j = r.data as { data?: Array<{ embedding?: number[]; index?: number }> };
  if (!Array.isArray(j.data) || !j.data.length) {
    return { ok: false, error: '响应里没有 data 数组' };
  }
  const sorted = [...j.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  const vectors = sorted.map(d => d.embedding ?? []);
  if (vectors.some(v => !v.length)) return { ok: false, error: '有向量为空' };
  return { ok: true, data: vectors };
}

// ─────────────────────────────────────────────
// 协议 2：rerank
// ─────────────────────────────────────────────

export interface RerankOptions {
  query: string;
  documents: string[];
  topN?: number;
  timeoutMs?: number;
}

/** 平台自有 /rerank */
export async function rerank(
  cfg: RoleConfig,
  opts: RerankOptions,
): Promise<CallResult<Array<{ index: number; score: number }>>> {
  if (!opts.documents.length) return { ok: true, data: [] };

  const url = joinUrl(cfg.baseUrl, 'rerank');
  const body = {
    model: cfg.model,
    query: opts.query,
    documents: opts.documents,
    top_n: opts.topN ?? opts.documents.length,
  };
  const r = await postJson(url, body, authHeaders(cfg), opts.timeoutMs, undefined, opts.documents.length);
  if (!r.ok) return r;

  const j = r.data as { results?: Array<{ index?: number; relevance_score?: number }> };
  if (!Array.isArray(j.results)) return { ok: false, error: '响应里没有 results 数组' };

  return {
    ok: true,
    data: j.results.map(x => ({
      index: typeof x.index === 'number' ? x.index : -1,
      score: x.relevance_score ?? 0,
    })).filter(x => x.index >= 0),
  };
}

// ─────────────────────────────────────────────
// 协议 3：systemone（决策模型）
// ─────────────────────────────────────────────

/** 一个待判定的问题 */
export interface DecisionQuestion {
  /** 问题 id（响应里按此对应） */
  id: string;
  /** 判定类型：choice（多选一）| score（打分） */
  type: 'choice' | 'score';
  /** choice 型：选项字典 { 选项名: 含义 } */
  criteria?: Record<string, string>;
  /** score 型：打分档位数组 */
  scoreCriteria?: string[];
}

export interface DecisionOptions {
  /** 待判定的对象（state） */
  state: string;
  questions: DecisionQuestion[];
  timeoutMs?: number;
}

/** 决策模型的判定结果 */
export interface DecisionAnswer {
  id: string;
  type: 'choice' | 'score';
  /** choice 型：选中的选项名 */
  choice?: string;
  /** score 型：分数 */
  score?: number;
  /** 各选项概率 */
  probabilities?: Record<string, number>;
  /** 置信度（最高概率） */
  confidence: number;
}

/**
 * 平台自有 systemone 协议（博查 JEV 风格）。
 * 实测确认的格式：
 * 请求 { model, state, questions: { id: { type, criteria } } }
 * - type: 'choice' 时 criteria 是**字典**（选项名 → 含义）
 * - type: 'score' 时 criteria 是**数组**（档位描述）
 * 响应 { answers: { id: { type, choice|score, probabilities, confidence } } }
 * 注意：输出 token 恒为 0，输入照算。
 */
export async function decide(
  cfg: RoleConfig,
  opts: DecisionOptions,
): Promise<CallResult<DecisionAnswer[]>> {
  // 本地模型 / 任何 OpenAI 兼容 chat 模型没有 systemone 私有协议，走 JSON 兜底
  if (cfg.api === 'openai') return decideViaChat(cfg, opts);
  // 组装 questions（key = 问题 id）
  const questions: Record<string, unknown> = {};
  for (const q of opts.questions) {
    if (q.type === 'choice') {
      questions[q.id] = {
        type: 'choice',
        criteria: q.criteria ?? { yes: '是', no: '否' },
      };
    } else {
      questions[q.id] = {
        type: 'score',
        criteria: q.scoreCriteria ?? ['低', '中', '高'],
      };
    }
  }

  const body = { model: cfg.model, state: opts.state, questions };
  const r = await postJson(cfg.baseUrl, body, authHeaders(cfg), opts.timeoutMs);
  if (!r.ok) return r;

  const j = r.data as {
    answers?: Record<string, {
      type?: string;
      choice?: string;
      score?: number;
      probabilities?: Record<string, number>;
      confidence?: number;
    }>;
    usage?: { input_tokens?: number; output_tokens?: number };
  };

  if (!j.answers || typeof j.answers !== 'object') {
    return { ok: false, error: `响应里没有 answers，原始：${JSON.stringify(j).slice(0, 200)}` };
  }

  const answers: DecisionAnswer[] = Object.entries(j.answers).map(([id, a]) => ({
    id,
    type: (a.type === 'score' ? 'score' : 'choice') as 'choice' | 'score',
    choice: a.choice,
    score: a.score,
    probabilities: a.probabilities,
    confidence: a.confidence ?? 0,
  }));

  return {
    ok: true,
    data: answers,
    usage: j.usage ? {
      promptTokens: j.usage.input_tokens ?? 0,
      completionTokens: j.usage.output_tokens ?? 0,
      totalTokens: j.usage.input_tokens ?? 0,
    } : undefined,
  };
}

// ─────────────────────────────────────────────
// 统一入口：按角色调用
// ─────────────────────────────────────────────

/** 按协议自动分发 chat 类请求（openai / dsh） */
export async function callByRole(
  cfg: ModelConfig,
  role: RoleName,
  opts: ChatOptions,
): Promise<CallResult<{ content: string; toolCalls?: unknown[] }>> {
  const rc = roleOf(cfg, role);
  if (!rc) return { ok: false, error: `角色 ${role} 未配置` };
  if (rc.api !== 'openai' && rc.api !== 'dsh') {
    return { ok: false, error: `角色 ${role} 的协议是 ${rc.api}，不支持 chat 调用` };
  }
  const r = await chat(rc, opts);
  if (!r.ok) {
    recordFallback('distill', role, '无', new Error(r.error), false);
  }
  return r;
}

/** 测试某个角色是否可用（发一次最小请求） */
export async function pingRole(
  cfg: ModelConfig,
  role: RoleName,
): Promise<{ ok: boolean; detail: string; latencyMs?: number }> {
  const rc = roleOf(cfg, role);
  if (!rc) return { ok: false, detail: `角色 ${role} 未配置` };
  if (rc.api === 'dsh') return { ok: false, detail: 'dsh 协议需宿主注入，无法独立测试' };

  const t0 = Date.now();
  try {
    if (rc.api === 'openai') {
      if (role === 'embed') {
        const r = await embed(rc, '测试', 30000);
        return r.ok
          ? { ok: true, detail: `向量维度 ${r.data[0].length}`, latencyMs: Date.now() - t0 }
          : { ok: false, detail: r.error };
      }
      if (role === 'decision' || role === 'decisionfallback') {
        const r = await decide(rc, {
          state: '这段文本包含数字 123。',
          questions: [{ id: 'q1', type: 'choice', criteria: { yes: '包含数字', no: '不包含数字' } }],
          timeoutMs: 30000,
        });
        return r.ok
          ? { ok: true, detail: '本地/兼容决策模型判定 q1=' + r.data[0]?.choice, latencyMs: Date.now() - t0 }
          : { ok: false, detail: r.error };
      }
      const r = await chat(rc, { messages: [{ role: 'user', content: '1' }], maxTokens: 1, timeoutMs: 30000 });
      return r.ok
        ? { ok: true, detail: 'chat 可用', latencyMs: Date.now() - t0 }
        : { ok: false, detail: r.error };
    }
    if (rc.api === 'rerank') {
      const r = await rerank(rc, { query: '测试', documents: ['测试文档'], timeoutMs: 30000 });
      return r.ok
        ? { ok: true, detail: `返回 ${r.data.length} 条分数`, latencyMs: Date.now() - t0 }
        : { ok: false, detail: r.error };
    }
    if (rc.api === 'systemone') {
      const r = await decide(rc, {
        state: '这段文本包含数字 123。',
        questions: [{
          id: 'q1',
          type: 'choice',
          criteria: { yes: '包含数字', no: '不包含数字' },
        }],
        timeoutMs: 30000,
      });
      return r.ok
        ? { ok: true, detail: `判定 q1=${r.data[0]?.choice} confidence=${r.data[0]?.confidence?.toFixed(3)}`, latencyMs: Date.now() - t0 }
        : { ok: false, detail: r.error };
    }
    return { ok: false, detail: `未知协议 ${rc.api}` };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
}
