/**
 * 最低依赖检查（设置页顶部横幅用）。
 *
 * 原则：链路取最低依赖——能避开的（向量/混合检索）默认关闭；
 * 避不开的（蒸馏模型路由、审判模型）未配置时提示，配置后横幅消失。
 */
import type { AiMemoryConfig } from '../core/types/config.js';

export interface DependencyItem {
  /** 展示名 */
  label: string;
  /** 是否满足 */
  ok: boolean;
  /** 未满足时的说明 */
  hint: string;
}

export interface DependencyReport {
  satisfied: boolean;
  items: DependencyItem[];
  /** 未满足项展示名列表（横幅文案用） */
  missing: string[];
}

function hasRole(env: Record<string, string | undefined>, role: string): boolean {
  const up = role.toUpperCase();
  const provider = env['AI_MEMORY_ROLE_' + up + '_PROVIDER']?.trim();
  const model = env['AI_MEMORY_ROLE_' + up + '_MODEL']?.trim();
  return !!provider && !!model;
}

/**
 * 检查最低依赖。
 * - 蒸馏：distill 角色或 llm 角色（蒸馏可回落到 llm）
 * - 审判：judge 角色或 decision 角色（L1 决策模型）
 * - 向量：不检查（可避开，默认关闭）
 */
export function checkMinDependencies(
  config: Partial<AiMemoryConfig>,
  modelEnv: Record<string, string | undefined> = {},
): DependencyReport {
  const items: DependencyItem[] = [];

  const distillOk = hasRole(modelEnv, 'distill') || hasRole(modelEnv, 'llm');
  items.push({
    label: '蒸馏模型',
    ok: distillOk,
    hint: '在「模型」标签页配置 distill 或 llm 角色的 provider 与模型名',
  });

  const judgeOk = hasRole(modelEnv, 'judge') || hasRole(modelEnv, 'decision');
  items.push({
    label: '审判模型',
    ok: judgeOk,
    hint: '在「模型」标签页配置 judge 或 decision 角色',
  });

  const missing = items.filter(i => !i.ok).map(i => i.label);
  return { satisfied: missing.length === 0, items, missing };
}

/** 横幅文案（未满足时返回，满足时返回 null） */
export function dependencyBanner(report: DependencyReport): string | null {
  if (report.satisfied) return null;
  return '最低依赖项「' + report.missing.join('、') + '」未满足';
}
