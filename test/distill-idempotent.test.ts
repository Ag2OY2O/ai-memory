import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDistill } from '../src/core/distill/engine.js';
import { fingerprintText } from '../src/core/guard/fingerprint.js';
import { clearFallbacks } from '../src/core/log.js';

/**
 * 离线模型：指向本地回环端口 9（无监听），必然立刻 ECONNREFUSED。
 * 用它保证测试**绝不**可能发出真实请求、烧掉额度。
 */
const OFFLINE_LLM = {
  source: 'custom' as const,
  baseUrl: 'http://127.0.0.1:9',
  apiKey: 'offline',
  model: 'offline-model',
  timeoutMs: 300,
};

const NOOP_RETRIEVER = { search: async () => [] };

const dirs: string[] = [];
async function tmpRoot(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'aimem-idem-'));
  dirs.push(d);
  return d;
}

/** 预置「上次已蒸馏过这段原文」的状态 */
async function seedState(dir: string, conversation: string, skippedRounds = 0): Promise<string> {
  const fp = fingerprintText(conversation);
  await writeFile(
    join(dir, '.distill-state.json'),
    JSON.stringify({ version: 1, lastFingerprint: fp, lastAt: Date.now(), skippedRounds }),
    'utf8',
  );
  return fp;
}

beforeEach(() => clearFallbacks());
afterEach(async () => {
  while (dirs.length) {
    const d = dirs.pop() as string;
    await rm(d, { recursive: true, force: true });
  }
});

describe('蒸馏指纹幂等（挂在 runDistill 总入口）', () => {
  it('原文未变：直接跳过，返回 skipped 且零 API 调用', async () => {
    const dir = await tmpRoot();
    const conversation = '用户问了一个关于记忆系统的问题，助手做了完整回答。';
    const fp = await seedState(dir, conversation);

    const res = await runDistill({
      conversation,
      projectName: '测试项目',
      today: '2026-11-22',
      memoryRoot: dir,
      llm: OFFLINE_LLM,
      retriever: NOOP_RETRIEVER,
    });

    expect(res.ok).toBe(true);
    expect(res.skipped).toBeDefined();
    expect(res.skipped?.fingerprint).toBe(fp);
    expect(res.skipped?.reason).toContain('原文未变');
    // 跳过意味着没有任何检索与模型往返
    expect(res.retrieved).toBe(0);
    expect(res.accepted).toHaveLength(0);
  });

  it('跳过时累计 skippedRounds，作为「省下的钱」的审计依据', async () => {
    const dir = await tmpRoot();
    const conversation = '同一段原文';
    await seedState(dir, conversation, 4);

    await runDistill({
      conversation,
      projectName: 'p',
      today: '2026-11-22',
      memoryRoot: dir,
      llm: OFFLINE_LLM,
      retriever: NOOP_RETRIEVER,
    });

    const st = JSON.parse(await (await import('node:fs/promises')).readFile(join(dir, '.distill-state.json'), 'utf8'));
    expect(st.skippedRounds).toBe(5);
  });

  it('原文变了：不跳过，继续走流水线', async () => {
    const dir = await tmpRoot();
    await seedState(dir, '旧的一段原文');
    const res = await runDistill({
      conversation: '这是完全不同的一段新原文',
      projectName: 'p',
      today: '2026-11-22',
      memoryRoot: dir,
      llm: OFFLINE_LLM,
      retriever: NOOP_RETRIEVER,
    });
    expect(res.skipped).toBeUndefined();
  });

  it('force=true 绕过指纹检查（人审重跑 / 评测用）', async () => {
    const dir = await tmpRoot();
    const conversation = '需要强制重跑的一段原文';
    await seedState(dir, conversation);
    const res = await runDistill({
      conversation,
      projectName: 'p',
      today: '2026-11-22',
      memoryRoot: dir,
      llm: OFFLINE_LLM,
      retriever: NOOP_RETRIEVER,
      force: true,
    });
    expect(res.skipped).toBeUndefined();
  });

  it('未给 memoryRoot 时不启用幂等（无法落盘状态），不应崩', async () => {
    const res = await runDistill({
      conversation: '无记忆根',
      projectName: 'p',
      today: '2026-11-22',
      llm: OFFLINE_LLM,
      retriever: NOOP_RETRIEVER,
    });
    expect(res.skipped).toBeUndefined();
    expect(typeof res.ok).toBe('boolean');
  });
});
