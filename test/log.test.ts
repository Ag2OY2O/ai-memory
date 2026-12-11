import { describe, it, expect, beforeEach } from 'vitest';
import { recordFallback, recentFallbacks, hasDegradation, clearFallbacks, setFallbackSink, type FallbackEvent } from '../src/core/log.js';

beforeEach(() => { clearFallbacks(); setFallbackSink(() => {}); });

describe('降级日志', () => {
  it('记录事件并可读回', () => {
    recordFallback('vector', '向量通道', '仅 BM25', 'API 超时');
    const ev = recentFallbacks();
    expect(ev.length).toBe(1);
    expect(ev[0].component).toBe('vector');
    expect(ev[0].from).toBe('向量通道');
    expect(ev[0].reason).toContain('超时');
  });

  it('Error 对象被转成消息', () => {
    recordFallback('bm25', 'BM25', '禁用', new Error('db locked'));
    expect(recentFallbacks()[0].reason).toBe('db locked');
  });

  it('degraded=false 表示非致命降级', () => {
    recordFallback('vector', '向量', 'BM25', '未配置', false);
    expect(recentFallbacks()[0].degraded).toBe(false);
  });

  it('hasDegradation 反映是否有致命降级', () => {
    recordFallback('vector', 'a', 'b', 'x', false);
    expect(hasDegradation()).toBe(false);
    recordFallback('vector', 'a', 'b', 'x', true);
    expect(hasDegradation()).toBe(true);
  });

  it('容量上限生效（最多保留 200 条）', () => {
    for (let i = 0; i < 250; i++) recordFallback('bm25', `f${i}`, 't', 'r');
    const ev = recentFallbacks(1000);
    expect(ev.length).toBeLessThanOrEqual(200);
    // 最早应被挤掉
    expect(ev[0].from).not.toBe('f0');
  });

  it('sink 可接管输出', () => {
    const got: FallbackEvent[] = [];
    setFallbackSink(e => got.push(e));
    recordFallback('store', 'a', 'b', 'c');
    expect(got.length).toBe(1);
    setFallbackSink(null);
  });

  it('日志自身抛错不影响主流程', () => {
    setFallbackSink(() => { throw new Error('sink boom'); });
    expect(() => recordFallback('doctor', 'a', 'b', 'c')).not.toThrow();
    setFallbackSink(null);
  });
});
