/**
 * 审判层 —— 写全局记忆前的终审
 * 三档：
 * L0 none 不审，直接过
 */
import { mkdir, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadModelConfig, roleOf, type ModelConfig } from '../config/providers.js';
import { withAccount, withWorkBudget } from '../guard/index.js';
import { resolveLlmConfig } from '../distill/llm.js';
import { decide, chat } from '../llm/client.js';
import type { DecisionQuestion } from '../llm/client.js';
import { recordFallback } from '../log.js';

export type TrialTier = 'none' | 'decision' | 'llm';

/** 审判的候选记忆（蒸馏产物） */
export interface TrialCandidate {
  title: string;
  type: string;
  conclusion: string;
  /** 来源摘要（每条一行），供审判判断依据是否充分 */
  sourceSummaries: string[];
  /** 蒸馏模型的置信度自评 */
  confidence?: number;
}

/** 相关的全局记忆摘要（判冲突用） */
export interface TrialRelated {
  id: string;
  title: string;
  conclusion: string;
}

export interface TrialInput {
  candidate: TrialCandidate;
  relatedGlobal: TrialRelated[];
  tier: TrialTier;
}

export interface TrialAnswer {
  id: string;
  question: string;
  choice?: string;
  score?: number;
  confidence: number;
}

export interface TrialResult {
  /** 实际使用的档位（可能是升级后的） */
  tier: 'none' | 'decision' | 'llm';
  verdict: 'pass' | 'reject';
  /** 置信度（L1 = 各问平均；L2 = 模型自评） */
  confidence: number;
  answers: TrialAnswer[];
  /** 是否发生了 L1 → L2 升级 */
  escalated: boolean;
  /** 拒绝原因（reject 时） */
  reason?: string;
}

/** L1 模糊区间：低于下限明确拒、高于上限明确过、之间升级 L2 */
const AMBIGUOUS_LOW = 0.4;
const AMBIGUOUS_HIGH = 0.6;

/** 四问定义（蒸馏规范 4.2 的审判视角版） */
function buildState(candidate: TrialCandidate, related: TrialRelated[]): string {
  return [
    '【候选记忆标题】' + candidate.title,
    '【类别】' + candidate.type,
    '【结论】' + candidate.conclusion,
    '【原文依据】',
    ...candidate.sourceSummaries.map((s, i) => (i + 1) + '. ' + s),
    related.length ? '【已有全局记忆】' : '【已有全局记忆】（无相关条目）',
    ...related.map(r => '- ' + r.title + '：' + r.conclusion.slice(0, 120)),
  ].join('\n');
}

function buildQuestions(): Array<DecisionQuestion & { questionText: string }> {
  return [
    { id: 'evidence', type: 'choice' as const,
      criteria: { yes: '原文依据充分（至少 2 条独立来源支撑结论）', no: '依据不足' },
      questionText: '依据是否充分' },
    { id: 'universal', type: 'choice' as const,
      criteria: { yes: '跨项目普适：换个项目/半年后依然成立', no: '只对特定项目或短期有效' },
      questionText: '是否普适' },
    { id: 'conflict', type: 'choice' as const,
      criteria: { yes: '与已有全局记忆无冲突（或是对旧结论的合理更新）', no: '存在矛盾' },
      questionText: '有无冲突' },
    { id: 'stable', type: 'choice' as const,
      criteria: { yes: '结论稳定，不依赖会过期的临时状态', no: '依赖临时状态' },
      questionText: '是否稳定' },
  ];
}

