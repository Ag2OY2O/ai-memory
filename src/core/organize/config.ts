import type { Layer } from '../types/categories.js';
/**
 * 整理相关配置
 * 合并阈值：
 * 项目记忆 × 相似度 ≥ 0.86
 * 全局记忆 × 相似度 ≥ 0.91
 * 归档：
 * 强度低于 floorThreshold(0.03) → 移到 .archived/
 * 归档条目被检索到时权重 × 0.36
 * 容量：
 * 项目单类 > 68 个 md / 全局单类 > 86 个 / 单文件 > 6.8KB → 触发整理
 */

export interface OrganizeConfig {
  merge: {
    /** 项目记忆合并阈值 */
    projectThreshold: number;
    /** 全局记忆合并阈值 */
    globalThreshold: number;
    /** 同 claimKey 但结论冲突时永不合并 */
    neverMergeOnConflict: boolean;
    /** 跨类别永不合并 */
    neverMergeCrossCategory: boolean;
  };
  archive: {
    /** 归档目录名 */
    dirName: string;
    /** 归档条目被检索到时的权重 */
    searchWeight: number;
    /** 是否可被检索（强相关时） */
    searchable: boolean;
  };
  capacity: {
    projectCategoryLimit: number;
    globalCategoryLimit: number;
  userCategoryLimit: number;
    singleFileLimitKB: number;
  };
}

export const DEFAULT_ORGANIZE_CONFIG: OrganizeConfig = {
  merge: {
    projectThreshold: 0.86,
    globalThreshold: 0.91,
    neverMergeOnConflict: true,
    neverMergeCrossCategory: true,
  },
  archive: {
    dirName: '.archived',
    searchWeight: 0.36,
    searchable: true,
  },
  capacity: {
    projectCategoryLimit: 68,
    globalCategoryLimit: 86,
  userCategoryLimit: 30,
    singleFileLimitKB: 6.8,
  },
};

/** 按层级取合并阈值 */
export function mergeThreshold(
  layer: Layer,
  cfg: OrganizeConfig = DEFAULT_ORGANIZE_CONFIG,
): number {
  return layer === 'global' ? cfg.merge.globalThreshold : cfg.merge.projectThreshold;
}
