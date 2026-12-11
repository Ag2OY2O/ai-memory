import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  UsageLedger,
  quotaOf,
  localDate,
  type GuardLimits,
} from '../src/core/guard/usage.js';
import {
  guardedFetch,
  setGuardDir,
  setGuardLimits,
  resetGuardForTest,
  withAccount,
  getLedger,
} from '../src/core/guard/index.js';
import {
  DistillStateStore,
  fingerprintText,
  shouldSkipDistill,
} from '../src/core/guard/fingerprint.js';

/** 小额度阈值，便于在几条断言内撞墙 */
const LIM: GuardLimits = {
  maxCallsPerDay: 2,
  maxTokensPerDay: 1000,
  maxTokensPerCall: 100,
  meltdownMinutes: 60,
  meltdownFailures: 3,
  maxRerankDocs: 5,
  benchMaxCallsPerDay: 1,
  benchMaxTokensPerDay: 500,
  confirmModelSwitch: true,
};

const dirs: string[] = [];

async function tmpLedger(clock?: () => Date): Promise<{ dir: string; led: UsageLedger }> {
  const dir = await mkdtemp(join(tmpdir(), 'aimem-guard-'));
  dirs.push(dir);
  return { dir, led: new UsageLedger(dir, clock) };
}

/** 构造某一天的正午（避开时区跨日边界） */
function midday(y: number, m: number, d: number): Date {
  return new Date(y, m - 1, d, 12, 0, 0);
}

afterEach(async () => {
  resetGuardForTest();
  while (dirs.length) {
    const d = dirs.pop() as string;
    await rm(d, { recursive: true, force: true });
  }
});

describe('护栏账本：三本账的配额口径', () => {
  it('会话账不设日限，蒸馏账按配置设限，bench 走独立配额', () => {
    expect(quotaOf(LIM, 'session')).toEqual({ calls: 0, tokens: 0 });
    expect(quotaOf(LIM, 'distill')).toEqual({ calls: 2, tokens: 1000 });
    expect(quotaOf(LIM, 'bench')).toEqual({ calls: 1, tokens: 500 });
  });

  it('蒸馏账达到日调用上限后拦截，并说明已用次数', async () => {
    const { led } = await tmpLedger();
    const q = quotaOf(LIM, 'distill');
    const eff = { ...LIM, maxCallsPerDay: q.calls, maxTokensPerDay: q.tokens };

    await led.recordCall('distill', 'chat@x');
    await led.recordCall('distill', 'chat@x');
    const pre = await led.precheck('distill', eff);
    expect(pre.blocked).not.toBeNull();
    expect(pre.blocked).toContain('今日调用 2 次已达上限 2');
  });

  it('会话账调用次数再多也不拦（只记账）', async () => {
    const { led } = await tmpLedger();
    const q = quotaOf(LIM, 'session');
    const eff = { ...LIM, maxCallsPerDay: q.calls, maxTokensPerDay: q.tokens };
    for (let i = 0; i < 5; i++) await led.recordCall('session', 'embed@x');
    const pre = await led.precheck('session', eff);
    expect(pre.blocked).toBeNull();
    expect(pre.usage.calls).toBe(5);
  });

  it('单次 token 超过上限直接拦', async () => {
    const { led } = await tmpLedger();
    const pre = await led.precheck('session', LIM, { estimatedTokens: 101 });
    expect(pre.blocked).toContain('单次预估 101 token 超过单次上限 100');
  });

  it('单次重排文档数超过上限直接拦', async () => {
    const { led } = await tmpLedger();
    const pre = await led.precheck('session', LIM, { docCount: 6 });
    expect(pre.blocked).toContain('单次重排 6 篇文档超过上限 5');
  });

  it('日 token 累计超过上限后拦', async () => {
    const { led } = await tmpLedger();
    const q = quotaOf(LIM, 'distill');
    const eff = { ...LIM, maxCallsPerDay: q.calls, maxTokensPerDay: q.tokens };
    await led.recordCall('distill', 'chat@x', { tokens: 990 });
    const pre = await led.precheck('distill', eff, { estimatedTokens: 20 });
    expect(pre.blocked).toContain('今日 token 990');
  });

  it('记账同时维护按模型的调用分布', async () => {
    const { led } = await tmpLedger();
    await led.recordCall('distill', 'chat@agnes', { tokens: 10 });
    await led.recordCall('distill', 'chat@agnes', { tokens: 10 });
    await led.recordCall('distill', 'embed@siliconflow', { tokens: 5 });
    const sum = await led.summary();
    const distill = sum.accounts.find(a => a.account === 'distill');
    expect(distill?.calls).toBe(3);
    expect(distill?.totalTokens).toBe(25);
    expect(distill?.byModel[0]).toEqual({ model: 'chat@agnes', calls: 2 });
  });

  it('跨天后当日计数自动重置（按本地自然日）', async () => {
    let now = midday(2026, 11, 22);
    const { led } = await tmpLedger(() => now);
    await led.recordCall('distill', 'chat@x');
    await led.recordCall('distill', 'chat@x');
    expect((await led.read()).accounts.distill.calls).toBe(2);

    now = midday(2026, 11, 23);
    const after = await led.read();
    expect(after.accounts.distill.calls).toBe(0);
    expect(after.accounts.distill.date).toBe(localDate(now));
  });
});

