#!/usr/bin/env node
/**
 * chat-memory-benchmark 接入适配器（ai-memory）
 *
 * 原生接入顺序（docs/integration.md）：
 *   1. 每个人物隔离记忆空间（memoryRoot/<persona>/）
 *   2. 按时间顺序逐回合喂入 → 蒸馏（触发策略：每 N 轮 + 日边界 + 截止前）
 *   3. 题目截止点：检索记忆 → LLM 作答 → 保存真实回答
 *   4. 题目与回答不写入后续记忆（考试隔离）
 *
 * 用法：
 *   node bench/adapter.mjs --dataset <dataset目录> --persona P01 --limit-rows 60 --limit-exams 3
 */
import { readFileSync, mkdirSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(HERE, '..');

// ── 参数 ──
const args = process.argv.slice(2);
function argOf(name, dflt) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : dflt;
}
const dataset = argOf('--dataset', '');
const dataRoot = argOf('--data-root', '');
const persona = argOf('--persona', 'P01');
const limitRows = Number(argOf('--limit-rows', 0));       // 0 = 全部
const limitExams = Number(argOf('--limit-exams', 0));     // 0 = 全部
const distillEvery = Number(argOf('--distill-every', 20)); // 每 N 轮蒸馏一次
const dryRun = args.includes('--dry-run');

if (!dataset) { console.error('需要 --dataset <dataset目录>'); process.exit(1); }

const dsDir = join(dataset, 'datasets', 'natural-timegrid-20261101-v2');
const examFile = join(dsDir, 'exam-inputs.jsonl');
const historyFile = join(dsDir, 'histories', persona + '.jsonl');
const keyFile = join(dsDir, 'review-only', 'answer-key.jsonl');

const jsonl = (p) => readFileSync(p, 'utf8').split('\n').filter(l => l.trim()).map(l => JSON.parse(l));

// ── 读题（只读本 persona 的，按 cutoff_turn 升序）──
const allExams = jsonl(examFile).filter(q => q.persona === persona)
  .sort((a, b) => a.cutoff_turn - b.cutoff_turn);
const exams = limitExams > 0 ? allExams.slice(0, limitExams) : allExams;
const history = jsonl(historyFile);
const rows = limitRows > 0 ? history.slice(0, limitRows) : history;

console.log(`人物 ${persona}：历史 ${rows.length} 轮（全 ${history.length}），本题集 ${exams.length} 题（全 ${allExams.length}）`);
console.log(`蒸馏策略：每 ${distillEvery} 轮 + 日边界 + 截止前`);

// ── 记忆空间：每人物隔离 ──
const memoryRoot = join(dataRoot, '记忆库', persona);
mkdirSync(memoryRoot, { recursive: true });

// ── 模块懒加载 ──
async function loadModules() {
  const { runDistill } = await import('../lib/core/distill/engine.js');
  const { hybridSearch } = await import('../lib/core/search/index.js');
  const { FtsIndex } = await import('../lib/core/index/fts.js');
  const { EntryStore } = await import('../lib/core/search/entry-store.js');
  const { resolveLlmConfig } = await import('../lib/core/distill/llm.js');
  const { withAccount } = await import('../lib/core/guard/index.js');
  return { runDistill, hybridSearch, FtsIndex, EntryStore, resolveLlmConfig, withAccount };
}

// 蒸馏一批对话文本
async function distillOnce(mods, conversation, today) {
  const llm = await mods.resolveLlmConfig('distill', memoryRoot);
  if (!llm) { console.log('  [蒸馏跳过] 无模型配置'); return null; }
  // retriever：空实现（喂历史阶段不做跨轮检索，省成本）
  const retriever = { async search() { return []; } };
  const r = await mods.runDistill({
    conversation, projectName: 'bench-' + persona, today,
    llm, retriever, memoryRoot,
    account: 'bench',    // 评测账独立成账，不污染蒸馏账（§1.2）
    trialTier: 'none',   // 评测跑批不审（审计成本高），成绩说明里注明
  });
  if (!r.ok) return r;
  // 【关键】蒸馏产出必须经 writer 写盘——runDistill 只产出候选，不落盘
  const { writeDistilledItems } = await import('../lib/core/distill/writer.js');
  const outcomes = await writeDistilledItems(
    r.accepted.map(o => ({ item: o.item, quality: o.quality.total })),
    { memoryRoot, projectName: 'bench-' + persona, today },
  );
  const created = outcomes.filter(o => o.action === 'created').length;
  const appended = outcomes.filter(o => o.action === 'appended').length;
  console.log(`    [写盘] created=${created} appended=${appended}`);
  return r;
}

