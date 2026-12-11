import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FtsIndex } from '../src/core/index/fts.js';
import { buildAll, verify } from '../src/core/index/manager.js';
import { FeedbackRecorder } from '../src/core/feedback/recorder.js';
import { parseMemoryFile } from '../src/core/store/markdown.js';

const dirs: string[] = [];
async function tmpRoot(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'aimem-a5wire-'));
  dirs.push(d);
  return d;
}
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop() as string, { recursive: true, force: true });
});

function md(status: string, title: string): string {
  return '---\nid: ' + title + '\ntype: state\nstatus: ' + status + '\ntrust: user_stated\ncreated: 2026-11-27\nupdated: 2026-11-27\n---\n\n# ' + title + '\n\n## 重要结论\nC\n';
}

describe('A5 接线：verify 报 status↔目录残骸', () => {
  it('active 却在 .archived/ 被检出，consistent=false', async () => {
    const root = await tmpRoot();
    const dir = join(root, 'projects', 'p', 'state', '.archived');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'm1.md'), md('active', 'm1'), 'utf8');
    const fts = new FtsIndex(':memory:');
    await buildAll(fts, root);
    const v = await verify(fts, root);
    fts.close();
    expect(v.statusIssues).toHaveLength(1);
    expect(v.statusIssues[0].kind).toBe('active-in-archived');
    expect(v.consistent).toBe(false);
  });

  it('正常记忆不报残骸，consistent=true', async () => {
    const root = await tmpRoot();
    const dir = join(root, 'projects', 'p', 'state');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'm1.md'), md('active', 'm1'), 'utf8');
    const fts = new FtsIndex(':memory:');
    await buildAll(fts, root);
    const v = await verify(fts, root);
    fts.close();
    expect(v.statusIssues).toHaveLength(0);
    expect(v.consistent).toBe(true);
  });
});

describe('A5 接线：feedback 硬想/未硬想计数落盘', () => {
  it('recordHardThink/recordUnseen 经 flush 写进 frontmatter', async () => {
    const root = await tmpRoot();
    const dir = join(root, 'projects', 'p', 'state');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'm1.md'), md('active', 'm1'), 'utf8');
    const rec = new FeedbackRecorder(root);
    rec.recordHardThink(['m1', 'm1']);   // 同批去重 → +1
    rec.recordUnseen(['m1', 'm1']);       // +1
    const r = await rec.flush();
    expect(r.written).toBe(1);
    const entry = parseMemoryFile(await (await import('node:fs/promises')).readFile(join(dir, 'm1.md'), 'utf8'), 'm1');
    expect(entry.hardThinkCount).toBe(1);
    expect(entry.unseenCount).toBe(1);
  });

  it('不覆盖既有计数（增量累加）', async () => {
    const root = await tmpRoot();
    const dir = join(root, 'projects', 'p', 'state');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'm1.md'), md('active', 'm1').replace('created:', 'hardThinkCount: 3\nunseenCount: 2\ncreated:'), 'utf8');
    const rec = new FeedbackRecorder(root);
    rec.recordHardThink(['m1']);
    await rec.flush();
    const entry = parseMemoryFile(await (await import('node:fs/promises')).readFile(join(dir, 'm1.md'), 'utf8'), 'm1');
    expect(entry.hardThinkCount).toBe(4);
    expect(entry.unseenCount).toBe(2);
  });
});