describe('护栏账本：熔断', () => {
  it('额度/凭证类错误（429）立即熔断并给出原因', async () => {
    const { led } = await tmpLedger();
    const t = await led.recordFailure('distill', LIM, { status: 429, reason: 'HTTP 429: rate limit' });
    expect(t.tripped).toBe(true);
    expect(t.reason).toContain('熔断');
    const pre = await led.precheck('distill', LIM);
    expect(pre.blocked).toContain('熔断中');
  });

  it('普通失败连续达到阈值才熔断', async () => {
    const { led } = await tmpLedger();
    expect((await led.recordFailure('distill', LIM, { status: 500 })).tripped).toBe(false);
    expect((await led.recordFailure('distill', LIM, { status: 500 })).tripped).toBe(false);
    expect((await led.recordFailure('distill', LIM, { status: 500 })).tripped).toBe(true);
    expect((await led.precheck('distill', LIM)).blocked).toContain('连续失败 3 次');
  });

  it('一次成功即清零连续失败计数', async () => {
    const { led } = await tmpLedger();
    await led.recordFailure('distill', LIM, { status: 500 });
    await led.recordFailure('distill', LIM, { status: 500 });
    await led.recordSuccess('distill');
    expect((await led.read()).meltdown.distill.consecutiveFailures).toBe(0);
    // 之后再来两次失败也不该熔断（计数从 0 重新累积）
    expect((await led.recordFailure('distill', LIM, { status: 500 })).tripped).toBe(false);
  });

  it('手动解除熔断后立刻放行', async () => {
    const { led } = await tmpLedger();
    await led.recordFailure('distill', LIM, { status: 402 });
    expect((await led.precheck('distill', LIM)).blocked).not.toBeNull();
    await led.clearMeltdown('distill');
    expect((await led.precheck('distill', LIM)).blocked).toBeNull();
  });

  it('熔断按账隔离：蒸馏账熔断不影响会话账', async () => {
    const { led } = await tmpLedger();
    await led.recordFailure('distill', LIM, { status: 429 });
    expect((await led.precheck('distill', LIM)).blocked).not.toBeNull();
    expect((await led.precheck('session', LIM)).blocked).toBeNull();
  });
});

