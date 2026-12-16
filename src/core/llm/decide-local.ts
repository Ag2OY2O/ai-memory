/**
 * 本地决策模型兜底
 * 本地 LLM / 任何 OpenAI 兼容 chat 模型没有博查 systemone 私有协议。
 * 本模块用 chat/completions + json_object 做同样的 choice/score 判定，
 * 返回与 systemone 完全同构的 DecisionAnswer[]，调用方零改动。
 */
import { chat, type ChatOptions, type CallResult } from './client.js';
import type { DecisionAnswer, DecisionOptions } from './client.js';
import type { RoleConfig } from '../config/providers.js';

const Q = String.fromCharCode(34); // 双引号，避免模板串转义事故

/** 从模型输出里抽 JSON：直读 → 去代码围栏 → 首尾大括号 */
export function parseDecisionJson(text: string): unknown | null {
  if (!text) return null;
  const tryParse = (s: string) => { try { return JSON.parse(s); } catch { return null; } };
  const direct = tryParse(text.trim());
  if (direct) return direct;
  const BT = String.fromCharCode(96);
  const fenceRe = new RegExp(BT + BT + BT + '(?:json)?\\s*([\\s\\S]*?)' + BT + BT + BT);
  const fenced = text.match(fenceRe);
  if (fenced) { const v = tryParse(fenced[1].trim()); if (v) return v; }
  const a = text.indexOf('{'), b = text.lastIndexOf('}');
  return a >= 0 && b > a ? tryParse(text.slice(a, b + 1)) : null;
}

/** OpenAI 兼容决策：结构化 JSON 输出，结构对齐 systemone */
export async function decideViaChat(cfg: RoleConfig, opts: DecisionOptions): Promise<CallResult<DecisionAnswer[]>> {
  const example = '{' + Q + 'answers' + Q + ':{' + Q + '<题号>' + Q + ':{' + Q + 'type' + Q + ':' + Q + 'choice' + Q + ',' + Q + 'choice' + Q + ':' + Q + '<选项名>' + Q + ',' + Q + 'confidence' + Q + ':0到1}}}';
  const lines = [
    '你是判定模型。只输出 JSON，不要解释。',
    '输入状态：', opts.state, '', '请逐题判定，输出格式：', example,
  ];
  for (const q of opts.questions) {
    lines.push('', '题 ' + q.id + '（' + q.type + '）：');
    if (q.type === 'choice') {
      for (const [name, desc] of Object.entries(q.criteria ?? { yes: '是', no: '否' })) {
        lines.push('  - ' + name + '：' + desc);
      }
    } else {
      lines.push('  档位：' + (q.scoreCriteria ?? ['低', '中', '高']).join(' / '));
      lines.push('  输出 type=score 与 score 数值。');
    }
  }
  const r = await chat(cfg, {
    messages: [
      { role: 'system', content: lines.join('\n') },
      { role: 'user', content: '请判定并输出 JSON。' },
    ],
    temperature: 0, jsonMode: true, timeoutMs: opts.timeoutMs,
  } satisfies ChatOptions);
  if (!r.ok) return r;
  const parsed = parseDecisionJson(r.data.content) as { answers?: Record<string, Partial<DecisionAnswer>> } | null;
  // answers 为 null 时 typeof 也是 object，必须显式排除，否则下面访问属性会 TypeError
  if (!parsed || parsed.answers == null || typeof parsed.answers !== 'object') {
    return { ok: false, error: '决策模型未返回合法 JSON answers：' + r.data.content.slice(0, 160) };
  }
  // 缺题号 = 模型没答完，不能静默当低置信度有效答案（调用方会误判）
  const missing = opts.questions.filter(q => !(q.id in parsed.answers!)).map(q => q.id);
  if (missing.length) {
    return { ok: false, error: '决策模型漏答题号：' + missing.join(',') };
  }
  const answers: DecisionAnswer[] = opts.questions.map(q => {
    const a = parsed.answers![q.id] ?? {};
    return {
      id: q.id, type: q.type,
      ...(q.type === 'choice'
        ? { choice: a.choice !== undefined ? String(a.choice) : undefined }
        : { score: typeof a.score === 'number' ? a.score : undefined }),
      probabilities: a.probabilities,
      confidence: typeof a.confidence === 'number' ? a.confidence : 0,
    };
  });
  // usage 一路上溯：本地决策模型同样是真金白银的调用，不能漏账
  return { ok: true, data: answers, usage: r.usage };
}
