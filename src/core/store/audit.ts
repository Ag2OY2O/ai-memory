/**
 * 通用审计写入器（第 5 条定）
 * 统一为 .audit/events-YYYY-MM-DD.jsonl，一行一事件，带 stage 字段。
 * 为什么统一而不分模块文件：
 */
import { mkdir, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { recordFallback } from '../log.js';

/** 审计阶段 */
export type AuditStage =
  | 'distill' | 'judge' | 'merge' | 'organize' | 'move'
  | 'guard' | 'budget' | 'lock' | 'recover' | 'search' | 'panel';

/** 审计级别 */
export type AuditLevel = 'info' | 'warn' | 'error';

/** 一条审计事件 */
export interface AuditEvent {
  /** 阶段 */
  stage: AuditStage;
  /** 事件名（如 related_link_written） */
  event: string;
  /** 级别 */
  level?: AuditLevel;
  /** 受影响对象 id（可选） */
  subject?: string;
  /** 明细（可选） */
  detail?: Record<string, unknown>;
}

/** 审计目录 */
export const AUDIT_DIR = '.audit';

/** 审计文件路径（按本地日期分文件） */
export function auditPath(memoryRoot: string, date?: string): string {
  const d = date ?? new Date().toISOString().slice(0, 10);
  return join(memoryRoot, AUDIT_DIR, 'events-' + d + '.jsonl');
}

/**
 * 写一条审计事件。
 * **审计失败不致命**——审计是留痕手段，不能因为写不进去就让主流程失败。
 */
export async function writeAudit(
  memoryRoot: string,
  ev: AuditEvent,
  date?: string,
): Promise<void> {
  try {
    const dir = join(memoryRoot, AUDIT_DIR);
    await mkdir(dir, { recursive: true });
    const line = JSON.stringify({
      at: new Date().toISOString(),
      stage: ev.stage,
      event: ev.event,
      level: ev.level ?? 'info',
      ...(ev.subject ? { subject: ev.subject } : {}),
      ...(ev.detail ? { detail: ev.detail } : {}),
    }) + '\n';
    await appendFile(auditPath(memoryRoot, date), line, 'utf8');
  } catch (e) {
    recordFallback('store', '审计写入', '失败', e instanceof Error ? e.message : String(e), false);
  }
}
