#!/usr/bin/env node
/**
 * ai-memory CLI
 * 用途：在没有任何宿主（DSH/TUI）的情况下也能验证整个记忆引擎。
 * 命令：
 */
import { join } from 'node:path';
import { homedir } from 'node:os';
import { readFile } from 'node:fs/promises';
import { parseArgs, str, num, bool } from './args.js';
import { table, jsonOut, ok, warn, err, head, color, entryLine } from './format.js';
import { CATEGORY_CHAIN, findCategory } from '../core/types/categories.js';
import { FtsIndex } from '../core/index/fts.js';
import { scanMemoryFiles, buildAll, verify, repair } from '../core/index/manager.js';
import { parseMemoryFile } from '../core/store/markdown.js';
import { chunkMarkdown } from '../core/chunk/chunker.js';
import { recordFallback } from '../core/log.js';
import { LanceVectorStore } from '../core/index/lancedb.js';
import { resolveVectorDbPath } from '../core/index/vector-path.js';
import { Embedder, resolveConfig } from '../core/index/embedder.js';
import type { VectorSearcher } from '../core/search/index.js';
import { organizeAll } from '../core/organize/organizer.js';
import { archiveDirectory } from '../core/organize/archiver.js';
import { loadEntries } from '../core/organize/merger.js';
import { countFiles } from '../core/distill/writer.js';
import { hybridSearch } from '../core/search/index.js';
import { EntryStore } from '../core/search/entry-store.js';
import { resolveRerankConfig, createCrossRerank } from '../core/index/reranker.js';
import { FeedbackRecorder } from '../core/feedback/recorder.js';
import { createDecisionReview } from '../core/search/decision-rerank.js';
import { loadModelConfig } from '../core/config/providers.js';
import { LocationStore, resolvePortableMemoryRoot, pluginRoot } from '../core/config/portable.js';
import { migrateDataRoot } from '../core/config/migrate.js';
import { readJournal, journalColor } from '../core/guard/important-log.js';
import { previewReset, resetConfig } from '../core/config/reset.js';
import { createInterface } from 'node:readline/promises';

import { readMemoryFile } from '../core/store/markdown.js';
import { recentFallbacks } from '../core/log.js';

const HELP = `ai-memory —— 记忆引擎命令行

用法：
  ai-memory <命令> [参数] [选项]

命令：
  status                  记忆库概览
  search <查询词>         混合检索
  index [--rebuild]       建或重建索引
  verify [--fix]          一致性校验（--fix 修复）
  organize [--force]      整理（合并 + 归档）
  archive                 只做归档
  list [--layer g|p]      列出记忆
  show <id>               查看单条记忆
  data-path               查看数据位置（三位置 + 最近重要日志）
  data-move --to <dir>    一键迁移数据目录（维护模式下安全迁移）
  help                    显示本帮助

选项：
  --root <path>   记忆根目录（默认 $AI_MEMORY_ROOT，再默认 ./memory）
  --json          输出 JSON
  --top <n>       search 返回条数（默认 8）
`;

/** 解析记忆根目录（便携优先：显式 > 记住的位置 > 插件自带 data/memory） */
async function resolveRoot(flags: Record<string, string | boolean>): Promise<{ root: string; source: string }> {
  const fromFlag = str(flags.root);
  if (fromFlag) {
    await new LocationStore().record(fromFlag);
    return { root: fromFlag, source: 'flag' };
  }
  const r = await resolvePortableMemoryRoot();
  return { root: r.memoryRoot, source: r.source };
}

/** status：概览 */
/**
 * 初始化向量通道：LanceVectorStore + Embedder。
 * 任一环节失败 → 返回 undefined（降级 BM25，不报错）。
 */
async function setupVector(root: string): Promise<{ vector: VectorSearcher; embedder: Embedder; store: LanceVectorStore } | undefined> {
  try {
    const embCfg = await resolveConfig(root);
    if (!embCfg) return undefined;
    const store = new LanceVectorStore(resolveVectorDbPath(root));
    const init = await store.init();
    if (!init.ok) return undefined;
    const embedder = new Embedder(embCfg);
    // 冒烟：确保 API 真的能调（余额/网络），失败即降级
    await embedder.embed('向量通道冒烟测试');
    const vector: VectorSearcher = {
      search: async (v, limit) => {
        const rows = await store.search(v, limit);
        return rows.map(r => ({ chunkId: r.chunk.id, chunk: r.chunk, score: r.score }));
      },
    };
    return { vector, embedder, store };
  } catch (e) {
    recordFallback('vector', '向量通道初始化', '降级 BM25', e);
    return undefined;
  }
}

