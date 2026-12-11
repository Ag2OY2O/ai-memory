import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  FLASHBACK_SOURCE_KIND, FLASHBACK_KIND, SECTION_ORDER, CONTEXT_ORDER,
  MAX_FLASHBACK_CARDS, MAX_MOOD_CHARS, fingerprint, moodText, renderFlashback,
  FlashbackDeduplicator, TOOL_TEXT, systemPromptSection, renderHits,
  RECALL_BUDGET, readLimit, newSessionToolState, fallbackTitle, TITLE_LIMIT,
  createRecallTools, checkSync, checkAsync, renderFindings, isPlaceholderApplicability,
  normalize, createRememberTool, INTERCEPTOR_TEXT,
  installFormatTemplate, FORMAT_FILENAME, FORMAT_TEMPLATE,
} from '../src/dsh/index.js';
import type { RecallHit, RememberArgs, SessionToolState, RecallDeps, RememberDeps } from '../src/dsh/index.js';
import { parseMemoryFile, serializeMemory } from '../src/core/store/markdown.js';
import type { MemoryEntry } from '../src/core/types/index.js';

const dirs: string[] = [];
async function tmpRoot(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'aimem-dsh-'));
  dirs.push(d);
  return d;
}
afterEach(async () => {
  while (dirs.length) {
    const d = dirs.pop() as string;
    await rm(d, { recursive: true, force: true });
  }
});

const card = (id: string) => ({ id, title: '标题' + id, conclusion: '结论' + id });

describe('闪回通道（ B）', () => {
  it('source kind 自有且与运行时上下文区分', () => {
    expect(FLASHBACK_SOURCE_KIND).toBe('ai-memory:flashback');
    expect(FLASHBACK_KIND).toBe(FLASHBACK_SOURCE_KIND);
    expect(FLASHBACK_KIND).not.toBe('runtime-context');
  });

  it('段位固定：section 700 / context 150，不撞框架预留段', () => {
    expect(SECTION_ORDER).toBe(700);
    expect(CONTEXT_ORDER).toBe(150);
  });

  it('内容指纹：同文本同指纹，不同文本不同指纹', () => {
    expect(fingerprint('abc')).toBe(fingerprint('abc'));
    expect(fingerprint('abc')).not.toBe(fingerprint('abd'));
  });

  it('心情前缀截断到 40 字，空值返回空串', () => {
    expect(moodText(undefined)).toBe('');
    const long = '很'.repeat(50);
    expect(moodText({ kind: 'focused', text: long })).toHaveLength(MAX_MOOD_CHARS);
  });

  it('闪回卡上限 6 张', () => {
    const text = renderFlashback({ cards: Array.from({ length: 10 }, (_, i) => card(String(i))) });
    expect(text.split('\n').filter(l => l.startsWith('- ')).length).toBe(MAX_FLASHBACK_CARDS);
  });

  it('空输入渲染为空串', () => {
    expect(renderFlashback({ cards: [] })).toBe('');
  });

  it('内容没变返回 null（不制造新消息），变了才返回新文本', () => {
    const d = new FlashbackDeduplicator();
    const first = d.next({ cards: [card('a')] });
    expect(first).toBeTruthy();
    expect(d.next({ cards: [card('a')] })).toBeNull();
    expect(d.next({ cards: [card('b')] })).toBeTruthy();
  });

  it('reset 后重新接受相同内容', () => {
    const d = new FlashbackDeduplicator();
    d.next({ cards: [card('a')] });
    d.reset();
    expect(d.next({ cards: [card('a')] })).toBeTruthy();
  });
});