// 检索 + 答题
async function answerExam(mods, question, today) {
  const fts = new mods.FtsIndex(':memory:');
  // 重建索引
  const { buildAll: buildAllFn } = await import('../lib/core/index/manager.js');
  await buildAllFn(fts, memoryRoot);
  const store = new mods.EntryStore();
  await store.load(memoryRoot);

  const result = await mods.hybridSearch(question, {
    fts, memoryRoot,
    entryOf: (mid, src) => store.getBySource(src) ?? store.getById(mid),
    totalRecall: 100, baselineRate: 0.7,
  }, { topK: 8 });
  fts.close();

  // 组装作答上下文：只给检索到的记忆（不塞全历史）
  const context = result.hits.map((h, i) =>
    `[${i + 1}] (${h.chunk.heading || '无标题'}) ${h.chunk.content.slice(0, 300)}`
  ).join('\n\n');

  const { chat } = await import('../lib/core/llm/client.js');
  const llm = await mods.resolveLlmConfig('llm', memoryRoot);
  if (!llm) return { answer: '', error: '无 LLM 配置', hits: result.hits.length };

  const r = await mods.withAccount('bench', () => chat(
    { source: 'custom', baseUrl: llm.baseUrl, apiKey: llm.apiKey, model: llm.model, timeoutMs: 90000 },
    {
      messages: [
        { role: 'system', content: '你根据提供的记忆回答用户问题。只依据记忆内容回答；记忆里没有的信息就说不知道，不要编造。回答要简短直接。' },
        { role: 'user', content: `记忆：\n${context || '（无相关记忆）'}\n\n问题：${question}` },
      ],
      temperature: 0.1,
      maxTokens: 300,
      timeoutMs: 90000,
    },
  ));
  return { answer: r.ok ? r.data.content : '', error: r.ok ? undefined : r.error, hits: result.hits.length };
}

// ── 主流程 ──
const mods = await loadModules();

// 逐回合喂历史，按触发策略蒸馏
const outputs = [];
let buffer = [];
let bufferedDays = new Set();
let lastDay = rows.length ? rows[0].日 : 0;
let distillCount = 0;

const examCutoffs = new Set(exams.map(e => e.cutoff_turn));

for (let i = 0; i < rows.length; i++) {
  const row = rows[i];
  const turn = row['轮次'];
  const day = row['日'];
  buffer.push(`【第${turn}轮 · ${row['逻辑时间']}】用户：${row['用户消息']}\n助手：${row['助手回复']}`);
  bufferedDays.add(day);

  const isExamCutoff = examCutoffs.has(turn);
  const dayChanged = day !== lastDay;
  const reachedBatch = (i + 1) % distillEvery === 0;
  const isLast = i === rows.length - 1;

  if (isExamCutoff || dayChanged || reachedBatch || isLast) {
    // 触发蒸馏（缓冲里有内容才蒸馏）
    if (buffer.length && !dryRun) {
      const today = row['逻辑时间'].slice(0, 10);
      process.stdout.write(`  [蒸馏 @turn${turn} day${day}] `);
      const r = await distillOnce(mods, buffer.join('\n\n'), today);
      if (r && r.ok) console.log(`产出 ${r.accepted.length} 条 (rejected ${r.rejected.length})`);
      else console.log(r ? '失败: ' + (r.error ?? '').slice(0, 60) : '跳过');
      distillCount++;
    } else if (dryRun && buffer.length) {
      process.stdout.write(`  [dry-run 跳过蒸馏 @turn${turn}]\n`);
    }
    buffer = [];
    bufferedDays.clear();
  }
  lastDay = day;

  // 到达某题截止点 → 考试
  if (isExamCutoff) {
    const due = exams.filter(e => e.cutoff_turn === turn && !e._done);
    for (const e of due) {
      e._done = true;
      process.stdout.write(`  [考试 ${e.id}] `);
      if (dryRun) { console.log('(dry-run 跳过)'); continue; }
      const ans = await answerExam(mods, e.question, e.now);
      outputs.push({
        id: e.id, persona, cutoff_turn: e.cutoff_turn, now: e.now,
        question: e.question, answer: ans.answer, error: ans.error, hits: ans.hits,
      });
      console.log(`hits=${ans.hits} ${ans.error ? 'ERR:' + ans.error.slice(0, 40) : '答 ' + (ans.answer || '').slice(0, 40).replace(/\n/g, ' ')}`);
    }
  }
}

// ── 输出 ──
const outDir = join(dataRoot, 'outputs', 'bench-' + persona + '-' + new Date().toISOString().slice(0, 10));
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'answers.jsonl'), outputs.map(o => JSON.stringify(o)).join('\n'));
writeFileSync(join(outDir, 'run-config.json'), JSON.stringify({
  dataset, persona, rows: rows.length, distillEvery, distillCount,
  exams: exams.length, answered: outputs.length, trialTier: 'none',
}, null, 2));
console.log(`\n完成：蒸馏 ${distillCount} 次，答题 ${outputs.length}/${exams.length}，输出 ${outDir}`);