async function cmdStatus(root: string, json: boolean): Promise<string> {
  const files = await scanMemoryFiles(root);
  const fts = new FtsIndex(':memory:');
  const stats = fts.stats();
  fts.close();

  // 各类别文件数
  const byCategory: Array<{ layer: string; category: string; count: number }> = [];
  for (const layer of ['global', 'project', 'user'] as const) {
    for (const cat of CATEGORY_CHAIN) {
      const dir = layer === 'global'
        ? join(root, 'global', cat.key)
        : join(root, 'projects');
      if (layer === 'global') {
        const n = await countFiles(dir);
        if (n > 0) byCategory.push({ layer, category: cat.key, count: n });
      }
    }
  }

  const data = {
    root,
    totalFiles: files.length,
    totalBytes: files.reduce((s, f) => s + f.bytes, 0),
    byCategory,
    fallbacks: recentFallbacks(5).length,
  };

  if (json) return jsonOut(data);

  const mb = (data.totalBytes / 1024 / 1024).toFixed(2);
  const lines = [
    head('记忆库概览'),
    `  根目录：${root}`,
    `  文件数：${data.totalFiles}（${mb} MB）`,
  ];
  if (byCategory.length) {
    lines.push('', head('全局记忆分布'));
    lines.push(table(
      ['类别', '数量'],
      byCategory.map(x => [`${findCategory(x.category)?.cn ?? x.category}`, String(x.count)]),
    ));
  }
  return lines.join('\n');
}

/** search：混合检索 */
async function cmdSearch(root: string, query: string, top: number, json: boolean, useDecision: boolean): Promise<string> {
  if (!query) return err('请提供查询词：ai-memory search <查询词>');

  const fts = new FtsIndex(':memory:');
  const build = await buildAll(fts, root);

  // 加载元数据，让打分能用上重要度/强度/需求分
  const store = new EntryStore();
  await store.load(root);

  // 接上专用重排模型（没有配置就降级，不影响检索）
  const rerankCfg = await resolveRerankConfig(root);
  const rerankExec = rerankCfg ? { crossRerank: createCrossRerank(rerankCfg) } : undefined;
  // decision 档执行器（需要 ModelConfig 与 entryOf 取 applicability）
  const modelCfg = useDecision ? await loadModelConfig({ memoryRoot: root }) : undefined;

  // 【向量通道 】有 embedding 配置且 LanceDB 可用就启用，失败自动降级 BM25
  const vec = await setupVector(root);

  const result = await hybridSearch(query, {
    fts,
    memoryRoot: root,
    vector: vec?.vector,
    embedder: vec?.embedder,
    // chunk.memoryId 常为空，优先按片段来源（相对路径）反查整条记忆
    entryOf: (memoryId, source) => store.getBySource(source) ?? store.getById(memoryId),
    rerankExec: rerankExec && modelCfg
      ? {
          ...rerankExec,
          decisionReview: createDecisionReview({ cfg: modelCfg, memoryRoot: root }),
        }
      : rerankExec,
    // 重排档位：--decision 启用决策模型档（六档最高实用档），否则 cross
    rerankConfig: rerankCfg ? {
      maxLevel: useDecision ? 'decision' : 'cross',
      defaultLevel: useDecision ? 'decision' : 'cross',
      allowModelEscalation: false, approvalThreshold: 'llm',
      allowPrivilegeEscalation: false, escalationTtlMs: 0,
    } : undefined,
    // 按片段来源反查（chunk.memoryId 常常为空，主要靠 source）
    totalRecall: 100,
    baselineRate: 0.7,
  }, { topK: top });
  fts.close();

  // 【被动 A/B】检索命中即记 recall，flush 写回统计
  if (result.hits.length) {
    const ids = result.hits
      .map(h => (h.chunk.source ? h.chunk.source.split(/[\\/]/).pop()?.replace(/\.md$/, '') : undefined))
      .filter((x): x is string => !!x);
    const recorder = new FeedbackRecorder(root);
    recorder.recordRecall(ids);
    await recorder.flush();
  }

  if (json) return jsonOut({ query, hits: result.hits, rerank: result.rerank });

  if (!result.hits.length) {
    return warn(`没有找到匹配「${query}」的记忆（已索引 ${build.files} 个文件）`);
  }

  const lines = [
    head(`检索「${query}」`),
    color.dim(`  命中 ${result.hits.length} 条，重排档位：${result.rerank.level}` + (rerankCfg ? `（${rerankCfg.model}）` : '（未配置重排模型）')),
    '',
  ];
  result.hits.forEach((h, i) => {
    lines.push(`${color.dim(String(i + 1) + '.')} ${color.cyan('[' + h.chunk.heading + ']')} ${color.dim(h.chunk.source)}:${h.chunk.startLine}-${h.chunk.endLine}`);
    lines.push(`   ${h.chunk.content.slice(0, 120).replace(/\n/g, ' ')}`);
    const b = (h as any).breakdown;
    if (b) {
      lines.push(color.dim(
        `   总分 ${h.score.toFixed(3)} = 相似 ${b.similarity.toFixed(3)} + 需求 ${b.utility.toFixed(3)} + UCB ${b.exploration.toFixed(3)} + 强度 ${b.strength.toFixed(3)} + 信任 ${b.trust.toFixed(3)}` +
        (b.conflict < -0.001 ? `  冲突 ${b.conflict.toFixed(3)}` : ''),
      ));
    } else {
      lines.push(color.dim(`   分数 ${h.score.toFixed(4)}  通道 ${h.channels.join('+')}`));
    }
  });
  return lines.join('\n');
}