describe('三件套工具（ A）', () => {
  const hits: RecallHit[] = [
    { id: 'm1', title: '标题一', conclusion: '结论一', applicability: '适用A' },
    { id: 'm2', title: '标题二', conclusion: '结论二' },
  ];
  const deps: RecallDeps = {
    wordSearch: async () => hits,
    mixedSearch: async () => hits,
    hardRead: async (id) => id === 'm1' ? '全文一' : undefined,
  };

  it('工具名严格：会话侧三件套 ≠ 蒸馏侧 search_memory', () => {
    const names = createRecallTools(deps, newSessionToolState()).map(t => t.name);
    expect(names).toEqual(['词排回忆', '混检回忆', '硬想']);
    expect(names).not.toContain('search_memory');
    expect(names).not.toContain('关键词查重');
  });

  it('schema 与提示词同源：文案常量同时出现在两者', () => {
    const t = createRecallTools(deps, newSessionToolState())[0];
    const prompt = systemPromptSection();
    expect(t.description).toContain(TOOL_TEXT.wordRecall.desc);
    expect(prompt).toContain(TOOL_TEXT.wordRecall.name);
    expect(prompt).toContain(TOOL_TEXT.wordRecall.desc);
  });

  it('查询为空报错且不计额度', async () => {
    const s = newSessionToolState();
    const t = createRecallTools(deps, s)[0];
    const r = await t.run({ query: '' });
    expect(r.isError).toBe(true);
    expect(s.wordRecallCount).toBe(0);
  });

  it('词排额度用满后拒绝（≤8）', async () => {
    const s = newSessionToolState();
    const t = createRecallTools(deps, s)[0];
    for (let i = 0; i < RECALL_BUDGET.wordMax; i++) await t.run({ query: 'q' });
    expect(s.wordRecallCount).toBe(RECALL_BUDGET.wordMax);
    const r = await t.run({ query: 'q' });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('额度用完');
  });

  it('混检额度独立（≤3），不与词排互相影响', async () => {
    const s = newSessionToolState();
    const [w, m] = createRecallTools(deps, s);
    for (let i = 0; i < RECALL_BUDGET.wordMax; i++) await w.run({ query: 'q' });
    const r = await m.run({ query: 'q' });
    expect(r.isError).toBeFalsy();
    expect(s.mixedRecallCount).toBe(1);
  });

  it('命中渲染成索引卡（含 id 供硬想），不含全文', () => {
    const text = renderHits(hits);
    expect(text).toContain('[m1]');
    expect(text).not.toContain('全文一');
  });

  it('硬想：读全文、记账、读取上限 = max(2, floor(查重×1.5))', async () => {
    const s = newSessionToolState();
    s.wordRecallCount = 1; // 上限 max(2,1)=2
    const [, , hard] = createRecallTools(deps, s);
    const r = await hard.run({ id: 'm1' });
    expect(r.content).toBe('全文一');
    expect(s.hardReadIds.has('m1')).toBe(true);
  });

  it('读取上限拒绝超额', async () => {
    const s = newSessionToolState();
    s.wordRecallCount = 1;
    s.hardReadIds.add('a'); s.hardReadIds.add('b');
    const [, , hard] = createRecallTools(deps, s);
    const r = await hard.run({ id: 'm1' });
    expect(r.isError).toBe(true);
    expect(readLimit(1)).toBe(2);
  });

  it('硬想 id 不存在返回错误', async () => {
    const [, , hard] = createRecallTools(deps, newSessionToolState());
    const r = await hard.run({ id: 'ghost' });
    expect(r.isError).toBe(true);
  });
});

