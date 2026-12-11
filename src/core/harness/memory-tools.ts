/**
 * 记忆工具集 —— 给 Harness 里的模型用的工具
 * 四个工具：
 * search_memory 混合检索，查已有记忆
 */
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Layer } from '../types/categories.js';
import { CATEGORY_CHAIN, categoryPath, findCategory } from '../types/categories.js';
import { FtsIndex } from '../index/fts.js';
import { buildAll, scanMemoryFiles } from '../index/manager.js';
import { ensureIndex } from '../index/ensure-index.js';
import { hybridSearch } from '../search/index.js';
import { EntryStore } from '../search/entry-store.js';
import { parseMemoryFile, serializeMemory } from '../store/markdown.js';
import { writeDistilledItem } from '../distill/writer.js';
import type { Tool, ToolResult } from './types.js';
import type { MemoryEntry } from '../types/index.js';

export interface MemoryToolContext {
  /** 记忆根目录 */
  memoryRoot: string;
  /** 当前项目名 */
  projectName: string;
  /** 默认写入层级 */
  defaultLayer?: Layer;
}

/** 八个类别名 + 中文说明（发给模型看） */
function categoryList(): string {
  return CATEGORY_CHAIN.map(c => `${c.key}（${c.cn}：${c.desc}）`).join('\n');
}

/**
 * search_memory —— 混合检索
 */
export function createSearchTool(ctx: MemoryToolContext): Tool {
  return {
    def: {
      name: 'search_memory',
      description:
        '在记忆库中检索相关片段。返回标题、类别、文件路径、行号与内容摘要。\n' +
        '写新记忆之前应该先调它，确认不是重复。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索关键词或一句话' },
          topK: { type: 'number', description: '返回条数，默认 5' },
        },
        required: ['query'],
      },
    },
    async run(args): Promise<ToolResult> {
      const query = String(args.query ?? '').trim();
      if (!query) return { content: '错误：query 不能为空', isError: true };
      const topK = typeof args.topK === 'number' ? Math.min(20, Math.max(1, args.topK)) : 5;

      try {
        const fts = new FtsIndex(':memory:');
        // 增量索引：未变文件复用切块缓存，变化的才重切——不再每次全量重建
        await ensureIndex(ctx.memoryRoot, fts);
        const store = new EntryStore();
        await store.load(ctx.memoryRoot);
        const r = await hybridSearch(query, {
          fts,
          memoryRoot: ctx.memoryRoot,
          entryOf: (memoryId, source) => store.getBySource(source) ?? store.getById(memoryId),
          totalRecall: 100,
          baselineRate: 0.7,
        }, { topK });
        fts.close();

        if (!r.hits.length) {
          return { content: `没有找到与「${query}」相关的记忆。` };
        }
        const lines = r.hits.map((h, i) => {
          const b = (h as any).breakdown;
          return [
            `${i + 1}. [${h.chunk.heading}] ${h.chunk.source}:${h.chunk.startLine}-${h.chunk.endLine}`,
            `   ${h.chunk.content.slice(0, 200).replace(/\n/g, ' ')}`,
            b ? `   分数 ${h.score.toFixed(3)}（相似 ${b.similarity.toFixed(2)} 强度 ${b.strength.toFixed(2)}）` : `   分数 ${h.score.toFixed(3)}`,
          ].join('\n');
        });
        return { content: lines.join('\n\n') };
      } catch (e) {
        return { content: `检索失败：${String(e).slice(0, 200)}`, isError: true };
      }
    },
  };
}

/**
 * read_memory —— 读单条记忆全文
 */
