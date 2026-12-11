/**
 * 写入锁 —— 防止两个进程同时改同一批记忆文件
 * 本机同时跑多个 Agent（DSH / 其他 Agent），每个还可能有多会话。
 */
import { open, readFile, writeFile, unlink, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { hostname } from 'node:os';
import { recordFallback } from '../log.js';

export interface LockInfo {
  /** 设计进程 id */
  pid: number;
  /** 主机名（跨机器共写时区分） */
  host: string;
  /** 哪个组件持锁（distill / organize / index / cli） */
  owner: string;
  /** 取锁时间（毫秒） */
  acquiredAt: number;
  /** 心跳时间（毫秒），用于判断是否卡死 */
  heartbeatAt: number;
}

export interface LockOptions {
  /** 锁文件路径（默认 <root>/.ai-memory.lock） */
  lockPath?: string;
  /** 等待锁的最长时间（毫秒），0 = 不等待 */
  waitMs?: number;
  /** 心跳超时（毫秒），超过认为持锁者已死 */
  staleMs?: number;
  /** 重试间隔（毫秒） */
  retryMs?: number;
}

const DEFAULTS: Required<Omit<LockOptions, 'lockPath'>> = {
  waitMs: 10000,
  staleMs: 60000,     // 1 分钟没心跳认为卡死
  retryMs: 200,
};

/** 默认锁文件位置 */
export function defaultLockPath(memoryRoot: string): string {
  return join(memoryRoot, '.ai-memory.lock');
}

/** 判断现有锁是否已失效（进程死了或心跳超时） */
export function isStale(info: LockInfo, staleMs: number): boolean {
  const now = Date.now();
  // 心跳超时 → 卡死
  if (now - info.heartbeatAt > staleMs) return true;
  // 同主机且进程不存在 → 死了
  if (info.host === hostname()) {
    try {
      process.kill(info.pid, 0);   // 信号 0 = 只检查存在性
    } catch {
      return true;                 // 进程不存在
    }
  }
  return false;
}

/** 读当前锁信息（没有则 null） */
export async function readLock(lockPath: string): Promise<LockInfo | null> {
  try {
    const raw = await readFile(lockPath, 'utf8');
    return JSON.parse(raw) as LockInfo;
  } catch {
    return null;
  }
}

/**
 * 取锁（异步等待）。
 * 成功返回 { ok: true, release }
 * 失败返回 { ok: false, reason }
 */
export async function acquireLock(
  memoryRoot: string,
  owner: string,
  opts: LockOptions = {},
): Promise<{ ok: boolean; release?: () => Promise<void>; reason?: string; info?: LockInfo }> {
  const lockPath = opts.lockPath ?? defaultLockPath(memoryRoot);
  const waitMs = opts.waitMs ?? DEFAULTS.waitMs;
  const staleMs = opts.staleMs ?? DEFAULTS.staleMs;
  const retryMs = opts.retryMs ?? DEFAULTS.retryMs;
  const deadline = Date.now() + waitMs;

  for (;;) {
    const existing = await readLock(lockPath);

    if (existing) {
      if (isStale(existing, staleMs)) {
        // 清理失效锁
        recordFallback('store', '写入锁', '清理失效锁', `原进程 pid=${existing.pid} owner=${existing.owner}`, false);
        try { await unlink(lockPath); } catch { /* 别人抢先删了也行 */ }
      } else if (Date.now() >= deadline) {
        return {
          ok: false,
          reason: `锁被 ${existing.owner}（pid ${existing.pid}）持有，等待 ${waitMs}ms 超时`,
          info: existing,
        };
      } else {
        await sleep(retryMs);
        continue;
      }
    }

    // 尝试创建锁文件（wx = 排他创建，已存在则失败）
    const info: LockInfo = {
      pid: process.pid,
      host: hostname(),
      owner,
      acquiredAt: Date.now(),
      heartbeatAt: Date.now(),
    };
    try {
      const fh = await open(lockPath, 'wx');
      await fh.writeFile(JSON.stringify(info, null, 2), 'utf8');
      await fh.close();

      // 心跳定时器（每 staleMs/3 更新一次）
      const timer = setInterval(async () => {
        try {
          const cur = await readLock(lockPath);
          if (cur && cur.pid === process.pid) {
            cur.heartbeatAt = Date.now();
            await writeFile(lockPath, JSON.stringify(cur, null, 2), 'utf8');
          }
        } catch { /* 心跳失败不致命 */ }
      }, Math.max(1000, Math.floor(staleMs / 3)));
      timer.unref?.();   // 不阻止进程退出

      const release = async (): Promise<void> => {
        clearInterval(timer);
        try {
          const cur = await readLock(lockPath);
          // 只删自己持有的锁
          if (cur && cur.pid === process.pid && cur.host === info.host) {
            await unlink(lockPath);
          }
        } catch { /* 已没了也算释放 */ }
      };

      return { ok: true, release, info };
    } catch (e) {
      // 创建失败（多半是并发抢先），重试
      if (Date.now() >= deadline) {
        return { ok: false, reason: `无法创建锁文件：${String(e).slice(0, 100)}` };
      }
      await sleep(retryMs);
    }
  }
}

/**
 * 用锁执行一段操作（自动释放）。
 * 用法：
 * await withLock(root, 'distill', async => { ...写记忆... });
 */
export async function withLock<T>(
  memoryRoot: string,
  owner: string,
  fn: () => Promise<T>,
  opts: LockOptions = {},
): Promise<{ ok: boolean; result?: T; reason?: string }> {
  const l = await acquireLock(memoryRoot, owner, opts);
  if (!l.ok || !l.release) return { ok: false, reason: l.reason };
  try {
    const result = await fn();
    return { ok: true, result };
  } finally {
    await l.release();
  }
}

/** 只读操作：不取锁，但要检查是否有别人正在写（可选提示） */
export async function isWriteInProgress(memoryRoot: string, staleMs = DEFAULTS.staleMs): Promise<boolean> {
  const info = await readLock(defaultLockPath(memoryRoot));
  if (!info) return false;
  return !isStale(info, staleMs);
}

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}
