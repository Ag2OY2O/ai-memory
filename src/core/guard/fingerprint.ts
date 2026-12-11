/**
 * 蒸馏指纹幂等 —— 从源头消灭重复蒸馏
 * 事故场景：会话 28 分钟无响应 = 两次 14min 空闲触发之间原文零增量，
 * 同一段原文被蒸馏两次。护栏只能把两次都拦晚，指纹让第二次根本不发生。
 * 判据只用一个可被动观测的量：会话原文的内容哈希。不改档案、不猜意图。
 * 状态落在 <记忆根>/.distill-state.json，与 usage.json 同级。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';

/** 一段原文的指纹（sha256 前 32 hex，够用且短） */
export function fingerprintText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 32);
}

/** 蒸馏幂等状态 */
export interface DistillStateFile {
  version: 1;
  /** 上次成功蒸馏时的原文指纹 */
  lastFingerprint: string | null;
  /** 上次成功蒸馏时间（epoch ms） */
  lastAt: number | null;
  /** 因指纹未变而跳过的累计轮数（审计：这是省下的钱） */
  skippedRounds: number;
  /** 按会话记录的「上次蒸馏发起时间」（epoch ms），用于每小时限流 */
  sessions?: Record<string, number>;
}

function emptyState(): DistillStateFile {
  return { version: 1, lastFingerprint: null, lastAt: null, skippedRounds: 0, sessions: {} };
}

/** 指纹相同 = 本轮无新内容，应跳过蒸馏 */
export function shouldSkipDistill(prev: string | null, next: string): boolean {
  return prev !== null && prev === next;
}

/** 幂等状态存取 */
export class DistillStateStore {
  constructor(
    private readonly dir: string,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  get path(): string {
    return join(this.dir, '.distill-state.json');
  }

  async read(): Promise<DistillStateFile> {
    try {
      const raw = JSON.parse(await readFile(this.path, 'utf8')) as Partial<DistillStateFile>;
      const sessions: Record<string, number> = {};
      if (raw.sessions && typeof raw.sessions === 'object' && !Array.isArray(raw.sessions)) {
        for (const [k, v] of Object.entries(raw.sessions)) {
          if (typeof v === 'number' && Number.isFinite(v)) sessions[k] = v;
        }
      }
      return {
        version: 1,
        lastFingerprint: typeof raw.lastFingerprint === 'string' ? raw.lastFingerprint : null,
        lastAt: typeof raw.lastAt === 'number' ? raw.lastAt : null,
        skippedRounds: Number.isFinite(raw.skippedRounds) ? Number(raw.skippedRounds) : 0,
        sessions,
      };
    } catch {
      return emptyState();
    }
  }

  /**
   * 判断本轮是否该跳过。
   * 返回 skipped=true 时已顺手把 skippedRounds+1 落盘（审计记「重复原文跳过」）。
   */
  async check(nextFingerprint: string): Promise<{ skipped: boolean; prev: string | null }> {
    const st = await this.read();
    if (shouldSkipDistill(st.lastFingerprint, nextFingerprint)) {
      st.skippedRounds += 1;
      await this.write(st);
      return { skipped: true, prev: st.lastFingerprint };
    }
    return { skipped: false, prev: st.lastFingerprint };
  }

  /**
   * 会话限流检查：距该会话上次蒸馏是否不足 minMinutes。
   * 只读不动状态——真正发起蒸馏时由 markAttempt 刷新窗口。
   */
  async checkInterval(
    sessionId: string,
    minMinutes: number,
  ): Promise<{ throttled: boolean; lastAt: number | null; remainingMs: number }> {
    const st = await this.read();
    const last = st.sessions?.[sessionId] ?? null;
    if (last === null) return { throttled: false, lastAt: null, remainingMs: 0 };
    const windowMs = Math.max(0, minMinutes) * 60_000;
    const elapsed = this.clock().getTime() - last;
    if (windowMs > 0 && elapsed < windowMs) {
      return { throttled: true, lastAt: last, remainingMs: windowMs - elapsed };
    }
    return { throttled: false, lastAt: last, remainingMs: 0 };
  }

  /**
   * 登记「本次发起蒸馏」并刷新该会话限流窗口。
   * 在真正开始蒸馏前调用（不论成败都算一次发起，避免失败后立刻重试连打）。
   */
  async markAttempt(sessionId: string): Promise<void> {
    const st = await this.read();
    st.sessions = { ...(st.sessions ?? {}), [sessionId]: this.clock().getTime() };
    await this.write(st);
  }

  /** 蒸馏真正跑完后登记指纹（失败不要登记，否则下一轮会误跳） */
  async markDone(nextFingerprint: string): Promise<void> {
    const st = await this.read();
    st.lastFingerprint = nextFingerprint;
    st.lastAt = this.clock().getTime();
    await this.write(st);
  }

  private async write(st: DistillStateFile): Promise<void> {
    // 记忆根可能被删/首次不存在：写前确保父目录存在
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(this.path, JSON.stringify(st, null, 2), 'utf8');
  }
}