describe('「记住」工具 + 七项拦截（）', () => {
  function readyState(): SessionToolState {
    const s = newSessionToolState();
    s.formatRead = true;
    s.wordRecallCount = 1;
    s.hardReadIds.add('m1');
    return s;
  }
  const goodArgs: RememberArgs = {
    type: 'convention', conclusion: '提交用 dsh 身份', applicability: '提交 git 时',
    pointers: [{ session: 's1', msg: [12, 13], quote: '提交时用 dsh' }],
    layer: 'project',
  };
  function makeDeps(): RememberDeps {
    return {
      resolvePointers: async () => ['原文引用'],
      write: async () => ({ ok: true, path: 'projects/p/convention/x.md', action: 'created' }),
    };
  }

  it('工具名是「记住」，不在蒸馏四件套里', () => {
    const t = createRememberTool(makeDeps(), readyState(), 's1');
    expect(t.name).toBe('记住');
  });

  it('全通过时写入成功', async () => {
    const t = createRememberTool(makeDeps(), readyState(), 's1');
    const r = await t.run(goodArgs as unknown as Record<string, unknown>);
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('已记住');
  });

  it('缺流程逐条列出怎么补，不是「错误：不合规」', async () => {
    const t = createRememberTool(makeDeps(), newSessionToolState(), 's1');
    const r = await t.run(goodArgs as unknown as Record<string, unknown>);
    expect(r.isError).toBe(true);
    expect(r.content).toContain('还差 ');
    expect(r.content).toContain(INTERCEPTOR_TEXT['format-read']);
    expect(r.content).toContain(INTERCEPTOR_TEXT['dedup-done']);
    expect(r.content).toContain(INTERCEPTOR_TEXT['hard-read-done']);
  });

  it('applicability 占位词被拦（无/通用/none）', () => {
    for (const v of ['无', '通用', 'none', 'N/A', ' ']) expect(isPlaceholderApplicability(v)).toBe(true);
    expect(isPlaceholderApplicability('提交 git 时')).toBe(false);
    const findings = checkSync({ ...goodArgs, applicability: '无' }, readyState());
    expect(findings.find(f => f.id === 'applicability')?.ok).toBe(false);
  });

  it('多句结论被单文件单结论拦截', () => {
    const findings = checkSync({ ...goodArgs, conclusion: '结论一。结论二。' }, readyState());
    expect(findings.find(f => f.id === 'single-conclusion')?.ok).toBe(false);
  });

  it('证据指针无效被拦', async () => {
    const deps = makeDeps();
    deps.resolvePointers = async () => [];
    const t = createRememberTool(deps, readyState(), 's1');
    const r = await t.run(goodArgs as unknown as Record<string, unknown>);
    expect(r.isError).toBe(true);
    expect(r.content).toContain(INTERCEPTOR_TEXT['pointer-valid']);
  });

  it('同 claimKey 异结论被拦（走审判不直写）', async () => {
    const deps = makeDeps();
    deps.hasClaimKeyConflict = async () => true;
    const t = createRememberTool(deps, readyState(), 's1');
    const r = await t.run({ ...goodArgs, claimKey: 'k1' } as unknown as Record<string, unknown>);
    expect(r.isError).toBe(true);
    expect(r.content).toContain(INTERCEPTOR_TEXT['claimkey-conflict']);
  });

  it('同一件事又一证据 → 走 append 分支，不拒绝', async () => {
    const deps = makeDeps();
    deps.write = async () => ({ ok: true, path: 'projects/p/convention/x.md', action: 'appended' });
    const t = createRememberTool(deps, readyState(), 's1');
    const r = await t.run(goodArgs as unknown as Record<string, unknown>);
    expect(r.content).toContain('已追加证据');
  });

  it('默认值：layer=project / claimBasis=inferred / title 截 14 字', () => {
    const n = normalize({ ...goodArgs, title: undefined }, ['原文']);
    expect(n.layer).toBe('project');
    expect(n.claimBasis).toBe('inferred');
    expect(n.title.length).toBeLessThanOrEqual(TITLE_LIMIT);
    expect(n.sessionId).toBe('s1');
    expect(fallbackTitle('一二三四五六七八九十十一十二三四五六').length).toBe(TITLE_LIMIT);
  });

  it('claimBasis 显式升级 stated/verified', () => {
    expect(normalize({ ...goodArgs, claimBasis: 'verified' }, ['原文']).claimBasis).toBe('verified');
  });

  it('checkAsync 输出两项异步检查', async () => {
    const f = await checkAsync(goodArgs, [['原文']], false);
    expect(f.map(x => x.id)).toEqual(['pointer-valid', 'claimkey-conflict']);
    expect(f.every(x => x.ok)).toBe(true);
  });

  it('renderFindings 只列未通过项', () => {
    const text = renderFindings([
      { id: 'format-read', ok: true },
      { id: 'dedup-done', ok: false },
    ]);
    expect(text).not.toContain(INTERCEPTOR_TEXT['format-read']);
    expect(text).toContain(INTERCEPTOR_TEXT['dedup-done']);
  });
});

describe('范本（）', () => {
  it('范本只放结构，边界规则不在范本里（归工具描述）', () => {
    expect(FORMAT_TEMPLATE).toContain('frontmatter');
    expect(FORMAT_TEMPLATE).toContain('## 会话原文');
    expect(FORMAT_TEMPLATE).not.toContain('边界规则：');
  });

  it('范本无多余反斜杠转义', () => {
    expect(FORMAT_TEMPLATE).not.toContain('\\"');
  });

  it('幂等：重复安装不覆盖已存在范本', async () => {
    const root = await tmpRoot();
    const a = await installFormatTemplate(root);
    expect(a.created).toBe(true);
    const b = await installFormatTemplate(root);
    expect(b.created).toBe(false);
    const raw = await readFile(join(root, FORMAT_FILENAME), 'utf8');
    expect(raw).toContain('# 标题');
  });
});

describe('source pointer range 字段（ C）', () => {
  it('serialize/parse 往返保留 range + session + at', () => {
    const entry: MemoryEntry = {
      id: 'm1', type: 'user', status: 'active', trust: 'user_stated',
      title: '标题', conclusion: '结论',
      sources: [{ at: '2026-11-26', speaker: 'user', session: 's1', range: 'msg 12~15', content: '原文' }],
      created: '2026-11-26', updated: '2026-11-26',
    };
    const raw = serializeMemory(entry);
    expect(raw).toContain('range="msg 12~15"');
    const back = parseMemoryFile(raw, 'm1');
    expect(back.sources[0].range).toBe('msg 12~15');
    expect(back.sources[0].session).toBe('s1');
  });

  it('旧记忆无 range 时解析为 undefined（向后兼容）', () => {
    const raw = '---\nid: m1\n---\n# T\n\n## 重要结论\nC\n\n## 会话原文\n<source at="2026-11-26" speaker="user">\n    原文\n</source>\n';
    expect(parseMemoryFile(raw, 'm1').sources[0].range).toBeUndefined();
  });
});
