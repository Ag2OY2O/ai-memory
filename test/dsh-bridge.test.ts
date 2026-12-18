import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attachDshBridge } from '../src/dsh/index.js';
import type { DshBridgeHost } from '../src/dsh/index.js';
import { beginMaintenance, endMaintenance, setMaintenanceMemory, bufferPath, bufferInput, takeBufferedInput } from '../src/core/config/maintenance.js';

const dirs: string[] = [];
afterEach(async () => { while (dirs.length) await rm(dirs.pop() as string, { recursive: true, force: true }); });
async function root(): Promise<string> { const d = await mkdtemp(join(tmpdir(), 'aimem-bridge-')); dirs.push(d); return d; }

function mockHost() {
  const registered: string[] = [];
  const hooks: { pre: Array<() => Promise<void>>; end: Array<() => void> } = { pre: [], end: [] };
  let ctxRef: { order: number; provider: () => string | null } | null = null;
  const host: DshBridgeHost = {
    ctx: {
      tools: { register: (def) => registered.push(def.name) },
      systemPrompt: { context: (c) => { ctxRef = c; } },
    },
    getSessionId: () => 's1',
    getSessionMessages: () => [{ index: 12, role: 'user', content: '原文' }],
    onPreStep: (fn) => hooks.pre.push(fn),
    onStepEnd: (fn) => hooks.end.push(fn),
  };
  return { host, registered, hooks, getCtx: () => ctxRef };
}

describe('维护缓冲（ocr 复审回归）', () => {
  it('写回/取出保留 index，去重键不失效', async () => {
    const r = await root();
    const plugin = join(r, 'plugin');
    await bufferInput(plugin, { sessionId: 's1', index: 7, kind: 'session-message', text: 'hi' });
    const items = await takeBufferedInput(plugin);
    expect(items).toHaveLength(1);
    expect(items[0].index).toBe(7);
    expect(items[0].sessionId).toBe('s1');
  });
});

