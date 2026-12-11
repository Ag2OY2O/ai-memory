/**
 * 维护模式——「锁死 Harness」的真实语义
 * 设计澄清：锁死 = 迁移期间临时禁用插件的所有工具（调用即返回 error），
 * 并让 Harness 注入暂停、把期间输入先暂存起来；迁移结束（成功或失败）立即解锁。
 */
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export interface MaintenanceState {
  active: boolean;
  reason: string;
  startedAt: number;
  pid: number;
}

export const DEFAULT_STALE_MS = 10 * 60_000;

export function maintenancePath(pluginDir: string): string {
  return join(pluginDir, '.maintenance.json');
}

export function bufferPath(pluginDir: string): string {
  return join(pluginDir, '.maintenance-buffer.jsonl');
}

// ── 进程内标志（工具热路径同步读） ──
let memoryActive = false;

export function setMaintenanceMemory(active: boolean): void {
  memoryActive = active;
}

export function isMaintenanceMemory(): boolean {
  return memoryActive;
}

/** 写维护文件并置内存标志 */
export async function beginMaintenance(
  pluginDir: string,
  reason: string,
  pid = process.pid,
  now = Date.now(),
): Promise<MaintenanceState> {
  const st: MaintenanceState = { active: true, reason, startedAt: now, pid };
  try {
    await mkdir(dirname(maintenancePath(pluginDir)), { recursive: true });
    await writeFile(maintenancePath(pluginDir), JSON.stringify(st, null, 2), 'utf8');
  } catch { /* 文件写失败不影响内存熔断 */ }
  memoryActive = true;
  return st;
}

/** 删维护文件并清内存标志——迁移成功/失败都必须调用（finally） */
export async function endMaintenance(pluginDir: string): Promise<void> {
  memoryActive = false;
  try { await rm(maintenancePath(pluginDir), { force: true }); } catch { /* ignore */ }
}

/** 读取维护文件；过期（崩溃残留）视为不活跃 */
export async function readMaintenance(
  pluginDir: string,
  now = Date.now(),
  staleMs = DEFAULT_STALE_MS,
): Promise<MaintenanceState | null> {
  try {
    const o = JSON.parse(await readFile(maintenancePath(pluginDir), 'utf8')) as Partial<MaintenanceState>;
    if (!o.active) return null;
    const startedAt = typeof o.startedAt === 'number' ? o.startedAt : 0;
    if (startedAt && now - startedAt > staleMs) return null;
    return {
      active: true,
      reason: typeof o.reason === 'string' ? o.reason : '维护中',
      startedAt,
      pid: typeof o.pid === 'number' ? o.pid : 0,
    };
  } catch {
    return null;
  }
}

/** 异步判断（宿主 pre-step 用）；同时刷新内存标志 */
export async function syncMaintenance(pluginDir: string, now = Date.now()): Promise<boolean> {
  const st = await readMaintenance(pluginDir, now);
  memoryActive = st !== null;
  return memoryActive;
}

/**
 * 维护期间暂存输入（追加 JSONL）。
 * 返回是否真正写成功——调用方据此判断「已保留」是否属实，不能吞错。
 */
export async function bufferInput(
  pluginDir: string,
  payload: { sessionId?: string; index?: number; kind: string; text: string },
  now = Date.now(),
): Promise<boolean> {
  try {
    await mkdir(pluginDir, { recursive: true });
    const rec = JSON.stringify({ at: now, ...payload }) + '\n';
    const { appendFile } = await import('node:fs/promises');
    await appendFile(bufferPath(pluginDir), rec, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** 缓冲区条目数（只读，不清空） */
export async function peekBufferedCount(pluginDir: string): Promise<number> {
  try {
    const file = bufferPath(pluginDir);
    if (!(await stat(file)).size) return 0; // 热路径先看大小，避免每步全量读
    const raw = await readFile(file, 'utf8');
    return raw.split(/\r?\n/).filter(l => l.trim()).length;
  } catch {
    return 0;
  }
}

/** 缓冲区最后一条（只读；进程重启后种子去重用） */
export async function peekLastBuffered(
  pluginDir: string,
): Promise<{ sessionId?: string; index?: number; text: string } | null> {
  try {
    const raw = await readFile(bufferPath(pluginDir), 'utf8');
    const lines = raw.split(/\r?\n/).filter(l => l.trim());
    if (!lines.length) return null;
    const o = JSON.parse(lines[lines.length - 1]) as { sessionId?: string; index?: number; text?: string };
    if (typeof o.text !== 'string') return null;
    return {
      ...(typeof o.sessionId === 'string' ? { sessionId: o.sessionId } : {}),
      ...(typeof o.index === 'number' ? { index: o.index } : {}),
      text: o.text,
    };
  } catch {
    return null;
  }
}

/** 取走暂存输入（读取后清空，返回条目） */
export async function takeBufferedInput(pluginDir: string): Promise<Array<{ at: number; sessionId?: string; index?: number; kind: string; text: string }>> {
  try {
    const raw = await readFile(bufferPath(pluginDir), 'utf8');
    await rm(bufferPath(pluginDir), { force: true });
    const out: Array<{ at: number; sessionId?: string; index?: number; kind: string; text: string }> = [];
    for (const line of raw.split(/\r?\n/)) {
      const s = line.trim();
      if (!s) continue;
      try {
        const o = JSON.parse(s) as { at?: number; sessionId?: string; index?: number; kind?: string; text?: string };
        if (typeof o.text !== 'string') continue;
        out.push({ at: typeof o.at === 'number' ? o.at : 0, kind: typeof o.kind === 'string' ? o.kind : 'unknown', text: o.text, ...(typeof o.sessionId === 'string' ? { sessionId: o.sessionId } : {}), ...(typeof o.index === 'number' ? { index: o.index } : {}) });
      } catch { /* skip bad line */ }
    }
    return out;
  } catch {
    return [];
  }
}
