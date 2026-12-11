import type { Layer } from '../types/categories.js';
/**
 * 合并器
 * 核心不变量：
 * 1. **绝不静默覆盖**——合并生成新条目，旧条目归档不删除
 * 2. **sources 取并集**——一条原文都不能丢
 * 3. **双向指针**——新条目记 mergedFrom，旧条目记 mergedInto
 * 4. **冲突不合并**——同 claimKey 但结论矛盾时，两条都留并标 contested
 * 5. **跨类不合并**——decision 和 convention 不比较
 * 流程：
 * 扫描目录 → 两两比相似度 → 达阈值则合并 → 新条目写入 → 旧条目归档
 */
import { readdir, readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { recordFallback } from '../log.js';
import { writeRelated, type RelatedLink } from '../store/related-links.js';
import { writeAudit } from '../store/audit.js';
import { reviewMergeCandidate, GRAY_ZONE_LOW } from '../trial/merge-review.js';
import type { ModelConfig } from '../config/providers.js';
import { parseMemoryFile, serializeMemory } from '../store/markdown.js';
import type { MemoryEntry } from '../types/index.js';
import { isSimilar } from './similarity.js';
import { DEFAULT_ORGANIZE_CONFIG, mergeThreshold, type OrganizeConfig } from './config.js';

export interface MergeCandidate {
  /** 被合并的条目 */
  entries: MemoryEntry[];
  /** 两两相似度（用于审计） */
  similarities: number[];
  /** 合并后的新条目 */
  merged: MemoryEntry;
}

export interface MergeReport {
  /** 扫描了多少条 */
  scanned: number;
  /** 找到几组可合并 */
  groups: number;
  /** 实际合并成功几组 */
  merged: number;
  /** 因冲突跳过的组数 */
  skippedConflict: number;
  /** 详情 */
  candidates: MergeCandidate[];
  /** 失败原因 */
  errors: string[];
  /** 【复核】决策模型判 same 并入组的灰色地带对数 */
  reviewedSame: number;
  /** 【复核】判 related（互链不合并）的对数与互链记录 */
  reviewedRelated: Array<{ a: string; b: string; confidence: number }>;
  /** 【复核】判 different/unrelated（都保留）的对数 */
  reviewedKeep: number;
  /** 【复核】决策模型不可用或失败的次数（降级为不合并） */
  reviewFailed: number;
}

/** 读取目录下所有记忆文件 */
export async function loadEntries(dir: string): Promise<MemoryEntry[]> {
  const out: MemoryEntry[] = [];
  let files: string[] = [];
  try {
    files = (await readdir(dir)).filter(f => f.endsWith('.md'));
  } catch {
    return out;
  }
  for (const f of files) {
    try {
      const raw = await readFile(join(dir, f), 'utf8');
      const e = parseMemoryFile(raw, f.replace(/\.md$/, ''));
      // 归档的和已被合并的不参与
      if (e.status === 'archived' || e.mergedInto) continue;
      out.push(e);
    } catch (e) {
      recordFallback('merge', '读取条目', '跳过', `${f}: ${String(e).slice(0, 80)}`, false);
    }
  }
  return out;
}

/**
 * 两条能否合并（除相似度外的硬约束）
 */
export function canMerge(
  a: MemoryEntry,
  b: MemoryEntry,
  cfg: OrganizeConfig = DEFAULT_ORGANIZE_CONFIG,
): { ok: boolean; reason?: string } {
  // 跨类别不合并
  if (cfg.merge.neverMergeCrossCategory && a.type !== b.type) {
    return { ok: false, reason: `类别不同（${a.type} vs ${b.type}）` };
  }
  // 跨层级不合并
  if (a.layer !== b.layer) {
    return { ok: false, reason: '层级不同（global vs project）' };
  }
  // 同 claimKey 但结论冲突 → 不合并（这个是重点保护）
  if (cfg.merge.neverMergeOnConflict && a.claimKey && a.claimKey === b.claimKey) {
    const ca = a.conclusion.trim();
    const cb = b.conclusion.trim();
    const sim = isSimilar({ title: '', conclusion: ca }, { title: '', conclusion: cb }, 0.9);
    if (!sim.similar) {
      return { ok: false, reason: '同 claimKey 但结论冲突，保留双方' };
    }
  }
  return { ok: true };
}

/** 生成合并后的新条目 */
export function buildMergedEntry(entries: MemoryEntry[], today: string): MemoryEntry {
  const first = entries[0];
  // sources 并集（按 content 去重）
  const seen = new Set<string>();
  const sources = [];
  for (const e of entries) {
    for (const s of e.sources) {
      const key = s.content.trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      sources.push(s);
    }
  }

  // 结论融合：取最长的那条做主干（信息量最大），其余不同表述附在后面
  const byLen = [...entries].sort((a, b) => b.conclusion.length - a.conclusion.length);
  const main = byLen[0].conclusion.trim();
  const extras = byLen.slice(1)
    .map(e => e.conclusion.trim())
    .filter(c => c && c !== main && isSimilar({ title: '', conclusion: main }, { title: '', conclusion: c }, 0.95).similar === false);

  const conclusion = extras.length
    ? `${main}\n\n（另有表述：${extras.join('；')}）`
    : main;

  // 标题取最短的（通常最精炼），但太短的不用
  const titles = entries.map(e => e.title.trim()).filter(Boolean).sort((a, b) => a.length - b.length);
  const title = titles.find(t => t.length >= 4) ?? titles[0] ?? first.title;

  // 重要度取最高（合并后不该降级）
  const importance = Math.max(...entries.map(e => e.importance ?? 0.5));
  // 质量分取最高
  const quality = Math.max(...entries.map(e => e.quality ?? 0));

  return {
    ...first,
    id: `mem_merge_${today.replace(/-/g, '')}_${Date.now().toString(36).slice(-6)}`,
    title,
    conclusion,
    sources,
    status: 'active',
    created: today,
    updated: today,
    importance,
    quality,
    mergedFrom: entries.map(e => e.id),
    // 保留第一条的统计基础（后续会继续累积）
    recallCount: entries.reduce((s, e) => s + (e.recallCount ?? 0), 0),
    successCount: entries.reduce((s, e) => s + (e.successCount ?? 0), 0),
  };
}

/**
 * 合并一个目录内的相似条目。
 * @param dir 目标目录（绝对路径）
 * @param layer 层级（决定用哪个阈值）
 * @param today 今天日期
 */
/** mergeDirectory 的复核选项：不传 review = 保持旧行为（纯字面阈值） */
export interface MergeDirectoryOpts {
  /** 启用决策模型复核灰色地带（0.30~阈值） */
  review?: boolean;
  /** 记忆根目录（审计与 .env 查找用） */
  memoryRoot?: string;
  /** 已加载的模型配置（避免重复读盘） */
  modelCfg?: ModelConfig;
}

export async function mergeDirectory(
  dir: string,
  layer: Layer,
  today: string,
  cfg: OrganizeConfig = DEFAULT_ORGANIZE_CONFIG,
  opts: MergeDirectoryOpts = {},
): Promise<MergeReport> {
  const report: MergeReport = {
    scanned: 0, groups: 0, merged: 0, skippedConflict: 0,
    candidates: [], errors: [],
    reviewedSame: 0, reviewedRelated: [], reviewedKeep: 0, reviewFailed: 0,
  };

  const entries = await loadEntries(dir);
  report.scanned = entries.length;
  if (entries.length < 2) return report;

  const threshold = mergeThreshold(layer, cfg);
  const used = new Set<string>();

  for (let i = 0; i < entries.length; i++) {
    if (used.has(entries[i].id)) continue;
    const group: MemoryEntry[] = [entries[i]];

    for (let j = i + 1; j < entries.length; j++) {
      if (used.has(entries[j].id)) continue;
      const check = canMerge(entries[i], entries[j], cfg);
      if (!check.ok) {
        if (check.reason?.includes('冲突')) report.skippedConflict++;
        continue;
      }
      const sim = isSimilar(entries[i], entries[j], threshold);
      if (sim.similar) {
        group.push(entries[j]);
        used.add(entries[j].id);
        continue;
      }

      // 【复核漏斗 】灰色地带（0.30 ~ 阈值）交决策模型判定
      if (opts.review && sim.score >= GRAY_ZONE_LOW) {
        const verdict = await reviewMergeCandidate(
          {
            a: { title: entries[i].title, conclusion: entries[i].conclusion },
            b: { title: entries[j].title, conclusion: entries[j].conclusion },
          },
          { cfg: opts.modelCfg, memoryRoot: opts.memoryRoot },
        );
        if (verdict === null) {
          // 决策模型不可用：保守路径，不合并
          report.reviewFailed++;
          continue;
        }
        if (verdict.verdict === 'same') {
          report.reviewedSame++;
          group.push(entries[j]);
          used.add(entries[j].id);
          continue;
        }
        if (verdict.verdict === 'related') {
          // 相关不融合：不合并，记录互链（写入 tags，轻量不破坏结构）
          report.reviewedRelated.push({
            a: entries[i].id, b: entries[j].id, confidence: verdict.confidence,
          });
          continue;
        }
        // different / unrelated：都保留
        report.reviewedKeep++;
        continue;
      }
    }

    if (group.length < 2) continue;
    used.add(entries[i].id);
    report.groups++;

    // 建立相似度记录
    const sims: number[] = [];
    for (let k = 1; k < group.length; k++) {
      sims.push(isSimilar(group[0], group[k], threshold).score);
    }

    const merged = buildMergedEntry(group, today);
    report.candidates.push({ entries: group, similarities: sims, merged });

    // 写入新条目
    try {
      await writeFile(join(dir, `${merged.id}.md`), serializeMemory(merged), 'utf8');
    } catch (e) {
      report.errors.push(`写入合并条目失败: ${String(e).slice(0, 100)}`);
      recordFallback('merge', '写入合并条目', '失败', e);
      continue;
    }

    // 归档旧条目：【修复】用 rename 真正移走，不是复制后留空壳
    // 先原地改写内容（标 archived + 指针），再 rename 到 .archived/
    // rename 是原子操作，同分区内不会出现「一半在这边一半在那边」
    const archiveDir = join(dir, cfg.archive.dirName);
    try {
      await mkdir(archiveDir, { recursive: true });
      for (const old of group) {
        const archived: MemoryEntry = { ...old, status: 'archived', mergedInto: merged.id, updated: today };
        const srcPath = join(dir, `${old.id}.md`);
        const dstPath = join(archiveDir, `${old.id}.md`);
        // 先写内容到原位置（保证即使 rename 失败，内容也是归档状态）
        await writeFile(srcPath, serializeMemory(archived), 'utf8');
        // 再移动到归档目录
        await rename(srcPath, dstPath);
      }
      report.merged++;
    } catch (e) {
      report.errors.push(`归档失败: ${String(e).slice(0, 100)}`);
      recordFallback('merge', '归档旧条目', '失败', e);
    }
  }

  // related 互链写回（批处理完成后统一落盘， 第 5 条）
  // 时机：整批整理做完再写——中途失败则整批不写，下次整理重来（原子性干净）
  if (report.reviewedRelated.length && opts.memoryRoot) {
    const ids = new Set(entries.map((e) => e.id));
    const links: RelatedLink[] = report.reviewedRelated.map((r) => ({
      a: r.a,
      b: r.b,
      confidence: r.confidence,
      source: 'merge-review',
    }));
    const wr = await writeRelated(opts.memoryRoot, links, (id) => ids.has(id));
    if (wr.error) {
      report.errors.push('related 写回失败：' + wr.error);
    } else {
      await writeAudit(opts.memoryRoot, {
        stage: 'organize',
        event: 'related_link_written',
        level: wr.invalid > 0 ? 'warn' : 'info',
        detail: {
          submitted: wr.submitted,
          written: wr.written,
          duplicated: wr.duplicated,
          invalid: wr.invalid,
        },
      });
    }
  }
  return report;
}
