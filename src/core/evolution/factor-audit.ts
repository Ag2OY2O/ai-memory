/**
 * 自进化 C · 八因子代码评估（ 判定链前半，）
 * timeout 128s 无响应则直接搬代码文案。本模块只做代码算的部分，零 API。
 * 八因子：
 */

export type FactorDirection = '偏高' | '偏低' | '正常';
export type FactorKind = 'parameter' | 'classification';

export interface FactorResult {
  id: number;
  name: string;
  direction: FactorDirection;
  /** 代码生成的理由（模型细化前的原始文案，timeout 时直接用它） */
  reason: string;
  kind: FactorKind;
  /** 数值证据（可被动观测量） */
  evidence: Record<string, number>;
}

export interface FactorInputs {
  // ① 寿命
  theoreticalTouchDays: number;
  actualActiveMedianDays: number;
  // ② 归档率（近 90 天）
  archived90: number;
  added90: number;
  // ③ 硬想命中率
  hardThinkCount: number;
  exposureCount: number;
  // ④ 冲突密度
  conflictLinks: number;
  categoryTotal: number;
  // ⑤ evidence 分布
  evidenceValues: number[];
  // ⑥ 质量分分布
  qualityValues: number[];
  qualityMin: number;
  // ⑦ 容量压力
  fileCount: number;
  capacityLimit: number;
  // ⑧ 重复率
  fusionCount: number;
  distillCount: number;
}

/** 中位数（偶数取中间两数均值） */
export function median(values: number[]): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** 离散度（MAD：中位绝对偏差） */
export function dispersion(values: number[]): number {
  if (!values.length) return 0;
  const m = median(values);
  return median(values.map(v => Math.abs(v - m)));
}

function judge(ratio: number, hi: number, lo: number): FactorDirection {
  if (ratio > hi) return '偏高';
  if (ratio < lo) return '偏低';
  return '正常';
}

/** 八因子评估（阈值集中在此处，可配；默认按规格语义给保守值） */
export function evaluateFactors(
  x: FactorInputs,
  thresholds: { conflictDensity: number; fusionRate: number } = {
    conflictDensity: 0.3, fusionRate: 0.3,
  },
): FactorResult[] {
  const out: FactorResult[] = [];
  const push = (id: number, name: string, direction: FactorDirection, reason: string, kind: FactorKind, evidence: Record<string, number>) =>
    out.push({ id, name, direction, reason, kind, evidence });

  // ① 预测寿命 vs 实际存活
  const lifeRatio = x.theoreticalTouchDays > 0 ? x.actualActiveMedianDays / x.theoreticalTouchDays : 1;
  push(1, '预测寿命vs实际存活', judge(lifeRatio, 1.5, 0.5),
    '实际存活中位数 ' + x.actualActiveMedianDays + ' 天 vs theory ' + x.theoreticalTouchDays + ' 天（比 ' + lifeRatio.toFixed(2) + '）',
    'parameter', { ratio: lifeRatio });

  // ② 归档率（近 90 天）
  const archiveRate = x.added90 > 0 ? x.archived90 / x.added90 : 0;
  push(2, '归档率', judge(archiveRate, 0.5, 0.05),
    '近90天归档 ' + x.archived90 + ' / 新增 ' + x.added90 + '（率 ' + archiveRate.toFixed(2) + '）',
    'parameter', { rate: archiveRate });

  // ③ 硬想命中率
  const hitRate = x.exposureCount > 0 ? x.hardThinkCount / x.exposureCount : 0;
  push(3, '硬想命中率', judge(hitRate, 0.9, 0.1),
    '硬想 ' + x.hardThinkCount + ' / 曝光 ' + x.exposureCount + '（率 ' + hitRate.toFixed(2) + '）',
    'parameter', { rate: hitRate });

  // ④ 冲突密度（过高=分类问题，不是参数问题）
  const conflictDensity = x.categoryTotal > 0 ? x.conflictLinks / x.categoryTotal : 0;
  if (conflictDensity > thresholds.conflictDensity) {
    push(4, '冲突密度', '偏高', '冲突链接 ' + x.conflictLinks + ' / 该类 ' + x.categoryTotal + '（密度 ' + conflictDensity.toFixed(2) + '）→ 分类模糊，非参数问题',
      'classification', { density: conflictDensity });
  } else {
    push(4, '冲突密度', '正常', '冲突密度 ' + conflictDensity.toFixed(2) + ' 在阈值内', 'parameter', { density: conflictDensity });
  }

  // ⑤ evidence 分布（极端集中=MAD≈0，分类问题）
  const evDisp = dispersion(x.evidenceValues);
  const evMedian = median(x.evidenceValues);
  if (x.evidenceValues.length >= 3 && evDisp <= 1 && evMedian > 0) {
    push(5, 'evidence分布', '偏高', 'evidence 中位 ' + evMedian + ' MAD ' + evDisp + '（极端集中）→ 分类问题',
      'classification', { median: evMedian, mad: evDisp });
  } else {
    push(5, 'evidence分布', '正常', 'evidence 中位 ' + evMedian + ' MAD ' + evDisp, 'parameter', { median: evMedian, mad: evDisp });
  }

  // ⑥ 质量分分布（大量卡阈值边缘）
  const edgeCount = x.qualityValues.filter(q => Math.abs(q - x.qualityMin) <= 5).length;
  const edgeRatio = x.qualityValues.length > 0 ? edgeCount / x.qualityValues.length : 0;
  push(6, '质量分分布', judge(edgeRatio, 0.3, 0),
    '卡阈值±5 分 ' + edgeCount + '/' + x.qualityValues.length + '（率 ' + edgeRatio.toFixed(2) + '）→ minQuality 可能要调',
    'parameter', { edgeRatio });

  // ⑦ 容量压力
  const capRatio = x.capacityLimit > 0 ? x.fileCount / x.capacityLimit : 0;
  push(7, '容量压力', judge(capRatio, 0.9, 0.1),
    '文件 ' + x.fileCount + ' / 上限 ' + x.capacityLimit + '（率 ' + capRatio.toFixed(2) + '）',
    'parameter', { ratio: capRatio });

  // ⑧ 重复率（过高=分类问题）
  const fusionRate = x.distillCount > 0 ? x.fusionCount / x.distillCount : 0;
  if (fusionRate > thresholds.fusionRate) {
    push(8, '重复率', '偏高', '融合 ' + x.fusionCount + ' / 蒸馏 ' + x.distillCount + '（率 ' + fusionRate.toFixed(2) + '）→ 分类模糊，非参数问题',
      'classification', { rate: fusionRate });
  } else {
    push(8, '重复率', '正常', '融合率 ' + fusionRate.toFixed(2) + ' 在阈值内', 'parameter', { rate: fusionRate });
  }

  return out;
}

/** 只取需要调参的项（偏高/偏低 且 kind=parameter），供后续机会/提案用 */
export function actionableFactors(results: FactorResult[]): FactorResult[] {
  return results.filter(r => r.direction !== '正常' && r.kind === 'parameter');
}
