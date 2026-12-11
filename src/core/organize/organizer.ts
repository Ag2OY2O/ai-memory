import type { Layer } from '../types/categories.js';
/**
 * 整理器 —— 把合并和归档串成一个流程
 * 触发条件：
 * 项目单类 > 68 个 md → 该类别触发整理
 * 全局单类 > 86 个 md → 该类别触发整理
 * 单文件 > 6.8 KB → 该文件触发精炼（这里先只标记，精炼后续实现）
 * 整理顺序很重要：**先合并再归档**。
 * 合并会把多条合成一条（数量降下来）
 * 归档会把沉底的移走（也减少活跃数量）
 * 如果先归档，可能把本该合并的条目先移走了，合并就找不到它们。
 * 整理是幂等的：同一天跑多次不会产生重复的合并条目（因为合并后的旧条目
 * 已经不在活跃目录里了）。
 */
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { recordFallback } from '../log.js';
import { categoryPath, CATEGORY_CHAIN } from '../types/categories.js';
import { countFiles } from '../distill/writer.js';
import { DEFAULT_ORGANIZE_CONFIG, type OrganizeConfig } from './config.js';
import { mergeDirectory, type MergeReport } from './merger.js';
import { archiveDirectory, type ArchiveReport } from './archiver.js';

/** 单类别的整理结果 */
export interface CategoryResult {
  /** 类别 key */
  category: string;
  /** 层级 */
  layer: Layer;
  /** 整理前的文件数 */
  before: number;
  /** 触发原因 */
  trigger: 'capacity' | 'manual';
  /** 上限 */
  limit: number;
  /** 合并报告（未触发合并时为 null） */
  merge: MergeReport | null;
  /** 归档报告 */
  archive: ArchiveReport | null;
  /** 整理后的文件数 */
  after: number;
}

/** 需要精炼的文件（单文件超 6.8KB） */
export interface OversizeFile {
  path: string;
  bytes: number;
  kb: number;
}

export interface OrganizeReport {
  /** 检查了多少个类别目录 */
  checkedCategories: number;
  /** 触发了整理的类别数 */
  triggeredCategories: number;
  /** 所有类别的结果 */
  categories: CategoryResult[];
  /** 超大的文件（需精炼） */
  oversizeFiles: OversizeFile[];
  /** 总合并组数 */
  totalMerged: number;
  /** 总归档数 */
  totalArchived: number;
  errors: string[];
}

/**
 * 检查单个类别目录：超容量就整理。
 */
export async function organizeCategory(
  memoryRoot: string,
  layer: Layer,
  projectName: string | undefined,
  categoryKey: string,
  opts: { today: string; force?: boolean; now?: number; config?: OrganizeConfig; memoryRoot?: string },
): Promise<CategoryResult> {
  const cfg = opts.config ?? DEFAULT_ORGANIZE_CONFIG;
  const rel = categoryPath(layer, projectName, categoryKey);
  const abs = join(memoryRoot, rel);
  const limit = layer === 'global' ? cfg.capacity.globalCategoryLimit
      : layer === 'user' ? cfg.capacity.userCategoryLimit
      : cfg.capacity.projectCategoryLimit;

  const before = await countFiles(abs);
  const result: CategoryResult = {
    category: categoryKey, layer, before, limit,
    trigger: 'capacity', merge: null, archive: null, after: before,
  };

  // 未超限且非强制 → 不整理（只做归档，因为归档按时间而非数量）
  const overCapacity = before > limit;
  if (!overCapacity && !opts.force) {
    // 即使不超容量，也顺手做一次归档（把沉底的移走）
    result.archive = await archiveDirectory(abs, layer, opts.now ?? Date.now(), cfg);
    result.after = await countFiles(abs);
    result.trigger = 'capacity';
    return result;
  }

  // 超容量（或强制）：先合并再归档
  result.merge = await mergeDirectory(abs, layer, opts.today, cfg, { memoryRoot: opts.memoryRoot });
  result.archive = await archiveDirectory(abs, layer, opts.now ?? Date.now(), cfg);
  result.after = await countFiles(abs);
  return result;
}

/**
 * 整理整个记忆库。
 * 遍历所有层级 + 所有类别，逐个检查容量。
 */
export async function organizeAll(
  memoryRoot: string,
  projectName: string,
  opts: { today: string; force?: boolean; now?: number; config?: OrganizeConfig; projectOnly?: boolean; memoryRoot?: string },
): Promise<OrganizeReport> {
  const cfg = opts.config ?? DEFAULT_ORGANIZE_CONFIG;
  const report: OrganizeReport = {
    checkedCategories: 0, triggeredCategories: 0,
    categories: [], oversizeFiles: [],
    totalMerged: 0, totalArchived: 0, errors: [],
  };

  const layers: Array<{ layer: Layer; project: string | undefined }> =
    opts.projectOnly
      ? [{ layer: 'project', project: projectName }]
      : [{ layer: 'global', project: undefined }, { layer: 'project', project: projectName }];

  for (const { layer, project } of layers) {
    for (const cat of CATEGORY_CHAIN) {
      report.checkedCategories++;
      try {
        const r = await organizeCategory(memoryRoot, layer, project, cat.key, {
          today: opts.today,
          force: opts.force,
          now: opts.now,
          config: cfg,
          memoryRoot,
        });
        report.categories.push(r);
        if (r.merge && r.merge.merged > 0) {
          report.triggeredCategories++;
          report.totalMerged += r.merge.merged;
        }
        if (r.archive) report.totalArchived += r.archive.archived;
      } catch (e) {
        const msg = `${layer}/${cat.key}: ${String(e).slice(0, 120)}`;
        report.errors.push(msg);
        recordFallback('archive', '整理类别', '失败', msg);
      }
    }
  }

  // 检查超大文件（需精炼）
  report.oversizeFiles = await findOversizeFiles(memoryRoot, projectName, cfg);

  return report;
}

/**
 * 找出超过 6.8KB 的记忆文件。
 * 这些需要精炼（拆分或压缩），本函数只负责发现。
 */
export async function findOversizeFiles(
  memoryRoot: string,
  projectName: string,
  cfg: OrganizeConfig = DEFAULT_ORGANIZE_CONFIG,
): Promise<OversizeFile[]> {
  const out: OversizeFile[] = [];
  const limitBytes = cfg.capacity.singleFileLimitKB * 1024;

  const dirs: string[] = [join(memoryRoot, 'global')];
  for (const cat of CATEGORY_CHAIN) {
    dirs.push(join(memoryRoot, 'global', cat.key));
    dirs.push(join(memoryRoot, 'projects', projectName, cat.key));
  }

  for (const d of dirs) {
    let files: string[] = [];
    try {
      files = (await readdir(d)).filter(f => f.endsWith('.md'));
    } catch { continue; }
    for (const f of files) {
      const p = join(d, f);
      try {
        const st = await stat(p);
        if (st.size > limitBytes) {
          out.push({ path: p, bytes: st.size, kb: Number((st.size / 1024).toFixed(1)) });
        }
      } catch { /* 单文件失败不影响其他 */ }
    }
  }
  return out;
}