/** L1：决策模型四问 */
async function trialByDecision(cfg: ModelConfig, input: TrialInput): Promise<TrialResult> {
  const rc = roleOf(cfg, 'decision');
  if (!rc) throw new Error('decision 角色未配置');

  const questions = buildQuestions();
  const r = await decide(rc, {
    state: buildState(input.candidate, input.relatedGlobal),
    questions,
    timeoutMs: 30000,
  });
  if (!r.ok) throw new Error(r.error);

  const answers: TrialAnswer[] = r.data.map(a => {
    const q = questions.find(x => x.id === a.id);
    return {
      id: a.id,
      question: q ? q.questionText : a.id,
      choice: a.choice,
      confidence: a.confidence,
    };
  });

  // 判定：任一问答 no → reject；全 yes → 平均置信度决定
  const noAnswer = answers.find(a => a.choice !== 'yes');
  const avgConf = answers.reduce((s, a) => s + a.confidence, 0) / Math.max(answers.length, 1);

  if (noAnswer) {
    return {
      tier: 'decision', verdict: 'reject', confidence: noAnswer.confidence,
      answers, escalated: false,
      reason: '【' + noAnswer.id + '】判 no（conf=' + noAnswer.confidence.toFixed(2) + '）',
    };
  }

  // 全 yes：看平均置信度是否落在模糊区间
  if (avgConf >= AMBIGUOUS_LOW && avgConf <= AMBIGUOUS_HIGH) {
    throw new Error('L1模糊 avg=' + avgConf.toFixed(2));
  }

  return { tier: 'decision', verdict: 'pass', confidence: avgConf, answers, escalated: false };
}

/** L2：LLM 结构化审判 ——【接线】SOURCE 三档：走 resolveLlmConfig('judge')，与蒸馏侧同路径 */
async function trialByLlm(input: TrialInput, memoryRoot?: string): Promise<TrialResult> {
  const lc = await resolveLlmConfig('judge', memoryRoot);
  if (!lc) throw new Error('judge L2 模型不可解析（SOURCE 三档下无可用模型）');
  if (lc.source === 'dsh') throw new Error('judge L2 会话模型需 dsh 宿主注入，当前未接入');
  if (!lc.baseUrl) throw new Error('judge L2 模型缺 baseUrl');

  const questions = buildQuestions();
  const prompt = [
    '你是记忆库的审判模型。下面是一条候选的全局记忆，请从四个维度审判：',
    ...questions.map(q => '- ' + q.id + ': ' + q.criteria?.yes),
    '',
    '候选记忆：',
    '标题：' + input.candidate.title,
    '类别：' + input.candidate.type,
    '结论：' + input.candidate.conclusion,
    '原文依据：',
    ...input.candidate.sourceSummaries.map((s, i) => (i + 1) + '. ' + s),
    '',
    '已有全局记忆：',
    input.relatedGlobal.length
      ? input.relatedGlobal.map(r => '- ' + r.title + '：' + r.conclusion.slice(0, 120)).join('\n')
      : '（无）',
    '',
    '请输出 JSON：',
    '{"verdict":"pass","confidence":0.92,"reasons":{"evidence":"...","universal":"...","conflict":"...","stable":"..."}}',
    '或',
    '{"verdict":"reject","confidence":0.85,"reasons":{"...":"..."},"reject_reason":"一句话说明为什么拒绝"}',
    '',
    'verdict 只能是 pass 或 reject。confidence 是 0-1 的数。',
  ].join('\n');

  const r = await chat(
    {
      role: 'llm',
      provider: 'custom',
      model: lc.model,
      baseUrl: lc.baseUrl,
      apiKey: lc.apiKey ?? '',
      api: 'openai',
    },
    {
      messages: [{ role: 'user', content: prompt }],
      jsonMode: true,
      temperature: 0.1,
      timeoutMs: 90000,
    },
  );
  if (!r.ok) throw new Error(r.error);

  let parsed: { verdict?: string; confidence?: number; reject_reason?: string };
  try {
    parsed = JSON.parse(r.data.content);
  } catch {
    throw new Error('审判输出不是 JSON：' + r.data.content.slice(0, 150));
  }

  const verdict = parsed.verdict === 'pass' ? 'pass' : 'reject';
  return {
    tier: 'llm', verdict,
    confidence: parsed.confidence ?? 0,
    answers: [], escalated: false,
    reason: verdict === 'reject' ? parsed.reject_reason : undefined,
  };
}

