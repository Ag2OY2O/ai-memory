import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionResolver, createRecallDeps, createFlashbackCards } from '../src/dsh/index.js';

const dirs: string[] = [];
afterEach(async () => { while (dirs.length) await rm(dirs.pop() as string, { recursive: true, force: true }); });
async function root(): Promise<string> { const d = await mkdtemp(join(tmpdir(), 'aimem-res-')); dirs.push(d); return d; }
const md = (id: string) => '---\nid: ' + id + '\ntype: state\nstatus: active\ntrust: user_stated\nimportance: 0.7\ncreated: 2026-11-30\nupdated: 2026-11-30\n---\n\n# ' + id + '\n\n## 重要结论\n结论' + id + '\n';

describe('证据指针回查（）', () => {
  const msgs = [
    { index: 12, role: 'user', content: '明晚夜班前提醒我吃香蕉' },
    { index: 13, role: 'assistant', content: '好，提醒你' },
  ];
  it('按序号取真实原文 + 角色前缀', async () => {
    const r = createSessionResolver(msgs);
    const out = await r.resolve({ session: 's1', msg: [12, 13] });
    expect(out[0]).toBe('user: 明晚夜班前提醒我吃香蕉');
    expect(out[1]).toContain('assistant');
  });
  it('序号不存在抛错', async () => {
    await expect(createSessionResolver(msgs).resolve({ session: 's1', msg: [99] })).rejects.toThrow('不存在');
  });
  it('quote 不匹配抛错（防序号错位）', async () => {
    await expect(createSessionResolver(msgs).resolve({ session: 's1', msg: [12], quote: '完全不相干' })).rejects.toThrow('quote');
  });
  it('quote 匹配通过', async () => {
    const out = await createSessionResolver(msgs).resolve({ session: 's1', msg: [12], quote: '吃香蕉' });
    expect(out).toHaveLength(1);
  });
});

describe('真实检索依赖（hybridSearch 接线）', () => {
  it('hardRead 按 id 取全文；不存在返回 undefined', async () => {
    const r = await root();
    const dir = join(r, 'projects', 'p', 'state');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'm1.md'), md('m1'), 'utf8');
    const deps = createRecallDeps(r);
    expect(await deps.hardRead('m1')).toContain('结论m1');
    expect(await deps.hardRead('ghost')).toBeUndefined();
  });
  it('wordSearch 命中真实记忆', async () => {
    const r = await root();
    const dir = join(r, 'projects', 'p', 'state');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'm1.md'), md('m1'), 'utf8');
    const hits = await createRecallDeps(r).wordSearch('结论m1', 5);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].id).toBeTruthy();
  });
});

describe('闪回取卡（真实记忆库）', () => {
  it('只取 active，按重要度降序，≤6 张', async () => {
    const r = await root();
    const dir = join(r, 'global', 'state');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'm1.md'), md('m1').replace('0.7', '0.9'), 'utf8');
    await writeFile(join(dir, 'm2.md'), md('m2').replace('0.7', '0.4'), 'utf8');
    await writeFile(join(dir, 'm3.md'), md('m3').replace('status: active', 'status: archived'), 'utf8');
    const ctx = await createFlashbackCards(r)();
    expect(ctx.cards.length).toBe(2);
    expect(ctx.cards[0].id).toBe('m1');
    expect(ctx.cards[0].title.length).toBeLessThanOrEqual(14);
  });
});
