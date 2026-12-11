/**
 * CLI 输出格式化
 * 设计原则：
 * - 给人看：表格对齐、有颜色（可选）、信息密度高
 * - 给机器看：--json 时输出纯 JSON
 */
import type { MemoryEntry } from '../core/types/index.js';

/** 是否需要颜色（支持 NO_COLOR 环境变量） */
export const useColor = !process.env.NO_COLOR;

const c = {
  dim: (s: string) => useColor ? `\x1b[2m${s}\x1b[0m` : s,
  bold: (s: string) => useColor ? `\x1b[1m${s}\x1b[0m` : s,
  green: (s: string) => useColor ? `\x1b[32m${s}\x1b[0m` : s,
  yellow: (s: string) => useColor ? `\x1b[33m${s}\x1b[0m` : s,
  red: (s: string) => useColor ? `\x1b[31m${s}\x1b[0m` : s,
  cyan: (s: string) => useColor ? `\x1b[36m${s}\x1b[0m` : s,
};

export { c as color };

/** 输出表格 */
export function table(headers: string[], rows: string[][]): string {
  if (!rows.length) return c.dim('（无数据）');
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map(r => (r[i] ?? '').length)),
  );
  const line = (cells: string[]) =>
    cells.map((cell, i) => pad(cell ?? '', widths[i])).join('  ');
  const sep = widths.map(w => '─'.repeat(w)).join('  ');

  return [
    c.bold(line(headers)),
    c.dim(sep),
    ...rows.map(r => line(r)),
  ].join('\n');
}

/** 按显示宽度补齐（中文算 2 格） */
function pad(s: string, width: number): string {
  const w = displayWidth(s);
  return s + ' '.repeat(Math.max(0, width - w));
}

function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0;
    // CJK 范围按 2 格算
    w += (code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3000 && code <= 0x303f) ? 2 : 1;
  }
  return w;
}

/** 打印一条记忆摘要 */
export function entryLine(e: MemoryEntry, index?: number): string {
  const n = index !== undefined ? c.dim(`${index + 1}.`) + ' ' : '';
  const type = c.cyan(`[${e.type}]`);
  const layer = e.layer === 'global' ? c.yellow('全局') : c.dim('项目');
  const strength = e.importance !== undefined
    ? c.dim(`重要度 ${(e.importance * 100).toFixed(0)}%`)
    : '';
  return `${n}${type} ${layer} ${e.title} ${strength}`;
}

/** JSON 输出（人类可读的缩进） */
export function jsonOut(obj: unknown): string {
  return JSON.stringify(obj, null, 2);
}

/** 成功提示 */
export function ok(msg: string): string {
  return c.green('✓') + ' ' + msg;
}

/** 警告 */
export function warn(msg: string): string {
  return c.yellow('!') + ' ' + msg;
}

/** 错误 */
export function err(msg: string): string {
  return c.red('✗') + ' ' + msg;
}

/** 小节标题 */
export function head(msg: string): string {
  return c.bold(msg);
}
