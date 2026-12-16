/**
 * 护栏出口 —— 全库唯一的 API 出门检查（§1.2 成本护栏）
 * 为什么必须唯一：reranker / embedder / llm / harness 只要有一个绕过出口，
 * 那一个就是破口，护栏等于没有。所以所有 HTTP 出口都收敛到 client.ts 的 postJson，
 * 由它为每一笔调用向这里报账。
 * 三件事：
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { recordFallback } from '../log.js';
import { UsageLedger, quotaOf, type AccountKind, type GuardLimits } from './usage.js';
import {
  precheckWork, countWorkRequest, markWorkExhausted, workUsage,
  withWorkBudget, currentWorkScope, classifyError, backoffMs,
  DEFAULT_WORK_BUDGET,
  type WorkBudget, type WorkUsage, type ErrorClass,
} from './work-budget.js';

export { UsageLedger, localDate, quotaOf, ALL_ACCOUNTS } from './usage.js';
export type { AccountKind, GuardLimits, UsageSummary, UsageFile, AccountUsage, MeltdownState } from './usage.js';
export { DistillStateStore, fingerprintText, shouldSkipDistill } from './fingerprint.js';
export {
  withWorkBudget, currentWorkScope, precheckWork, countWorkRequest,
  markWorkExhausted, workUsage, classifyError, backoffMs, DEFAULT_WORK_BUDGET,
} from './work-budget.js';
export type { WorkBudget, WorkUsage, ErrorClass } from './work-budget.js';
export type { DistillStateFile } from './fingerprint.js';

/**
 * 出厂默认阈值（与 .env.example 一致）。
 * 默认值要对付费用户也有意义——2000 次/日远超正常用量，但 bug 死循环几分钟就撞墙。
 */
export const DEFAULT_LIMITS: GuardLimits = {
  maxCallsPerDay: 5068,
  maxTokensPerDay: 20_680_000,
  maxTokensPerCall: 32_000,
  meltdownMinutes: 60,
  meltdownFailures: 3,
  maxRerankDocs: 200,
  benchMaxCallsPerDay: 2000,
  benchMaxTokensPerDay: 5_000_000,
  confirmModelSwitch: true,
};

let limits: GuardLimits = { ...DEFAULT_LIMITS };
/** 未配置记忆根时用内存账本：护栏照常工作，只是不落盘（开发态/单测友好） */
let ledger: UsageLedger = new UsageLedger(null);

/** 覆盖阈值（配置层加载完后调用；只覆盖传入的键） */
export function setGuardLimits(partial: Partial<GuardLimits>): void {
  limits = { ...limits, ...partial };
}

/** 当前生效阈值（副本，防止外部误改） */
export function getGuardLimits(): GuardLimits {
  return { ...limits };
}

/** 设置账本落盘目录（记忆根）。传 null 回到内存账本。 */
export function setGuardDir(dir: string | null): void {
  ledger = new UsageLedger(dir);
}

/** 取当前账本（doctor / 设置页读用量） */
export function getLedger(): UsageLedger {
  return ledger;
}

/** 测试用：阈值与账本复位 */
export function resetGuardForTest(): void {
  limits = { ...DEFAULT_LIMITS };
  ledger = new UsageLedger(null);
}

// ─────────────────────────────────────────────
// 账别上下文：显式参数优先，其次上下文，最后落会话账
// ─────────────────────────────────────────────

const accountCtx = new AsyncLocalStorage<AccountKind>();

/**
 * 在「某本账」的上下文里执行一段逻辑。
 * 蒸馏流水线入口包一层即可，不必把 account 参数一路穿到每个 embed/rerank 调用点。
 */
export function withAccount<T>(account: AccountKind, fn: () => Promise<T>): Promise<T> {
  return accountCtx.run(account, fn);
}

/** 当前上下文里的账别（未设置时 undefined） */
export function currentAccount(): AccountKind | undefined {
  return accountCtx.getStore();
}

// ─────────────────────────────────────────────
// guardedFetch
// ─────────────────────────────────────────────

/**
 * 调用结果的**结构约束**（鸭子类型）。
 * 刻意不 import client.ts 的 CallResult —— 否则 client → guard → client 形成循环依赖。
 * 只要对象带 ok 字段就满足约定，CallResult 天然兼容。
 */
