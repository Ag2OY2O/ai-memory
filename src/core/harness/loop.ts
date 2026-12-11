/**
 * 极简 Harness 主循环
 * 原理跟各家 agent 一样，只是很小：
 * 发请求（含工具定义）
 */
import { recordFallback } from '../log.js';
import { callLlm, extractJson, type LlmConfig, type LlmMessage } from '../distill/llm.js';
import {
  DEFAULT_HARNESS_CONFIG, type HarnessConfig, type HarnessResult,
  type LlmTurn, type ToolCall,
} from './types.js';
import type { ToolRegistry } from './registry.js';

/** 模型原始响应（OpenAI 格式）里我们关心的部分 */
interface RawChoice {
  message?: {
    content?: string | null;
    tool_calls?: Array<{
      id?: string;
      type?: string;
      function?: { name?: string; arguments?: string };
    }>;
  };
  finish_reason?: string;
}

/**
 * 调一次模型并解析出 turn。
 * 因为现有的 callLlm 只返回字符串 content，这里需要带 tools 参数，
 * 所以单独发请求（不改 callLlm，保持它给蒸馏引擎用的语义不变）。
 */
async function callWithTools(
  cfg: LlmConfig,
  messages: LlmMessage[],
  tools: ReturnType<ToolRegistry['defs']>,
): Promise<{ ok: boolean; turn?: LlmTurn; error?: string; raw?: unknown }> {
  if (!cfg.baseUrl) {
    return { ok: false, error: '未配置 baseUrl' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs ?? 120000);

  try {
    const body: Record<string, unknown> = {
      model: cfg.model,
      messages,
      temperature: cfg.temperature ?? 0.2,
    };
    if (tools.length) {
      body.tools = tools.map(t => ({ type: 'function', function: t }));
      body.tool_choice = 'auto';
    }

    const res = await fetch(`${cfg.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!res.ok) {
      const text = await res.text();
      return { ok: false, error: `HTTP ${res.status}: ${text.slice(0, 200)}` };
    }

    const json = await res.json() as { choices?: RawChoice[] };
    const choice = json.choices?.[0];
    if (!choice) return { ok: false, error: '响应里没有 choices' };

    const rawCalls = choice.message?.tool_calls ?? [];
    const toolCalls: ToolCall[] = rawCalls.map((tc, i) => {
      const name = tc.function?.name ?? '';
      const argStr = tc.function?.arguments ?? '{}';
      let args: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(argStr);
        args = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
      } catch {
        // 参数不是合法 JSON —— 交给工具执行时报错，比在这里崩好
        args = { __parseError: argStr };
      }
      return { id: tc.id ?? `call_${i}`, name, args };
    });

    return {
      ok: true,
      turn: {
        content: choice.message?.content ?? '',
        toolCalls,
        finishReason: choice.finish_reason,
      },
    };
  } catch (e) {
    return { ok: false, error: String(e).slice(0, 200) };
  } finally {
    clearTimeout(timer);
  }
}

/** 把 tool_calls 转成 assistant 消息里的结构（回填给模型用） */
function assistantToolCallMessage(turn: LlmTurn): LlmMessage {
  // 用 OpenAI 的原始结构，content 为空时也要带上 tool_calls
  return {
    role: 'assistant',
    content: turn.content || '',
  } as LlmMessage;
}

export interface RunOptions {
  cfg: LlmConfig;
  registry: ToolRegistry;
  /** 系统提示词（含行为规则） */
  systemPrompt: string;
  /** 用户任务 */
  userPrompt: string;
  config?: Partial<HarnessConfig>;
}

/**
 * 跑一次 harness。
 * 从 systemPrompt + userPrompt 开始，循环执行工具直到模型给出最终答案。
 */
export async function runHarness(opts: RunOptions): Promise<HarnessResult> {
  const cfg = { ...DEFAULT_HARNESS_CONFIG, ...opts.config };
  const tools = opts.registry.defs();

  const messages: LlmMessage[] = [
    { role: 'system', content: opts.systemPrompt },
    { role: 'user', content: opts.userPrompt },
  ];

  const executed: HarnessResult['toolCalls'] = [];
  let rounds = 0;

  while (rounds < cfg.maxRounds) {
    rounds++;

    const r = await callWithTools(opts.cfg, messages, tools);
    if (!r.ok || !r.turn) {
      recordFallback('distill', 'harness 模型调用', '中止', r.error ?? '未知');
      return {
        ok: false, content: '', rounds, toolCalls: executed,
        error: r.error ?? '模型调用失败',
      };
    }

    const turn = r.turn;

    // 没有工具调用 → 结束
    if (!turn.toolCalls.length) {
      return { ok: true, content: turn.content, rounds, toolCalls: executed };
    }

    // 有工具调用 → 执行（注意：这里简化处理，不把 tool_calls 回填进 messages，
    // 而是把工具结果作为 user 消息追加，兼容不支持完整 tool 协议的中转）
    const results: string[] = [];
    for (const call of turn.toolCalls) {
      const res = await opts.registry.execute(call.name, call.args, cfg.maxToolResultChars);
      executed.push({
        name: call.name,
        args: call.args,
        result: res.content.slice(0, 500),
        isError: !!res.isError,
      });
      results.push(`【${call.name} 的结果】\n${res.content}`);
      if (cfg.verbose) {
        console.error(`[harness] ${call.name}(${JSON.stringify(call.args)}) → ${res.content.slice(0, 100)}`);
      }
    }

    // 把工具结果作为下一条 user 消息回填
    messages.push({ role: 'assistant', content: turn.content || '（正在调用工具）' });
    messages.push({
      role: 'user',
      content: `以下是工具执行结果，请继续：\n\n${results.join('\n\n')}`,
    });
  }

  // 达到轮数上限
  recordFallback('distill', 'harness', '达到轮数上限', `${cfg.maxRounds} 轮仍未结束`);
  return {
    ok: false,
    content: '',
    rounds,
    toolCalls: executed,
    error: `达到最大轮数 ${cfg.maxRounds}，任务未完成`,
    hitRoundLimit: true,
  };
}
