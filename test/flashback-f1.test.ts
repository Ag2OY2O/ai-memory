import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  gateFlashback, FlashbackThrottle, FLASHBACK_TIERS, DEFAULT_FLASHBACK_CONFIG,
  isFunctionalMessage, tierOf,
} from '../src/dsh/flashback-recall.js';
import { createFlashbackCards } from '../src/dsh/resolvers.js';

const dirs: string[] = [];
afterEach(async () => { while (dirs.length) await rm(dirs.pop() as string, { recursive: true, force: true }); });
async function root(): Promise<string> { const d = await mkdtemp(join(tmpdir(), 'aimem-f1-')); dirs.push(d); return d; }
const md = (id: string, conclusion: string) => '---\nid: ' + id + '\ntype: state\nstatus: active\ntrust: user_stated\nimportance: 0.7\ncreated: 2026-11-30\nupdated: 2026-11-30\n---\n\n# ' + id + '\n\n## 重要结论\n' + conclusion + '\n';

describe('F1 不注入判定 + 消息切分', () => {
  const vocab = new Set(['换', '回来', '记忆', '插件', '结论', 'changelog']);

  it('功能句表三类全部拦截', () => {
    for (const s of ['好', '行', '我觉得可以', '干得不错', '你怎么这么笨', '按你的思路来', '收到']) {
      expect(isFunctionalMessage(s)).toBe(true);
      expect(gateFlashback({ message: s, vocab }).inject).toBe(false);
    }
  });

  it('≤14B 只是快速预筛，不否决：命中库词照样放行', () => {
    const g = gateFlashback({ message: '换回来呢', vocab });
    expect(g.fastTrack).toBe(true);
    expect(g.inject).toBe(true);
    expect(g.reason).toBe('快速通道放行');
  });

  it('词表检测：所有 token 都不命中 → 不注入', () => {
    const g = gateFlashback({ message: '量子纠缠的哲学意义', vocab });
    expect(g.inject).toBe(false);
    expect(g.reason).toBe('无库词命中');
  });

  it('空库（vocab 为空）→ 不注入', () => {
    expect(gateFlashback({ message: '记忆插件', vocab: new Set() }).inject).toBe(false);
  });

  it('按标点切分成多个 query，且受 queryLimit 限制', () => {
    const g = gateFlashback({ message: '记忆插件怎么用？蒸馏流程是什么？审判怎么触发？', vocab });
    expect(g.inject).toBe(true);
    expect(g.queries).toEqual(['记忆插件怎么用', '蒸馏流程是什么', '审判怎么触发']);
    const limited = gateFlashback({ message: '记忆，插件，蒸馏，审判，流程', vocab, queryLimit: 2 });
    expect(limited.queries).toHaveLength(2);
  });

  it('词形归一后命中库词（Changelogs 命中 changelog）', () => {
    const g = gateFlashback({ message: 'Changelogs 怎么查', vocab });
    expect(g.inject).toBe(true);
  });
});

describe('F1 双层节流', () => {
  it('1.0 档：可闪回轮必闪、不设窗口', () => {
    const t = new FlashbackThrottle({ ...DEFAULT_FLASHBACK_CONFIG, tier: 1 }, () => 0.99);
    for (let i = 0; i < 20; i++) expect(t.decide(true)).toBe(true);
  });

  it('拦截轮不计窗口', () => {
    const t = new FlashbackThrottle(DEFAULT_FLASHBACK_CONFIG, () => 0);
    for (let i = 0; i < 10; i++) expect(t.decide(false)).toBe(false);
    expect(t.progress).toEqual({ round: 0, flash: 0 });
  });

  it('0.68 档上限：8 轮最多 6 次', () => {
    const t = new FlashbackThrottle(DEFAULT_FLASHBACK_CONFIG, () => 0);
    const flashes = Array.from({ length: 8 }, () => t.decide(true)).filter(Boolean).length;
    expect(flashes).toBe(6);
  });

  it('0.68 档下限：全不中时最后 3 轮前瞻强制', () => {
    const t = new FlashbackThrottle(DEFAULT_FLASHBACK_CONFIG, () => 1);
    const out = Array.from({ length: 8 }, () => t.decide(true));
    expect(out.filter(Boolean).length).toBe(3);
    expect(out.slice(0, 5)).toEqual([false, false, false, false, false]);
    expect(out.slice(5)).toEqual([true, true, true]);
  });

  it('窗口满后重置，下一窗口重新计数', () => {
    const t = new FlashbackThrottle(DEFAULT_FLASHBACK_CONFIG, () => 0);
    for (let i = 0; i < 8; i++) t.decide(true);
    expect(t.progress).toEqual({ round: 0, flash: 0 });
  });

  it('档位表参数与 DP 有效率一致（0.649 / 0.823）', () => {
    const t68 = tierOf({ ...DEFAULT_FLASHBACK_CONFIG, tier: 0.68 });
    const t86 = tierOf({ ...DEFAULT_FLASHBACK_CONFIG, tier: 0.86 });
    expect(t68).toEqual({ rate: 0.68, window: 8, max: 6, min: 3 });
    expect(t86).toEqual({ rate: 0.86, window: 14, max: 12, min: 6 });
    expect(FLASHBACK_TIERS).toHaveLength(3);
  });
});

describe('F1 端到端：createFlashbackCards 传消息检索', () => {
  it('相关消息命中索引卡；功能句返回空卡', async () => {
    const r = await root();
    const dir = join(r, 'global', 'state');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'm1.md'), md('m1', '记忆插件的蒸馏流程说明'), 'utf8');
    await writeFile(join(dir, 'm2.md'), md('m2', '完全无关的晚饭菜单'), 'utf8');
    const cards = createFlashbackCards(r, 6, { tier: 1 });
    const hit = await cards('记忆插件的蒸馏流程是什么？');
    expect(hit.cards.length).toBeGreaterThan(0);
    expect(hit.cards[0].id).toBe('m1');
    expect((await cards('好')).cards).toHaveLength(0);
    expect((await cards('量子纠缠')).cards).toHaveLength(0);
  });

  it('不传消息时退回旧路径（按 importance 取卡）', async () => {
    const r = await root();
    const dir = join(r, 'global', 'state');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'm1.md'), md('m1', '结论m1').replace('0.7', '0.9'), 'utf8');
    await writeFile(join(dir, 'm2.md'), md('m2', '结论m2').replace('0.7', '0.4'), 'utf8');
    const ctx = await createFlashbackCards(r)();
    expect(ctx.cards.length).toBe(2);
    expect(ctx.cards[0].id).toBe('m1');
  });
});