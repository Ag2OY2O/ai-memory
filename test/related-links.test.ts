import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  writeRelated, readRelated, pairKey, resolveEndpoint, resolvedRelated,
  relatedPath, type RelatedLink,
} from '../src/core/store/related-links.js';
import { writeAudit, auditPath } from '../src/core/store/audit.js';

const dirs: string[] = [];
async function tmpRoot(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'aimem-links-'));
  dirs.push(d);
  return d;
}

afterEach(async () => {
  while (dirs.length) {
    const d = dirs.pop() as string;
    await rm(d, { recursive: true, force: true });
  }
});

const L = (a: string, b: string, confidence = 0.8): RelatedLink =>
  ({ a, b, confidence, source: 'merge-review' });

describe('related 链接存储（.links/related.jsonl）', () => {
  it('写入后能读回，落在 .links/related.jsonl', async () => {
    const root = await tmpRoot();
    const r = await writeRelated(root, [L('a', 'b')]);
    expect(r.written).toBe(1);
    const links = await readRelated(root);
    expect(links).toHaveLength(1);
    expect(links[0].a).toBe('a');
    expect(links[0].b).toBe('b');
    expect(links[0].at).toBeTruthy();
  });

  it('双向键：a,b 与 b,a 视为同一对', () => {
    expect(pairKey('a', 'b')).toBe(pairKey('b', 'a'));
    expect(pairKey('a', 'b')).not.toBe(pairKey('a', 'c'));
  });

  it('重复写同一对不重复落盘（幂等）', async () => {
    const root = await tmpRoot();
    await writeRelated(root, [L('a', 'b')]);
    const again = await writeRelated(root, [L('a', 'b'), L('b', 'a')]);
    expect(again.written).toBe(0);
    expect(again.duplicated).toBe(2);
    expect(await readRelated(root)).toHaveLength(1);
  });

  it('端点不存在时丢弃并计数，不写盘', async () => {
    const root = await tmpRoot();
    const r = await writeRelated(root, [L('a', 'ghost'), L('x', 'y')], (id) => id !== 'ghost');
    expect(r.invalid).toBe(1);
    expect(r.written).toBe(1);
    const links = await readRelated(root);
    expect(links).toHaveLength(1);
    expect(links[0].a).toBe('x');
  });

  it('自环（a==b）判为无效', async () => {
    const root = await tmpRoot();
    const r = await writeRelated(root, [L('a', 'a')]);
    expect(r.invalid).toBe(1);
    expect(r.written).toBe(0);
  });

  it('空列表不写文件', async () => {
    const root = await tmpRoot();
    const r = await writeRelated(root, []);
    expect(r.written).toBe(0);
    expect(await readRelated(root)).toEqual([]);
  });

  it('坏行被跳过，不影响其余行（不因一行坏数据整批失败）', async () => {
    const root = await tmpRoot();
    await writeRelated(root, [L('a', 'b')]);
    // 追加一行坏 JSON
    const { appendFile } = await import('node:fs/promises');
    await appendFile(relatedPath(root), '{ 这不是 JSON\n', 'utf8');
    const links = await readRelated(root);
    expect(links).toHaveLength(1);
    expect(links[0].a).toBe('a');
  });

  it('文件不存在时读出空数组', async () => {
    const root = await tmpRoot();
    expect(await readRelated(root)).toEqual([]);
  });
});

describe('端点解析（沿 mergedInto 链，supersededBy 不转移）', () => {
  it('无合并时原样返回', () => {
    expect(resolveEndpoint('a', () => undefined)).toBe('a');
  });

  it('沿 mergedInto 链走到最终节点', () => {
    const map: Record<string, string> = { a: 'b', b: 'c' };
    expect(resolveEndpoint('a', (id) => map[id])).toBe('c');
  });

  it('链成环时不死循环', () => {
    const map: Record<string, string> = { a: 'b', b: 'a' };
    expect(resolveEndpoint('a', (id) => map[id])).toBeTruthy();
  });

  it('resolvedRelated 解析端点并丢弃塌成自环的边', async () => {
    const root = await tmpRoot();
    await writeRelated(root, [L('old', 'x')]);
    const map: Record<string, string> = { old: 'new' };
    const { edges, dangling } = await resolvedRelated(root, (id) => map[id]);
    expect(edges).toHaveLength(1);
    expect(edges[0].a).toBe('new');
    expect(dangling).toBe(0);
  });

  it('解析后同体的边被丢弃（塌成自环）', async () => {
    const root = await tmpRoot();
    await writeRelated(root, [L('old', 'x')]);
    const map: Record<string, string> = { old: 'x' };
    const { edges } = await resolvedRelated(root, (id) => map[id]);
    expect(edges).toHaveLength(0);
  });
});

describe('通用审计（events-YYYY-MM-DD.jsonl）', () => {
  it('写入后落在 .audit/events-<日期>.jsonl', async () => {
    const root = await tmpRoot();
    await writeAudit(root, { stage: 'organize', event: 'related_link_written', detail: { written: 3 } });
    const raw = await readFile(auditPath(root), 'utf8');
    const obj = JSON.parse(raw.trim());
    expect(obj.stage).toBe('organize');
    expect(obj.event).toBe('related_link_written');
    expect(obj.level).toBe('info');
    expect(obj.detail?.written).toBe(3);
    expect(obj.at).toBeTruthy();
  });

  it('审计失败不抛（审计是留痕手段，不能拖垮主流程）', async () => {
    // 用不存在的根路径（无法创建目录）
    await expect(
      writeAudit('/proc/nonexistent-root-xyz', { stage: 'organize', event: 'x' }),
    ).resolves.toBeUndefined();
  });
});
