import { describe, it, expect, beforeEach } from 'vitest';
import { judgeExtract, filterCandidates, totalScore, DEFAULT_EXTRACT_THRESHOLDS } from '../src/core/distill/extract.js';
import {
  assembleQuality, judgeQuality, scoreEvidence, scoreUniqueness, scoreTrust,
  scoreClarity, scoreApplicability, normalizeQuality,
} from '../src/core/distill/quality.js';
import { DEFAULT_THRESHOLDS } from '../src/core/distill/types.js';
import { extractJson } from '../src/core/distill/llm.js';
import { buildDistillSystemPrompt } from '../src/core/distill/prompt.js';
import { clearFallbacks } from '../src/core/log.js';
import type { ExtractedCandidate, DistilledItem } from '../src/core/distill/types.js';

beforeEach(() => clearFallbacks());

function mkCand(s: [number, number, number]): ExtractedCandidate {
  return { content: 'x', score: { relevance: s[0], progress: s[1], correctness: s[2] }, eventIndex: 0 };
}
function mkItem(over: Partial<DistilledItem> = {}): DistilledItem {
  return {
    type: 'decision', layer: 'project', title: 't',
    conclusion: '用 TypeScript 实现，因为要复用类型定义。',
    applicability: '仅当目标平台支持 Node 22 时',
    sources: [
      { at: '2026-11-06', speaker: 'user', content: '用最优解' },
      { at: '2026-11-06', speaker: 'user', content: '我只会 vibe coding' },
    ],
    ...over,
  };
}

describe('阶段一 抽取（三维打分）', () => {
  it('总分是三项相加', () => {
    expect(totalScore(mkCand([2, 2, 2]))).toBe(6);
  });
  it('≥5 判为正向', () => {
    expect(judgeExtract(mkCand([2, 2, 1]))).toBe('positive');
    expect(judgeExtract(mkCand([2, 2, 2]))).toBe('positive');
  });
  it('≤1 判为负向', () => {
    expect(judgeExtract(mkCand([0, 1, 0]))).toBe('negative');
    expect(judgeExtract(mkCand([0, 0, 0]))).toBe('negative');
  });
  it('2~4 一律丢弃', () => {
    expect(judgeExtract(mkCand([1, 1, 0]))).toBe('discard');
    expect(judgeExtract(mkCand([2, 1, 1]))).toBe('discard');
    expect(judgeExtract(mkCand([2, 2, 0]))).toBe('discard');
  });
  it('批量筛选正确分类', () => {
    const r = filterCandidates([
      mkCand([2, 2, 2]), mkCand([0, 0, 1]), mkCand([1, 1, 1]),
    ]);
    expect(r.positive.length).toBe(1);
    expect(r.negative.length).toBe(1);
    expect(r.discarded.length).toBe(1);
  });
});

describe('阶段三 质量打分', () => {
  it('依据分：对数曲线 0→0 / 1→9（孤证失全局资格） / 2→15 / 3→19 / 5→25 封顶', () => {
    expect(scoreEvidence([])).toBe(0);
    expect(scoreEvidence([{ at: '', speaker: 'user', content: 'a' }])).toBe(9);
    expect(scoreEvidence([
      { at: '', speaker: 'user', content: 'a' },
      { at: '', speaker: 'user', content: 'b' },
    ])).toBe(15);
    expect(scoreEvidence([
      { at: '', speaker: 'user', content: 'a' },
      { at: '', speaker: 'user', content: 'b' },
      { at: '', speaker: 'user', content: 'c' },
    ])).toBe(19);
    expect(scoreEvidence([
      { at: '', speaker: 'user', content: 'a' },
      { at: '', speaker: 'user', content: 'b' },
      { at: '', speaker: 'user', content: 'c' },
      { at: '', speaker: 'user', content: 'd' },
      { at: '', speaker: 'user', content: 'e' },
    ])).toBe(25);
  });

  it('去重分：相似度<0.86 满分，越高越低', () => {
    expect(scoreUniqueness(0.5)).toBe(15);
    expect(scoreUniqueness(0.86)).toBe(15);
    expect(scoreUniqueness(1.0)).toBe(0);
    const mid = scoreUniqueness(0.93);
    expect(mid).toBeGreaterThan(0);
    expect(mid).toBeLessThan(15);
  });

  it('来源可信：用户亲述 > 推断 > 转载', () => {
    expect(scoreTrust('user_stated')).toBe(15);
    expect(scoreTrust('agent_inferred')).toBe(10);
    expect(scoreTrust('external_copied')).toBe(6);
  });

  it('结论空话得0分', () => {
    expect(scoreClarity('要认真')).toBe(0);
    expect(scoreClarity('要注意细节')).toBe(0);
    expect(scoreClarity('需谨慎')).toBe(0);
  });

  it('结论太短扣分', () => {
    expect(scoreClarity('用TS')).toBeLessThan(20);
  });

  it('结论明确得满分', () => {
    expect(scoreClarity('用 TypeScript 实现，因为要复用 DSH 的类型定义。')).toBe(20);
  });

  it('没写适用条件得0分（必填项）', () => {
    expect(scoreApplicability(undefined)).toBe(0);
    expect(scoreApplicability('')).toBe(0);
  });

  it('适用条件太敷衍打折', () => {
    expect(scoreApplicability('通用')).toBeLessThan(25);
  });

  it('适用条件明确得满分', () => {
    expect(scoreApplicability('仅当目标平台支持 Node 22 时')).toBe(25);
  });

  it('assembleQuality 汇总五个维度', () => {
    const q = assembleQuality(mkItem(), 0.5, 'user_stated');
    expect(q.total).toBe(q.applicability + q.evidence + q.clarity + q.trust + q.uniqueness);
    expect(q.total).toBeGreaterThanOrEqual(86); // 高质量条目应过全局线
  });

  it('normalizeQuality 会 clamp 越界值', () => {
    const q = normalizeQuality({ applicability: 999, evidence: -5, clarity: 20, trust: 15, uniqueness: 15 });
    expect(q.applicability).toBe(25);
    expect(q.evidence).toBe(0);
  });
});

