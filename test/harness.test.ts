import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolRegistry, subset } from '../src/core/harness/registry.js';
import {
  createMemoryTools, createSearchTool, createReadTool, createListTool, createWriteTool,
  DISTILL_TOOL_WHITELIST, AUDIT_TOOL_WHITELIST,
} from '../src/core/harness/memory-tools.js';
import { createDistillPreset, createAuditPreset, DISTILL_SYSTEM_PROMPT, AUDIT_SYSTEM_PROMPT } from '../src/core/harness/presets.js';
import { DEFAULT_HARNESS_CONFIG } from '../src/core/harness/types.js';
import { serializeMemory } from '../src/core/store/markdown.js';
import { clearFallbacks } from '../src/core/log.js';
import type { MemoryEntry } from '../src/core/types/index.js';
import type { Tool, ToolResult } from '../src/core/harness/types.js';

let root: string;
let ctx: any;

beforeEach(async () => {
  clearFallbacks();
  root = await mkdtemp(join(tmpdir(), 'ai-mem-harness-'));
  ctx = { memoryRoot: root, projectName: 'demo', defaultLayer: 'project' };
});
afterEach(async () => { try { await rm(root, { recursive: true, force: true }); } catch {} });

function mkEntry(over: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    id: 'e1', type: 'decision', status: 'active', trust: 'user_stated',
    title: '用 TypeScript 实现', conclusion: '选择 TS 因为要复用类型定义',
    applicability: '仅当目标平台支持 Node 22 时',
    sources: [{ at: '2026-11-08', speaker: 'user', content: '用 TS 吧' }],
    created: '2026-11-08', updated: '2026-11-08',
    layer: 'project', importance: 0.8,
    ...over,
  };
}

async function seedFile(rel: string, content: string) {
  const abs = join(root, rel);
  await mkdir(join(abs, '..'), { recursive: true });
  await writeFile(abs, content, 'utf8');
}

describe('ToolRegistry 基础', () => {
  it('注册与查询', () => {
    const r = new ToolRegistry();
    const t: Tool = {
      def: { name: 'foo', description: 'd', parameters: { type: 'object', properties: {} } },
      run: async () => ({ content: 'ok' }),
    };
    r.register(t);
    expect(r.has('foo')).toBe(true);
    expect(r.names()).toEqual(['foo']);
    expect(r.defs().length).toBe(1);
  });

  it('调不存在的工具返回错误不抛异常', async () => {
    const r = new ToolRegistry();
    const res = await r.execute('nope', {}, 1000);
    expect(res.isError).toBe(true);
    expect(res.content).toContain('没有名为');
  });

  it('工具抛异常被捕获', async () => {
    const r = new ToolRegistry();
    r.register({
      def: { name: 'boom', description: '', parameters: { type: 'object', properties: {} } },
      run: async () => { throw new Error('炸了'); },
    });
    const res = await r.execute('boom', {}, 1000);
    expect(res.isError).toBe(true);
    expect(res.content).toContain('炸了');
  });

  it('超长结果被截断', async () => {
    const r = new ToolRegistry();
    r.register({
      def: { name: 'long', description: '', parameters: { type: 'object', properties: {} } },
      run: async () => ({ content: 'x'.repeat(5000) }),
    });
    const res = await r.execute('long', {}, 100);
    expect(res.content.length).toBeLessThan(300);
    expect(res.content).toContain('已截断');
  });
});

describe('subset 白名单隔离', () => {
  it('只保留白名单里的工具', () => {
    const full = new ToolRegistry();
    for (const n of ['a', 'b', 'c']) {
      full.register({
        def: { name: n, description: '', parameters: { type: 'object', properties: {} } },
        run: async () => ({ content: n }),
      });
    }
    const sub = subset(full, ['a', 'c']);
    expect(sub.names().sort()).toEqual(['a', 'c']);
    expect(sub.has('b')).toBe(false);
  });

  it('白名单里的名字不存在时静默跳过', () => {
    const full = new ToolRegistry();
    full.register({
      def: { name: 'a', description: '', parameters: { type: 'object', properties: {} } },
      run: async () => ({ content: '' }),
    });
    const sub = subset(full, ['a', 'nope']);
    expect(sub.names()).toEqual(['a']);
  });
});

describe('审计预设没有写权限（关键隔离）', () => {
  it('审计注册表里没有 write_memory', () => {
    const { registry, preset } = createAuditPreset(ctx);
    expect(registry.has('write_memory')).toBe(false);
    expect(registry.has('search_memory')).toBe(true);
    expect(registry.has('read_memory')).toBe(true);
    expect(registry.has('list_memory')).toBe(true);
    expect(preset.tools).toEqual(AUDIT_TOOL_WHITELIST);
  });

  it('审计试图调 write_memory 会失败', async () => {
    const { registry } = createAuditPreset(ctx);
    const res = await registry.execute('write_memory', { type: 'decision', title: 'x' }, 1000);
    expect(res.isError).toBe(true);
    expect(res.content).toContain('没有名为');
  });

  it('蒸馏注册表有全部四个工具', () => {
    const { registry } = createDistillPreset(ctx);
    expect(registry.names().sort()).toEqual([...DISTILL_TOOL_WHITELIST].sort());
    expect(registry.has('write_memory')).toBe(true);
  });

  it('两个预设系统提示词不同', () => {
    expect(DISTILL_SYSTEM_PROMPT).not.toBe(AUDIT_SYSTEM_PROMPT);
    expect(AUDIT_SYSTEM_PROMPT).toContain('没有写入工具');
    expect(DISTILL_SYSTEM_PROMPT).toContain('search_memory');
  });
});

