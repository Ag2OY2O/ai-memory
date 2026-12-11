import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, readFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  moveWithWx, saveStage, loadStage, stagePath, reclaimOrphans,
  newStage, acquireLease, completePhase,
} from '../src/core/index.js';

const dirs: string[] = [];
async function tmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'aimem-wio-'));
  dirs.push(d);
  return d;
}
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop() as string, { recursive: true, force: true });
});
async function exists(p: string): Promise<boolean> {
  try { await access(p); return true; } catch { return false; }
}
function candidate(id: string, conclusion: string): string {
  return '---\nid: ' + id + '\ntype: convention\nstatus: active\ntrust: user_stated\nlayer: project\ncreated: 2026-11-28\nupdated: 2026-11-28\n---\n\n# ' + id + '\n\n## 重要结论\n' + conclusion + '\n';
}

describe('目录事务接线：搬运 wx 语义（ 第7阶段）', () => {
  it('搬运成功：目标落 projects/项目/类/，源删除', async () => {
    const root = await tmp();
    const mem = join(root, 'mem');
    const temp = join(root, 'temp');
    await mkdir(temp, { recursive: true });
    const src = join(temp, 'mem_a.md');
    await writeFile(src, candidate('mem_a', '结论A'), 'utf8');
    const r = await moveWithWx({ srcAbs: src, memoryRoot: mem, projectName: 'p1', origin: 'root', fresh: 'f' });
    expect(r.ok).toBe(true);
    expect(r.targetRel).toBe('projects/p1/convention/mem_a.md');
    expect(r.recast).toBe(false);
    expect(await exists(src)).toBe(false);              // 源已删
    expect(await exists(join(mem, r.targetRel!))).toBe(true);
  });

  it('preview-global 候选 → global/类/', async () => {
    const root = await tmp();
    const mem = join(root, 'mem');
    const temp = join(root, 'temp', 'preview-global');
    await mkdir(temp, { recursive: true });
    const src = join(temp, 'mem_g.md');
    await writeFile(src, candidate('mem_g', '结论G').replace('layer: project', 'layer: global'), 'utf8');
    const r = await moveWithWx({ srcAbs: src, memoryRoot: mem, projectName: 'p1', origin: 'preview-global', fresh: 'f' });
    expect(r.ok).toBe(true);
    expect(r.targetRel).toBe('global/convention/mem_g.md');
  });

  it('EEXIST：目标已存在 → 重铸 id，不覆盖原文件', async () => {
    const root = await tmp();
    const mem = join(root, 'mem');
    const temp = join(root, 'temp');
    const existing = join(mem, 'projects', 'p1', 'convention', 'mem_a.md');
    await mkdir(join(mem, 'projects', 'p1', 'convention'), { recursive: true });
    await writeFile(existing, candidate('mem_a', '原有内容'), 'utf8');
    const before = await readFile(existing, 'utf8');
    const src = join(temp, 'mem_a.md');
    await mkdir(temp, { recursive: true });
    await writeFile(src, candidate('mem_a', '新内容'), 'utf8');
    const r = await moveWithWx({ srcAbs: src, memoryRoot: mem, projectName: 'p1', origin: 'root', fresh: 'f' });
    expect(r.ok).toBe(true);
    expect(r.recast).toBe(true);
    expect(r.targetRel).toContain('_r');
    expect(await readFile(existing, 'utf8')).toBe(before);   // 原文件一字未动
  });

  it('源读失败 → 返回失败不抛', async () => {
    const root = await tmp();
    const r = await moveWithWx({ srcAbs: join(root, 'aimem-不存在-xyz.md'), memoryRoot: join(root, 'm'), projectName: 'p', origin: 'root', fresh: 'f' });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('读源文件失败');
  });
});

describe('目录事务接线：stage.json 落盘/读取（ 第7阶段）', () => {
  it('保存后能读回，断点阶段保留', async () => {
    const root = await tmp();
    const dir = join(root, 'session-1');
    let s = newStage('session-1', new Date('2026-11-28T00:00:00Z'));
    s = acquireLease(s, 'session-1').stage;
    s = completePhase(s, 'trigger');
    const path = await saveStage(dir, s);
    expect(path).toBe(stagePath(dir));
    const back = await loadStage(dir);
    expect(back?.phase).toBe('directory');
    expect(back?.completed).toContain('trigger');
    expect(back?.lease?.sessionId).toBe('session-1');
  });

  it('不存在/坏 JSON → 返回 null 不抛', async () => {
    const root = await tmp();
    expect(await loadStage(join(root, 'none'))).toBeNull();
    await mkdir(join(root, 'bad'), { recursive: true });
    await writeFile(stagePath(join(root, 'bad')), '{坏JSON', 'utf8');
    expect(await loadStage(join(root, 'bad'))).toBeNull();
  });
});

describe('目录事务接线：孤儿回收（默认 dry-run）', () => {
  const old = new Date('2026-11-01T00:00:00Z');
  async function orphanDir(root: string, name: string): Promise<string> {
    const dir = join(root, name);
    await saveStage(dir, newStage(name, old));   // updatedAt 很旧 + 无租约 → 孤儿
    return dir;
  }

  it('默认 dry-run：只报告不删除', async () => {
    const root = await tmp();
    const dir = await orphanDir(root, 'orphan-1');
    const r = await reclaimOrphans(root, { now: new Date('2026-11-28T00:00:00Z') });
    expect(r.dryRun).toBe(true);
    expect(r.orphans).toContain('orphan-1');
    expect(r.removed).toBe(0);
    expect(await exists(dir)).toBe(true);
  });

  it('apply:true 才真删，且只删孤儿', async () => {
    const root = await tmp();
    const orphan = await orphanDir(root, 'orphan-1');
    const freshDir = join(root, 'fresh-1');
    await saveStage(freshDir, newStage('fresh-1', new Date('2026-11-28T00:00:00Z')));
    const r = await reclaimOrphans(root, { apply: true, now: new Date('2026-11-28T00:00:00Z') });
    expect(r.removed).toBe(1);
    expect(await exists(orphan)).toBe(false);
    expect(await exists(freshDir)).toBe(true);   // 非孤儿保留
  });

  it('无 stage.json 的目录不碰', async () => {
    const root = await tmp();
    const plain = join(root, 'plain');
    await mkdir(plain, { recursive: true });
    await writeFile(join(plain, 'x.md'), '不是 stage', 'utf8');
    const r = await reclaimOrphans(root, { apply: true });
    expect(r.orphans).toHaveLength(0);
    expect(await exists(plain)).toBe(true);
  });
});