describe('双阈值判定', () => {
  const mkQ = (total: number) => normalizeQuality({
    applicability: 25, evidence: 25, clarity: 20, trust: 15, uniqueness: 15,
  });

  it('<68 拒绝', () => {
    const q = { total: 50, applicability: 10, evidence: 20, clarity: 10, trust: 10, uniqueness: 0 };
    expect(judgeQuality(q).action).toBe('reject');
  });

  it('68~85 只写项目', () => {
    const q = { total: 75, applicability: 20, evidence: 25, clarity: 15, trust: 10, uniqueness: 5 };
    expect(judgeQuality(q).action).toBe('project');
  });

  it('≥86 可提交审判', () => {
    const q = { total: 90, applicability: 25, evidence: 25, clarity: 20, trust: 15, uniqueness: 5 };
    expect(judgeQuality(q).action).toBe('global_candidate');
  });

  it('阈值边界：68 恰好准入', () => {
    const q = { total: 68, applicability: 20, evidence: 25, clarity: 13, trust: 10, uniqueness: 0 };
    expect(judgeQuality(q).action).toBe('project');
  });

  it('阈值边界：86 恰好可提交审判', () => {
    const q = { total: 86, applicability: 25, evidence: 25, clarity: 20, trust: 15, uniqueness: 1 };
    expect(judgeQuality(q).action).toBe('global_candidate');
  });

  it('默认阈值是 68/86（与容量阈值同数字）', () => {
    expect(DEFAULT_THRESHOLDS.projectMin).toBe(68);
    expect(DEFAULT_THRESHOLDS.globalMin).toBe(86);
  });
});

describe('JSON 抽取（模型输出容错）', () => {
  it('纯 JSON 直接解析', () => {
    expect(extractJson('{"items":[]}')).toEqual({ items: [] });
  });
  it('带代码围栏能解析', () => {
    expect(extractJson('好的：\n```json\n{"items":[]}\n```')).toEqual({ items: [] });
  });
  it('带前后说明文字能解析', () => {
    expect(extractJson('这是结果 {"items":[]} 完毕')).toEqual({ items: [] });
  });
  it('完全不是 JSON 返回 null', () => {
    expect(extractJson('抱歉我无法完成')).toBeNull();
  });
});

describe('提示词包含八类判定链', () => {
  it('八类全部出现在提示词里', () => {
    const p = buildDistillSystemPrompt();
    for (const t of ['identity', 'principle', 'lesson', 'decision', 'convention', 'knowledge', 'preference', 'state']) {
      expect(p).toContain(t);
    }
  });
  it('前置默认语境为中文', () => {
    const p = buildDistillSystemPrompt();
    expect(p).toContain('默认语境');
    expect(p).toContain('中文书写');
  });

  it('要求 sources 只回编号数组（编号协议取代逐字复制，2026-11-24）', () => {
    const p = buildDistillSystemPrompt();
    expect(p).toContain('编号数组');
    expect(p).not.toContain('逐字复制');
  });
  it('明确说明情境差异不是重复', () => {
    expect(buildDistillSystemPrompt()).toContain('情境');
  });
});
