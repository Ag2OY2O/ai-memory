/**
 * 用户预设存储（按 tab 独立，每 tab 最多 3 套）。
 *
 * 设计：纯逻辑 + 可注入 store，便于单测；文件实现落 <数据根>/presets.json（便携）。
 * 与设置页渲染解耦：本模块只管「存/取/删/套用」，不碰 UI。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const MAX_PRESETS_PER_TAB = 3;

export interface UserPreset {
  name: string;
  /** 该 tab 内的字段值（path 字符串 → 值） */
  values: Record<string, unknown>;
  createdAt: string;
}

export interface PresetFile {
  version: 1;
  /** tabKey → 该 tab 的用户预设列表 */
  tabs: Record<string, UserPreset[]>;
}

export interface PresetStore {
  read(): Promise<PresetFile>;
  write(file: PresetFile): Promise<void>;
}

function emptyFile(): PresetFile {
  return { version: 1, tabs: {} };
}

/** 文件实现：<dir>/presets.json */
export class FilePresetStore implements PresetStore {
  constructor(private readonly dir: string) {}

  get path(): string {
    return join(this.dir, 'presets.json');
  }

  async read(): Promise<PresetFile> {
    try {
      const raw = JSON.parse(await readFile(this.path, 'utf8')) as Partial<PresetFile>;
      const tabs: Record<string, UserPreset[]> = {};
      if (raw.tabs && typeof raw.tabs === 'object') {
        for (const [k, v] of Object.entries(raw.tabs)) {
          if (Array.isArray(v)) {
            tabs[k] = v.filter((x): x is UserPreset =>
              !!x && typeof x === 'object' && typeof (x as UserPreset).name === 'string');
          }
        }
      }
      return { version: 1, tabs };
    } catch {
      return emptyFile();
    }
  }

  async write(file: PresetFile): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(this.path, JSON.stringify(file, null, 2), 'utf8');
  }
}

/** 内存实现（测试用） */
export class MemoryPresetStore implements PresetStore {
  private file: PresetFile = emptyFile();
  async read(): Promise<PresetFile> { return JSON.parse(JSON.stringify(this.file)); }
  async write(f: PresetFile): Promise<void> { this.file = JSON.parse(JSON.stringify(f)); }
}

export type SaveResult =
  | { ok: true; preset: UserPreset }
  | { ok: false; reason: 'limit' | 'duplicate' | 'empty-name' };

/** 列出某 tab 的预设 */
export async function listPresets(store: PresetStore, tab: string): Promise<UserPreset[]> {
  const f = await store.read();
  return f.tabs[tab] ?? [];
}

/** 保存预设：每 tab 最多 3 套；同名拒绝；空名拒绝 */
export async function savePreset(
  store: PresetStore, tab: string, name: string, values: Record<string, unknown>,
  now: Date = new Date(),
): Promise<SaveResult> {
  const trimmed = name.trim();
  if (!trimmed) return { ok: false, reason: 'empty-name' };
  const f = await store.read();
  const list = f.tabs[tab] ?? [];
  if (list.some(x => x.name === trimmed)) return { ok: false, reason: 'duplicate' };
  if (list.length >= MAX_PRESETS_PER_TAB) return { ok: false, reason: 'limit' };
  const preset: UserPreset = { name: trimmed, values, createdAt: now.toISOString() };
  f.tabs[tab] = [...list, preset];
  await store.write(f);
  return { ok: true, preset };
}

/** 删除预设 */
export async function deletePreset(store: PresetStore, tab: string, name: string): Promise<boolean> {
  const f = await store.read();
  const list = f.tabs[tab] ?? [];
  const next = list.filter(x => x.name !== name);
  if (next.length === list.length) return false;
  f.tabs[tab] = next;
  await store.write(f);
  return true;
}

/** 取某 tab 的某个预设 */
export async function getPreset(store: PresetStore, tab: string, name: string): Promise<UserPreset | undefined> {
  const list = await listPresets(store, tab);
  return list.find(x => x.name === name);
}

/** 深合并：把预设值套到配置上（只覆盖预设里有的键） */
export function applyPresetToConfig<T extends Record<string, unknown>>(
  config: T, values: Record<string, unknown>,
): T {
  const out: Record<string, unknown> = { ...config };
  for (const [k, v] of Object.entries(values)) {
    const cur = out[k];
    if (v && typeof v === 'object' && !Array.isArray(v) && cur && typeof cur === 'object' && !Array.isArray(cur)) {
      out[k] = applyPresetToConfig(cur as Record<string, unknown>, v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out as T;
}
