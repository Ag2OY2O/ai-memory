/**
 * 用量账本 —— 护栏的记账层
 * 三本账：
 * session 会话账：DSH 会话侧触发记忆工具产生的调用（含混检的 embed/rerank）。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** 账别 */
export type AccountKind = 'session' | 'distill' | 'bench';

export const ALL_ACCOUNTS: AccountKind[] = ['session', 'distill', 'bench'];

/** 单本账的当日用量 */
export interface AccountUsage {
  /** 本地日期 YYYY-MM-DD，跨天比对用 */
  date: string;
  /** 调用次数 */
  calls: number;
  /** 累计 token（入参估算或响应返回，取较大者） */
  totalTokens: number;
  /**
   * 累计命中 provider 前缀缓存的 prompt token（只有 provider 真报了才累加）。
   * 未命中的部分 = totalTokens - cachedTokens，含输出 token。
   * 老账本没有这个字段，normalize 补 0。
   */
  cachedTokens: number;
  /** 各模型调用分布：label → 次数（供设置页显示） */
  byModel: Record<string, number>;
}

/** 熔断状态 */
export interface MeltdownState {
  /** 解除时间（epoch ms）；null = 未熔断 */
  until: number | null;
  /** 熔断原因（给人看的话） */
  reason: string;
  /** 连续失败次数（成功即清零） */
  consecutiveFailures: number;
  /** 最近一次失败时间（epoch ms） */
  at: number | null;
}

/** .usage.json 结构 */
export interface UsageFile {
  version: 1;
  accounts: Record<AccountKind, AccountUsage>;
  meltdown: Record<AccountKind, MeltdownState>;
}

/** 护栏阈值（全部来自配置，代码里不写字面量） */
export interface GuardLimits {
  /** 蒸馏账每日调用次数上限 */
  maxCallsPerDay: number;
  /** 蒸馏账每日 token 上限 */
  maxTokensPerDay: number;
  /** 单次调用 token 上限（对所有账生效） */
  maxTokensPerCall: number;
  /** 熔断持续分钟数（对所有账生效） */
  meltdownMinutes: number;
  /** 连续失败多少次触发熔断（对所有账生效） */
  meltdownFailures: number;
  /** 单次重排最多文档数（对所有账生效） */
  maxRerankDocs: number;
  /** bench 账独立每日调用上限；0 = 不设限 */
  benchMaxCallsPerDay: number;
  /** bench 账独立每日 token 上限；0 = 不设限 */
  benchMaxTokensPerDay: number;
  /**
   * 换模型需确认（设置项，不是调用期拦截）。
   * 归 panel 批次落地：此处只承载配置值，guardedFetch 不做判定。
   */
  confirmModelSwitch: boolean;
}

/**
 * 某本账实际适用的日配额。
 * 会话账（session）**不设日限、只记账**——人主动触发的检索不该被砍；
 * 它保留单次上限、重排文档数与熔断，防的是模型自主调用失控（§1.2 会话账修正）。
 */
export function quotaOf(limits: GuardLimits, account: AccountKind): { calls: number; tokens: number } {
  switch (account) {
    case 'distill':
      return { calls: limits.maxCallsPerDay, tokens: limits.maxTokensPerDay };
    case 'bench':
      return { calls: limits.benchMaxCallsPerDay, tokens: limits.benchMaxTokensPerDay };
    case 'session':
    default:
      return { calls: 0, tokens: 0 };
  }
}

/** 一次账目快照（给设置页/doctor 用） */
export interface UsageSummary {
  today: string;
  accounts: Array<{
    account: AccountKind;
    date: string;
    calls: number;
    totalTokens: number;
    /** 命中前缀缓存的 token（provider 已报） */
    cachedTokens: number;
    /** 未命中部分 = totalTokens - cachedTokens（含输出 token） */
    uncachedTokens: number;
    /** 命中率 0..1；totalTokens 为 0 时为 0 */
    cacheHitRate: number;
    byModel: Array<{ model: string; calls: number }>;
    /** 是否熔断中 */
    meltdown: { active: boolean; untilIso: string | null; reason: string } | null;
  }>;
}

/** 本地日期（YYYY-MM-DD，按系统时区的自然日） */
export function localDate(d: Date = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return y + '-' + m + '-' + day;
}

function emptyAccount(date: string): AccountUsage {
  return { date, calls: 0, totalTokens: 0, cachedTokens: 0, byModel: {} };
}

function emptyMeltdown(): MeltdownState {
  return { until: null, reason: '', consecutiveFailures: 0, at: null };
}

function emptyFile(): UsageFile {
  const date = localDate();
  return {
    version: 1,
    accounts: {
      session: emptyAccount(date),
      distill: emptyAccount(date),
      bench: emptyAccount(date),
    },
    meltdown: {
      session: emptyMeltdown(),
      distill: emptyMeltdown(),
      bench: emptyMeltdown(),
    },
  };
}