export interface GuardOutcome {
  ok: boolean;
  error?: string;
  status?: number;
  /** 响应返回的真实用量（有则用于校正估算，只增不减） */
  usage?: { totalTokens?: number; cachedTokens?: number };
}

export interface GuardRequest<T extends GuardOutcome> {
  /** 记账标签，也是 byModel 分布键，建议形如 'chat:agnes-3.0-flash' */
  label: string;
  /** 账别；省略则取当前上下文，再省略落会话账 */
  account?: AccountKind;
  /** 输入 token 估算（用于单次上限与日 token 预检） */
  estimatedTokens?: number;
  /** 重排文档数（仅重排类调用传） */
  docCount?: number;
  /** 真正的执行体 */
  execute: () => Promise<T>;
}

/** 被护栏拦下的失败形态，字段与 CallResult 失败分支同构，可直接上抛 */
export interface GuardFailure {
  ok: false;
  error: string;
  status?: number;
}

/**
 * 过护栏地执行一次 API 调用。
 * 返回值语义：
 * - 正常：执行体的结果原样返回
 * - 被拦：ok=false 且 error 以「护栏拦截：」开头（调用方的降级分支自然接住）
 */
export async function guardedFetch<T extends GuardOutcome>(
  req: GuardRequest<T>,
): Promise<T | GuardFailure> {
  const account: AccountKind = req.account ?? currentAccount() ?? 'session';

  // 预检：把「该账适用的日配额」拼进本次判定
  const q = quotaOf(limits, account);
  const pre = await ledger.precheck(
    account,
    { ...limits, maxCallsPerDay: q.calls, maxTokensPerDay: q.tokens },
    { estimatedTokens: req.estimatedTokens, docCount: req.docCount },
  );

  if (pre.blocked) {
    recordFallback('guard', '护栏', '拒绝调用', account + ' / ' + req.label + '：' + pre.blocked, true);
    return { ok: false, error: '护栏拦截：' + pre.blocked };
  }

  // 单轮预算预检（与日配额双检，两者都通过才放行）
  const work = precheckWork(req.estimatedTokens ?? 0);
  if (work.blocked) {
    recordFallback('guard', '护栏', '拒绝调用', account + ' / ' + req.label + '：' + work.blocked, true);
    return { ok: false, error: '护栏拦截：' + work.blocked };
  }

  // 记调用次数（失败也记：失败同样消耗了配额与时间）
  await ledger.recordCall(account, req.label, { tokens: req.estimatedTokens ?? 0 });
  // 单轮计数（与日账本并列累加，不替代）
  countWorkRequest(req.estimatedTokens ?? 0);

  let r: T;
  try {
    r = await req.execute();
  } catch (e) {
    // 执行体自己抛（正常不该发生，postJson 内部已 catch）——照样记失败
    const msg = e instanceof Error ? e.message : String(e);
    const t = await ledger.recordFailure(account, limits, { reason: msg });
    if (t.tripped) recordFallback('guard', '护栏', '熔断', t.reason, true);
    throw e;
  }

  if (!r.ok) {
    // 错误分类：终态=401/402/403/400 立即熔断；429=可恢复（退避重试 1 次）；
    // 5xx/超时/网络=可恢复，计入 attempts 最多 3 次。
    // 可恢复类不立刻熔断——熔断交给重试层判定，避免一次限流放大成整轮失败。
    const cls = classifyError(r.status, r.error);
    if (cls === 'terminal') {
      const t = await ledger.recordFailure(account, limits, {
        status: r.status,
        reason: r.error ?? '未知失败',
      });
      if (t.tripped) recordFallback('guard', '护栏', '熔断', t.reason, true);
    } else {
      // 可恢复：只记失败次数，不熔断（连续失败达阈值由重试层统一处置）
      await ledger.recordFailure(account, limits, {
        status: r.status,
        reason: r.error ?? '未知失败',
      });
    }
    return r;
  }

  await ledger.recordSuccess(account);

  // 真实用量比估算大才补差（估算保守，倒挂时以估算为准，避免低估后又回吐）
  const real = r.usage?.totalTokens ?? 0;
  const est = req.estimatedTokens ?? 0;
  const cached = r.usage?.cachedTokens;
  // 缓存命中量独立累计：即使真实总量没超过估算，命中数依然是有效观测
  if (real > est || cached !== undefined) {
    await ledger.addTokens(account, Math.max(0, real - est), { cachedTokens: cached });
  }

  return r;
}