describe('list_memory 工具', () => {
  it('目录不存在时给出明确提示', async () => {
    const t = createListTool(ctx);
    const r = await t.run({ category: 'decision' });
    // 目录还没有创建 → 提示「目录不存在」
    expect(r.content).toMatch(/空的|目录不存在/);
  });

  it('目录存在但无 md 文件时提示为空', async () => {
    await mkdir(join(root, 'projects/demo/decision'), { recursive: true });
    const t = createListTool(ctx);
    const r = await t.run({ category: 'decision' });
    expect(r.content).toContain('空的');
  });

  it('列出已有记忆标题', async () => {
    await seedFile('projects/demo/decision/a.md', serializeMemory(mkEntry()));
    const t = createListTool(ctx);
    const r = await t.run({ category: 'decision' });
    expect(r.content).toContain('用 TypeScript 实现');
    expect(r.content).toContain('共 1 条');
  });

  it('未知类别报错', async () => {
    const t = createListTool(ctx);
    const r = await t.run({ category: '不存在的类' });
    expect(r.isError).toBe(true);
  });

  it('支持 global 层级', async () => {
    await seedFile('global/principle/p.md', serializeMemory(mkEntry({ type: 'principle', layer: 'global', title: '不许硬编码密钥' })));
    const t = createListTool(ctx);
    const r = await t.run({ category: 'principle', layer: 'global' });
    expect(r.content).toContain('不许硬编码密钥');
  });
});

describe('read_memory 工具', () => {
  it('按路径读', async () => {
    await seedFile('projects/demo/decision/a.md', serializeMemory(mkEntry()));
    const t = createReadTool(ctx);
    const r = await t.run({ path: 'projects/demo/decision/a.md' });
    expect(r.content).toContain('用 TypeScript 实现');
  });

  it('按 id 读', async () => {
    await seedFile('projects/demo/decision/a.md', serializeMemory(mkEntry({ id: 'abc123' })));
    const t = createReadTool(ctx);
    const r = await t.run({ id: 'abc123' });
    expect(r.content).toContain('abc123');
    expect(r.content).toContain('用 TypeScript 实现');
  });

  it('文件不存在报错', async () => {
    const t = createReadTool(ctx);
    const r = await t.run({ path: 'nope/x.md' });
    expect(r.isError).toBe(true);
  });

  it('不给参数报错', async () => {
    const t = createReadTool(ctx);
    const r = await t.run({});
    expect(r.isError).toBe(true);
  });
});

describe('write_memory 工具', () => {
  const validArgs = {
    type: 'decision',
    layer: 'project',
    title: '用 TypeScript 实现记忆插件',
    conclusion: '选择 TypeScript 而非 Python。',
    applicability: '仅当目标平台支持 Node 22 时',
    sources: [{ at: '2026-11-08', speaker: 'user', content: '用 TS 吧' }],
  };

  it('合法参数能写入', async () => {
    const t = createWriteTool(ctx);
    const r = await t.run(validArgs);
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('已写入');
    const files = await readdir(join(root, 'projects/demo/decision')).catch(() => []);
    expect(files.length).toBe(1);
  });

  it('缺 applicability 拒绝写入', async () => {
    const t = createWriteTool(ctx);
    const r = await t.run({ ...validArgs, applicability: '' });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('applicability');
  });

  it('缺 sources 拒绝写入', async () => {
    const t = createWriteTool(ctx);
    const r = await t.run({ ...validArgs, sources: [] });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('sources');
  });

  it('未知类别报错', async () => {
    const t = createWriteTool(ctx);
    const r = await t.run({ ...validArgs, type: '乱写' });
    expect(r.isError).toBe(true);
  });

  it('写 global 会落到 global 目录', async () => {
    const t = createWriteTool(ctx);
    const r = await t.run({ ...validArgs, layer: 'global' });
    expect(r.content).toContain('global/');
  });
});

describe('search_memory 工具', () => {
  it('能搜到已写入的内容', async () => {
    await seedFile('projects/demo/decision/a.md', serializeMemory(mkEntry()));
    const t = createSearchTool(ctx);
    const r = await t.run({ query: 'TypeScript', topK: 3 });
    expect(r.content).toContain('TypeScript');
  });

  it('搜不到时给出明确提示', async () => {
    const t = createSearchTool(ctx);
    const r = await t.run({ query: '完全不存在的东西xyz' });
    expect(r.content).toContain('没有找到');
  });

  it('空 query 报错', async () => {
    const t = createSearchTool(ctx);
    const r = await t.run({ query: '' });
    expect(r.isError).toBe(true);
  });
});

describe('Harness 配置默认值', () => {
  it('轮数上限 8', () => expect(DEFAULT_HARNESS_CONFIG.maxRounds).toBe(8));
  it('工具结果截断 4000 字符', () => expect(DEFAULT_HARNESS_CONFIG.maxToolResultChars).toBe(4000));
});