/** 补齐残缺文件（旧版本/手改损坏时也不崩） */
function normalize(raw: unknown): UsageFile {
  const base = emptyFile();
  if (!raw || typeof raw !== 'object') return base;
  const o = raw as Partial<UsageFile>;
  for (const k of ALL_ACCOUNTS) {
    const a = (o.accounts ?? {})[k];
    if (a && typeof a === 'object') {
      base.accounts[k] = {
        date: typeof a.date === 'string' && a.date ? a.date : base.accounts[k].date,
        calls: Number.isFinite(a.calls) ? Number(a.calls) : 0,
        totalTokens: Number.isFinite(a.totalTokens) ? Number(a.totalTokens) : 0,
        cachedTokens: Number.isFinite(a.cachedTokens) ? Number(a.cachedTokens) : 0,
        byModel: a.byModel && typeof a.byModel === 'object' ? { ...a.byModel } : {},
      };
    }
    const m = (o.meltdown ?? {})[k];
    if (m && typeof m === 'object') {
      base.meltdown[k] = {
        until: typeof m.until === 'number' ? m.until : null,
        reason: typeof m.reason === 'string' ? m.reason : '',
        consecutiveFailures: Number.isFinite(m.consecutiveFailures) ? Number(m.consecutiveFailures) : 0,
        at: typeof m.at === 'number' ? m.at : null,
      };
    }
  }
  return base;
}

/**
 * 账本。每次操作都读盘（护栏必须反映别的进程刚花掉的钱），
 * 进程内用一条 promise 链串行化，避免同一进程内并发写互相覆盖。
 */
export class UsageLedger {
  private chain: Promise<unknown> = Promise.resolve();
  /** dir 为 null 时的进程内账本（开发态/未配置记忆根：护栏照常工作，只是不落盘） */
  private mem: UsageFile | null = null;

