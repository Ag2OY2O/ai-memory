import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FtsIndex } from "../src/core/index/fts.js";
import { hybridSearch } from "../src/core/search/index.js";
import type { Chunk } from "../src/core/types/index.js";

const dirs: string[] = [];
afterEach(async () => { while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true }); });

function ch(id: string, text: string): Chunk {
  return { id, source: id + ".md", heading: "h", headingLevel: 2,
    startLine: 1, endLine: 2, content: text, contentHash: id };
}

describe("hybridSearch 门控扩检集成（）", () => {
  it("门控开启且候选充足时正常返回", async () => {
    const root = await mkdtemp(join(tmpdir(), "aimem-gate-")); dirs.push(root);
    for (const [id, text] of [["a", "pnpm 迁移 方案"], ["b", "pnpm 更快"]] as const) {
      await writeFile(join(root, id + ".md"), text, "utf8");
    }
    const fts = new FtsIndex(":memory:");
    fts.upsertMany([ch("a", "pnpm 迁移 方案"), ch("b", "pnpm 更快")]);
    const r = await hybridSearch("pnpm", { fts, memoryRoot: root }, { topK: 2 });
    expect(r.hits.length).toBeGreaterThan(0);
    fts.close();
  });
  it("无结果时正常返回空（fail-open 不阻断）", async () => {
    const root = await mkdtemp(join(tmpdir(), "aimem-gate-")); dirs.push(root);
    const fts = new FtsIndex(":memory:");
    const r = await hybridSearch("完全不存在的查询xyz", { fts, memoryRoot: root }, { topK: 2 });
    expect(Array.isArray(r.hits)).toBe(true);
    fts.close();
  });
});