import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SETTINGS_FIELDS, SETTINGS_TABS, buildSettingsView, applyDataDirChange, buildJournalRows } from '../src/panel/settings.js';

const dirs: string[] = [];
afterEach(async () => { while (dirs.length) await rm(dirs.pop() as string, { recursive: true, force: true }); });
async function base(): Promise<string> { const d = await mkdtemp(join(tmpdir(), 'aimem-settings-')); dirs.push(d); return d; }
const exists = async (x: string) => { try { await access(x); return true; } catch { return false; } };

describe('设置页字段清单', () => {
  it('数据目录是专项字段，出现在基础-存储组', () => {
    const f = SETTINGS_FIELDS.find(x => x.special === 'dataDir');
    expect(f).toBeTruthy();
    expect(f!.path).toEqual(['dataDir']);
    expect(f!.tab).toBe('basic');
    expect(f!.group).toBe('存储');
    expect(f!.kind).toBe('path');
  });
  it('每个字段的 tab/group 都在标签页定义里', () => {
    const tabs = new Map(SETTINGS_TABS.map(t => [t.key, t.groups]));
    for (const f of SETTINGS_FIELDS) {
      expect(tabs.has(f.tab)).toBe(true);
      expect(tabs.get(f.tab)!.includes(f.group)).toBe(true);
    }
  });
});

describe('设置页视图', () => {
  it('数据目录行展示三位置，其余字段取配置值', () => {
    const dataPath = { memoryRoot: '/m/memory', source: 'default' as const, installRoot: '/m/memory', currentRoot: '/m/memory', longestStay: { root: '/m/memory', totalMs: 60000 } };
    const view = buildSettingsView({ idleDistillMinutes: 30 }, dataPath);
    const basic = view.find(v => v.key === 'basic')!;
    const storage = basic.groups.find(g => g.name === '存储')!;
    const dataDir = storage.rows.find(r => r.field.special === 'dataDir')!;
    expect(dataDir.value).toEqual(dataPath);
    const distill = view.find(v => v.key === 'distill')!;
    const idle = distill.groups[0].rows.find(r => r.field.path.join('.') === 'idleDistillMinutes')!;
    expect(idle.value).toBe(30);
  });
  it('日志着色：error 红 / warn 黄 / info 默认', () => {
    const rows = buildJournalRows([
      { at: 'a', level: 'error', event: 'e' },
      { at: 'b', level: 'warn', event: 'w' },
      { at: 'c', level: 'info', event: 'i' },
    ]);
    expect(rows.map(r => r.color)).toEqual(['red', 'yellow', 'default']);
  });
});

describe('设置页改数据目录', () => {
  it('调用迁移：文件到位、源消失', async () => {
    const b = await base();
    const plugin = join(b, 'plugin'); await mkdir(plugin, { recursive: true });
    const from = join(b, 'old'); await mkdir(join(from, 'memory'), { recursive: true });
    await writeFile(join(from, 'memory', 'a.md'), 'x', 'utf8');
    const to = join(b, 'new');
    const r = await applyDataDirChange({ currentRoot: from, to, pluginDir: plugin });
    expect(r.ok).toBe(true);
    expect(await exists(join(to, 'memory', 'a.md'))).toBe(true);
    expect(await exists(from)).toBe(false);
  });
});
