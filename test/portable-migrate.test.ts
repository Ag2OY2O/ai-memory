import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile, access, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocationStore, resolvePortableMemoryRoot, defaultMemoryRoot } from '../src/core/config/portable.js';
import { migrateDataRoot } from '../src/core/config/migrate.js';
import { harnessLockPath, acquireHarnessLock } from '../src/core/config/harness-lock.js';
import { maintenancePath } from '../src/core/config/maintenance.js';

const dirs: string[] = [];
afterEach(async () => { while (dirs.length) await rm(dirs.pop() as string, { recursive: true, force: true }); });
async function base(): Promise<string> { const d = await mkdtemp(join(tmpdir(), 'aimem-port-')); dirs.push(d); return d; }
const exists = async (x: string) => { try { await access(x); return true; } catch { return false; } };

describe('三位置记忆', () => {
  it('installRoot 首次写入、longestStay 按累计、currentRoot 跟随', async () => {
    const b = await base();
    let now = 0;
    const s = new LocationStore(b, () => new Date(now));
    await s.record('/a'); now = 60_000;
    await s.record('/b'); now = 120_000;
    await s.record('/a');
    const st = await s.read();
    expect(st.installRoot).toBe('/a');
    expect(st.currentRoot).toBe('/a');
    expect(st.visits['/a'].totalMs).toBe(60_000);
    expect(st.visits['/b'].totalMs).toBe(60_000);
    expect(st.longestStay).not.toBeNull();
  });
  it('迁移时 installRoot 跟随新根', async () => {
    const b = await base();
    const s = new LocationStore(b);
    await s.record('/old');
    await s.record('/new', { replaceInstallRootFrom: '/old' });
    expect((await s.read()).installRoot).toBe('/new');
  });
  it('记住的当前位置失效 → 回落插件默认 data/memory', async () => {
    const b = await base();
    const plugin = join(b, 'plugin'); await mkdir(plugin, { recursive: true });
    const s = new LocationStore(plugin);
    await s.record(join(b, 'gone'));
    const r = await resolvePortableMemoryRoot({ pluginDir: plugin, envRoot: '' });
    expect(r.source).toBe('default');
    expect(r.memoryRoot).toBe(defaultMemoryRoot(plugin));
  });
});

describe('数据目录迁移', () => {
  async function setup() {
    const b = await base();
    const plugin = join(b, 'plugin'); await mkdir(plugin, { recursive: true });
    const from = join(b, 'from'); await mkdir(join(from, 'memory'), { recursive: true });
    await writeFile(join(from, 'memory', 'a.md'), 'x', 'utf8');
    const to = join(b, 'to');
    return { b, plugin, from, to };
  }
  it('成功迁移：文件到位、源消失、维护文件清理、installRoot=新根', async () => {
    const { plugin, from, to } = await setup();
    const r = await migrateDataRoot({ from, to, pluginDir: plugin, waitTimeoutMs: 1000, pollMs: 10 });
    expect(r.ok).toBe(true);
    expect(await exists(join(to, 'memory', 'a.md'))).toBe(true);
    expect(await exists(from)).toBe(false);
    expect(await exists(maintenancePath(plugin))).toBe(false);
    const st = await new LocationStore(plugin).read();
    expect(st.installRoot).toBe(to);
    expect(st.currentRoot).toBe(to);
  }, 20000); // 迁移内部会 execFile tasklist，机器忙时可能 >5s，放宽超时防误报
  it('目标非空 → 拒绝，源保留', async () => {
    const { plugin, from, to } = await setup();
    await mkdir(to, { recursive: true }); await writeFile(join(to, 'x.txt'), 'y');
    const r = await migrateDataRoot({ from, to, pluginDir: plugin, waitTimeoutMs: 1000, pollMs: 10 });
    expect(r.ok).toBe(false);
    expect(await exists(from)).toBe(true);
    expect(await exists(maintenancePath(plugin))).toBe(false);
  });
  it('Harness 活跃 → 超时失败，但维护模式已退出', async () => {
    const { plugin, from, to } = await setup();
    const lock = harnessLockPath(plugin);
    expect(await acquireHarnessLock(lock, 999999, Date.now())).toBe(true);
    const r = await migrateDataRoot({ from, to, pluginDir: plugin, waitTimeoutMs: 0, pollMs: 1 });
    expect(r.ok).toBe(false);
    expect(await exists(maintenancePath(plugin))).toBe(false);
    expect(await exists(from)).toBe(true);
  });
});
