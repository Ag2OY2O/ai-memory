import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFlashbackCards, createRecallDeps } from '../src/dsh/resolvers.js';
import { renderFlashback } from '../src/dsh/flashback.js';

const dirs: string[] = [];
afterEach(async () => { while (dirs.length) await rm(dirs.pop() as string, { recursive: true, force: true }); });
async function root(): Promise<string> { const d = await mkdtemp(join(tmpdir(), 'aimem-appcard-')); dirs.push(d); return d; }
function md(id: string, conclusion: string, applicability: string): string {
  return '---\nid: ' + id + '\ntype: state\nstatus: active\ntrust: user_stated\nimportance: 0.7\napplicability: "' + applicability + '"\ncreated: 2026-11-30\nupdated: 2026-11-30\n---\n\n# ' + id + '\n\n## 重要结论\n' + conclusion + '\n';
}

describe('适用条件出现在索引卡上', () => {
  it('闪回卡携带 applicability 并渲染', async () => {
    const r = await root();
    const dir = join(r, 'global', 'state');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'm1.md'), md('m1', '记忆插件的蒸馏流程说明', '在项目里提交代码时'), 'utf8');
    const cards = createFlashbackCards(r, 6, { tier: 1 });
    const ctx = await cards('记忆插件的蒸馏流程是什么？');
    expect(ctx.cards.length).toBeGreaterThan(0);
    expect(ctx.cards[0].applicability).toBe('在项目里提交代码时');
    expect(renderFlashback(ctx)).toContain('适用：在项目里提交代码时');
  });

  it('渲染时适用条件超 20 字截断', () => {
    const text = renderFlashback({ cards: [{ id: 'x', title: '标题', conclusion: '结论', applicability: '甲'.repeat(30) }] });
    expect(text).toContain('适用：' + '甲'.repeat(20));
    expect(text).not.toContain('甲'.repeat(21));
  });

  it('旧路径（无消息按重要度）也带 applicability', async () => {
    const r = await root();
    const dir = join(r, 'global', 'state');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'm1.md'), md('m1', '结论m1', '只在测试环境使用'), 'utf8');
    const ctx = await createFlashbackCards(r)();
    expect(ctx.cards[0].applicability).toBe('只在测试环境使用');
  });

  it('工具调用（词排回忆）拿得到 applicability', async () => {
    const r = await root();
    const dir = join(r, 'global', 'state');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'm1.md'), md('m1', '记忆插件的蒸馏流程说明', '在项目里提交代码时'), 'utf8');
    const hits = await createRecallDeps(r).wordSearch('记忆插件', 5);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].applicability).toBe('在项目里提交代码时');
  });
});