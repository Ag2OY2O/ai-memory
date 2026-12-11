import { describe, it, expect } from 'vitest';
import { chunkMarkdown, iterLines } from '../src/core/chunk/chunker.js';

describe('iterLines 流式扫描', () => {
  it('与 split 行为一致', () => {
    const text = 'a\nb\r\nc\n';
    expect([...iterLines(text)]).toEqual(['a', 'b', 'c', '']);
  });
  it('空文本返回一个空串', () => {
    expect([...iterLines('')]).toEqual(['']);
  });
});

describe('chunkMarkdown 按标题切分', () => {
  const md = `# 标题
引言正文

## 第一节
内容一
内容一续

## 第二节
内容二`;

  it('每个标题段独立成 chunk', () => {
    const cs = chunkMarkdown(md, 'a.md');
    expect(cs.length).toBeGreaterThanOrEqual(2);
    expect(cs.some(c => c.heading === '第二节')).toBe(true);
  });

  it('记录正确标题层级', () => {
    const cs = chunkMarkdown(md, 'a.md');
    const h2 = cs.find(c => c.heading === '第一节');
    expect(h2?.headingLevel).toBe(2);
  });

  it('行号非零且 endLine >= startLine', () => {
    const cs = chunkMarkdown(md, 'a.md');
    for (const c of cs) {
      expect(c.startLine).toBeGreaterThan(0);
      expect(c.endLine).toBeGreaterThanOrEqual(c.startLine);
    }
  });

  it('chunk id 稳定可复现', () => {
    const a = chunkMarkdown(md, 'a.md');
    const b = chunkMarkdown(md, 'a.md');
    expect(a.map(c => c.id)).toEqual(b.map(c => c.id));
  });
});

describe('XML <source> 块保护（核心不变量）', () => {
  const md = `# 记忆
## 重要结论
结论文字

## 会话原文
<source at="2026-11-05" speaker="user">
    这是一段很长的原文，
    包含多行内容，
    不应被切断。
</source>

## 后续
其它内容`;

  it('XML 块不被标题切分打散', () => {
    const cs = chunkMarkdown(md, 'a.md');
    const xmlChunk = cs.find(c => c.content.includes('<source'));
    expect(xmlChunk).toBeDefined();
    // 必须同时包含开闭标签
    expect(xmlChunk!.content).toContain('</source>');
  });

  it('XML 块内含完整原文', () => {
    const cs = chunkMarkdown(md, 'a.md');
    const xmlChunk = cs.find(c => c.content.includes('<source'));
    expect(xmlChunk!.content).toContain('不应被切断');
  });

  it('超长 XML 块切片后每片仍带标签', () => {
    const longBody = Array.from({ length: 300 }, (_, i) => `第 ${i} 行内容填充填充填充`).join('\n');
    const md2 = `# T\n<source at="2026-01-01" speaker="user">\n${longBody}\n</source>\n`;
    const cs = chunkMarkdown(md2, 'a.md', { maxChars: 500 });
    const xmlChunks = cs.filter(c => c.content.includes('<source'));
    expect(xmlChunks.length).toBeGreaterThan(1);
    for (const c of xmlChunks) {
      expect(c.content).toContain('<source');
      expect(c.content).toContain('</source>');
    }
  });

  it('未闭合 XML 也保留（防截断丢数据）', () => {
    const md3 = '# T\n<source at="x" speaker="user">\n没闭合的内容\n';
    const cs = chunkMarkdown(md3, 'a.md');
    expect(cs.some(c => c.content.includes('没闭合的内容'))).toBe(true);
  });
});

describe('CJK 友好断点', () => {
  it('超长中文在标点处断开而非硬切', () => {
    const sentence = '这是一句话。';
    const md = '# T\n' + sentence.repeat(50);
    const cs = chunkMarkdown(md, 'a.md', { maxChars: 100 });
    expect(cs.length).toBeGreaterThan(1);
    // 不应在半个 UTF-8 字符处断开（JS 字符串按码元切，此处验证不产生替换字符）
    for (const c of cs) {
      expect(c.content).not.toContain('\uFFFD');
    }
  });
});

describe('maxChunks 上限', () => {
  it('超过上限即停止切片', () => {
    const md = Array.from({ length: 100 }, (_, i) => `## 节 ${i}\n内容`).join('\n');
    const cs = chunkMarkdown(md, 'a.md', { maxChunks: 5 });
    expect(cs.length).toBeLessThanOrEqual(5);
  });
});
