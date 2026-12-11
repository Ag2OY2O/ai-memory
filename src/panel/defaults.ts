/**
 * 最低依赖默认配置（永不被覆盖）。
 *
 * 在 DEFAULT_CONFIG 基础上，把「能避开」的链路关掉：
 * 向量/混合检索默认关闭（纯 BM25 即可工作）；
 * 避不开的（蒸馏/审判模型）由 dependencies.ts 检查并提示。
 */
import { DEFAULT_CONFIG, type AiMemoryConfig } from '../core/types/config.js';

/** 深冻结：默认配置永不被覆盖 */
function deepFreeze<T>(obj: T): T {
  if (obj && typeof obj === 'object') {
    for (const v of Object.values(obj as Record<string, unknown>)) deepFreeze(v);
    Object.freeze(obj);
  }
  return obj;
}

/** 最低依赖默认值：向量通道关闭，其余沿用既定默认 */
export const MINIMAL_DEFAULT_CONFIG: AiMemoryConfig = deepFreeze({
  ...DEFAULT_CONFIG,
  search: { ...DEFAULT_CONFIG.search, useVector: false },
  vector: { ...DEFAULT_CONFIG.vector, enabled: false },
});

/** 取默认值（只读副本，防止调用方误改） */
export function getDefaultConfig(): AiMemoryConfig {
  return JSON.parse(JSON.stringify(MINIMAL_DEFAULT_CONFIG)) as AiMemoryConfig;
}

/** 判断某配置是否等于默认（用于「恢复默认」按钮状态） */
export function isDefaultConfig(config: Partial<AiMemoryConfig>): boolean {
  const norm = (o: unknown): string => JSON.stringify(o, Object.keys(o as object).sort());
  return norm(config) === norm(MINIMAL_DEFAULT_CONFIG);
}
