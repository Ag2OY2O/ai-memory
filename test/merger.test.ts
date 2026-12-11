import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cosine, jaccard, textSimilarity, lengthPenalty, isSimilar } from '../src/core/organize/similarity.js';
import { loadEntries, canMerge, buildMergedEntry, mergeDirectory } from '../src/core/organize/merger.js';
import { DEFAULT_ORGANIZE_CONFIG, mergeThreshold } from '../src/core/organize/config.js';
import { serializeMemory } from '../src/core/store/markdown.js';
import { clearFallbacks } from '../src/core/log.js';
import type { MemoryEntry } from '../src/core/types/index.js';

let root: string;
beforeEach(async () => {
  clearFallbacks();
  root = await mkdtemp(join(tmpdir(), 'ai-mem-merge-'));
});
afterEach(async () => { try { await rm(root, { recursive: true, force: true }); } catch {} });

function mkEntry(over: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    id: 'mem_a', type: 'decision', status: 'active', trust: 'user_stated',
    title: '用 TypeScript 实现记忆插件',
    conclusion: '选择 TypeScript 而不是 Python，因为要复用 DSH 的类型定义。',
    sources: [{ at: '2026-11-06', speaker: 'user', content: '用最优解' }],
    created: '2026-11-06', updated: '2026-11-06',
    layer: 'project', importance: 0.7,
    ...over,
  };
}

describe('相似度：余弦', () => {
  it('相同向量为 1', () => expect(cosine([1,2,3],[1,2,3])).toBeCloseTo(1, 6));
  it('正交向量为 0', () => expect(cosine([1,0],[0,1])).toBeCloseTo(0, 6));
  it('长度不等返回 0', () => expect(cosine([1,2],[1])).toBe(0));
  it('空向量返回 0', () => expect(cosine([],[])).toBe(0));
});

describe('相似度：Jaccard（中文友好）', () => {
  it('完全相同为 1', () => expect(jaccard('记忆插件','记忆插件')).toBeCloseTo(1, 6));
  it('完全不同接近 0', () => expect(jaccard('苹果香蕉','汽车轮胎')).toBeLessThan(0.1));
  it('部分重叠介于中间', () => {
    const v = jaccard('记忆插件实现','记忆插件开发');
    expect(v).toBeGreaterThan(0.3);
    expect(v).toBeLessThan(1);
  });
  it('空串返回 0', () => expect(jaccard('','abc')).toBe(0));
});

describe('相似度：长度惩罚', () => {
  it('等长为 1', () => expect(lengthPenalty('abcd','efgh')).toBeCloseTo(1,6));
  it('长度差大时惩罚重', () => expect(lengthPenalty('a','aaaaaaaaaa')).toBeCloseTo(0.1,5));
});

describe('isSimilar 综合判断', () => {
  it('几乎相同的两条判为相似', () => {
    const r = isSimilar(
      { title: '用 TypeScript 实现', conclusion: '选择 TypeScript 而非 Python' },
      { title: '用 TypeScript 实现', conclusion: '选择 TypeScript 而非 Python' },
      0.86,
    );
    expect(r.similar).toBe(true);
    expect(r.score).toBeGreaterThan(0.9);
  });

  it('完全不同的话题不相似', () => {
    const r = isSimilar(
      { title: '用 TypeScript', conclusion: '复用类型定义' },
      { title: '用户喜欢馒头', conclusion: '白面馒头最好吃' },
      0.86,
    );
    expect(r.similar).toBe(false);
  });
});

describe('阈值配置', () => {
  it('项目 0.86 / 全局 0.91', () => {
    expect(mergeThreshold('project')).toBe(0.86);
    expect(mergeThreshold('global')).toBe(0.91);
  });
  it('全局阈值更严', () => {
    expect(mergeThreshold('global')).toBeGreaterThan(mergeThreshold('project'));
  });
});

describe('canMerge 硬约束', () => {
  it('跨类别不合并', () => {
    const r = canMerge(mkEntry({ type: 'decision' }), mkEntry({ type: 'convention' }));
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('类别不同');
  });

  it('跨层级不合并', () => {
    const r = canMerge(mkEntry({ layer: 'project' }), mkEntry({ layer: 'global' }));
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('层级不同');
  });

  it('同 claimKey 结论冲突不合并', () => {
    const a = mkEntry({ claimKey: 'lang', conclusion: '必须用 TypeScript 实现全部逻辑' });
    const b = mkEntry({ claimKey: 'lang', conclusion: '完全反对用 TypeScript，改用 Rust' });
    const r = canMerge(a, b);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('冲突');
  });

  it('同 claimKey 结论一致可合并', () => {
    const a = mkEntry({ claimKey: 'lang', conclusion: '用 TypeScript 实现' });
    const b = mkEntry({ claimKey: 'lang', conclusion: '用 TypeScript 实现' });
    expect(canMerge(a, b).ok).toBe(true);
  });

  it('同类同层无冲突可合并', () => {
    expect(canMerge(mkEntry(), mkEntry({ id: 'mem_b' })).ok).toBe(true);
  });
});

