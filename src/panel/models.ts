/**
 * 模型设置数据层
 * 目标：设置页可便捷配置本地模型；路由链（re-rank 的 decision/llm 档）
 * 可显式指向本地 role。模型配置本身走 providers.ts 的 env 键，
 * 本模块只负责「字段清单 ↔ env 键值」的映射与一键预设。
 */

export const MODEL_ROLES = ['embed', 'rerank', 'llm', 'decision', 'decisionfallback', 'translate', 'distill', 'judge'] as const;
export type ModelRole = typeof MODEL_ROLES[number];

export const API_PROTOCOLS = ['openai', 'rerank', 'systemone', 'dsh'] as const;

export type ModelFieldKind = 'text' | 'select' | 'secret';

export interface ModelField {
  /** 设置页显示的 tab/group */
  tab: 'models'; group: string;
  /** 唯一 key = env 键，也是配置路径 */
  key: string;
  label: string;
  kind: ModelFieldKind;
  options?: readonly string[];
  hint?: string;
}

export function providerEnv(name: string, suffix: 'BASE_URL' | 'API_KEY' | 'API'): string {
  return 'AI_MEMORY_PROVIDER_' + name.toUpperCase() + '_' + suffix;
}

export function roleEnv(role: ModelRole, suffix: 'PROVIDER' | 'MODEL' | 'BASE_URL' | 'API_KEY' | 'API'): string {
  return 'AI_MEMORY_ROLE_' + role.toUpperCase() + '_' + suffix;
}

const ROLE_CN: Record<ModelRole, string> = {
  embed: '向量', rerank: '重排', llm: 'LLM', decision: '决策', decisionfallback: '决策备胎', translate: '翻译', distill: '蒸馏', judge: '审判',
};

/** 静态字段清单：一个 provider（本地）+ 六类 role 的映射项 */
export const MODEL_FIELDS: ModelField[] = [
  { tab: 'models', group: '本地服务', key: providerEnv('local', 'BASE_URL'), label: '本地服务 baseUrl', kind: 'text', hint: '例 http://127.0.0.1:11434/v1' },
  { tab: 'models', group: '本地服务', key: providerEnv('local', 'API'), label: '协议', kind: 'select', options: API_PROTOCOLS, hint: '本地 LLM/决策用 openai；本地重排用 rerank' },
  { tab: 'models', group: '本地服务', key: providerEnv('local', 'API_KEY'), label: 'API Key（可空）', kind: 'secret', hint: '本地服务通常无需 key，留空即可' },
  ...MODEL_ROLES.flatMap(role => [
    { tab: 'models' as const, group: ROLE_CN[role], key: roleEnv(role, 'PROVIDER'), label: 'provider', kind: 'text' as const },
    { tab: 'models' as const, group: ROLE_CN[role], key: roleEnv(role, 'MODEL'), label: '模型名', kind: 'text' as const },
    { tab: 'models' as const, group: ROLE_CN[role], key: roleEnv(role, 'API'), label: '协议', kind: 'select' as const, options: API_PROTOCOLS },
  ]),
];

/** 一键本地预设：把 baseUrl/model 映射到 local provider，并把所有 role 指过去 */
export function localPresetEnv(baseUrl: string, model: string, api = 'openai'): Record<string, string> {
  const patch: Record<string, string> = {
    [providerEnv('local', 'BASE_URL')]: baseUrl,
    [providerEnv('local', 'API')]: api,
  };
  for (const role of MODEL_ROLES) {
    patch[roleEnv(role, 'PROVIDER')] = 'local';
    patch[roleEnv(role, 'MODEL')] = model;
    // 重排 server 协议可能不同；role 级 api 留空，继承 provider.api
  }
  return patch;
}

/** 读取设置页字段值：来自合并后的 env 映射 */
export function readModelValues(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of MODEL_FIELDS) {
    const v = env[f.key];
    if (v !== undefined) out[f.key] = v;
  }
  return out;
}

/**
 * 生成写回 .env 的键值：
 * - 传 fields：仅 secret 空串跳过；非 secret 空串写回以清空旧值
 * - 不传 fields：跳过所有空值（兼容旧调用）
 */
export function toEnvPatch(
  values: Record<string, string>,
  fields?: ModelField[],
): Record<string, string> {
  const secrets = new Set((fields ?? []).filter(f => f.kind === 'secret').map(f => f.key));
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(values)) {
    if (typeof v !== 'string') continue;
    // 传了 fields：只有 secret 空串不写；非 secret 空串写回以允许清空旧值
    // 没传 fields：保持旧行为（所有空值跳过）
    if (!v.trim() && (fields ? secrets.has(k) : true)) continue;
    out[k] = v.trim();
  }
  return out;
}

export { ROLE_CN };
