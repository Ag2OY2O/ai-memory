import { describe, it, expect } from "vitest";
import { computeSignals, evaluateRecall, fuseExpansion, rrfScore, DEFAULT_RECALL_GATE, RECALL_GATE_POLICY } from "../src/core/search/recall-gate.js";

describe("召回充分性门控（）", () => {
  it("policy 版本存在", () => { expect(RECALL_GATE_POLICY).toBe("v1"); });
  it("四信号", () => {
    const s = computeSignals([{ score: 0.5, hitWords: ["a"] }, { score: 0.3, hitWords: ["b"] }, { score: 0.1, hitWords: ["a", "b"] }], 2);
    expect(s.candidateCount).toBe(3);
    expect(s.topScore).toBeCloseTo(0.5, 6);
    expect(s.topGap).toBeCloseTo(0.2, 6);
    expect(s.wordCoverage).toBeCloseTo(1, 6);
  });
  it("空候选信号全零", () => { expect(computeSignals([], 3)).toEqual({ candidateCount: 0, topScore: 0, topGap: 0, wordCoverage: 0 }); });
  it("够用 → keep", () => { const d = evaluateRecall({ candidateCount: 8, topScore: 0.5, topGap: 0.1, wordCoverage: 0.9 }); expect(d.verdict).toBe("keep"); });
  it("topScore 太低 → hopeless", () => { const d = evaluateRecall({ candidateCount: 2, topScore: 0.01, topGap: 0.1, wordCoverage: 0.9 }); expect(d.verdict).toBe("hopeless"); });
  it("候选不足 → expand1", () => { const d = evaluateRecall({ candidateCount: 2, topScore: 0.5, topGap: 0.1, wordCoverage: 0.8 }); expect(d.verdict).toBe("expand1"); });
  it("严重不足 → expand2", () => { const d = evaluateRecall({ candidateCount: 1, topScore: 0.5, topGap: 0.1, wordCoverage: 0.2 }); expect(d.verdict).toBe("expand2"); });
  it("fail-open", () => { const d = evaluateRecall({ candidateCount: 0, topScore: 0, topGap: 0, wordCoverage: 0 }, { ...DEFAULT_RECALL_GATE, enabled: false }); expect(d.verdict).toBe("keep"); });
});

describe("扩检轮加权 RRF", () => {
  it("RRF 递减", () => { expect(rrfScore(1)).toBeGreaterThan(rrfScore(2)); });
  it("本地重排 → 统一本地名次不加权", () => {
    const out = fuseExpansion([{ id: "a", localRank: 1 }], [{ id: "b", localRank: 2 }], false);
    expect(out[0].id).toBe("a");
    expect(out[0].score).toBeCloseTo(rrfScore(1), 6);
  });
  it("API重排 → 原池 0.86API+0.14本地", () => {
    const out = fuseExpansion([{ id: "a", apiRank: 1, localRank: 2 }], [], true);
    expect(out[0].score).toBeCloseTo(0.86 * rrfScore(1) + 0.14 * rrfScore(2), 6);
  });
  it("新池 0.88本地（0.12丢弃）", () => {
    const out = fuseExpansion([], [{ id: "b", localRank: 1 }], true);
    expect(out[0].score).toBeCloseTo(0.88 * rrfScore(1), 6);
  });
  it("新池第1仍低于原池API第2（无背书打折）", () => {
    const out = fuseExpansion([{ id: "known", apiRank: 2, localRank: 1 }], [{ id: "fresh", localRank: 1 }], true);
    const k = out.find(x => x.id === "known")!.score;
    const f = out.find(x => x.id === "fresh")!.score;
    expect(k).toBeGreaterThan(f);
  });
});