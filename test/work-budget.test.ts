import { describe, it, expect, afterEach } from 'vitest';
import {
  withWorkBudget,
  precheckWork,
  countWorkRequest,
  markWorkExhausted,
  workUsage,
  classifyError,
  backoffMs,
  DEFAULT_WORK_BUDGET,
} from '../src/core/guard/work-budget.js';
import { guardedFetch, resetGuardForTest, setGuardLimits } from '../src/core/guard/index.js';

afterEach(() => resetGuardForTest());

describe('单轮预算（ 工作单元维度）', () => {
  it('默认上限：requests 168 / tokens 168万 / attempts 3', () => {
    expect(DEFAULT_WORK_BUDGET.maxRequests).toBe(168);
    expect(DEFAULT_WORK_BUDGET.maxTokens).toBe(1_680_000);
    expect(DEFAULT_WORK_BUDGET.maxAttempts).toBe(3);
  });

  it('未开作用域时预检放行，用量为零', () => {
    const r = precheckWork(1000);
    expect(r.blocked).toBeNull();
    expect(r.usage).toEqual({ requests: 0, tokens: 0 });
  });

  it('请求数达上限后拦截', async () => {
    await withWorkBudget({ maxRequests: 2, maxTokens: 0 }, async () => {
      countWorkRequest(0);
      countWorkRequest(0);
      const r = precheckWork(0);
      expect(r.blocked).toContain('本轮请求数 2 已达上限 2');
    });
  });

  it('token 累计超上限后拦截（含本次预估）', async () => {
    await withWorkBudget({ maxRequests: 0, maxTokens: 100 }, async () => {
      countWorkRequest(90);
      const r = precheckWork(20);
      expect(r.blocked).toContain('超过上限 100');
    });
  });

  it('标记耗尽后一律拦截（超预算带已完成部分收尾）', async () => {
    await withWorkBudget({}, async () => {
      markWorkExhausted('手动标记');
      const r = precheckWork(0);
      expect(r.blocked).toContain('本轮预算已耗尽');
    });
  });

  it('作用域内用量正确累加，作用域外不受影响', async () => {
    await withWorkBudget({}, async () => {
      countWorkRequest(100);
      countWorkRequest(50);
      expect(workUsage()).toEqual({ requests: 2, tokens: 150 });
    });
    // 作用域外计数不串味
    countWorkRequest(999);
    expect(workUsage()).toEqual({ requests: 0, tokens: 0 });
  });

  it('嵌套作用域独立计数，内层结束不影响外层', async () => {
    await withWorkBudget({ maxRequests: 10 }, async () => {
      countWorkRequest(10);
      await withWorkBudget({ maxRequests: 10 }, async () => {
        countWorkRequest(10);
        expect(workUsage().requests).toBe(1);
      });
      expect(workUsage().requests).toBe(1);
    });
  });
});

describe('错误分类（ 可恢复 vs 终态）', () => {
  it('401/402/403/400 是终态', () => {
    expect(classifyError(401)).toBe('terminal');
    expect(classifyError(402)).toBe('terminal');
    expect(classifyError(403)).toBe('terminal');
    expect(classifyError(400)).toBe('terminal');
  });

  it('429 是可恢复限流', () => {
    expect(classifyError(429)).toBe('throttled');
  });

  it('5xx 是可恢复瞬时', () => {
    expect(classifyError(500)).toBe('transient');
    expect(classifyError(503)).toBe('transient');
  });

  it('无状态码时按错误文本识别', () => {
    expect(classifyError(undefined, 'HTTP 429: rate limit')).toBe('throttled');
    expect(classifyError(undefined, 'invalid api key')).toBe('terminal');
    expect(classifyError(undefined, 'socket hang up')).toBe('transient');
  });

  it('退避时间递增且有上限', () => {
    expect(backoffMs(1)).toBe(1000);
    expect(backoffMs(2)).toBe(2000);
    expect(backoffMs(10)).toBe(60_000);
  });
});

describe('guardedFetch 与单轮预算双检', () => {
  it('单轮预算耗尽时拒绝调用', async () => {
    setGuardLimits({ maxTokensPerCall: 0 });
    await withWorkBudget({ maxRequests: 0, maxTokens: 1 }, async () => {
      countWorkRequest(10);
      let ran = 0;
      const r = await guardedFetch({
        label: 'chat@test',
        account: 'distill',
        estimatedTokens: 1,
        execute: async () => { ran++; return { ok: true as const }; },
      });
      expect(r.ok).toBe(false);
      expect((r as { error: string }).error).toContain('护栏拦截');
      expect(ran).toBe(0);
    });
  });

  it('预算内正常放行并计入单轮用量', async () => {
    setGuardLimits({ maxTokensPerCall: 0 });
    await withWorkBudget({ maxRequests: 10, maxTokens: 1000 }, async () => {
      const r = await guardedFetch({
        label: 'chat@test',
        account: 'distill',
        estimatedTokens: 50,
        execute: async () => ({ ok: true as const }),
      });
      expect(r.ok).toBe(true);
      expect(workUsage().requests).toBe(1);
      expect(workUsage().tokens).toBe(50);
    });
  });

  it('终态错误立即熔断，可恢复错误不立刻熔断', async () => {
    setGuardLimits({ maxTokensPerCall: 0, meltdownFailures: 2, meltdownMinutes: 60 });
    // 可恢复：连续 2 次 429 不应立刻熔断
    await withWorkBudget({}, async () => {
      for (let i = 0; i < 2; i++) {
        await guardedFetch({
          label: 'chat@test', account: 'distill',
          execute: async () => ({ ok: false as const, error: 'HTTP 429', status: 429 }),
        });
      }
    });
    // 终态：一次 402 立即熔断
    await withWorkBudget({}, async () => {
      await guardedFetch({
        label: 'chat@test', account: 'distill',
        execute: async () => ({ ok: false as const, error: 'HTTP 402', status: 402 }),
      });
      const r = await guardedFetch({
        label: 'chat@test', account: 'distill',
        execute: async () => ({ ok: true as const }),
      });
      expect(r.ok).toBe(false);
      expect((r as { error: string }).error).toContain('熔断');
    });
  });
});
