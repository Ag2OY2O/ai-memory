import type { Layer } from '../types/categories.js';
/**
 * 蒸馏引擎 —— 两段式。
 *
 * 第一段判断检索什么，插件代查；第二段产出记忆，质量打分后分流。
 * 关键：两段的前两条 messages 必须逐字相同，否则 KV 缓存失效、成本翻倍。
 */
import { recordFallback } from '../log.js';
import { withAccount, fingerprintText, DistillStateStore, withWorkBudget, type AccountKind } from '../guard/index.js';
import { segmentConversation, resolveSegments, normalizeSpeaker, type NumberedSegment } from './segment.js';
import { callLlm, extractJson, resolveLlmConfig, type LlmConfig, type LlmMessage } from './llm.js';
import { runTrial, type TrialTier } from '../trial/judge.js';
import {
  buildDistillSystemPrompt, buildRetrievalIntentPrompt, buildSecondPassPrompt,
} from './prompt.js';
import { assembleQuality, judgeQuality, scoreEvidence, scoreUniqueness, scoreTrust } from './quality.js';
import { DEFAULT_THRESHOLDS, type DistilledItem, type QualityScore, type QualityThresholds, type QualityVerdict } from './types.js';
import { route } from './routing.js';
import { DEFAULT_DISTILL_CONFIG, truncate, type DistillConfig } from './config.js';

/** 检索来的旧记忆 */
export interface RelatedMemory {
  id: string;
  title: string;
  conclusion: string;
  type: string;
  applicability?: string;
  similarity: number;
}

/** 检索器接口：由调用方（插件）实现，用混合检索 */
export interface MemoryRetriever {
  search(query: string, topK: number): Promise<RelatedMemory[]>;
}

export interface DistillInput {
  conversation: string;
  projectName: string;
  today: string;
  /** 模型配置。不传则从配置层自动解析 distill 角色 */
  llm?: LlmConfig;
  /** 记忆根目录（自动解析配置时用，审判审计日志也落这里） */
  memoryRoot?: string;
  /** 审判档位：写全局记忆前的终审。默认 'decision'（L1） */
  trialTier?: TrialTier;
  retriever: MemoryRetriever;
  config?: Partial<DistillConfig>;
  thresholds?: QualityThresholds;
  /** 账别（默认 distill；bench 评测传 bench 独立成账，§1.2） */
  account?: AccountKind;
  /** 跳过指纹幂等，强制蒸馏（测试 / 评测 / 人审重跑用） */
  force?: boolean;
  /** 会话 id：用于「同一会话每小时最多一次」限流；不传则不限流 */
  sessionId?: string;
  /** 同 claimKey 异结论检测（接库里既有记忆；不传则跳过冲突判定） */
  hasClaimKeyConflict?: (key: string, conclusion: string) => Promise<boolean>;
}

export interface DistillOutcome {
  item: DistilledItem;
  quality: QualityScore;
  verdict: QualityVerdict;
  matchedMemory?: RelatedMemory;
  /** 审判拒绝原因（仅被审判降级的条目有） */
  trialReason?: string;
}

export interface DistillResult {
  ok: boolean;
  /** 第一段生成的查询 */
  queries: string[];
  /** 检索回来的条数 */
  retrieved: number;
  accepted: DistillOutcome[];
  rejected: DistillOutcome[];
  raw?: string;
  error?: string;
  /** token 用量（两段合计） */
  usage?: { pass1?: number; pass2?: number };
  /** 因原文指纹未变而跳过本轮（ok=true 且没花任何 API） */
  skipped?: { reason: string; fingerprint: string };
}