export function createReadTool(ctx: MemoryToolContext): Tool {
  return {
    def: {
      name: 'read_memory',
      description: '读取一条记忆的完整内容（含 frontmatter 与原文块）。传文件相对路径或记忆 id。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件相对路径，如 global/principle/xxx.md' },
          id: { type: 'string', description: '记忆 id（可与 path 二选一）' },
        },
      },
    },
    async run(args): Promise<ToolResult> {
      const relPath = args.path ? String(args.path) : '';
      const id = args.id ? String(args.id) : '';

      // 按路径读
      if (relPath) {
        try {
          const abs = join(ctx.memoryRoot, relPath);
          const raw = await readFile(abs, 'utf8');
          if (raw.length > 6000) {
            return { content: raw.slice(0, 6000) + `\n…（文件过长，已截断，原长 ${raw.length}）` };
          }
          return { content: raw };
        } catch {
          return { content: `读不到文件：${relPath}`, isError: true };
        }
      }

      // 按 id 找
      if (id) {
        const files = await scanMemoryFiles(ctx.memoryRoot);
        for (const f of files) {
          try {
            const raw = await readFile(f.absPath, 'utf8');
            const e = parseMemoryFile(raw, f.relPath);
            if (e.id === id || e.id.includes(id)) {
              return { content: raw.slice(0, 6000) };
            }
          } catch { /* 跳过 */ }
        }
        return { content: `找不到 id 为 ${id} 的记忆`, isError: true };
      }

      return { content: '错误：需要提供 path 或 id', isError: true };
    },
  };
}

/**
 * list_memory —— 列某分类下有什么
 */
export function createListTool(ctx: MemoryToolContext): Tool {
  return {
    def: {
      name: 'list_memory',
      description:
        '列出某个层级+分类下已有哪些记忆（只返回标题，不含正文）。\n' +
        '写新记忆之前应该调它，确认分类是否合适、同类已有什么。\n\n' +
        '可用分类：\n' + categoryList(),
      parameters: {
        type: 'object',
        properties: {
          layer: { type: 'string', enum: ['global', 'project', 'user'], description: '层级，默认 project；user=关于用户本人的事实' },
          category: {
            type: 'string',
            enum: CATEGORY_CHAIN.map(c => c.key),
            description: '类别',
          },
        },
        required: ['category'],
      },
    },
    async run(args): Promise<ToolResult> {
      const category = String(args.category ?? '');
      if (!findCategory(category)) {
        return { content: `错误：未知类别「${category}」。可用：${CATEGORY_CHAIN.map(c => c.key).join(', ')}`, isError: true };
      }
      const layer: Layer = args.layer === 'global' ? 'global' : args.layer === 'user' ? 'user' : 'project';
      const rel = categoryPath(layer, ctx.projectName, category);
      const abs = join(ctx.memoryRoot, rel);

      try {
        const files = (await readdir(abs)).filter(f => f.endsWith('.md'));
        if (!files.length) {
          return { content: `${rel} 是空的（还没有任何记忆）` };
        }
        const lines: string[] = [`${rel} 下共 ${files.length} 条：`];
        for (const f of files.slice(0, 30)) {
          try {
            const raw = await readFile(join(abs, f), 'utf8');
            const e = parseMemoryFile(raw, f);
            lines.push(`- [${e.type}] ${e.title}${e.applicability ? `（适用：${e.applicability}）` : ''}`);
          } catch {
            lines.push(`- ${f}（解析失败）`);
          }
        }
        if (files.length > 30) lines.push(`…还有 ${files.length - 30} 条未列出`);
        return { content: lines.join('\n') };
      } catch {
        return { content: `${rel} 目录不存在（还没有该类记忆）` };
      }
    },
  };
}

/**
 * write_memory —— 写记忆（只有蒸馏有权限）
 */
