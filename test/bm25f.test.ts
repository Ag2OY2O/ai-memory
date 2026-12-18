import { describe, it, expect } from 'vitest';
import { chunkMarkdown } from '../src/core/chunk/chunker.js';
import { FtsIndex, FIELD_WEIGHTS } from '../src/core/index/fts-lite.js';

/** 造一个标准记忆文件 */
function memoryFile(opts: { title: string; conclusion: string; source?: string; applicability?: string }): string {
  const lines = [
    '---',
    'id: a',
    'type: decision',
    'status: active',
    'trust: agent_inferred',
    'layer: project',
  ];
  if (opts.applicability) lines.push('applicability: "' + opts.applicability + '"');
  lines.push('---', '', '# ' + opts.title, '', '## 重要结论', '', opts.conclusion, '');
  if (opts.source) {
    lines.push('## 会话原文', '', '<source at="2026-01-01" speaker="user">', '    ' + opts.source, '</source>', '');
  }
  return lines.join('\n');
}

describe('BM25F 字段级索引（ 真 BM25F）', () => {
  it('字段权重按默认顺序', () => {
    expect(FIELD_WEIGHTS.conclusion).toBe(1.0);
    expect(FIELD_WEIGHTS.title).toBe(0.86);
    expect(FIELD_WEIGHTS.applicability).toBe(0.68);
    expect(FIELD_WEIGHTS.claimKey).toBe(0.5);
    expect(FIELD_WEIGHTS.sources).toBe(0.36);
  });

  it('字段独立成 chunk：title 单独一个 chunk', () => {
    const chunks = chunkMarkdown(memoryFile({ title: 'TypeScript 迁移踩坑', conclusion: '用 pnpm 不用 npm。' }), 'a.md');
    const titleChunk = chunks.find((c) => c.fields?.title);
    expect(titleChunk).toBeDefined();
    expect(titleChunk?.content).toBe('TypeScript 迁移踩坑');
    expect(titleChunk?.fields?.title).toBe('TypeScript 迁移踩坑');
    // title chunk 不应同时带 conclusion
    expect(titleChunk?.fields?.conclusion).toBeUndefined();
  });

  it('结论段独立成 chunk，只带 conclusion 字段', () => {
    const chunks = chunkMarkdown(memoryFile({ title: 'T', conclusion: '结论内容在此' }), 'a.md');
    const concl = chunks.find((c) => c.fields?.conclusion);
    expect(concl).toBeDefined();
    expect(concl?.fields?.conclusion).toBe('结论内容在此');
    expect(concl?.fields?.title).toBeUndefined();
  });

  it('原文块带 sources 字段', () => {
    const chunks = chunkMarkdown(memoryFile({ title: 'T', conclusion: 'C', source: '用户原话' }), 'a.md');
    const src = chunks.find((c) => c.fields?.sources);
    expect(src).toBeDefined();
    expect(src?.fields?.sources).toContain('用户原话');
  });

  it('applicability / claimKey 作为文件级字段挂在各 chunk 上', () => {
    const text = [
      '---',
      'id: a',
      'applicability: "本机开发环境"',
      'claimKey: pkg-manager',
      '---',
      '',
      '# 标题',
      '',
      '## 重要结论',
      '',
      '结论内容。',
      '',
    ].join('\n');
    const chunks = chunkMarkdown(text, 'a.md');
    const concl = chunks.find((c) => c.fields?.conclusion);
    expect(concl?.fields?.applicability).toBe('本机开发环境');
    expect(concl?.fields?.claimKey).toBe('pkg-manager');
  });

  it('搜 title 词命中 title chunk（展示文本含该词）', () => {
    const fts = new FtsIndex(':memory:');
    fts.upsertMany(chunkMarkdown(memoryFile({ title: 'TypeScript 迁移踩坑', conclusion: '用 pnpm 不用 npm。' }), 'a.md'));
    const hits = fts.search('TypeScript', 5);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].chunk.content).toContain('TypeScript');
  });

  it('搜结论词命中 conclusion chunk', () => {
    const fts = new FtsIndex(':memory:');
    fts.upsertMany(chunkMarkdown(memoryFile({ title: 'T', conclusion: '用 pnpm 不用 npm。' }), 'a.md'));
    const hits = fts.search('pnpm', 5);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].chunk.content).toContain('pnpm');
  });

  it('结论字段权重高于原文：同词命中两处时结论排前', () => {
    const fts = new FtsIndex(':memory:');
    fts.upsertMany(chunkMarkdown(
      memoryFile({ title: 'T', conclusion: '用 pnpm 不用 npm。', source: '我建议用 pnpm' }),
      'a.md',
    ));
    const hits = fts.search('pnpm', 5);
    expect(hits.length).toBeGreaterThanOrEqual(2);
    // 最高分那条应是结论（字段权重 1.0 > sources 0.36）
    expect(hits[0].chunk.fields?.conclusion).toBeDefined();
  });

  it('无字段标签的文件（老数据）仍可检索——正文兜底', () => {
    const fts = new FtsIndex(':memory:');
    fts.upsertMany(chunkMarkdown('这是一段没有任何结构标记的普通文本内容。', 'legacy.md'));
    const hits = fts.search('普通文本', 5);
    expect(hits.length).toBeGreaterThan(0);
  });

  it('删除片段后不再命中（字段级倒排表同步清理）', () => {
    const fts = new FtsIndex(':memory:');
    const chunks = chunkMarkdown(memoryFile({ title: '紫貂测试', conclusion: '用 pnpm 不用 npm。' }), 'a.md');
    fts.upsertMany(chunks);
    expect(fts.search('紫貂', 5).length).toBeGreaterThan(0);
    fts.deleteBySource('a.md');
    expect(fts.search('紫貂', 5).length).toBe(0);
  });

  it('docFreq 回归：删含共享词的 chunk 不误减其他 chunk 的词频', () => {
    const fts = new FtsIndex(':memory:');
    const c1 = chunkMarkdown(memoryFile({ title: '甲', conclusion: 'sharedword uniqueone' }), 'c1.md')
      .find(c => c.fields?.conclusion)!;
    const c2 = chunkMarkdown(memoryFile({ title: '乙', conclusion: 'sharedword uniquetwo' }), 'c2.md')
      .find(c => c.fields?.conclusion)!;
    fts.upsertMany([c1, c2]);
    expect(fts.vocabulary().has('sharedword')).toBe(true);
    expect(fts.vocabulary().has('uniqueone')).toBe(true);
    expect(fts.vocabulary().has('uniquetwo')).toBe(true);
    fts.deleteBySource('c1.md');
    const vocab = fts.vocabulary();
    expect(vocab.has('sharedword')).toBe(true);  // c2 仍有，不能被误减到 0
    expect(vocab.has('uniqueone')).toBe(false); // c1 独有，随删除消失
    expect(vocab.has('uniquetwo')).toBe(true);
  });
});
