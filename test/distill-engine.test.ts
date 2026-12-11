import { describe, it, expect, beforeEach, vi } from 'vitest';
import { DEFAULT_DISTILL_CONFIG, truncate } from '../src/core/distill/config.js';
import { buildRetrievalIntentPrompt, buildSecondPassPrompt } from '../src/core/distill/prompt.js';
import { clearFallbacks } from '../src/core/log.js';

beforeEach(() => clearFallbacks());

describe('蒸馏配置默认值', () => {
  it('检索 6 条', () => {
    expect(DEFAULT_DISTILL_CONFIG.relatedMemory.topK).toBe(6);
  });
  it('每条 686 字', () => {
    expect(DEFAULT_DISTILL_CONFIG.relatedMemory.maxCharsPerItem).toBe(686);
  });
  it('查询 3 个', () => {
    expect(DEFAULT_DISTILL_CONFIG.retrievalQueries.maxQueries).toBe(3);
  });
  it('第一段看全文', () => {
    expect(DEFAULT_DISTILL_CONFIG.retrievalQueries.fullConversation).toBe(true);
  });
  it('默认复用会话模型', () => {
    expect(DEFAULT_DISTILL_CONFIG.model.source).toBe('session');
  });
  it('空闲 14 分钟', () => {
    expect(DEFAULT_DISTILL_CONFIG.idleMinutes).toBe(14);
  });
  it('质量阈值 68/86', () => {
    expect(DEFAULT_DISTILL_CONFIG.quality.projectMin).toBe(68);
    expect(DEFAULT_DISTILL_CONFIG.quality.globalMin).toBe(86);
  });
});

describe('truncate 截断', () => {
  it('短文本不截断', () => {
    expect(truncate('短文本', 686)).toBe('短文本');
  });
  it('超长文本截断并加省略号', () => {
    const long = 'a'.repeat(1000);
    const r = truncate(long, 686);
    expect(r.length).toBeLessThanOrEqual(687);
    expect(r.endsWith('…')).toBe(true);
  });
  it('处理 emoji 不切坏代理对', () => {
    const withEmoji = 'a'.repeat(685) + '😀😀';
    const r = truncate(withEmoji, 686);
    // 不应产生孤立代理项
    for (let i = 0; i < r.length; i++) {
      const c = r.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff) {
        const next = r.charCodeAt(i + 1);
        expect(next >= 0xdc00 && next <= 0xdfff).toBe(true);
      }
    }
  });
  it('空值安全', () => {
    expect(truncate('', 100)).toBe('');
  });
});

describe('第一段提示词', () => {
  it('包含查询数量上限', () => {
    expect(buildRetrievalIntentPrompt(3)).toContain('3');
  });
  it('要求输出 JSON', () => {
    expect(buildRetrievalIntentPrompt(3)).toContain('JSON');
  });
  it('允许空数组（全新话题）', () => {
    expect(buildRetrievalIntentPrompt(3)).toContain('空数组');
  });
});

describe('第二段提示词', () => {
  it('带上第一段判断的查询', () => {
    const p = buildSecondPassPrompt({
      queries: ['技术选型', '记忆分类'], relatedMemories: [], maxCharsPerItem: 686,
    });
    expect(p).toContain('技术选型');
    expect(p).toContain('记忆分类');
  });
  it('无查询时说明无需检索', () => {
    const p = buildSecondPassPrompt({ queries: [], relatedMemories: [], maxCharsPerItem: 686 });
    expect(p).toContain('无需检索');
  });
  it('包含旧记忆内容并被截断', () => {
    const p = buildSecondPassPrompt({
      queries: ['x'],
      relatedMemories: [{
        id: 'm1', title: '标题', type: 'decision',
        content: 'a'.repeat(1000), applicability: '仅当 A 时',
      }],
      maxCharsPerItem: 686,
    });
    expect(p).toContain('m1');
    expect(p).toContain('仅当 A 时');
    expect(p.length).toBeLessThan(1200);
  });
  it('明确要求判断重复 vs 情境差异', () => {
    const p = buildSecondPassPrompt({ queries: ['x'], relatedMemories: [], maxCharsPerItem: 686 });
    expect(p).toContain('重复');
    expect(p).toContain('情境');
  });
});