/** index：建/重建索引 */
async function cmdIndex(root: string, json: boolean): Promise<string> {
  const fts = new FtsIndex(':memory:');
  const r = await buildAll(fts, root);
  const stats = fts.stats();
  fts.close();

  // 【向量写入 】build 后把 chunks 向量化存入 LanceDB
  let vecNote = '向量通道未启用（未配置 embedding）';
  const vec = await setupVector(root);
  if (vec) {
    try {
      const files = await scanMemoryFiles(root);
      const batches: Array<{ chunkId: string; source: string; heading: string; startLine: number; endLine: number; content: string; memoryId?: string; vector: number[] }> = [];
      const BATCH = 16;
      const chunks: Array<{ id: string; source: string; heading: string; startLine: number; endLine: number; content: string }> = [];
      for (const f of files) {
        const raw = await readFile(f.absPath, 'utf8');
        for (const c of chunkMarkdown(raw, f.relPath, {})) {
          chunks.push({ id: c.id, source: c.source, heading: c.heading, startLine: c.startLine, endLine: c.endLine, content: c.content });
        }
      }
      for (let i = 0; i < chunks.length; i += BATCH) {
        const slice = chunks.slice(i, i + BATCH);
        const vectors = await vec.embedder.embedBatch(slice.map(c => c.content));
        slice.forEach((c, k) => batches.push({ chunkId: c.id, source: c.source, heading: c.heading, startLine: c.startLine, endLine: c.endLine, content: c.content, memoryId: undefined, vector: vectors[k] }));
      }
      if (batches.length) await vec.store.upsert(batches);
      vecNote = `向量写入 ${batches.length} 个片段`;
    } catch (e) {
      vecNote = '向量写入失败：' + String(e).slice(0, 80);
      recordFallback('vector', '向量写入', '失败', e);
    }
  }

  if (json) return jsonOut({ ...r, stats, vecNote });
  return ok(`索引完成：${r.files} 个文件 → ${r.chunks} 个片段，耗时 ${r.elapsedMs}ms；${vecNote}`);
}

/** verify：一致性校验 */
async function cmdVerify(root: string, fix: boolean, json: boolean): Promise<string> {
  const fts = new FtsIndex(':memory:');
  await buildAll(fts, root);
  const v = await verify(fts, root);

  let fixResult = null;
  if (fix && !v.consistent) {
    fixResult = await repair(fts, root);
  }
  fts.close();

  if (json) return jsonOut({ ...v, fix: fixResult });

  if (v.consistent) return ok(`索引与文件一致（${v.diskFiles} 个文件）`);

  const lines = [warn('发现不一致')];
  if (v.ghostSources.length) {
    lines.push(`  幽灵索引（索引有但文件没了）：${v.ghostSources.length}`);
    v.ghostSources.slice(0, 5).forEach(s => lines.push(`    ${s}`));
  }
  if (v.missingSources.length) {
    lines.push(`  漏索引（文件有但索引没有）：${v.missingSources.length}`);
    v.missingSources.slice(0, 5).forEach(s => lines.push(`    ${s}`));
  }
  if (fixResult) {
    lines.push(ok(`已修复：删幽灵 ${fixResult.removedGhosts}，补漏 ${fixResult.addedMissing}`));
  }
  return lines.join('\n');
}

