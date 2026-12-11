import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DistillStateStore } from '../src/core/guard/fingerprint.js';

const dirs: string[] = [];
afterEach(async () => { while (dirs.length) await rm(dirs.pop() as string, { recursive: true, force: true }); });
async function root(): Promise<string> { const d = await mkdtemp(join(tmpdir(), 'aimem-throttle-')); dirs.push(d); return d; }

describe('蒸馏会话限流（同会话每小时最多一次）', () => {
  it('未发起过 → 不拦', async () => {
    const r = await root();
    const s = new DistillStateStore(r);
    expect((await s.checkInterval('sess-a', 60)).throttled).toBe(false);
  });
  it('发起后窗口内 → 拦；markAttempt 刷新窗口', async () => {
    const r = await root();
    const s = new DistillStateStore(r);
    await s.markAttempt('sess-a');
    const chk = await s.checkInterval('sess-a', 60);
    expect(chk.throttled).toBe(true);
    expect(chk.remainingMs).toBeGreaterThan(0);
  });
  it('不同会话互不影响', async () => {
    const r = await root();
    const s = new DistillStateStore(r);
    await s.markAttempt('sess-a');
    expect((await s.checkInterval('sess-b', 60)).throttled).toBe(false);
  });
  it('超过窗口 → 放行', async () => {
    const r = await root();
    // 注入时钟：首次 0 点，第二次 +61 分钟
    let now = 0;
    const s = new DistillStateStore(r, () => new Date(now));
    await s.markAttempt('sess-a');
    now = 61 * 60_000;
    expect((await s.checkInterval('sess-a', 60)).throttled).toBe(false);
  });
  it('minMinutes=0 → 不限流', async () => {
    const r = await root();
    const s = new DistillStateStore(r);
    await s.markAttempt('sess-a');
    expect((await s.checkInterval('sess-a', 0)).throttled).toBe(false);
  });
});
