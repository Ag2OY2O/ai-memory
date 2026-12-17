import { describe, it, expect } from 'vitest';
import { FtsLite, tokenize } from '../src/core/index/fts-lite.js';
import type { Chunk } from '../src/core/types/index.js';

function mk(id: string, content: string): Chunk {
  return { id, source: 'global/m.md', heading: '', headingLevel: 2, startLine: 1, endLine: 1,
    content, contentHash: 'h' + id };
}

describe('tokenize 保守词干归一', () => {
  it('词形差异归一到同一个 token', () => {
    expect(tokenize('changelog')).toEqual(['changelog']);
    expect(tokenize('changelogs')).toEqual(['changelog']);
    expect(tokenize('ChangeLogs')).toEqual(['changelog']);
    expect(tokenize('CHANGELOGS')).toEqual(['changelog']);
  });
  it('ies/es/s 三种后缀规则', () => {
    expect(tokenize('studies')).toEqual(['study']);
    expect(tokenize('boxes')).toEqual(['box']);
    expect(tokenize('classes')).toEqual(['class']);
    expect(tokenize('dishes')).toEqual(['dish']);
    expect(tokenize('churches')).toEqual(['church']);
    expect(tokenize('files')).toEqual(['file']);
  });
  it('例外表与硬规则：以 s 结尾但不是复数时不误伤', () => {
    expect(tokenize('news')).toEqual(['news']);
    expect(tokenize('always')).toEqual(['always']);
    expect(tokenize('gas')).toEqual(['gas']);
    expect(tokenize('status')).toEqual(['status']);
    expect(tokenize('bus')).toEqual(['bus']);
    expect(tokenize('analysis')).toEqual(['analysis']);
    expect(tokenize('this')).toEqual(['this']);
  });
  it('短词、数字、中文不受影响', () => {
    expect(tokenize('is')).toEqual(['is']);
    expect(tokenize('v2')).toEqual(['v2']);
    expect(tokenize('再给你')).toEqual(['再给你', '再给', '给你']);
    // 2 字中文词会同时作为整段与二元组各记一次（既有行为，与词干归一无关）
    expect(tokenize('TypeScript 实现')).toEqual(['typescript', '实现', '实现']);
  });
});

describe('端到端：未词干化的记忆原文能被词干化查询命中', () => {
  it('索引原文 changelog，查询 changelogs / ChangeLogs 都命中', () => {
    const idx = new FtsLite();
    idx.upsert(mk('a', 'Changelog 里的版本记录'));
    expect(idx.search('changelogs', 10).map(h => h.chunk.id)).toContain('a');
    expect(idx.search('ChangeLogs', 10).map(h => h.chunk.id)).toContain('a');
    expect(idx.search('CHANGELOG', 10).map(h => h.chunk.id)).toContain('a');
  });
  it('索引原文 changelogs，查询 changelog 也命中（双向）', () => {
    const idx = new FtsLite();
    idx.upsert(mk('b', 'changelogs 版本记录'));
    expect(idx.search('changelog', 10).map(h => h.chunk.id)).toContain('b');
  });
  it('真手滑（多打一个字母）仍不命中——这不是词干化该救的', () => {
    const idx = new FtsLite();
    idx.upsert(mk('c', 'Changelog 记录'));
    expect(idx.search('changelogx', 10).map(h => h.chunk.id)).not.toContain('c');
  });
  it('hitWords 记归一后的单一词，n_hit 不会因原词+词干词双记而虚高', () => {
    const idx = new FtsLite();
    idx.upsert(mk('d', 'changelogs 版本 changelogs'));
    const hits = idx.search('changelogs', 10);
    expect(hits).toHaveLength(1);
    expect(hits[0].hitWords).toEqual(['changelog']);
  });
  it('中文单字错仍靠二元组命中，词干归一未破坏它', () => {
    const idx = new FtsLite();
    idx.upsert(mk('e', '再给你一次机会'));
    expect(idx.search('在给你一次机会', 10).map(h => h.chunk.id)).toContain('e');
  });
});