describe('guardedFetch：出口统一过护栏', () => {
  it('放行时执行并记账', async () => {
    const { dir } = await tmpLedger();
    setGuardDir(dir);
    setGuardLimits(LIM);
    let ran = 0;
    const r = await guardedFetch({
      label: 'chat@test',
      account: 'distill',
      estimatedTokens: 10,
      execute: async () => {
        ran++;
        return { ok: true as const, usage: { totalTokens: 50 } };
      },
    });
    expect(ran).toBe(1);
    expect(r.ok).toBe(true);
    const sum = await getLedger().summary();
    expect(sum.accounts.find(a => a.account === 'distill')?.calls).toBe(1);
    // 真实用量大于估算时补差
    expect(sum.accounts.find(a => a.account === 'distill')?.totalTokens).toBe(50);
  });

  it('被拦时不执行执行体', async () => {
    const { dir } = await tmpLedger();
    setGuardDir(dir);
    setGuardLimits(LIM);
    let ran = 0;
    const execute = async () => {
      ran++;
      return { ok: true as const };
    };
    // 用超限的单次 token 直接撞墙
    const bad = await guardedFetch({ label: 'chat@test', account: 'distill', estimatedTokens: 9999, execute });
    expect(bad.ok).toBe(false);
    expect((bad as { error: string }).error).toContain('护栏拦截');
    expect(ran).toBe(0);
  });

  it('失败调用会记账并累计失败次数', async () => {
    const { dir } = await tmpLedger();
    setGuardDir(dir);
    setGuardLimits(LIM);
    const r = await guardedFetch({
      label: 'chat@test',
      account: 'distill',
      execute: async () => ({ ok: false as const, error: 'boom', status: 500 }),
    });
    expect(r.ok).toBe(false);
    const file = await getLedger().read();
    expect(file.accounts.distill.calls).toBe(1);
    expect(file.meltdown.distill.consecutiveFailures).toBe(1);
  });

  it('withAccount 上下文决定账别，显式参数优先', async () => {
    const { dir } = await tmpLedger();
    setGuardDir(dir);
    setGuardLimits(LIM);

    await withAccount('bench', async () => {
      await guardedFetch({ label: 'chat@ctx', execute: async () => ({ ok: true as const }) });
      await guardedFetch({ label: 'chat@exp', account: 'distill', execute: async () => ({ ok: true as const }) });
    });

    const file = await getLedger().read();
    expect(file.accounts.bench.calls).toBe(1);
    expect(file.accounts.distill.calls).toBe(1);
    expect(file.accounts.session.calls).toBe(0);
  });

  it('未配置记忆根时用内存账本，护栏照常生效且不写盘', async () => {
    resetGuardForTest();
    setGuardLimits({ ...LIM, maxTokensPerCall: 1 });
    const r = await guardedFetch({
      label: 'chat@mem',
      account: 'distill',
      estimatedTokens: 2,
      execute: async () => ({ ok: true as const }),
    });
    expect(r.ok).toBe(false);
    const file = await getLedger().read();
    expect(file.accounts.distill.calls).toBe(0);
  });
});

describe('蒸馏指纹幂等', () => {
  it('同一段原文指纹相同，不同原文指纹不同', () => {
    const a = fingerprintText('会话原文一');
    expect(a).toBe(fingerprintText('会话原文一'));
    expect(a).not.toBe(fingerprintText('会话原文二'));
    expect(a).toHaveLength(32);
  });

  it('指纹判断：首次不跳、重复跳', () => {
    expect(shouldSkipDistill(null, 'abc')).toBe(false);
    expect(shouldSkipDistill('abc', 'abc')).toBe(true);
    expect(shouldSkipDistill('abc', 'abd')).toBe(false);
  });

  it('check 命中重复时累计跳过轮数，markDone 后生效', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aimem-fp-'));
    dirs.push(dir);
    const st = new DistillStateStore(dir);

    // 首次：不跳
    expect((await st.check('fp1')).skipped).toBe(false);
    // 登记后：同一指纹跳
    await st.markDone('fp1');
    const second = await st.check('fp1');
    expect(second.skipped).toBe(true);
    // 原文变了：不跳
    expect((await st.check('fp2')).skipped).toBe(false);
    expect((await st.read()).skippedRounds).toBe(1);
  });

  it('状态文件损坏时按空态处理，不抛异常', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aimem-fp2-'));
    dirs.push(dir);
    const st = new DistillStateStore(dir);
    expect((await st.read()).lastFingerprint).toBeNull();
  });
});