/** 解析第二段输出的 items */
function parseItems(json: unknown, today: string, segments: NumberedSegment[] = []): DistilledItem[] {
  if (!json || typeof json !== 'object') return [];
  const obj = json as { items?: unknown };
  if (!Array.isArray(obj.items)) return [];

  const validTypes = new Set(['identity', 'principle', 'lesson', 'decision', 'convention', 'knowledge', 'preference', 'state']);
  const out: DistilledItem[] = [];
  for (const raw of obj.items) {
    if (!raw || typeof raw !== 'object') continue;
    const it = raw as Record<string, unknown>;
    const type = String(it.type ?? '');
    const title = String(it.title ?? '').trim();
    const conclusion = String(it.conclusion ?? '').trim();
    if (!title || !conclusion) continue;

    const srcs = Array.isArray(it.sources) ? it.sources : [];
    // 编号协议：模型只回编号数组 [3,7]；按编号还原真实原文。
    // 对象格式（老调用方）保留兼容——提示词与解析器同源，不能单边改。
    const numericIds = srcs.filter((s): s is number => typeof s === 'number' && Number.isInteger(s));
    const { resolved } = resolveSegments(numericIds, segments);
    const objectSources = srcs
      .filter((s): s is Record<string, unknown> => !!s && typeof s === 'object')
      .map(s => ({
        at: today,
        speaker: (s.speaker === 'agent' || s.speaker === 'external' ? s.speaker : 'user') as 'user' | 'agent' | 'external',
        content: String(s.content ?? ''),
      }))
      .filter(s => s.content.trim().length > 0);
    // at 一律用 today（强制覆盖：模型会瞎编日期）
    const sources = [
      ...resolved.map(s => ({ at: today, speaker: normalizeSpeaker(s.speaker), content: s.text })),
      ...objectSources,
    ].filter(s => s.content.trim().length > 0);

    if (!sources.length) {
      recordFallback('distill', '解析条目', '丢弃', `${title} 无原文依据`, true);
      continue;
    }

    out.push({
      type: (validTypes.has(type) ? type : 'state') as DistilledItem['type'],
      layer: (['global', 'project', 'user'] as const).includes(it.layer as Layer) ? (it.layer as Layer) : 'project',
      title, conclusion, sources,
      claimKey: it.claimKey ? String(it.claimKey) : undefined,
      applicability: it.applicability ? String(it.applicability) : undefined,
      granularity: (['planning', 'functional', 'atomic'] as const).includes(it.granularity as never)
        ? (it.granularity as DistilledItem['granularity']) : undefined,
      confidence: typeof it.confidence === 'number' ? it.confidence : undefined,
    });
  }
  return out;
}

/**
 * 第一段：判断要检索什么
 * 失败时降级为空查询（第二段照跑，只是没有旧记忆参考）
 */
async function passOne(
  llm: LlmConfig,
  baseMessages: LlmMessage[],
  maxQueries: number,
): Promise<{ queries: string[]; ok: boolean; tokens?: number }> {
  const msgs: LlmMessage[] = [
    ...baseMessages,
    { role: 'user', content: buildRetrievalIntentPrompt(maxQueries) },
  ];
  const r = await callLlm(llm, msgs, { jsonMode: true });
  if (!r.ok) {
    recordFallback('distill', '第一段', '空查询', r.error ?? '调用失败', false);
    return { queries: [], ok: false };
  }
  const json = extractJson(r.content) as { queries?: unknown } | null;
  const arr = Array.isArray(json?.queries) ? json.queries : [];
  const queries = arr
    .map(q => String(q).trim())
    .filter(Boolean)
    .slice(0, maxQueries);
  return { queries, ok: true, tokens: r.usage?.completionTokens };
}

/**
 * 执行两段式蒸馏 —— 对外唯一入口。
 * 两件事在这一层做（对内层 runDistillInner 完全无感知）：
 * ① 账别：整段流水线归蒸馏账，内部所有 embed/rerank/llm 调用自动计入（含审判）
 * ② 指纹幂等：会话原文没变就根本不跑。护栏只能把重复拦晚，这里让第二次不发生
 */
export async function runDistill(input: DistillInput): Promise<DistillResult> {
  return withAccount(input.account ?? "distill", () => withWorkBudget(undefined, async () => {
    const fp = fingerprintText(input.conversation);
    const store = input.memoryRoot ? new DistillStateStore(input.memoryRoot) : null;

    // ① 会话限流：同一会话每小时最多一次（可配）；发起即刷新，成败都占窗口
    const minInterval = input.config?.minIntervalMinutes ?? DEFAULT_DISTILL_CONFIG.minIntervalMinutes;
    if (store && !input.force && input.sessionId && minInterval > 0) {
      const th = await store.checkInterval(input.sessionId, minInterval);
      if (th.throttled) {
        recordFallback(
          'distill', '会话限流', '跳过本轮',
          '同会话 ' + minInterval + ' 分钟内已蒸馏过，剩余约 ' + Math.ceil(th.remainingMs / 60000) + ' 分钟',
          false,
        );
        return {
          ok: true,
          queries: [],
          retrieved: 0,
          accepted: [],
          rejected: [],
          skipped: { reason: '会话限流', fingerprint: fp },
        };
      }
    }

    // ② 指纹幂等：原文没变就不跑
    if (store && !input.force) {
      const chk = await store.check(fp);
      if (chk.skipped) {
        recordFallback(
          'distill', '指纹幂等', '跳过本轮',
          '原文未变（' + fp.slice(0, 8) + '），不重复蒸馏', false,
        );
        return {
          ok: true,
          queries: [],
          retrieved: 0,
          accepted: [],
          rejected: [],
          skipped: { reason: '原文未变', fingerprint: fp },
        };
      }
    }

    // ③ 真正开始蒸馏前刷新限流窗口（失败也占窗口，避免失败后连环重试烧额度）
    if (store && !input.force && input.sessionId) await store.markAttempt(input.sessionId);

    const res = await runDistillInner(input);
    // 只有成功才登记指纹：失败就登记会把「没做成」记成「不用做」，下一轮误跳
    if (store && res.ok) await store.markDone(fp);
    return res;
  }));
}

