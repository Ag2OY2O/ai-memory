/**
 * 降级日志 —— 任何 fallback 都必须留痕，绝不静默失败
 * 设计原则：
 * 「失败时不要静默失败，给出 fallback 日志」
 */

export type FallbackEvent = {
  /** 哪个环节降级了 */
  component: 'bm25' | 'vector' | 'rerank' | 'chunk' | 'store' | 'doctor' | 'distill' | 'trial' | 'merge' | 'archive' | 'guard';
  /** 从什么降级到什么 */
  from: string;
  to: string;
  /** 原因 */
  reason: string;
  /** 是否影响结果完整性 */
  degraded: boolean;
  at: string;
};

const events: FallbackEvent[] = [];
const MAX_EVENTS = 200;
let sink: ((e: FallbackEvent) => void) | null = null;

/** 设置日志输出（默认打到 stderr） */
export function setFallbackSink(fn: ((e: FallbackEvent) => void) | null): void {
  sink = fn;
}

/** 记录一次降级 */
export function recordFallback(
  component: FallbackEvent['component'],
  from: string,
  to: string,
  reason: unknown,
  degraded = true,
): FallbackEvent {
  const ev: FallbackEvent = {
    component, from, to,
    reason: reason instanceof Error ? reason.message : String(reason).slice(0, 200),
    degraded,
    at: new Date().toISOString(),
  };
  events.push(ev);
  if (events.length > MAX_EVENTS) events.shift();

  // 默认输出到 stderr；不抛异常（日志本身不能导致失败）
  try {
    if (sink) sink(ev);
    else if (process.env.AI_MEMORY_QUIET !== '1') {
      process.stderr.write(
        `[ai-memory/fallback] ${ev.component}: ${ev.from} → ${ev.to} | ${ev.reason}\n`,
      );
    }
  } catch { /* 日志失败不致命 */ }

  return ev;
}

/** 取最近的降级记录（给 doctor / UI 用） */
export function recentFallbacks(limit = 20): FallbackEvent[] {
  return events.slice(-limit);
}

/** 本次会话是否有降级发生 */
export function hasDegradation(): boolean {
  return events.some(e => e.degraded);
}

/** 清空（测试用） */
export function clearFallbacks(): void {
  events.length = 0;
}