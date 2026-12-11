import { describe, it, expect } from 'vitest';
import {
  powerLawStrength, layeredStrength, shouldArchive, onRecall, evaluateAll, previewCurve,
  DEFAULT_DECAY_PARAMS, RECALL_DECAY_FACTORS, LAYER_COEFFS, type DecayParams,
} from '../src/core/decay/powerlaw.js';

describe('幂律衰减基础', () => {
  it('默认参数是 λ=0.01 α=1.0', () => {
    expect(DEFAULT_DECAY_PARAMS.lambda).toBe(0.01);
    expect(DEFAULT_DECAY_PARAMS.alpha).toBe(1.0);
  });

  it('t=0 时强度等于重要度（重要度上限 0.95）', () => {
    expect(powerLawStrength(1.0, 0)).toBeCloseTo(0.95, 5);  // 被 maxImportance 夹住
    expect(powerLawStrength(0.6, 0)).toBeCloseTo(0.6, 5);
  });

  it('默认参数下 30 天剩约 73.1%（基于上限 0.95）', () => {
    expect(powerLawStrength(1.0, 30) * 100).toBeCloseTo(73.1, 1);
  });

  it('默认参数下 365 天剩约 20.4%（基于上限 0.95）', () => {
    expect(powerLawStrength(1.0, 365) * 100).toBeCloseTo(20.4, 1);
  });

  it('默认参数下 730 天剩约 11.4%（基于上限 0.95）', () => {
    expect(powerLawStrength(1.0, 730) * 100).toBeCloseTo(11.4, 1);
  });
});

describe('幂律的核心性质：永不归零', () => {
  it('即使过了十年强度仍大于 0', () => {
    const s = powerLawStrength(1.0, 3650);
    expect(s).toBeGreaterThan(0);
  });

  it('时间越长强度单调递减', () => {
    const vals = [0, 1, 10, 100, 1000].map(d => powerLawStrength(1, d));
    for (let i = 1; i < vals.length; i++) {
      expect(vals[i]).toBeLessThan(vals[i - 1]);
    }
  });

  it('永远不低于 0', () => {
    expect(powerLawStrength(1, 1e6)).toBeGreaterThanOrEqual(0);
  });
});

describe('重要度天然影响衰减速度', () => {
  it('同等时间下重要度高的保留更多（绝对值）', () => {
    const hi = powerLawStrength(1.0, 365);
    const lo = powerLawStrength(0.5, 365);
    expect(hi).toBeGreaterThan(lo);
  });

  it('保留比例与重要度成正比（都用同一上限夹）', () => {
    const hi = powerLawStrength(0.9, 365);
    const lo = powerLawStrength(0.45, 365);
    expect(lo / hi).toBeCloseTo(0.5, 5);
  });
});

describe('参数可配置', () => {
  it('λ 增大时衰减更快', () => {
    const slow = powerLawStrength(1, 365, { ...DEFAULT_DECAY_PARAMS, lambda: 0.005 });
    const fast = powerLawStrength(1, 365, { ...DEFAULT_DECAY_PARAMS, lambda: 0.05 });
    expect(slow).toBeGreaterThan(fast);
  });

  it('α 增大时远期保留更少', () => {
    const a05 = powerLawStrength(1, 730, { ...DEFAULT_DECAY_PARAMS, alpha: 0.5 });
    const a16 = powerLawStrength(1, 730, { ...DEFAULT_DECAY_PARAMS, alpha: 1.6 });
    expect(a05).toBeGreaterThan(a16);
  });

  it('自定义参数完全生效', () => {
    const custom: DecayParams = { lambda: 0.05, alpha: 1.5, floorThreshold: 0.1, maxImportance: 1, recallBoost: 0.1 };
    expect(powerLawStrength(1, 365, custom) * 100).toBeCloseTo(0.9, 0);
  });
});

