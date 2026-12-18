import { describe, it, expect } from 'vitest';
import {
  applicabilityFactor, applyApplicabilityGate,
  STRONG_FACTOR, WEAK_FACTOR,
} from '../src/core/search/applicability.js';
import type { SearchHit } from '../src/core/types/index.js';

function hit(id: string, score: number, applicability?: string): SearchHit {
  return {
    chunk: { id, source: id + '.md', heading: id, headingLevel: 1, startLine: 1, endLine: 1,
      content: id, contentHash: id },
    score, channels: ['bm25'], fileExists: true, applicability,
  };
}

describe('适用条件门禁', () => {
  it('有词交集时不降，反而轻微加分', () => {
    const e = applicabilityFactor('买红色背包怎么选', '红色背包场景适用');
    expect(e.overlap).toBeGreaterThan(0);
    expect(e.factor).toBeGreaterThanOrEqual(1);
  });

  it('零交集 + 强限定词 → 强降（用户场景：黑色经验遇红色查询）', () => {
    const e = applicabilityFactor('买红色背包怎么选', '仅黑色高分低价优先场景');
    expect(e.overlap).toBe(0);
    expect(e.strong).toBe(true);
    expect(e.factor).toBe(STRONG_FACTOR);
  });

  it('零交集但无强限定词 → 轻降，不误杀', () => {
    const e = applicabilityFactor('怎么部署服务', '在项目里提交代码时');
    expect(e.overlap).toBe(0);
    expect(e.strong).toBe(false);
    expect(e.factor).toBe(WEAK_FACTOR);
  });

  it('空适用条件不动（不惩罚旧记忆）', () => {
    expect(applicabilityFactor('任意查询', '').factor).toBe(1);
    expect(applicabilityFactor('任意查询', undefined).factor).toBe(1);
  });

  it('门禁后排序：不匹配记忆掉到匹配记忆之后', () => {
    const hits = [
      hit('black', 10, '仅黑色场景才适用'),
      hit('generic', 8, undefined),
      hit('red', 9, '红色背包场景适用'),
    ];
    const out = applyApplicabilityGate(hits, '买红色背包', h => h.applicability);
    expect(out[0].chunk.id).toBe('red');
    expect(out[1].chunk.id).toBe('generic');
    expect(out[2].chunk.id).toBe('black');
    expect(out[2].applicabilityFactor).toBe(STRONG_FACTOR);
  });

  it('只降权不排除：不匹配记忆仍在结果里', () => {
    const out = applyApplicabilityGate([hit('x', 10, '只用于测试环境')], '生产环境', h => h.applicability);
    expect(out).toHaveLength(1);
  });
});