/** 蒸馏主体（不要直接调用；账别与幂等在 runDistill 里做） */
async function runDistillInner(input: DistillInput): Promise<DistillResult> {
  // 模型配置：优先用调用方传入的，否则从配置层解析 distill 角色（兜底到 llm）
  let llmCfg = input.llm;
  if (!llmCfg) {
    const resolved = await resolveLlmConfig('distill', input.memoryRoot);
    if (!resolved) {
      recordFallback('distill', '模型配置', '跳过', '无法从配置层解析出 distill/llm 角色');
      return {
        ok: false,
        queries: [],
        retrieved: 0,
        accepted: [],
        rejected: [],
        error: '未配置模型：distill 与 llm 角色都不可用',
      };
    }
    llmCfg = resolved;
  }

  const cfg: DistillConfig = {
    ...DEFAULT_DISTILL_CONFIG,
    ...input.config,
    retrievalQueries: { ...DEFAULT_DISTILL_CONFIG.retrievalQueries, ...(input.config?.retrievalQueries ?? {}) },
    relatedMemory: { ...DEFAULT_DISTILL_CONFIG.relatedMemory, ...(input.config?.relatedMemory ?? {}) },
    quality: { ...DEFAULT_DISTILL_CONFIG.quality, ...(input.config?.quality ?? {}) },
  };
  const th = input.thresholds ?? { projectMin: cfg.quality.projectMin, globalMin: cfg.quality.globalMin };

  // ── 公共前缀（两段必须逐字相同，否则 KV 缓存失效）──
  // 会话按 规则切分编号；两段共用同一个 numberedText，缓存前缀稳定
  const numbered = segmentConversation(input.conversation);
  const baseMessages: LlmMessage[] = [
    { role: 'system', content: buildDistillSystemPrompt() },
    { role: 'user', content: numbered.numberedText },
  ];

  // ── 第一段：判断查什么 ──
  const p1 = await passOne(llmCfg, baseMessages, cfg.retrievalQueries.maxQueries);
  if (!p1.ok) {
    recordFallback('distill', '第一段失败', '继续跑第二段', '没有旧记忆参考', false);
  }

  // ── 插件检索（外部模型查不了库，必须插件代查）──
  let related: RelatedMemory[] = [];
  if (p1.queries.length) {
    const seen = new Set<string>();
    for (const q of p1.queries) {
      try {
        const hits = await input.retriever.search(q, cfg.relatedMemory.topK);
        for (const h of hits) {
          if (seen.has(h.id)) continue;
          seen.add(h.id);
          related.push(h);
          if (related.length >= cfg.relatedMemory.topK) break;
        }
      } catch (e) {
        recordFallback('distill', '检索', '跳过该查询', e);
      }
      if (related.length >= cfg.relatedMemory.topK) break;
    }
  }

  // ── 第二段：产出记忆（前缀复用，命中缓存）──
  const second = buildSecondPassPrompt({
    queries: p1.queries,
    relatedMemories: related.map(r => ({
      id: r.id, title: r.title, type: r.type,
      content: truncate(cfg.relatedMemory.fullText ? r.conclusion : r.conclusion, cfg.relatedMemory.maxCharsPerItem),
      applicability: r.applicability,
    })),
    maxCharsPerItem: cfg.relatedMemory.maxCharsPerItem,
    today: input.today,
  });

  const msgs2: LlmMessage[] = [
    ...baseMessages,                      // ← 逐字复用，保缓存
    { role: 'user', content: second },
  ];
  const r2 = await callLlm(llmCfg, msgs2, { jsonMode: true });

  if (!r2.ok) {
    return { ok: false, queries: p1.queries, retrieved: related.length, accepted: [], rejected: [], error: r2.error };
  }

  const parsed = extractJson(r2.content);
  if (!parsed) {
    recordFallback('distill', '解析输出', '失败', '模型未返回合法 JSON', true);
    return { ok: false, queries: p1.queries, retrieved: related.length, accepted: [], rejected: [], raw: r2.content, error: 'JSON 解析失败' };
  }

  const items = parseItems(parsed, input.today, numbered.segments).slice(0, cfg.maxCandidates);
  if (!items.length) {
    return { ok: true, queries: p1.queries, retrieved: related.length, accepted: [], rejected: [], raw: r2.content };
  }

  // ── 质量打分与阈值分流 ──
  const accepted: DistillOutcome[] = [];
  const rejected: DistillOutcome[] = [];

  for (const item of items) {
    // 找最相似的旧记忆（用于去重分 + 判断是否追加）
    let matched: RelatedMemory | undefined;
    for (const r of related) if (!matched || r.similarity > matched.similarity) matched = r;
    const maxSim = matched?.similarity ?? 0;

    const trust: 'user_stated' | 'agent_inferred' | 'external_copied' =
      item.sources.some(s => s.speaker === 'user') ? 'user_stated'
      : item.sources.some(s => s.speaker === 'external') ? 'external_copied' : 'agent_inferred';

    const quality = assembleQuality(item, maxSim, trust);
    const verdict = judgeQuality(quality, th);
    const outcome: DistillOutcome = { item, quality, verdict, matchedMemory: matched };
    if (verdict.action === 'reject') rejected.push(outcome);
    else accepted.push(outcome);
  }

  // ── 【冲突判定 】同 claimKey 异结论 → 降级写项目，不直写 global ──
  // 判据与审判循环一致：item.layer === 'global' 的候选才可能写 global，才需要冲突检查
  const keep: DistillOutcome[] = [];
  for (const o of accepted) if (o.item.layer !== 'global') keep.push(o);

  const globals = accepted.filter(o => o.item.layer === 'global');
  if (globals.length) {
    const jobs = globals
      .map(o => ({ o, key: o.item.claimKey ?? '' }))
      .filter(x => !!x.key && !!input.hasClaimKeyConflict);
    // 并发检测；抛错按冲突保守降级（fail-closed），绝不 fail-open
    // async 包装：同步抛错也会被转成 rejected，保证 fail-closed 而不是炸掉整轮
    const results = await Promise.allSettled(jobs.map(async j => input.hasClaimKeyConflict!(j.key, j.o.item.conclusion)));
    jobs.forEach((j, i) => {
      const res = results[i];
      const conflict = res.status === 'fulfilled' ? !!res.value : true;
      if (res.status === 'rejected') recordFallback('distill', 'claimKey 冲突检测', '失败→保守降级', res.reason);
      const r = route({ layer: 'global', verdict: 'pass', capacityFull: false, claimConflict: conflict, sameMatter: false });
      if (r.decision === 'conflict') {
        // 信息不丢：降级写项目，标冲突原因（不进 rejected）
        keep.push({ ...j.o, item: { ...j.o.item, layer: 'project' }, trialReason: r.reason });
      } else {
        keep.push(j.o);
      }
    });
    // 没进 jobs 的（无 claimKey / 无回调）按原样保留
    const processed = new Set(jobs.map(j => j.o));
    for (const g of globals) if (!processed.has(g)) keep.push(g);
  }

  accepted.length = 0;
  accepted.push(...keep);

  // ── 【审判 】写全局记忆前的终审 ──
  // 规范：审判只在写全局时触发；项目记忆不审（靠蒸馏自判四关）
  // reject 的候选降级写项目（不丢弃——信息不丢原则）
  const tier = input.trialTier ?? 'decision';
  const trialed: DistillOutcome[] = [];
  for (const outcome of accepted) {
    if (outcome.item.layer !== 'global') { trialed.push(outcome); continue; }

    const trial = await runTrial(
      {
        candidate: {
          title: outcome.item.title,
          type: outcome.item.type,
          conclusion: outcome.item.conclusion,
          sourceSummaries: outcome.item.sources.map(s =>
            (s.speaker === 'user' ? 'user' : s.speaker === 'agent' ? 'agent' : 'external') + '：' + s.content.slice(0, 150)),
          confidence: outcome.item.confidence,
        },
        // 用本轮混合检索命中的相关旧记忆判冲突（含全局/项目；空=库中无相关条目）
        relatedGlobal: related.slice(0, 8).map(r => ({ id: r.id, title: r.title, conclusion: r.conclusion })),
        tier,
      },
      { memoryRoot: input.memoryRoot, tier },
    );

    if (trial.verdict === 'pass') {
      trialed.push(outcome);
    } else {
      // 降级：global → project，标审判原因。
      // 必须进 accepted（layer 已改 project）——消费方只写 accepted，
      // 放进 rejected 会导致「降级写项目」实际没人写、信息丢失。
      trialed.push({
        ...outcome,
        item: { ...outcome.item, layer: 'project' },
        trialReason: trial.reason ?? '审判拒绝',
      });
    }
  }

  return {
    ok: true, queries: p1.queries, retrieved: related.length,
    accepted: trialed, rejected, raw: r2.content,
    usage: { pass1: p1.tokens, pass2: r2.usage?.completionTokens },
  };
}
