/**
 * writer 批次 · 目录事务接线
 * 把 relocate.ts / stage.ts 的纯逻辑接成真实文件操作：
 * ① moveWithWx —— 搬运候选到记忆库，wx 语义（目标已存在绝不覆盖，重铸 id 再写）
 */
import { readFile, writeFile, mkdir, unlink, readdir, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { parseMemoryFile, serializeMemory } from '../store/markdown.js';
import { planRelocate, recastOnExist, type RelocateOrigin } from './relocate.js';
import { isOrphan, type StageFile } from './stage.js';
import { recordFallback } from '../log.js';

/** 搬运结果 */
export interface MoveOutcome {
  ok: boolean;
  /** 目标相对路径（正斜杠） */
  targetRel?: string;
  /** 是否发生 EEXIST 重铸 */
  recast: boolean;
  reason?: string;
}

/**
 * 搬运一个候选文件到记忆库。
 * srcAbs 必在临时目录内；目标按 entry.layer/type 现算；wx 原子创建，绝不覆盖。
 */
export async function moveWithWx(opts: {
  srcAbs: string;
  memoryRoot: string;
  projectName: string;
  origin: RelocateOrigin;
  fresh: string;
  /** 目标已存在时的 freshness 值（默认用 fresh） */
}): Promise<MoveOutcome> {
  const { srcAbs, memoryRoot, projectName, origin, fresh } = opts;
  let raw: string;
  let entry;
  try {
    raw = await readFile(srcAbs, 'utf8');
    entry = parseMemoryFile(raw, srcAbs);
  } catch (e) {
    return { ok: false, recast: false, reason: '读源文件失败: ' + String(e).slice(0, 120) };
  }

  let plan = planRelocate(entry, projectName, origin);
  let content = raw;
  let recast = false;

  // wx 写入：目标存在 → 重铸 id 改用新路径；新路径仍存在 → 报失败（不覆盖）
  for (let attempt = 0; attempt < 3; attempt++) {
    const destAbs = join(memoryRoot, plan.targetRel);
    try {
      await mkdir(dirname(destAbs), { recursive: true });
      await writeFile(destAbs, content, { encoding: 'utf8', flag: 'wx' });
      await unlink(srcAbs);   // 搬运：源删除（写盘成功后才删，失败留源）
      return { ok: true, targetRel: plan.targetRel, recast };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') {
        return { ok: false, recast, reason: '写入目标失败: ' + String(e).slice(0, 120) };
      }
      // EEXIST → 重铸 id，改 frontmatter（正文冻结），重试
      const r = recastOnExist(entry, plan.targetRel, fresh + '#' + attempt);
      entry = r.entry;
      plan = r.plan;
      content = serializeMemory(entry);
      recast = true;
    }
  }
  recordFallback('store', '搬运', '失败', '连续 3 次 EEXIST，放弃（不覆盖任何文件）');
  return { ok: false, recast, reason: '连续 3 次目标已存在，未覆盖' };
}

/** stage.json 路径 */
export function stagePath(stageDir: string): string {
  return join(stageDir, 'stage.json');
}

/** 落盘 stage.json（原子写：先写临时再 rename） */
export async function saveStage(stageDir: string, stage: StageFile): Promise<string> {
  const path = stagePath(stageDir);
  await mkdir(stageDir, { recursive: true });
  const tmp = path + '.tmp';
  await writeFile(tmp, JSON.stringify(stage, null, 2), 'utf8');
  const { rename } = await import('node:fs/promises');
  await rename(tmp, path);
  return path;
}

/** 读 stage.json（不存在/坏 JSON 返回 null，不抛） */
export async function loadStage(stageDir: string): Promise<StageFile | null> {
  try {
    const raw = await readFile(stagePath(stageDir), 'utf8');
    const obj = JSON.parse(raw) as StageFile;
    return obj?.version === 1 && typeof obj.phase === 'string' ? obj : null;
  } catch {
    return null;
  }
}

export interface ReclaimReport {
  /** 扫描的临时目录数 */
  scanned: number;
  /** 判定为孤儿的目录名 */
  orphans: string[];
  /** 实际删除数（dry-run 时为 0） */
  removed: number;
  /** 是否只报告未删除 */
  dryRun: boolean;
  errors: string[];
}

/**
 * 孤儿回收：扫描 tempRoot 的直接子目录，读 stage.json，判孤儿。
 * 默认 dry-run（只报告）；apply:true 才真删，且只删有 stage.json 且判孤儿的目录。
 */
export async function reclaimOrphans(
  tempRoot: string,
  opts: { apply?: boolean; now?: Date; orphanMs?: number } = {},
): Promise<ReclaimReport> {
  const apply = opts.apply === true;
  const now = opts.now ?? new Date();
  const report: ReclaimReport = { scanned: 0, orphans: [], removed: 0, dryRun: !apply, errors: [] };

  let entries;
  try {
    entries = await readdir(tempRoot, { withFileTypes: true });
  } catch {
    return report;
  }

  for (const e of entries) {
    if (!e.isDirectory()) continue;
    report.scanned++;
    const dir = join(tempRoot, e.name);
    try {
      const stage = await loadStage(dir);
      if (!stage) continue;
      if (!isOrphan(stage, now, opts.orphanMs)) continue;
      report.orphans.push(e.name);
      if (apply) {
        await rm(dir, { recursive: true, force: true });
        report.removed++;
      }
    } catch (err) {
      report.errors.push(e.name + ': ' + String(err).slice(0, 100));
    }
  }
  return report;
}