describe('沉底判定', () => {
  it('低于 0.03 判为沉底', () => {
    expect(shouldArchive(0.02)).toBe(true);
  });
  it('高于 0.03 不沉底', () => {
    expect(shouldArchive(0.05)).toBe(false);
  });
  it('阈值可配置', () => {
    expect(shouldArchive(0.08, { ...DEFAULT_DECAY_PARAMS, floorThreshold: 0.1 })).toBe(true);
  });
});

describe('被动折减双档（2026-11-15 定稿：硬想奖励 / 未硬想惩罚）', () => {
  it('reward（卡被硬想）：天数 × 6/7 回血', () => {
    const r = onRecall(600, 'reward');
    expect(r.factor).toBeCloseTo(6 / 7, 6);
    expect(r.days).toBeCloseTo(600 * 6 / 7, 6);
  });

  it('punish（发出未硬想）：天数 × 8/7 催老——全系统首个 >1 系数', () => {
    const r = onRecall(700, 'punish');
    expect(r.factor).toBeCloseTo(8 / 7, 6);
    expect(r.days).toBeCloseTo(800, 6);
  });

  it('双档方向正确：reward 减龄、punish 增龄', () => {
    const d = 1000;
    expect(onRecall(d, 'reward').days).toBeLessThan(d);
    expect(onRecall(d, 'punish').days).toBeGreaterThan(d);
  });

  it('一奖一罚净微奖励（乘积 0.9796 < 1）', () => {
    let d = 1000;
    for (let k = 0; k < 20; k++) { d = onRecall(d, 'reward').days; d = onRecall(d, 'punish').days; }
    expect(d).toBeLessThan(1000);       // 交替行为净缓减龄（复利 0.9796^20）
    expect(d).toBeGreaterThan(0);
  });

  it('持续被忽略必然发散（噪音必沉底，无稳态）', () => {
    let d = 100;
    for (let k = 0; k < 10; k++) d = onRecall(d, 'punish').days;
    expect(d).toBeGreaterThan(100 * Math.pow(8 / 7, 9));  // 单调增长（8/7 复利，下界校验）
  });

  it('不清零：reward 后天数仍大于 0；0 天两档后仍是 0', () => {
    expect(onRecall(100, 'reward').days).toBeGreaterThan(0);
    expect(onRecall(0, 'reward').days).toBe(0);
    expect(onRecall(0, 'punish').days).toBe(0);
  });

  it('折减系数可配置', () => {
    const r = onRecall(100, 'reward', { reward: 0.5, punish: 2 });
    expect(r.days).toBe(50);
  });
});

describe('层级强度公式', () => {
  it('全局：0.88×重要度 起点', () => {
    expect(layeredStrength(0.5, 0, 0.004, 0.6, 'global')).toBeCloseTo(0.88 * 0.5, 5);
  });
  it('项目：0.86×重要度 起点', () => {
    expect(layeredStrength(0.5, 0, 0.004, 0.6, 'project')).toBeCloseTo(0.86 * 0.5, 5);
  });
  it('全局衰减比项目慢', () => {
    const g = layeredStrength(0.8, 365, 0.004, 0.6, 'global');
    const p = layeredStrength(0.8, 365, 0.004, 0.6, 'project');
    expect(g).toBeGreaterThan(p);
  });
  it('永不归零', () => {
    expect(layeredStrength(1, 3650, 0.05, 1.3, 'project')).toBeGreaterThan(0);
  });
});

describe('批量评估', () => {
  it('按强度给出 keep/archive', () => {
    const res = evaluateAll([
      { id: 'fresh', importance: 1, daysSinceLastRecall: 1 },
      { id: 'old', importance: 0.2, daysSinceLastRecall: 3650 },
    ]);
    expect(res.find(r => r.id === 'fresh')!.action).toBe('keep');
    expect(res.find(r => r.id === 'old')!.action).toBe('archive');
  });
});

describe('曲线预览', () => {
  it('返回七个时间点且首点为 95%（重要度上限）', () => {
    const c = previewCurve(1.0);
    expect(c.length).toBe(7);
    expect(c[0].pct).toBe('95.0%');
  });
});