describe('buildMergedEntry', () => {
  it('sources 取并集（去重）', () => {
    const a = mkEntry({ sources: [{ at: '', speaker: 'user', content: 'X' }, { at: '', speaker: 'user', content: 'Y' }] });
    const b = mkEntry({ id: 'mem_b', sources: [{ at: '', speaker: 'user', content: 'Y' }, { at: '', speaker: 'user', content: 'Z' }] });
    const m = buildMergedEntry([a, b], '2026-11-08');
    expect(m.sources.length).toBe(3);
    expect(m.sources.map(s => s.content).sort()).toEqual(['X','Y','Z']);
  });

  it('记录 mergedFrom', () => {
    const m = buildMergedEntry([mkEntry({ id: 'a' }), mkEntry({ id: 'b' })], '2026-11-08');
    expect(m.mergedFrom).toEqual(['a','b']);
  });

  it('重要度取最高（合并不降级）', () => {
    const m = buildMergedEntry([mkEntry({ importance: 0.4 }), mkEntry({ id: 'b', importance: 0.9 })], '2026-11-08');
    expect(m.importance).toBe(0.9);
  });

  it('统计量累加', () => {
    const m = buildMergedEntry([
      mkEntry({ recallCount: 5, successCount: 3 }),
      mkEntry({ id: 'b', recallCount: 7, successCount: 4 }),
    ], '2026-11-08');
    expect(m.recallCount).toBe(12);
    expect(m.successCount).toBe(7);
  });

  it('状态为 active', () => {
    expect(buildMergedEntry([mkEntry(), mkEntry({ id: 'b' })], '2026-11-08').status).toBe('active');
  });
});

describe('loadEntries 过滤', () => {
  it('跳过已归档与已合并的', async () => {
    await writeFile(join(root, 'a.md'), serializeMemory(mkEntry({ id: 'a' })), 'utf8');
    await writeFile(join(root, 'b.md'), serializeMemory(mkEntry({ id: 'b', status: 'archived' })), 'utf8');
    await writeFile(join(root, 'c.md'), serializeMemory(mkEntry({ id: 'c', mergedInto: 'x' })), 'utf8');
    const list = await loadEntries(root);
    expect(list.length).toBe(1);
    expect(list[0].id).toBe('a');
  });

  it('目录不存在返回空', async () => {
    expect(await loadEntries(join(root, 'nope'))).toEqual([]);
  });
});

describe('mergeDirectory 端到端', () => {
  it('两条高度相似 → 合并成一条 + 旧条目归档', async () => {
    const a = mkEntry({ id: 'm1', title: '用 TypeScript 实现', conclusion: '选择 TypeScript 而非 Python' });
    const b = mkEntry({ id: 'm2', title: '用 TypeScript 实现', conclusion: '选择 TypeScript 而非 Python' });
    await writeFile(join(root, 'm1.md'), serializeMemory(a), 'utf8');
    await writeFile(join(root, 'm2.md'), serializeMemory(b), 'utf8');

    const r = await mergeDirectory(root, 'project', '2026-11-08');
    expect(r.scanned).toBe(2);
    expect(r.merged).toBe(1);

    const files = await readdir(root);
    expect(files.some(f => f.startsWith('mem_merge_'))).toBe(true);

    const arch = await readdir(join(root, '.archived'));
    expect(arch.length).toBe(2);
  });

  it('两条不相似 → 不合并', async () => {
    await writeFile(join(root, 'x.md'), serializeMemory(mkEntry({ id: 'x', title: '用 TypeScript', conclusion: '复用类型定义' })), 'utf8');
    await writeFile(join(root, 'y.md'), serializeMemory(mkEntry({ id: 'y', title: '喜欢白面馒头', conclusion: '馒头比米饭好吃' })), 'utf8');
    const r = await mergeDirectory(root, 'project', '2026-11-08');
    expect(r.groups).toBe(0);
    expect(r.merged).toBe(0);
  });

  it('归档条目带 mergedInto 指针', async () => {
    const a = mkEntry({ id: 'p1', title: '同一件事', conclusion: '同一件事的结论' });
    const b = mkEntry({ id: 'p2', title: '同一件事', conclusion: '同一件事的结论' });
    await writeFile(join(root, 'p1.md'), serializeMemory(a), 'utf8');
    await writeFile(join(root, 'p2.md'), serializeMemory(b), 'utf8');
    await mergeDirectory(root, 'project', '2026-11-08');

    const arch = await readdir(join(root, '.archived'));
    const one = await readFile(join(root, '.archived', arch[0]), 'utf8');
    expect(one).toContain('mergedInto:');
  });

  it('少于两条时什么都不做', async () => {
    await writeFile(join(root, 'only.md'), serializeMemory(mkEntry()), 'utf8');
    const r = await mergeDirectory(root, 'project', '2026-11-08');
    expect(r.merged).toBe(0);
  });
});