/** 审计日志：追加一行 JSONL */
async function writeAudit(memoryRoot: string | undefined, entry: Record<string, unknown>): Promise<void> {
  if (!memoryRoot) return;
  try {
    const dir = join(memoryRoot, '.audit');
    await mkdir(dir, { recursive: true });
    const date = new Date().toISOString().slice(0, 10);
    const file = join(dir, 'trial-' + date + '.jsonl');
    await appendFile(file, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', 'utf8');
  } catch (e) {
    recordFallback('trial', '审计日志', '写失败', e);
  }
}

/**
 * 执行审判 —— 对外唯一入口。
 * 归蒸馏账：审判与蒸馏同属无人值守的批量流水线（§1.2 分账）。
 * 决策模型（快审 JEV）与 LLM 庭审的调用都在这一上下文里完成。
 */
export async function runTrial(
  ...args: Parameters<typeof runTrialInner>
): Promise<TrialResult> {
  return withAccount('distill', () => withWorkBudget(undefined, () => runTrialInner(...args)));
}

/** 审判主体（不要直接调用；账别在 runTrial 里定） */
async function runTrialInner(
  input: TrialInput,
  opts: { cfg?: ModelConfig; memoryRoot?: string; tier?: TrialTier } = {},
): Promise<TrialResult> {
  const tier = opts.tier ?? 'decision';
  if (tier === 'none') {
    const r: TrialResult = { tier: 'none', verdict: 'pass', confidence: 0, answers: [], escalated: false };
    await writeAudit(opts.memoryRoot, { tier, verdict: 'pass', title: input.candidate.title, note: 'L0 不审' });
    return r;
  }

  const cfg = opts.cfg ?? (await loadModelConfig({ memoryRoot: opts.memoryRoot }));

  // L1 → 模糊时升级 L2
  if (tier === 'decision') {
    try {
      const r = await trialByDecision(cfg, input);
      await writeAudit(opts.memoryRoot, {
        tier: r.tier, verdict: r.verdict, confidence: r.confidence,
        title: input.candidate.title, answers: r.answers,
      });
      return r;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // 只有模糊才升级；接口报错则直接 reject 并留日志
      if (!msg.includes('L1模糊')) {
        recordFallback('trial', 'decision 审判', '失败→reject', msg);
        const r: TrialResult = {
          tier: 'decision', verdict: 'reject', confidence: 0,
          answers: [], escalated: false,
          reason: 'decision 接口失败：' + msg.slice(0, 120),
        };
        await writeAudit(opts.memoryRoot, { tier, verdict: 'reject', title: input.candidate.title, error: msg });
        return r;
      }
      // 升级 L2
      try {
        const r2 = await trialByLlm(input, opts.memoryRoot);
        r2.escalated = true;
        await writeAudit(opts.memoryRoot, {
          tier: r2.tier, verdict: r2.verdict, confidence: r2.confidence,
          title: input.candidate.title, escalated: true, fromTier: 'decision',
        });
        return r2;
      } catch (e2) {
        const msg2 = e2 instanceof Error ? e2.message : String(e2);
        recordFallback('trial', 'llm 审判(升级)', '失败→reject', msg2);
        return {
          tier: 'llm', verdict: 'reject', confidence: 0,
          answers: [], escalated: true,
          reason: '升级后 LLM 也失败：' + msg2.slice(0, 120),
        };
      }
    }
  }

  // L2 直接审
  try {
    const r = await trialByLlm(input, opts.memoryRoot);
    await writeAudit(opts.memoryRoot, { tier: r.tier, verdict: r.verdict, confidence: r.confidence, title: input.candidate.title });
    return r;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    recordFallback('trial', 'llm 审判', '失败→reject', msg);
    return {
      tier: 'llm', verdict: 'reject', confidence: 0,
      answers: [], escalated: false,
      reason: 'LLM 审判失败：' + msg.slice(0, 120),
    };
  }
}

