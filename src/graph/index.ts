/**
 * ai-memory/graph —— Obsidian 式图谱视图（opt-in）
 * 独立意义：纯展示层，不影响检索。看记忆之间的关联网络。
 * inject: ['ai-memory-core', 'ai-memory-panel']
 * 注意：图谱只做可视化，不参与核心检索（规格书 A.4 裁决）。
 */
export const graphComponent = { id: 'ai-memory-graph', visualizationOnly: true };
export * from './data.js';
