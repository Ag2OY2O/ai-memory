/**
 * DSH 会话适配层 · 三件套回忆工具（ A）
 * 工具名严格区隔：
 * 会话侧 = 词排回忆 / 混检回忆 / 硬想（本文件）
 */
import type { RecallHit, SessionToolResult, SessionToolState } from './types.js';
import { RECALL_BUDGET, readLimit } from './types.js';

/** 唯一文案源：三工具的中文说明（提示词与 schema 共用） */
export const TOOL_TEXT = {
  wordRecall: {
    name: '词排回忆',
    desc: '按关键词从记忆里找相关条目，返回标题+适用条件+结论摘要的索引卡。写记忆前先查重，每次最多用 ' + RECALL_BUDGET.wordMax + ' 次。命中第一条必须「硬想」看全文。',
  },
  mixedRecall: {
    name: '混检回忆',
    desc: '关键词+语义混合检索，用于词排回忆找不到时。每次最多用 ' + RECALL_BUDGET.mixedMax + ' 次。命中第一条必须「硬想」看全文。',
  },
  hardRecall: {
    name: '硬想',
    desc: '输入记忆 id，取出该条记忆的完整原文。索引卡只有摘要，判定「是不是同一件事」必须硬想。',
  },
} as const;

/** 生成注入到系统提示词的工具说明段（与 schema 同源） */
export function systemPromptSection(): string {
  return [
    '## 记忆工具（会话侧）',
    '- ' + TOOL_TEXT.wordRecall.name + '：' + TOOL_TEXT.wordRecall.desc,
    '- ' + TOOL_TEXT.mixedRecall.name + '：' + TOOL_TEXT.mixedRecall.desc,
    '- ' + TOOL_TEXT.hardRecall.name + '：' + TOOL_TEXT.hardRecall.desc,
  ].join('\n');
}

/** 检索依赖：8b 注入真实实现（hybridSearch + 会话历史），8a 测试可注入假实现 */
export interface RecallDeps {
  /** 词排检索：仅 BM25 通道 */
  wordSearch(query: string, topK: number): Promise<RecallHit[]>;
  /** 混检检索：BM25 + 向量 + RRF；命中带 applicability（来自检索层回填） */
  mixedSearch(query: string, topK: number): Promise<RecallHit[]>;
  /** 硬想：按 id 取全文 */
  hardRead(id: string): Promise<string | undefined>;
}

/** 把命中渲染成索引卡文本（不含全文，逼模型硬想） */
export function renderHits(hits: RecallHit[]): string {
  if (!hits.length) return '没有找到相关记忆。';
  return hits.map((h, i) => {
    const app = h.applicability ? '（适用：' + h.applicability + '）' : '';
    return (i + 1) + '. [' + h.id + '] ' + h.title + app + '：' + h.conclusion;
  }).join('\n');
}

function budgetGuard(state: SessionToolState, kind: 'word' | 'mixed'): SessionToolResult | null {
  const used = kind === 'word' ? state.wordRecallCount : state.mixedRecallCount;
  const max = kind === 'word' ? RECALL_BUDGET.wordMax : RECALL_BUDGET.mixedMax;
  if (used >= max) {
    return { content: TOOL_TEXT[kind === 'word' ? 'wordRecall' : 'mixedRecall'].name + '本轮已用 ' + used + '/' + max + ' 次，额度用完；本轮请勿再调，改用已有的记忆。', isError: true };
  }
  return null;
}

/** 词排回忆 */
export function createWordRecall(deps: RecallDeps, state: SessionToolState) {
  return {
    name: TOOL_TEXT.wordRecall.name,
    description: TOOL_TEXT.wordRecall.desc,
    async run(args: Record<string, unknown>): Promise<SessionToolResult> {
      const over = budgetGuard(state, 'word');
      if (over) return over;
      const query = String(args.query ?? '').trim();
      if (!query) return { content: '错误：query 不能为空', isError: true };
      state.wordRecallCount++;
      try {
        const topK = typeof args.topK === 'number' ? Math.max(1, Math.min(20, args.topK)) : 5;
        const hits = await deps.wordSearch(query, topK);
        return { content: renderHits(hits) };
      } catch (e) {
        return { content: '检索失败：' + String(e).slice(0, 200), isError: true };
      }
    },
  };
}

/** 混检回忆 */
export function createMixedRecall(deps: RecallDeps, state: SessionToolState) {
  return {
    name: TOOL_TEXT.mixedRecall.name,
    description: TOOL_TEXT.mixedRecall.desc,
    async run(args: Record<string, unknown>): Promise<SessionToolResult> {
      const over = budgetGuard(state, 'mixed');
      if (over) return over;
      const query = String(args.query ?? '').trim();
      if (!query) return { content: '错误：query 不能为空', isError: true };
      state.mixedRecallCount++;
      try {
        const topK = typeof args.topK === 'number' ? Math.max(1, Math.min(20, args.topK)) : 5;
        const hits = await deps.mixedSearch(query, topK);
        return { content: renderHits(hits) };
      } catch (e) {
        return { content: '检索失败：' + String(e).slice(0, 200), isError: true };
      }
    },
  };
}

/** 硬想：读全文 + 记账（state.hardReadIds）+ 读取上限校验 */
export function createHardRecall(deps: RecallDeps, state: SessionToolState) {
  return {
    name: TOOL_TEXT.hardRecall.name,
    description: TOOL_TEXT.hardRecall.desc,
    async run(args: Record<string, unknown>): Promise<SessionToolResult> {
      const id = String(args.id ?? '').trim();
      if (!id) return { content: '错误：id 不能为空', isError: true };
      const totalSearches = state.wordRecallCount + state.mixedRecallCount;
      if (state.hardReadIds.size >= readLimit(totalSearches)) {
        return { content: '本轮读取已达上限 ' + readLimit(totalSearches) + ' 条（查重 ' + totalSearches + ' 次）。请用已读到的内容判断，或下一轮再读。', isError: true };
      }
      try {
        const full = await deps.hardRead(id);
        if (full === undefined) return { content: '找不到 id 为「' + id + '」的记忆', isError: true };
        state.hardReadIds.add(id);
        return { content: full };
      } catch (e) {
        return { content: '硬想失败：' + String(e).slice(0, 200), isError: true };
      }
    },
  };
}

/** 一次性创建三件套（顺序：词排、混检、硬想） */
export function createRecallTools(deps: RecallDeps, state: SessionToolState) {
  return [createWordRecall(deps, state), createMixedRecall(deps, state), createHardRecall(deps, state)];
}
