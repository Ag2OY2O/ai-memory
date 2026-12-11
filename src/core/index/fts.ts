/**
 * FTS 索引入口
 * 【 变更】从 better-sqlite3 换成纯 JS 倒排索引。
 * 原因：better-sqlite3 12.11.1 只提供到 Node 23/24 的预编译（ABI v141），
 */
export { FtsLite as FtsIndex, FtsLite, sanitizeFtsQuery, tokenize, BM25_K1, BM25_B } from './fts-lite.js';
export type { FtsSearchHit } from './fts-lite.js';
