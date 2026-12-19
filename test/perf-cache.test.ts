import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getIndex } from '../src/dsh/resolvers.js';
import { gateFlashbackQuick } from '../src/dsh/flashback-recall.js';
import { installSessionTools } from '../src/dsh/adapter.js';
import { attachDshBridge } from '../src/dsh/bridge.js';
import type { DshBridgeHost } from '../src/dsh/bridge.js';

const dirs: string[] = [];
afterEach(async () => { while (dirs.length) await rm(dirs.pop() as string, { recursive: true, force: true }); });
async function root(): Promise<string> { const d = await mkdtemp(join(tmpdir(), 'aimem-perf-')); dirs.push(d); return d; }
const md = (id: string, conclusion: string) => '---\nid: ' + id + '\ntype: state\nstatus: active\ntrust: user_stated\nimportance: 0.7\ncreated: 2026-11-30\nupdated: 2026-11-30\n---\n\n# ' + id + '\n\n## 重要结论\n' + conclusion + '\n';

describe('索引缓存：文件签名没变就复用内存实例', () => {
  it('同根两次 getIndex 返回同一 FtsIndex 对象', async () => {
    const r = await root();
    const dir = join(r, 'global', 'state');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'm1.md'), md('m1', '结论m1'), 'utf8');
    const a = await getIndex(r);
    const b = await getIndex(r);
    expect(a.fts).toBe(b.fts);
    expect(a.store).toBe(b.store);
  });

  it('文件变化后 getIndex 重建（返回新对象，内容更新）', async () => {
    const r = await root();
    const dir = join(r, 'global', 'state');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'm1.md'), md('m1', '旧结论'), 'utf8');
    const a = await getIndex(r);
    await writeFile(join(dir, 'm2.md'), md('m2', '新结论'), 'utf8');
    const b = await getIndex(r);
    expect(b.fts).not.toBe(a.fts);
    expect(b.store.getById('m2')).toBeDefined();
  });
});

describe('gateFlashbackQuick：不需要词汇表的快速拦截', () => {
  it('空消息与功能句表 → 拦截；其余放行', () => {
    expect(gateFlashbackQuick('')).toBe('空消息');
    expect(gateFlashbackQuick('   ')).toBe('空消息');
    expect(gateFlashbackQuick('好')).toBe('功能句表命中');
    expect(gateFlashbackQuick('按你的思路来')).toBe('功能句表命中');
    expect(gateFlashbackQuick('买什么背包比较好')).toBeNull();
  });
});

describe('disposer：可注销注册，热重载不叠加', () => {
  it('installSessionTools 的 dispose 调每个 register/context 返回的 disposer', () => {
    const regDisposers: Array<ReturnType<typeof vi.fn>> = [];
    const ctxDisposers: Array<ReturnType<typeof vi.fn>> = [];
    const ctx = {
      tools: { register: () => { const d = vi.fn(); regDisposers.push(d); return d; } },
      systemPrompt: { context: () => { const d = vi.fn(); ctxDisposers.push(d); return d; } },
    };
    const deps = {
      recall: { wordSearch: async () => [], mixedSearch: async () => [], hardRead: async () => undefined },
      resolver: { resolve: async () => [] },
      write: async () => ({ ok: true }),
      sessionId: 's1',
      flashbackCards: async () => ({ cards: [] }),
    };
    const r = installSessionTools(ctx as never, deps as never);
    expect(regDisposers).toHaveLength(4);
    expect(ctxDisposers).toHaveLength(1);
    r.dispose();
    for (const d of [...regDisposers, ...ctxDisposers]) expect(d).toHaveBeenCalledTimes(1);
  });

  it('attachDshBridge 的 dispose 调 onPreStep/onStepEnd 返回的 disposer', async () => {
    const preDisp = vi.fn();
    const endDisp = vi.fn();
    const host = {
      ctx: { tools: { register: () => vi.fn() }, systemPrompt: { context: () => vi.fn() } },
      getSessionId: () => 's1',
      getSessionMessages: () => [],
      onPreStep: () => preDisp,
      onStepEnd: () => endDisp,
    } as unknown as DshBridgeHost;
    const r = await root();
    const br = attachDshBridge(host, { memoryRoot: r, write: async () => ({ ok: true }) });
    br.dispose();
    expect(preDisp).toHaveBeenCalledTimes(1);
    expect(endDisp).toHaveBeenCalledTimes(1);
  });
});