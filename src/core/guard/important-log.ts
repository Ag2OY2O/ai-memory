/**
 * 重要日志
 * 与 log.ts 的降级日志不同：这里是「用户需要知道的重要事件」——
 * 数据迁移、锁等待/超时、迁移失败等，落盘持久化，供设置面板「重要日志」栏展示。
 * 落点：<记忆根>/.important-log.jsonl（与 .usage.json 同级；迁移时随数据一起走）。
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export type JournalLevel = 'info' | 'warn' | 'error';

export interface JournalEntry {
  at: string;
  level: JournalLevel;
  event: string;
  detail?: string;
}

const MAX_READ = 300;

/** 日志颜色（面板渲染用）：error 红、warn 黄、info 默认 */
export type JournalColor = 'red' | 'yellow' | 'default';

export function journalColor(level: JournalLevel): JournalColor {
  if (level === 'error') return 'red';
  if (level === 'warn') return 'yellow';
  return 'default';
}

export function journalPath(memoryRoot: string): string {
  return join(memoryRoot, '.important-log.jsonl');
}

/** 追加一条重要日志；日志自身失败绝不抛错 */
export async function appendJournal(
  memoryRoot: string,
  level: JournalLevel,
  event: string,
  detail?: string,
  now: Date = new Date(),
): Promise<void> {
  try {
    await mkdir(memoryRoot, { recursive: true });
    const e: JournalEntry = { at: now.toISOString(), level, event, ...(detail ? { detail } : {}) };
    await appendFile(journalPath(memoryRoot), JSON.stringify(e) + '\n', 'utf8');
  } catch { /* 日志失败不致命 */ }
}

/** 读取最近 limit 条（时间正序）；文件不存在返回空数组 */
export async function readJournal(memoryRoot: string, limit = 100): Promise<JournalEntry[]> {
  try {
    const raw = await readFile(journalPath(memoryRoot), 'utf8');
    const out: JournalEntry[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const s = line.trim();
      if (!s) continue;
      try {
        const o = JSON.parse(s) as Partial<JournalEntry>;
        if (typeof o.at !== 'string' || typeof o.event !== 'string') continue;
        out.push({
          at: o.at,
          level: o.level === 'warn' || o.level === 'error' ? o.level : 'info',
          event: o.event,
          ...(typeof o.detail === 'string' ? { detail: o.detail } : {}),
        });
      } catch { /* 跳过坏行 */ }
    }
    return out.slice(-Math.max(0, limit));
  } catch {
    return [];
  }
}
