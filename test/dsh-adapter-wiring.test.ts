import { describe, it, expect } from 'vitest';
import { installSessionTools, FLASHBACK_KIND, CONTEXT_ORDER } from '../src/dsh/adapter.js';
import type { DshHostContext, AdapterDeps } from '../src/dsh/adapter.js';
import { FlashbackDeduplicator } from '../src/dsh/index.js';

function deps(over: Partial<AdapterDeps> = {}): AdapterDeps {
  return {
    recall: {
      wordSearch: async () => [],
      mixedSearch: async () => [],
      hardRead: async () => undefined,
    },
    resolver: { resolve: async () => ['原文'] },
    write: async () => ({ ok: true, path: 'x.md', action: 'created' }),
    sessionId: 's1',
    flashbackCards: async () => ({ cards: [] }),
    ...over,
  };
}
function mockCtx() {
  const registered: Array<{ name: string; def: unknown }> = [];
  const box: { context: { order: number; provider: () => string | null } | null } = { context: null };
  const ctx: DshHostContext = {
    tools: { register: (def) => registered.push({ name: def.name, def }) },
    systemPrompt: { context: (c) => { box.context = c; } },
  };
  return { ctx, registered, getContext: () => box.context };
}

describe('DSH 接线适配器（8b 纯代码）', () => {
  it('注册四件套：词排/混检/硬想/记住', () => {
    const { ctx, registered } = mockCtx();
    const r = installSessionTools(ctx, deps());
    expect(r.registered).toEqual(['词排回忆', '混检回忆', '硬想', '记住']);
    expect(registered).toHaveLength(4);
    expect(FLASHBACK_KIND).toBe('ai-memory:flashback');
  });

  it('DSH 工具定义 output 强制，isConcurrencySafe=false（有状态）', () => {
    const { ctx, registered } = mockCtx();
    installSessionTools(ctx, deps());
    const def = registered[0].def as { output?: unknown; isConcurrencySafe?: (a: unknown) => boolean };
    expect(def.output).toBeTruthy();
    expect(def.isConcurrencySafe?.({})).toBe(false);
  });

  it('execute 调用真实 run（拿结果 text）', async () => {
    const { ctx, registered } = mockCtx();
    installSessionTools(ctx, deps({
      recall: {
        wordSearch: async () => [{ id: 'm1', title: 'T', conclusion: 'C' }],
        mixedSearch: async () => [],
        hardRead: async () => undefined,
      },
    }));
    const def = registered[0].def as { execute: (a: unknown) => Promise<{ content: string }> };
    const out = await def.execute({ query: 'x' });
    expect(out.content).toContain('m1');
  });

  it('上下文段位 150，provider 初始 null（未预热不注入）', () => {
    const { ctx, getContext } = mockCtx();
    installSessionTools(ctx, deps());
    const c = getContext()!;
    expect(c.order).toBe(CONTEXT_ORDER);
    expect(c.provider()).toBeNull();
  });

  it('warm 后 provider 返回闪回文本；内容没变返回 null 并清空', async () => {
    const { ctx, getContext } = mockCtx();
    let cards = [{ id: 'a', title: '标题', conclusion: '结论' }];
    const r = installSessionTools(ctx, deps({ flashbackCards: async () => ({ cards }) }));
    const first = await r.warm();
    expect(first).toContain('标题');
    expect(getContext()!.provider()).toContain('标题');
    const second = await r.warm();
    expect(second).toBeNull();
    expect(getContext()!.provider()).toBeNull();
    cards = [{ id: 'b', title: '新标题', conclusion: '新结论' }];
    expect(await r.warm()).toContain('新标题');
  });

  it('clearFlashback 清空缓存并重置判重，同一卡片可再次注入', async () => {
    const { ctx, getContext } = mockCtx();
    const cards = [{ id: 'a', title: '标题', conclusion: '结论' }];
    const r = installSessionTools(ctx, deps({ flashbackCards: async () => ({ cards }) }));
    expect(await r.warm()).toContain('标题');
    expect(await r.warm()).toBeNull(); // 判重命中，不重发
    r.clearFlashback();
    expect(getContext()!.provider()).toBeNull();
    expect(await r.warm()).toContain('标题'); // 判重已重置，能重新注入
  });

  it('轮次结束回调清零查重额度', () => {
    let end: (() => void) | null = null;
    const { ctx } = mockCtx();
    const r = installSessionTools(ctx, deps({ onRoundEnd: (fn) => { end = fn; } }));
    r.state.wordRecallCount = 5;
    r.state.mixedRecallCount = 2;
    r.state.hardReadIds.add('m1');
    end!();
    expect(r.state.wordRecallCount).toBe(0);
    expect(r.state.mixedRecallCount).toBe(0);
    expect(r.state.hardReadIds.size).toBe(0);
  });

  it('无 tools/context 的 ctx 不崩（渐进接入）', () => {
    const r = installSessionTools({}, deps());
    expect(r.registered).toHaveLength(4);
    expect(r.contextInstalled).toBe(false);
  });
});

describe('闪回判重独立验证', () => {
  it('同内容不重发，变了才发', () => {
    const d = new FlashbackDeduplicator();
    const c = (id: string) => ({ cards: [{ id, title: id, conclusion: 'c' }] });
    expect(d.next(c('a'))).toBeTruthy();
    expect(d.next(c('a'))).toBeNull();
    expect(d.next(c('b'))).toBeTruthy();
  });
});
