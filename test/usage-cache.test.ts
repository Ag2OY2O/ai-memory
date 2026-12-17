import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUsage } from '../src/core/llm/client.js';
import { UsageLedger, localDate, type GuardLimits } from '../src/core/guard/usage.js';
import { guardedFetch, setGuardDir, setGuardLimits, resetGuardForTest, getLedger } from '../src/core/guard/index.js';
import { buildStatusBar, statusBarText } from '../src/panel/data.js';

const LIM: GuardLimits = {
  maxCallsPerDay: 100,
  maxTokensPerDay: 100000,
  maxTokensPerCall: 10000,
  meltdownMinutes: 60,
  meltdownFailures: 3,
  maxRerankDocs: 5,
  benchMaxCallsPerDay: 10,
  benchMaxTokensPerDay: 5000,
  confirmModelSwitch: true,
};

const dirs: string[] = [];
async function tmpLedger(): Promise<{ dir: string; led: UsageLedger }> {
  const dir = await mkdtemp(join(tmpdir(), 'aimem-usage-'));
  dirs.push(dir);
  return { dir, led: new UsageLedger(dir) };
}

afterEach(async () => {
  resetGuardForTest();
  while (dirs.length) await rm(dirs.pop() as string, { recursive: true, force: true });
});

describe('parseUsage：三种 provider 方言同一个解析器', () => {
  it('OpenAI 标准：prompt/completion/total + prompt_tokens_details.cached_tokens', () => {
    const u = parseUsage({
      prompt_tokens: 1000,
      completion_tokens: 200,
      total_tokens: 1200,
      prompt_tokens_details: { cached_tokens: 800 },
    });
    expect(u).toEqual({ promptTokens: 1000, completionTokens: 200, totalTokens: 1200, cachedTokens: 800 });
  });

  it('DeepSeek：prompt_cache_hit_tokens 命中数', () => {
    const u = parseUsage({ prompt_tokens: 500, completion_tokens: 50, total_tokens: 550, prompt_cache_hit_tokens: 400 });
    expect(u?.cachedTokens).toBe(400);
  });

  it('Anthropic：input_tokens 不含缓存，缓存读写要并进输入总量', () => {
    // Anthropic 的 input_tokens(300) 之外还有 cache_read(250) 与 cache_creation(100)：
    // 总输入 = 300 + 250 + 100 = 650，总用量 = 650 + 30 = 680
    const u = parseUsage({
      input_tokens: 300,
      output_tokens: 30,
      cache_read_input_tokens: 250,
      cache_creation_input_tokens: 100,
    });
    expect(u?.promptTokens).toBe(650);
    expect(u?.completionTokens).toBe(30);
    expect(u?.totalTokens).toBe(680);
    expect(u?.cachedTokens).toBe(250); // 只有「读取命中」算命中，写入缓存不算
  });

  it('完全没报 usage → undefined（不是 0）', () => {
    expect(parseUsage({})).toBeUndefined();
    expect(parseUsage(null)).toBeUndefined();
    expect(parseUsage('nope')).toBeUndefined();
  });

  it('报了 0 命中与没报缓存是两件事', () => {
    const reported = parseUsage({ prompt_tokens: 10, completion_tokens: 1, total_tokens: 11, prompt_tokens_details: { cached_tokens: 0 } });
    expect(reported?.cachedTokens).toBe(0);
    const silent = parseUsage({ prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 });
    expect(silent?.cachedTokens).toBeUndefined();
  });

  it('方言倒挂时命中量夹到总量，不产生负未命中', () => {
    const u = parseUsage({ prompt_tokens: 10, completion_tokens: 1, total_tokens: 11, prompt_cache_hit_tokens: 999 });
    expect(u?.cachedTokens).toBe(11);
  });
});

