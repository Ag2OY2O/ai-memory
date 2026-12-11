/**
 * Harness 互斥锁
 * 目的：数据目录迁移前，确保没有正在运行的 Harness/插件实例在读写数据。
 * 机制：锁文件 + 心跳。运行中的实例定期 heartbeat；迁移方检查心跳新鲜度。
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { hostname } from 'node:os';

export interface HarnessLockState {
  pid: number;
  host: string;
  startedAt: number;
  heartbeatAt: number;
}

export const DEFAULT_LOCK_TTL_MS = 90_000;

export function harnessLockPath(pluginDir: string): string {
  return join(pluginDir, '.harness.lock');
}

async function readLock(path: string): Promise<HarnessLockState | null> {
  try {
    const o = JSON.parse(await readFile(path, 'utf8')) as Partial<HarnessLockState>;
    if (typeof o.pid !== 'number' || typeof o.heartbeatAt !== 'number') return null;
    return {
      pid: o.pid,
      host: typeof o.host === 'string' ? o.host : 'unknown',
      startedAt: typeof o.startedAt === 'number' ? o.startedAt : o.heartbeatAt,
      heartbeatAt: o.heartbeatAt,
    };
  } catch {
    return null;
  }
}

/** 是否有活跃实例（锁存在且心跳新鲜） */
export async function isHarnessActive(
  lockFile: string,
  now = Date.now(),
  ttlMs = DEFAULT_LOCK_TTL_MS,
): Promise<boolean> {
  const st = await readLock(lockFile);
  if (!st) return false;
  return now - st.heartbeatAt < ttlMs;
}

/** 获取锁：已有活跃实例则失败（不抢） */
export async function acquireHarnessLock(
  lockFile: string,
  pid = process.pid,
  now = Date.now(),
  ttlMs = DEFAULT_LOCK_TTL_MS,
): Promise<boolean> {
  if (await isHarnessActive(lockFile, now, ttlMs)) return false;
  try {
    await mkdir(dirname(lockFile), { recursive: true });
    const st: HarnessLockState = { pid, host: hostname(), startedAt: now, heartbeatAt: now };
    await writeFile(lockFile, JSON.stringify(st, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** 心跳：只刷新自己的锁（pid 不符则不覆盖） */
export async function heartbeatHarnessLock(
  lockFile: string,
  pid = process.pid,
  now = Date.now(),
): Promise<boolean> {
  const st = await readLock(lockFile);
  if (st && st.pid !== pid) return false;
  try {
    const next: HarnessLockState = st
      ? { ...st, heartbeatAt: now }
      : { pid, host: hostname(), startedAt: now, heartbeatAt: now };
    await writeFile(lockFile, JSON.stringify(next, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

export async function releaseHarnessLock(lockFile: string, pid = process.pid): Promise<void> {
  const st = await readLock(lockFile);
  if (st && st.pid !== pid) return; // 只释放自己的锁
  try { await rm(lockFile, { force: true }); } catch { /* ignore */ }
}

/** 等 Harness 空闲：轮询到不活跃或超时 */
export async function waitForHarnessIdle(
  lockFile: string,
  opts: { timeoutMs?: number; pollMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<{ idle: boolean; waitedMs: number }> {
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const pollMs = opts.pollMs ?? 2_000;
  const now = opts.now ?? (() => Date.now());
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const start = now();
  for (;;) {
    if (!(await isHarnessActive(lockFile, now()))) {
      return { idle: true, waitedMs: now() - start };
    }
    const elapsed = now() - start;
    if (elapsed >= timeoutMs) return { idle: false, waitedMs: elapsed };
    await sleep(Math.min(pollMs, timeoutMs - elapsed));
  }
}
