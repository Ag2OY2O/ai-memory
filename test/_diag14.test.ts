import { describe, it } from "vitest";
import { FtsIndex, tokenize } from "../src/core/index/fts.js";
import type { Chunk } from "../src/core/types/index.js";
function ch(id: string, text: string): Chunk {
  return { id, source: id + ".md", heading: "h", headingLevel: 2,
    startLine: 1, endLine: 2, content: text, contentHash: id };
}
describe("诊断", () => {
  it("idf 与搜索", () => {
    const fts = new FtsIndex(":memory:");
    fts.upsertMany([ch("a", "pnpm 迁移 方案"), ch("b", "pnpm 更快")]);
    console.log("docCount=" + fts.docCount);
    const terms = tokenize("pnpm");
    console.log("terms=" + JSON.stringify(terms));
    const filtered = fts.filterQueryTerms(terms, 14);
    console.log("filtered=" + JSON.stringify(filtered));
    console.log("search(pnpm)=" + fts.search("pnpm", 5).length);
    fts.close();
  });
});