/** organize：整理 */
async function cmdOrganize(root: string, force: boolean, json: boolean): Promise<string> {
  const today = new Date().toISOString().slice(0, 10);
  const r = await organizeAll(root, 'default', { today, force, memoryRoot: root });

  if (json) return jsonOut(r);

  const lines = [
    head('整理完成'),
    `  检查类别：${r.checkedCategories}`,
    `  触发整理：${r.triggeredCategories}`,
    `  合并组数：${r.totalMerged}`,
    `  归档条数：${r.totalArchived}`,
  ];
  if (r.oversizeFiles.length) {
    lines.push('', warn(`${r.oversizeFiles.length} 个文件超过 6.8KB，需要精炼：`));
    r.oversizeFiles.slice(0, 5).forEach(f => lines.push(`    ${f.path.split(/[\\/]/).pop()} ${f.kb}KB`));
  }
  if (r.errors.length) {
    lines.push('', warn(`${r.errors.length} 个错误：`));
    r.errors.slice(0, 3).forEach(e => lines.push(`    ${e}`));
  }
  return lines.join('\n');
}

/** archive：只归档 */
async function cmdArchive(root: string, json: boolean): Promise<string> {
  let total = 0;
  for (const cat of CATEGORY_CHAIN) {
    const dir = join(root, 'global', cat.key);
    const r = await archiveDirectory(dir, 'global');
    total += r.archived;
  }
  if (json) return jsonOut({ archived: total });
  return ok(`归档完成：${total} 条移入 .archived/`);
}

/** list：列出记忆 */
async function cmdList(root: string, layerFilter: string, json: boolean): Promise<string> {
  const all: Array<{ e: any; path: string }> = [];

  for (const cat of CATEGORY_CHAIN) {
    const dirs: string[] = [];
    if (!layerFilter || layerFilter === 'g' || layerFilter === 'global') {
      dirs.push(join(root, 'global', cat.key));
    }
    if (!layerFilter || layerFilter === 'p' || layerFilter === 'project') {
      dirs.push(join(root, 'projects', 'default', cat.key));
    }
    for (const d of dirs) {
      const entries = await loadEntries(d);
      for (const e of entries) all.push({ e, path: d });
    }
  }

  if (json) return jsonOut(all.map(x => x.e));
  if (!all.length) return warn('记忆库是空的');

  return [
    head(`共 ${all.length} 条记忆`),
    ...all.map((x, i) => entryLine(x.e, i)),
  ].join('\n');
}

/** show：查看单条 */
/** reset-config：恢复记忆参数与护栏阈值默认值（白名单制，带二次确认） */
async function cmdReset(root: string, json: boolean, assumeYes: boolean): Promise<string> {
  const preview = await previewReset();
  if (!preview.envExists) return warn('.env 不存在，无需恢复');
  if (!preview.items.length) return ok('所有可恢复参数已是默认值，无需操作。');

  if (json) return jsonOut({ preview, assumeYes });

  const lines: string[] = [
    head('恢复默认值 — 预览（仅护栏阈值与记忆参数）'),
    '',
    color.dim(`  将恢复默认的参数项（${preview.items.length} 个）:`),
    ...preview.items.map(it =>
      color.yellow('    - ' + it.key) + color.dim(': ' + (it.current || '(空)') + ' → ' + (it.template || '(空)'))
    ),
    color.green(`  密钥（${preview.secretLinesKept} 行）与连接配置（provider/模型名）不受影响。`),
    '',
    color.yellow('⚠ 确认执行？恢复前自动备份到 .env.bak-时间戳（可完整还原）。'),
    '',
  ];

  if (!assumeYes) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const ans = await rl.question('确认恢复？(y/N) ');
    rl.close();
    lines.push('');
    if (ans.trim().toLowerCase() !== 'y') return lines.join('\n') + '\n' + color.dim('已取消。');
  } else {
    lines.push(color.dim('（--yes 已跳过确认）'));
  }

  const r = await resetConfig();
  if (!r.ok) return err('恢复失败: ' + (r.error ?? '未知错误'));
  lines.push(ok(`已恢复 ${r.resetCount} 项默认值；密钥 ${r.secretKept} 行与连接配置原样保留。`));
  lines.push(color.dim(`  备份: ${r.backupPath}`));
  return lines.join('\n');
}