describe('账本：cachedTokens 累计与不变量', () => {
  it('addTokens 同时推进总量与命中量', async () => {
    const { led } = await tmpLedger();
    await led.recordCall('distill', 'chat@x', { tokens: 100 });
    await led.addTokens('distill', 1100, { cachedTokens: 800 });
    const a = (await led.read()).accounts.distill;
    expect(a.totalTokens).toBe(1200);
    expect(a.cachedTokens).toBe(800);
  });

  it('命中量超过估算总量时总量顶到命中量，不削掉实测命中', async () => {
    const { led } = await tmpLedger();
    await led.recordCall('distill', 'chat@x', { tokens: 100 });
    await led.addTokens('distill', 0, { cachedTokens: 5000 });
    const a = (await led.read()).accounts.distill;
    expect(a.cachedTokens).toBe(5000);
    expect(a.totalTokens).toBe(5000); // 实测命中量比估算总量可信，总量顶上去
    expect(a.cachedTokens).toBeLessThanOrEqual(a.totalTokens);
  });

  it('只报缓存量、总量没超估算时也要记下来', async () => {
    const { led } = await tmpLedger();
    await led.recordCall('distill', 'chat@x', { tokens: 1000 });
    await led.addTokens('distill', 0, { cachedTokens: 700 });
    const a = (await led.read()).accounts.distill;
    expect(a.totalTokens).toBe(1000);
    expect(a.cachedTokens).toBe(700);
  });

  it('旧账本没有 cachedTokens 字段，读出来补 0 不崩', async () => {
    const { dir, led } = await tmpLedger();
    // 用当天日期：写死日期会在跨天后被 read() 的跨天重置清成 0，测试隔天就假失败
    const today = localDate();
    await writeFile(join(dir, '.usage.json'), JSON.stringify({
      version: 1,
      accounts: {
        session: { date: today, calls: 1, totalTokens: 50, byModel: {} },
        distill: { date: today, calls: 2, totalTokens: 80, byModel: {} },
        bench: { date: today, calls: 0, totalTokens: 0, byModel: {} },
      },
      meltdown: {},
    }), 'utf8');
    const a = (await led.read()).accounts.distill;
    expect(a.cachedTokens).toBe(0);
    expect(a.totalTokens).toBe(80);
  });

  it('summary 给出 cached/uncached/命中率', async () => {
    const { led } = await tmpLedger();
    await led.recordCall('distill', 'chat@x', { tokens: 100 });
    await led.addTokens('distill', 900, { cachedTokens: 750 });
    const sum = await led.summary();
    const d = sum.accounts.find(a => a.account === 'distill');
    expect(d?.totalTokens).toBe(1000);
    expect(d?.cachedTokens).toBe(750);
    expect(d?.uncachedTokens).toBe(250);
    expect(d?.cacheHitRate).toBeCloseTo(0.75, 6);
  });

  it('零用量时命中率为 0 而不是 NaN', async () => {
    const { led } = await tmpLedger();
    const d = (await led.summary()).accounts.find(a => a.account === 'session');
    expect(d?.cacheHitRate).toBe(0);
  });
});

describe('护栏端到端：真实 usage 进得了账', () => {
  it('执行体返回的 usage 会被记账（含 cachedTokens）', async () => {
    const { dir } = await tmpLedger();
    setGuardDir(dir);
    setGuardLimits(LIM);
    await guardedFetch({
      label: 'chat@test',
      account: 'distill',
      estimatedTokens: 100,
      execute: async () => ({ ok: true as const, usage: { totalTokens: 1200, cachedTokens: 900 } }),
    });
    const a = (await getLedger().read()).accounts.distill;
    expect(a.totalTokens).toBe(1200);
    expect(a.cachedTokens).toBe(900);
  });

  it('没报缓存时账本命中量保持 0，不硬造', async () => {
    const { dir } = await tmpLedger();
    setGuardDir(dir);
    setGuardLimits(LIM);
    await guardedFetch({
      label: 'chat@test',
      account: 'distill',
      estimatedTokens: 100,
      execute: async () => ({ ok: true as const, usage: { totalTokens: 300 } }),
    });
    const a = (await getLedger().read()).accounts.distill;
    expect(a.cachedTokens).toBe(0);
  });
});

describe('状态条：命中率展示', () => {
  const entries: never[] = [];

  it('有命中数据时显示百分比', () => {
    const d = buildStatusBar(entries, {
      date: '2026-12-16',
      accounts: [{ account: 'distill', calls: 2, totalTokens: 1000, cachedTokens: 750 }],
      meltdown: null,
    });
    expect(d.cacheHitRate).toBeCloseTo(0.75, 6);
    expect(statusBarText(d)).toContain('缓存命中 75%');
  });

  it('没有命中数据时整段省略，不写 0%', () => {
    const d = buildStatusBar(entries, {
      date: '2026-12-16',
      accounts: [{ account: 'distill', calls: 2, totalTokens: 1000 }],
      meltdown: null,
    });
    expect(d.todayCachedTokens).toBe(0);
    expect(statusBarText(d)).not.toContain('缓存命中');
  });

  it('无 usage 快照时不崩', () => {
    const d = buildStatusBar(entries, null);
    expect(d.cacheHitRate).toBe(0);
    expect(d.todayCachedTokens).toBe(0);
  });
});