export function createWriteTool(ctx: MemoryToolContext): Tool {
  return {
    def: {
      name: 'write_memory',
      description:
        '写入一条新记忆。**必须先用 search_memory 确认不是重复**。\n' +
        'sources 里的 content 必须逐字复制原文，不许改写。\n' +
        'applicability 必填——写不出适用条件说明这条不该记。',
      parameters: {
        type: 'object',
        properties: {
          type: {
            type: 'string',
            enum: CATEGORY_CHAIN.map(c => c.key),
            description: '九类之一。判定链：' + CATEGORY_CHAIN.map((c, i) => `${i + 1}.${c.question}→${c.key}`).join(' '),
          },
          layer: { type: 'string', enum: ['global', 'project', 'user'], description: '换了项目还成立用 global，关于用户本人用 user，否则 project' },
          title: { type: 'string', description: '一句话标题，40 字以内' },
          conclusion: { type: 'string', description: '结论正文，一到三句' },
          applicability: { type: 'string', description: '适用条件（必填）' },
          sources: {
            type: 'array',
            description: '原文依据，至少一条',
            items: {
              type: 'object',
              properties: {
                at: { type: 'string', description: '日期 YYYY-MM-DD' },
                speaker: { type: 'string', enum: ['user', 'agent', 'external'] },
                content: { type: 'string', description: '逐字原文' },
              },
              required: ['content'],
            },
          },
          claimKey: { type: 'string', description: '可选，同 key 才可能冲突' },
        },
        required: ['type', 'title', 'conclusion', 'applicability', 'sources'],
      },
    },
    async run(args): Promise<ToolResult> {
      const type = String(args.type ?? '');
      if (!findCategory(type)) {
        return { content: `错误：未知类别「${type}」`, isError: true };
      }
      const title = String(args.title ?? '').trim();
      const conclusion = String(args.conclusion ?? '').trim();
      const applicability = String(args.applicability ?? '').trim();
      if (!title || !conclusion) {
        return { content: '错误：title 与 conclusion 不能为空', isError: true };
      }
      if (!applicability) {
        return { content: '错误：applicability 必填。写不出适用条件说明这条不该记。', isError: true };
      }
      const srcs = Array.isArray(args.sources) ? args.sources : [];
      if (!srcs.length) {
        return { content: '错误：sources 至少一条（原文依据）', isError: true };
      }

      const sources = srcs
        .filter((s): s is Record<string, unknown> => !!s && typeof s === 'object')
        .map(s => ({
          at: String(s.at ?? new Date().toISOString().slice(0, 10)),
          speaker: (s.speaker === 'agent' || s.speaker === 'external' ? s.speaker : 'user') as 'user' | 'agent' | 'external',
          content: String(s.content ?? ''),
        }))
        .filter(s => s.content.trim());

      if (!sources.length) {
        return { content: '错误：sources 里的 content 不能为空', isError: true };
      }

      const layer = (args.layer === 'global' ? 'global' : args.layer === 'user' ? 'user' : ctx.defaultLayer ?? 'project') as 'global' | 'project';
      const today = new Date().toISOString().slice(0, 10);

      try {
        const r = await writeDistilledItem({
          type: type as any,
          layer,
          title,
          conclusion,
          applicability,
          sources,
          claimKey: args.claimKey ? String(args.claimKey) : undefined,
        }, 70, {
          memoryRoot: ctx.memoryRoot,
          projectName: ctx.projectName,
          today,
        });
        if (!r.ok) {
          return { content: `写入失败：${r.reason ?? '未知原因'}`, isError: true };
        }
        return {
          content: r.action === 'created'
            ? `已写入：${r.path}`
            : r.action === 'appended'
              ? `已追加到已有条目：${r.path}`
              : `跳过写入：${r.reason ?? ''}`,
        };
      } catch (e) {
        return { content: `写入异常：${String(e).slice(0, 200)}`, isError: true };
      }
    },
  };
}

/** 一次性创建全部四个工具 */
export function createMemoryTools(ctx: MemoryToolContext): Tool[] {
  return [
    createSearchTool(ctx),
    createReadTool(ctx),
    createListTool(ctx),
    createWriteTool(ctx),
  ];
}

/** 蒸馏预设：全部四个（含写） */
export const DISTILL_TOOL_WHITELIST = ['search_memory', 'read_memory', 'list_memory', 'write_memory'];
/** 审计预设：没有写权限 */
export const AUDIT_TOOL_WHITELIST = ['search_memory', 'read_memory', 'list_memory'];