describe('宿主桥接（迁新内核后挂载即可）', () => {
  it('一次性注册四件套 + 挂两个钩子', async () => {
    const r = await root();
    const dir = join(r, 'global', 'state');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'm1.md'), '---\nid: m1\ntype: state\nstatus: active\ntrust: user_stated\nimportance: 0.8\ncreated: 2026-11-30\nupdated: 2026-11-30\n---\n\n# m1\n\n## 重要结论\n测试\n', 'utf8');
    const { host, registered, hooks } = mockHost();
    const result = attachDshBridge(host, { memoryRoot: r, write: async () => ({ ok: true }) });
    expect(registered).toEqual(['词排回忆', '混检回忆', '硬想', '记住']);
    expect(hooks.pre).toHaveLength(1);
    expect(hooks.end).toHaveLength(1);
    await hooks.pre[0]();
    hooks.end[0]();
    expect(result.install.state.wordRecallCount).toBe(0);
  });

  it('非 user 轮 / 空会话不闪回且清空注入缓存（ocr 回归）', async () => {
    const r = await root();
    const dir = join(r, 'global', 'state');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'm1.md'), '---\nid: m1\ntype: state\nstatus: active\ntrust: user_stated\nimportance: 0.8\ncreated: 2026-11-30\nupdated: 2026-11-30\n---\n\n# m1\n\n## 重要结论\n测试\n', 'utf8');
    const { host, hooks, getCtx } = mockHost();
    attachDshBridge(host, { memoryRoot: r, write: async () => ({ ok: true }) });
    await hooks.pre[0](); // user 轮
    host.getSessionMessages = () => [{ index: 13, role: 'assistant', content: '回复' }];
    await hooks.pre[0](); // 非 user 轮 → clearFlashback
    expect(getCtx()!.provider()).toBeNull();
    host.getSessionMessages = () => [];
    await hooks.pre[0](); // 空会话 → clearFlashback
    expect(getCtx()!.provider()).toBeNull();
  });

  it('维护中：pre-step 暂存输入且不注入', async () => {
    const r = await root();
    const plugin = join(r, 'plugin'); await mkdir(plugin, { recursive: true });
    const { host, hooks } = mockHost();
    const result = attachDshBridge(host, { memoryRoot: r, pluginDir: plugin, write: async () => ({ ok: true }) });
    await beginMaintenance(plugin, 'test');
    await hooks.pre[0]();
    expect(await readFile(bufferPath(plugin), 'utf8')).toContain('原文');
    expect(await result.install.warm()).toBeNull();
    await endMaintenance(plugin);
    setMaintenanceMemory(false);
  });

  it('维护期间同一条消息只暂存一次（ocr 回归）', async () => {
    const r = await root();
    const plugin = join(r, 'plugin'); await mkdir(plugin, { recursive: true });
    const { host, hooks } = mockHost();
    attachDshBridge(host, { memoryRoot: r, pluginDir: plugin, write: async () => ({ ok: true }) });
    await beginMaintenance(plugin, 'test');
    await hooks.pre[0]();
    await hooks.pre[0]();
    const raw = await readFile(bufferPath(plugin), 'utf8');
    expect(raw.trim().split('\n').filter(Boolean)).toHaveLength(1);
    await endMaintenance(plugin);
    setMaintenanceMemory(false);
  });

  it('递交回调抛错：输入写回缓冲并记 warn（ocr 回归）', async () => {
    const r = await root();
    const plugin = join(r, 'plugin'); await mkdir(plugin, { recursive: true });
    const { host, hooks } = mockHost();
    host.onResumeBuffered = () => { throw new Error('boom'); };
    attachDshBridge(host, { memoryRoot: r, pluginDir: plugin, write: async () => ({ ok: true }) });
    await beginMaintenance(plugin, 'test');
    await hooks.pre[0]();
    await endMaintenance(plugin);
    setMaintenanceMemory(false);
    await hooks.pre[0]();
    expect(await readFile(bufferPath(plugin), 'utf8')).toContain('原文');
    expect(await readFile(join(r, '.important-log.jsonl'), 'utf8')).toContain('递交失败');
  });

  it('解锁后：预存输入交还宿主', async () => {
    const r = await root();
    const plugin = join(r, 'plugin'); await mkdir(plugin, { recursive: true });
    const received: Array<{ text: string }> = [];
    const { host, hooks } = mockHost();
    host.onResumeBuffered = (items) => { received.push(...items); };
    attachDshBridge(host, { memoryRoot: r, pluginDir: plugin, write: async () => ({ ok: true }) });
    await beginMaintenance(plugin, 'test');
    await hooks.pre[0]();
    await endMaintenance(plugin);
    setMaintenanceMemory(false);
    await hooks.pre[0]();
    expect(received).toHaveLength(1);
    expect(received[0].text).toBe('原文');
  });

  it('无递交回调：输入保留并记 warn 日志', async () => {
    const r = await root();
    const plugin = join(r, 'plugin'); await mkdir(plugin, { recursive: true });
    const { host, hooks } = mockHost();
    attachDshBridge(host, { memoryRoot: r, pluginDir: plugin, write: async () => ({ ok: true }) });
    await beginMaintenance(plugin, 'test');
    await hooks.pre[0]();
    await endMaintenance(plugin);
    setMaintenanceMemory(false);
    await hooks.pre[0]();
    const log = await readFile(join(r, '.important-log.jsonl'), 'utf8');
    expect(log).toContain('预存输入已保留待递交');
  });

  it('dispose 后 stepEnd 不再动', async () => {
    const r = await root();
    const { host, hooks } = mockHost();
    const result = attachDshBridge(host, { memoryRoot: r, write: async () => ({ ok: true }) });
    result.install.state.wordRecallCount = 5;
    result.dispose();
    hooks.end[0]();
    expect(result.install.state.wordRecallCount).toBe(5);
  });
});
