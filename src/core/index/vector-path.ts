/**
 * 向量库目录 —— 单一信息源
 * 此前三处各自硬编码：CLI `.vector`、DSH resolver `.index/vectors`、
 * config 默认 `.index/lancedb`。现统一到本文件，避免同一记忆库
 * 在不同入口下读不到彼此写入的向量。
 * 无业务依赖：只 import node:path，任何层都能安全引用。
 */
import { join } from 'node:path';

/** 默认向量库目录（相对记忆根） */
export const DEFAULT_VECTOR_DB_PATH = '.index/lancedb';

/**
 * 解析向量库绝对路径。
 * configured 为空/空白时回落到默认值——空配置不等于空路径。
 */
export function resolveVectorDbPath(root: string, configured?: string): string {
  const rel = configured && configured.trim() ? configured.trim() : DEFAULT_VECTOR_DB_PATH;
  return join(root, rel);
}
