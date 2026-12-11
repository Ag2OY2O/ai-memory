/**
 * 单轮工作预算（ 三重成本上限的工作单元维度）
 * 为什么需要：既有护栏只有「日维度」与「单次调用维度」，管不到「一次蒸馏跑飞」。
 * 实质场景：单轮蒸馏正常 30~60 次调用；某轮 bug 死循环可在几分钟内烧掉数百次——
 */
import { AsyncLocalStorage } from 'node:async_hooks';

/** 单轮预算上限 */
export interface WorkBudget {
  /** 请求总数上限 */
  maxRequests: number;
  /** token 总量上限 */
  maxTokens: number;
  /** 单个调用失败后的重试次数 */
  maxAttempts: number;
}

/** 默认值 */
export const DEFAULT_WORK_BUDGET: WorkBudget = {
  maxRequests: 168,
  maxTokens: 1_680_000,
  maxAttempts: 3,
};

/** 单轮累计用量 */
export interface WorkUsage {
  requests: number;
  tokens: number;
}

/** 预算耗尽信息 */
export interface BudgetExhausted {
  reason: string;
  usage: WorkUsage;
}

interface WorkScope {
  budget: WorkBudget;
  usage: WorkUsage;
  /** 耗尽原因（null = 未耗尽）；耗尽后不再放行任何调用 */
  exhausted: string | null;
}

const workCtx = new AsyncLocalStorage<WorkScope>();

/**
 * 开一个工作预算作用域。
 * 作用域内的所有 guardedFetch 调用都受该预算约束；
 * 嵌套时内层作用域独立计数（内层结束不影响外层）。
 */
export function withWorkBudget<T>(
  budget: Partial<WorkBudget> | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const scope: WorkScope = {
    budget: { ...DEFAULT_WORK_BUDGET, ...(budget ?? {}) },
    usage: { requests: 0, tokens: 0 },
    exhausted: null,
  };
  return workCtx.run(scope, fn);
}

/** 当前作用域（未开则 undefined） */
export function currentWorkScope(): WorkScope | undefined {
  return workCtx.getStore();
}

/**
 * 预检：本次调用是否超出当前作用域的预算。
 * 返回 null 表示放行。
 */
export function precheckWork(
  estimatedTokens: number,
): { blocked: string | null; usage: WorkUsage } {
  const scope = workCtx.getStore();
  if (!scope) return { blocked: null, usage: { requests: 0, tokens: 0 } };
  if (scope.exhausted) {
    return {
      blocked: '本轮预算已耗尽（' + scope.exhausted + '）',
      usage: { ...scope.usage },
    };
  }
  if (scope.budget.maxRequests > 0 && scope.usage.requests >= scope.budget.maxRequests) {
    return {
      blocked: '本轮请求数 ' + scope.usage.requests + ' 已达上限 ' + scope.budget.maxRequests,
      usage: { ...scope.usage },
    };
  }
  if (scope.budget.maxTokens > 0 && scope.usage.tokens + estimatedTokens > scope.budget.maxTokens) {
    return {
      blocked: '本轮 token ' + scope.usage.tokens + ' + 预估 ' + estimatedTokens
        + ' 超过上限 ' + scope.budget.maxTokens,
      usage: { ...scope.usage },
    };
  }
  return { blocked: null, usage: { ...scope.usage } };
}

/** 记一次请求（调用前记，成功失败都记） */
export function countWorkRequest(tokens: number): void {
  const scope = workCtx.getStore();
  if (!scope) return;
  scope.usage.requests += 1;
  scope.usage.tokens += Math.max(0, tokens);
}

/**
 * 标记预算耗尽（超预算时调用，此后本作用域不再放行任何调用）。
 * 用于「超预算带已完成部分收尾」——后续调用一律被拦，
 * 但已完成的成果保留（ 定）。
 */
export function markWorkExhausted(reason: string): void {
  const scope = workCtx.getStore();
  if (!scope) return;
  scope.exhausted = reason;
}

/** 当前作用域用量快照（审计用） */
export function workUsage(): WorkUsage {
  const scope = workCtx.getStore();
  return scope ? { ...scope.usage } : { requests: 0, tokens: 0 };
}

/**
 * 错误分类：区分可恢复与终态。
 * - 终态（不重试，立即熔断）：401/402/403 凭证与额度、400 请求格式错（重试必败）
 * - 可恢复·限流：429 —— 退避重试 1 次，仍失败才熔断
 * - 可恢复·其他：5xx / 超时 / 网络 —— 计入 attempts，最多 3 次
 */
export type ErrorClass = 'terminal' | 'throttled' | 'transient';

/** 按 HTTP 状态码与错误文本分类 */
export function classifyError(status: number | undefined, error?: string): ErrorClass {
  if (status === 429) return 'throttled';
  if (status === 401 || status === 402 || status === 403 || status === 400) return 'terminal';
  if (status !== undefined && status >= 500) return 'transient';
  // 无状态码时看错误文本：限流词归 throttled，凭证词归 terminal
  const msg = (error ?? '').toLowerCase();
  if (msg.includes('429') || msg.includes('rate limit') || msg.includes('too many requests')) {
    return 'throttled';
  }
  if (
    msg.includes('401') || msg.includes('402') || msg.includes('403')
    || msg.includes('unauthorized') || msg.includes('forbidden')
    || msg.includes('invalid api key') || msg.includes('quota')
  ) {
    return 'terminal';
  }
  return 'transient';
}

/** 退避等待（毫秒），429 用 */
export function backoffMs(attempt: number): number {
  return Math.min(60_000, 1000 * 2 ** Math.max(0, attempt - 1));
}
