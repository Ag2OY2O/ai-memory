/**
 * ai-memory/panel —— 可视化配置面板（opt-in）
 * 独立意义：不装也能用 CLI 配置；装了之后有图形界面改配置。
 * inject: ['ai-memory-core'] （没有 core 就没有配置可改，不激活）
 */
export const panelComponent = { id: 'ai-memory-panel', requiresCore: true };
export * from './data.js';
export * from './settings.js';
export * from './models.js';
export * from './presets.js';
export * from './dependencies.js';
export * from './defaults.js';
export * from './preset-session.js';
export * from './restore-flow.js';
