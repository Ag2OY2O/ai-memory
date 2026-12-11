/**
 * 数据目录一键迁移
 * 流程（全部步骤留重要日志）：
 * 1. 扫描 Harness 进程 + 设维护模式（禁用工具 / 拦截注入 / 输入暂存）
 */
import { execFile } from 'node:child_process';
import { cp, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { appendJournal, type JournalEntry, readJournal } from '../guard/important-log.js';
import { LocationStore } from './portable.js';
import { beginMaintenance, endMaintenance } from './maintenance.js';
import { acquireHarnessLock, harnessLockPath, releaseHarnessLock, waitForHarnessIdle, DEFAULT_LOCK_TTL_MS } from './harness-lock.js';

export interface MigrateOptions {
  from: string;
  to: string;
  /** 插件根（维护文件与锁放这里，不随数据移动） */
  pluginDir: string;
  /** 等待 Harness 空闲的上限（默认 10s：维护信号发出后宿主应尽快停心跳） */
  waitTimeoutMs?: number;
  pollMs?: number;
  now?: number;
  lockTtlMs?: number;
}

export interface MigrateResult {
  ok: boolean;
  moved: boolean;
  reason?: string;
  entries: JournalEntry[];
}

/** 尽力扫描 Harness 进程（仅作日志参考；权威判据是心跳锁） */
export async function scanHarnessProcesses(): Promise<string[]> {
  return new Promise(resolve => {
    const isWin = process.platform === 'win32';
    const cmd = isWin ? 'tasklist' : 'ps';
    const args = isWin ? ['/FO', 'CSV', '/NH'] : ['-Ao', 'comm='];
    execFile(cmd, args, { timeout: 8000, windowsHide: true }, (err, stdout) => {
      if (err || !stdout) return resolve([]);
      const hits = stdout
        .split(/\r?\n/)
        .map(l => l.trim())
        .filter(l => /dsh|deepseek|harness/i.test(l))
        .slice(0, 20);
      resolve(hits);
    });
  });
}

async function exists(path: string): Promise<boolean> {
  try { await stat(path); return true; } catch { return false; }
}

async function isEmptyDir(path: string): Promise<boolean> {
  try { return (await readdir(path)).length === 0; } catch { return true; }
}

async function treeStats(dir: string): Promise<{ files: number; bytes: number }> {
  let files = 0, bytes = 0;
  const walk = async (d: string): Promise<void> => {
    for (const name of await readdir(d)) {
      const full = join(d, name);
      const s = await stat(full);
      if (s.isDirectory()) await walk(full);
      else { files++; bytes += s.size; }
    }
  };
  await walk(dir);
  return { files, bytes };
}

/** 同盘 rename；跨盘（EXDEV）复制→校验→删源。校验失败抛错，源保留。 */
async function moveTree(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
    return;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'EXDEV') throw e;
  }
  await cp(from, to, { recursive: true, force: false, errorOnExist: true });
  const a = await treeStats(from);
  const b = await treeStats(to);
  if (a.files !== b.files || a.bytes !== b.bytes) {
    throw new Error('跨盘复制校验不一致：源 ' + a.files + ' 文件/' + a.bytes + ' 字节，目标 ' + b.files + ' 文件/' + b.bytes + ' 字节');
  }
  await rm(from, { recursive: true, force: true });
}

/** 执行迁移；返回结果，日志落旧根（失败）或新根（成功） */
export async function migrateDataRoot(opts: MigrateOptions): Promise<MigrateResult> {
  const { from, to, pluginDir } = opts;
  const now = opts.now ?? Date.now();
  const entries: JournalEntry[] = [];
  const log = async (root: string, level: 'info' | 'warn' | 'error', event: string, detail?: string) => {
    await appendJournal(root, level, event, detail, new Date(now));
  };

  // 0) 参数校验（不进入维护模式）
  if (!from || !to || from === to) {
    await log(from || pluginDir, 'error', '迁移未开始', '源与目标相同或为空');
    return { ok: false, moved: false, reason: '源与目标相同或为空', entries: await readJournal(from || pluginDir, 20) };
  }
  if (!(await exists(from))) {
    await log(to, 'error', '迁移未开始', '源目录不存在：' + from);
    return { ok: false, moved: false, reason: '源目录不存在', entries: await readJournal(to, 20) };
  }
  if ((await exists(to)) && !(await isEmptyDir(to))) {
    await log(from, 'error', '迁移未开始', '目标已存在且非空：' + to);
    return { ok: false, moved: false, reason: '目标已存在且非空', entries: await readJournal(from, 20) };
  }

  const lockFile = harnessLockPath(pluginDir);
  let locked = false;
  let maintenanceOn = false;
  try {
    // 1) 扫描 + 维护模式
    const procs = await scanHarnessProcesses();
    await log(from, 'info', '迁移开始', '源：' + from + ' → 目标：' + to + (procs.length ? '；检测到 ' + procs.length + ' 个疑似 Harness 进程' : '；未检测到 Harness 进程'));
    await beginMaintenance(pluginDir, '数据迁移：' + from + ' → ' + to);
    maintenanceOn = true;

    // 2) 等 Harness 停心跳 + 拿锁
    const idle = await waitForHarnessIdle(lockFile, {
      timeoutMs: opts.waitTimeoutMs ?? 10_000,
      pollMs: opts.pollMs ?? 500,
      now: () => opts.now ?? Date.now(),
    });
    if (!idle.idle) {
      await log(from, 'error', '迁移失败：Harness 未进入空闲', '等待 ' + idle.waitedMs + 'ms 后仍有活跃心跳');
      return { ok: false, moved: false, reason: 'Harness 未空闲', entries: await readJournal(from, 30) };
    }
    locked = await acquireHarnessLock(lockFile, process.pid, now, opts.lockTtlMs ?? DEFAULT_LOCK_TTL_MS);
    if (!locked) {
      await log(from, 'error', '迁移失败：拿不到迁移锁', '锁文件：' + lockFile);
      return { ok: false, moved: false, reason: '拿锁失败', entries: await readJournal(from, 30) };
    }

    // 3) 计时：先关闭旧位置停留
    const loc = new LocationStore(pluginDir);
    await loc.record(from);

    // 4) 迁移（rename 要求目标不存在；只建父目录，空目标目录先删掉）
    await mkdir(dirname(to), { recursive: true });
    if (await exists(to)) {
      if (!(await isEmptyDir(to))) throw new Error('目标已存在且非空：' + to);
      await rm(to, { recursive: true, force: true });
    }
    await moveTree(from, to);

    // 5) 计时：登记新位置，installRoot 跟随
    const st = await loc.record(to, { replaceInstallRootFrom: from });
    await log(to, 'warn', '数据迁移完成', '默认位置已更新为：' + (st.installRoot ?? to) + '；当前：' + to);
    return { ok: true, moved: true, entries: await readJournal(to, 30) };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await log(from, 'error', '迁移失败，已停手（旧数据保留）', msg);
    return { ok: false, moved: false, reason: msg, entries: await readJournal(from, 30) };
  } finally {
    // 无论成败立即解锁：先释放锁，再退出维护模式
    if (locked) await releaseHarnessLock(lockFile, process.pid);
    if (maintenanceOn) await endMaintenance(pluginDir);
  }
}