async function cmdShow(root: string, id: string, json: boolean): Promise<string> {
  if (!id) return err('请提供记忆 id：ai-memory show <id>');

  // 【钩子摘除】show 是人主动查看，不自动记 success——
  // 那是被动 A/B 的事，自动记会污染账本（：发出≠命中）。
  // 全库扫描（不再写死 projects/default），覆盖任意项目名 + user 层。
  const files = await scanMemoryFiles(root);
  for (const f of files) {
    try {
      const raw = await readFile(f.absPath, 'utf8');
      const hit = parseMemoryFile(raw, f.relPath);
      if (hit.id !== id && !hit.id.includes(id)) continue;
      if (json) return jsonOut(hit);
      return [
        head(hit.title),
        color.dim(`  id: ${hit.id}`),
        color.dim(`  类型: ${hit.type}  层级: ${hit.layer ?? 'project'}  状态: ${hit.status}`),
        hit.applicability ? color.dim(`  适用条件: ${hit.applicability}`) : '',
        '',
        hit.conclusion,
        '',
        color.dim(`  原文 ${hit.sources.length} 条`),
      ].filter(Boolean).join('\n');
    } catch { /* 单文件读失败不影响其余 */ }
  }
  return err(`找不到 id 为 ${id} 的记忆`);
}

/** data-path：查看三位置与最近重要日志 */
async function cmdDataPath(root: string, json: boolean, source: string): Promise<string> {
  const plugin = pluginRoot();
  const st = await new LocationStore(plugin).read();
  const journal = await readJournal(root, 10);
  const data = {
    current: { memoryRoot: root, source },
    installRoot: st.installRoot,
    longestStay: st.longestStay,
    currentRoot: st.currentRoot,
    visits: st.visits,
    journal: journal.map(e => ({ ...e, color: journalColor(e.level) })),
  };
  if (json) return jsonOut(data);
  const mins = (ms: number) => Math.round(ms / 60000);
  return [
    head('数据位置'),
    `  当前记忆根：${root}（来源 ${source}）`,
    `  初次安装（默认）：${st.installRoot ?? '(未记录)'}`,
    `  停留最久：${st.longestStay ? st.longestStay.root + '（约 ' + mins(st.longestStay.totalMs) + ' 分钟）' : '(未记录)'}`,
    `  当前位置：${st.currentRoot ?? '(未记录)'}`,
    '',
    head('最近重要日志'),
    ...(journal.length ? journal.map(e => `  [${e.level}] ${e.at} ${e.event}${e.detail ? ' — ' + e.detail : ''}`) : ['  (暂无)']),
  ].join('\n');
}

/** data-move：一键迁移当前记忆根到新位置 */
async function cmdDataMove(root: string, to: string, json: boolean): Promise<string> {
  if (!to) return err('用法：ai-memory data-move --to <目标目录>');
  const r = await migrateDataRoot({ from: root, to, pluginDir: pluginRoot() });
  if (json) return jsonOut(r);
  return [
    r.ok ? ok('迁移完成') : err('迁移失败（已停手，旧数据保留）'),
    `  源：${root}`,
    `  目标：${to}`,
    r.reason ? `  原因：${r.reason}` : '',
    '',
    head('日志'),
    ...r.entries.slice(-10).map(e => `  [${e.level}] ${e.event}${e.detail ? ' — ' + e.detail : ''}`),
  ].filter(Boolean).join('\n');
}

/** 主入口 */
export async function main(argv: string[]): Promise<number> {
  const { command, positionals, flags } = parseArgs(argv);
  const resolved = await resolveRoot(flags);
  const root = resolved.root;
  const json = bool(flags.json);

  try {
    let out = '';
    switch (command) {
      case 'status': out = await cmdStatus(root, json); break;
      case 'search': out = await cmdSearch(root, positionals[0] ?? '', num(flags.top, 8), json, bool(flags.decision)); break;
    case 'reset-config': out = await cmdReset(root, json, bool(flags.yes)); break;
      case 'index': out = await cmdIndex(root, json); break;
      case 'verify': out = await cmdVerify(root, bool(flags.fix), json); break;
      case 'organize': out = await cmdOrganize(root, bool(flags.force), json); break;
      case 'archive': out = await cmdArchive(root, json); break;
      case 'list': out = await cmdList(root, str(flags.layer), json); break;
      case 'show': out = await cmdShow(root, positionals[0] ?? '', json); break;
      case 'data-path': out = await cmdDataPath(root, json, resolved.source); break;
      case 'data-move': out = await cmdDataMove(root, str(flags.to), json); break;
      case 'help':
      case '':
      case undefined:
        out = HELP; break;
      default:
        out = err(`未知命令「${command}」`) + '\n\n' + HELP;
        console.log(out);
        return 1;
    }
    console.log(out);
    return 0;
  } catch (e) {
    console.error(err(String(e)));
    return 1;
  }
}

// 直接运行时执行
if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` ||
    process.argv[1]?.endsWith('main.js')) {
  main(process.argv.slice(2)).then(code => process.exit(code));
}