  constructor(
    private readonly dir: string | null,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /** 账本文件路径（内存模式下给个可读标识） */
  get path(): string {
    return this.dir ? join(this.dir, '.usage.json') : '(内存账本)';
  }

  /** 读全量（跨天自动重置，不写盘） */
  async read(): Promise<UsageFile> {
    let raw: unknown = null;
    if (this.dir) {
      try {
        raw = JSON.parse(await readFile(this.path, 'utf8'));
      } catch {
        raw = null;
      }
    } else {
      raw = this.mem;
    }
    const file = normalize(raw);
    const today = localDate(this.clock());
    for (const k of ALL_ACCOUNTS) {
      if (file.accounts[k].date !== today) {
        file.accounts[k] = emptyAccount(today);
      }
    }
    return file;
  }

  /** 串行执行一次「读-改-写」 */
  private mutate<T>(fn: (file: UsageFile) => T | Promise<T>): Promise<T> {
    const run = this.chain.then(async () => {
      const file = await this.read();
      const out = await fn(file);
      await this.write(file);
      return out;
    });
    // 链上失败不能毒化后续调用
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async write(file: UsageFile): Promise<void> {
    if (!this.dir) {
      this.mem = file;
      return;
    }
    // 记忆根可能被删/首次不存在：写前确保父目录存在
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(this.path, JSON.stringify(file, null, 2), 'utf8');
  }

  /**
   * 调用前预检。返回 blocked=null 表示放行。
   * 检查顺序：熔断 → 单次 token → 重排文档数 → 日调用数 → 日 token。
   */
  async precheck(
    account: AccountKind,
    limits: GuardLimits,
    opts: { estimatedTokens?: number; docCount?: number } = {},
  ): Promise<{ blocked: string | null; usage: AccountUsage }> {
    const file = await this.read();
    const now = this.clock().getTime();
    const usage = file.accounts[account];
    const melt = file.meltdown[account];

    if (melt.until && melt.until > now) {
      const leftMin = Math.ceil((melt.until - now) / 60000);
      return {
        blocked: '熔断中，剩余约 ' + leftMin + ' 分钟（原因：' + (melt.reason || '连续失败') + '）',
        usage,
      };
    }

    const est = opts.estimatedTokens ?? 0;
    if (limits.maxTokensPerCall > 0 && est > limits.maxTokensPerCall) {
      return {
        blocked: '单次预估 ' + est + ' token 超过单次上限 ' + limits.maxTokensPerCall,
        usage,
      };
    }

    const docs = opts.docCount ?? 0;
    if (limits.maxRerankDocs > 0 && docs > limits.maxRerankDocs) {
      return {
        blocked: '单次重排 ' + docs + ' 篇文档超过上限 ' + limits.maxRerankDocs,
        usage,
      };
    }

    // 会话账不设日限（只记账），靠 limits 传 0 表达
    if (limits.maxCallsPerDay > 0 && usage.calls >= limits.maxCallsPerDay) {
      return {
        blocked: '今日调用 ' + usage.calls + ' 次已达上限 ' + limits.maxCallsPerDay,
        usage,
      };
    }
    if (limits.maxTokensPerDay > 0 && usage.totalTokens + est > limits.maxTokensPerDay) {
      return {
        blocked: '今日 token ' + usage.totalTokens + ' 已接近/超过上限 ' + limits.maxTokensPerDay,
        usage,
      };
    }

    return { blocked: null, usage };
  }

  /** 记一次调用（成功或失败都记调用次数；token 记估算值） */
  async recordCall(
    account: AccountKind,
    label: string,
    opts: { tokens?: number } = {},
  ): Promise<AccountUsage> {
    return this.mutate(file => {
      const a = file.accounts[account];
      a.calls += 1;
      a.totalTokens += Math.max(0, opts.tokens ?? 0);
      a.byModel[label] = (a.byModel[label] ?? 0) + 1;
      return { ...a };
    });
  }

  /**
   * 用响应里的真实用量校正估算（只增不减）。
   * cachedTokens 是 provider 上报的实测值，比估算值可信；
   * 它和 totalTokens 必须一起推进，否则会出现「命中量 > 总量」的负未命中量。
   * 所以不变量 cachedTokens <= totalTokens 由本层统一保证，任何调用方都绕不过去。
   */
  async addTokens(
    account: AccountKind,
    tokens: number,
    opts: { cachedTokens?: number } = {},
  ): Promise<void> {
    const addCached = Math.max(0, opts.cachedTokens ?? 0);
    if (!(tokens > 0) && addCached === 0) return;
    await this.mutate(file => {
      const a = file.accounts[account];
      if (tokens > 0) a.totalTokens += tokens;
      if (addCached > 0) {
        a.cachedTokens += addCached;
        // 估算值可能比实测命中量还小（估算偏保守、cached 来自 provider）。
        // 此时把总量顶到命中量，而不是削掉命中量 —— 削掉等于丢实测数据。
        if (a.totalTokens < a.cachedTokens) a.totalTokens = a.cachedTokens;
      }
    });
  }

  /** 记成功：清零连续失败 */
  async recordSuccess(account: AccountKind): Promise<void> {
    await this.mutate(file => {
      file.meltdown[account].consecutiveFailures = 0;
    });
  }

  /**
   * 记失败。返回是否在本轮触发熔断（供日志与 UI 提示）。
   * 额度/凭证类错误（401/402/403/429）立即熔断：这类错误重试只会烧更多次数，
   * 且多半是「免费额度刷爆」，继续盲试是。
   * 其他错误按连续失败次数累积。
   */
  async recordFailure(
    account: AccountKind,
    limits: GuardLimits,
    opts: { status?: number; reason?: string } = {},
  ): Promise<{ tripped: boolean; reason: string }> {
    return this.mutate(file => {
      const m = file.meltdown[account];
      const now = this.clock().getTime();
      m.consecutiveFailures += 1;
      m.at = now;

      const hardStop = opts.status !== undefined &&
        (opts.status === 401 || opts.status === 402 || opts.status === 403 || opts.status === 429);
      const reasonText = opts.reason ?? ('HTTP ' + String(opts.status ?? '?'));

      if (hardStop) {
        m.until = now + limits.meltdownMinutes * 60000;
        m.reason = '额度或凭证错误（' + reasonText + '），熔断 ' + limits.meltdownMinutes + ' 分钟';
        return { tripped: true, reason: m.reason };
      }
      if (limits.meltdownFailures > 0 && m.consecutiveFailures >= limits.meltdownFailures) {
        m.until = now + limits.meltdownMinutes * 60000;
        m.reason = '连续失败 ' + m.consecutiveFailures + ' 次，熔断 ' + limits.meltdownMinutes + ' 分钟';
        return { tripped: true, reason: m.reason };
      }
      return { tripped: false, reason: '' };
    });
  }

  /** 手动解除熔断（设置页/CLI 用；换 key 后不必干等） */
  async clearMeltdown(account: AccountKind): Promise<void> {
    await this.mutate(file => {
      file.meltdown[account] = emptyMeltdown();
    });
  }

  /** 快照（设置页顶部状态条：今日用量 = 会话账 + 蒸馏账；熔断状态） */
  async summary(): Promise<UsageSummary> {
    const file = await this.read();
    const now = this.clock().getTime();
    return {
      today: localDate(this.clock()),
      accounts: ALL_ACCOUNTS.map(k => {
        const a = file.accounts[k];
        const m = file.meltdown[k];
        const active = !!(m.until && m.until > now);
        // 写入层已保证 cached <= total；这里读时再夹一次是兜底，
        // 防账本文件被手改或旧数据异常导致命中率算成负数
        const cached = Math.min(a.cachedTokens, a.totalTokens);
        return {
          account: k,
          date: a.date,
          calls: a.calls,
          totalTokens: a.totalTokens,
          cachedTokens: cached,
          uncachedTokens: a.totalTokens - cached,
          cacheHitRate: a.totalTokens > 0 ? cached / a.totalTokens : 0,
          byModel: Object.entries(a.byModel)
            .map(([model, calls]) => ({ model, calls }))
            .sort((x, y) => y.calls - x.calls),
          meltdown: active
            ? { active, untilIso: new Date(m.until as number).toISOString(), reason: m.reason }
            : null,
        };
      }),
    };
  }
}