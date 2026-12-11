/**
 * 便携数据目录
 * 设计要点：插件产生的数据和记忆默认存在插件自带的结构化数据目录，
 * 可配置；并记住三个位置——初次安装位置（默认）、停留时间最长的位置、当前位置。
 */
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { access, readFile, writeFile } from 'node:fs/promises';

const HERE = dirname(fileURLToPath(import.meta.url));

/** 插件根目录（src|lib 下三级）。入口传参可覆盖，便于测试。 */
export function pluginRoot(): string {
  return join(HERE, '../../..');
}

export const DEFAULT_DATA_DIR = 'data';
export const DEFAULT_MEMORY_DIR = 'memory';

/** 默认数据根：<插件根>/data */
export function defaultDataRoot(pluginDir = pluginRoot()): string {
  return join(pluginDir, DEFAULT_DATA_DIR);
}

/** 默认记忆根：<插件根>/data/memory */
export function defaultMemoryRoot(pluginDir = pluginRoot()): string {
  return join(defaultDataRoot(pluginDir), DEFAULT_MEMORY_DIR);
}

/** 单次停留计入的上限（避免关机/假期被算成「停留」） */
export const MAX_STAY_GAP_MS = 12 * 60 * 60 * 1000;

export interface LocationVisit {
  firstSeen: number;
  lastSeen: number;
  /** 累计停留时长（ms），跨多次运行累加 */
  totalMs: number;
}

export interface LocationState {
  version: 1;
  /** 初次安装位置（首次记录后不再改） */
  installRoot: string | null;
  /** 当前位置 */
  currentRoot: string | null;
  /** 停留时间最长的位置（动态刷新） */
  longestStay: { root: string; totalMs: number } | null;
  visits: Record<string, LocationVisit>;
}

function emptyState(): LocationState {
  return { version: 1, installRoot: null, currentRoot: null, longestStay: null, visits: {} };
}

async function exists(path: string): Promise<boolean> {
  try { await access(path); return true; } catch { return false; }
}

export class LocationStore {
  constructor(
    private readonly pluginDir = pluginRoot(),
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /** 主路径：插件根下；主路径不可写时回退用户配置目录 */
  private paths(): string[] {
    return [
      join(this.pluginDir, '.ai-memory-locations.json'),
      join(homedir(), '.ai-memory', 'locations.json'),
    ];
  }

  get path(): string {
    return this.paths()[0];
  }

  async read(): Promise<LocationState> {
    for (const p of this.paths()) {
      try {
        const raw = JSON.parse(await readFile(p, 'utf8')) as Partial<LocationState>;
        const visits: Record<string, LocationVisit> = {};
        if (raw.visits && typeof raw.visits === 'object' && !Array.isArray(raw.visits)) {
          for (const [k, v] of Object.entries(raw.visits)) {
            const it = v as Partial<LocationVisit>;
            if (it && typeof it.totalMs === 'number' && Number.isFinite(it.totalMs)) {
              visits[k] = {
                firstSeen: typeof it.firstSeen === 'number' ? it.firstSeen : 0,
                lastSeen: typeof it.lastSeen === 'number' ? it.lastSeen : 0,
                totalMs: it.totalMs,
              };
            }
          }
        }
        return {
          version: 1,
          installRoot: typeof raw.installRoot === 'string' ? raw.installRoot : null,
          currentRoot: typeof raw.currentRoot === 'string' ? raw.currentRoot : null,
          longestStay: raw.longestStay && typeof raw.longestStay.root === 'string'
            ? { root: raw.longestStay.root, totalMs: Number(raw.longestStay.totalMs) || 0 }
            : null,
          visits,
        };
      } catch { /* 试下一个路径 */ }
    }
    return emptyState();
  }

  /**
   * 记录一次使用：累计上一位置停留、更新当前、刷新最长停留。
   * replaceInstallRootFrom：迁移时让「初次安装位置（默认位置）」跟随到新根。
   */
  async record(root: string, opts: { replaceInstallRootFrom?: string } = {}): Promise<LocationState> {
    const st = await this.read();
    const now = this.clock().getTime();
    const prev = st.currentRoot;
    if (prev) {
      const pv = st.visits[prev] ?? (st.visits[prev] = { firstSeen: now, lastSeen: now, totalMs: 0 });
      const gap = Math.max(0, Math.min(now - pv.lastSeen, MAX_STAY_GAP_MS));
      pv.totalMs += gap;
      pv.lastSeen = now;
    }
    const v = st.visits[root] ?? (st.visits[root] = { firstSeen: now, lastSeen: now, totalMs: 0 });
    v.lastSeen = now;
    if (!st.installRoot) st.installRoot = root;
    else if (opts.replaceInstallRootFrom && st.installRoot === opts.replaceInstallRootFrom) st.installRoot = root;
    st.currentRoot = root;
    let best: { root: string; totalMs: number } | null = null;
    for (const [r, vv] of Object.entries(st.visits)) {
      if (!best || vv.totalMs > best.totalMs) best = { root: r, totalMs: vv.totalMs };
    }
    st.longestStay = best;
    await this.write(st);
    return st;
  }

  private async write(st: LocationState): Promise<void> {
    const text = JSON.stringify(st, null, 2);
    for (const p of this.paths()) {
      try {
        await writeFile(p, text, 'utf8');
        return;
      } catch { /* 回退下一个路径 */ }
    }
  }
}

export interface PortableResolution {
  memoryRoot: string;
  source: 'env' | 'remembered' | 'default';
  state: LocationState;
}

/**
 * 解析记忆根（便携优先）：
 * 显式 env/参数 > 上次记住的当前位置（仍存在）> 插件自带 data/memory
 * 解析结果会登记三位置记忆。
 */
export async function resolvePortableMemoryRoot(opts: {
  envRoot?: string;
  pluginDir?: string;
  now?: Date;
} = {}): Promise<PortableResolution> {
  const pluginDir = opts.pluginDir ?? pluginRoot();
  const store = new LocationStore(pluginDir, () => opts.now ?? new Date());
  const explicit = (opts.envRoot ?? process.env.AI_MEMORY_ROOT ?? '').trim();
  if (explicit) {
    const state = await store.record(explicit);
    return { memoryRoot: explicit, source: 'env', state };
  }
  const prev = await store.read();
  if (prev.currentRoot && await exists(prev.currentRoot)) {
    const state = await store.record(prev.currentRoot);
    return { memoryRoot: prev.currentRoot, source: 'remembered', state };
  }
  const def = defaultMemoryRoot(pluginDir);
  const state = await store.record(def);
  return { memoryRoot: def, source: 'default', state };
}
