import { describe, it, expect } from 'vitest';
import { segmentConversation, normalizeSpeaker, resolveSegments } from '../src/core/distill/segment.js';

describe('技术债 #3：source speaker 标注偏移', () => {
  it('中文角色映射到 SourceBlock 英文枚举（助手→agent，不再误标）', () => {
    expect(normalizeSpeaker('用户')).toBe('user');
    expect(normalizeSpeaker('助手')).toBe('agent');
    expect(normalizeSpeaker('assistant')).toBe('agent');
    expect(normalizeSpeaker('模型')).toBe('agent');
    expect(normalizeSpeaker('external')).toBe('external');
  });

  it('bench 格式【第N轮 · 时间】用户：/助手： 能识别角色（不再全标 user）', () => {
    const text = '【第5轮 · 2026-04-13T21:33:54+08:00】用户：明晚夜班前提醒我吃香蕉\n【第5轮 · 2026-04-13T21:33:54+08:00】助手：行，明晚提醒你';
    const r = segmentConversation(text);
    expect(r.segments).toHaveLength(2);
    expect(r.segments[0].speaker).toBe('用户');
    expect(r.segments[1].speaker).toBe('助手');
    const resolved = resolveSegments([1, 2], r.segments).resolved;
    expect(normalizeSpeaker(resolved[0].speaker)).toBe('user');
    expect(normalizeSpeaker(resolved[1].speaker)).toBe('agent');
  });

  it('普通行首 用户：/助手： 仍工作（不破坏旧格式）', () => {
    const r = segmentConversation('用户：你好\n助手：你好呀');
    expect(r.segments.map(s => normalizeSpeaker(s.speaker))).toEqual(['user', 'agent']);
  });
});
