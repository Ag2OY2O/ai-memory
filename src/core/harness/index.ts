/**
 * 极简 Harness
 * 让插件调用的模型也能操作记忆——不只是被动接收文本。
 * 不依赖 DSH 宿主能力，纯插件内置。
 */
export { runHarness } from './loop.js';
export type { RunOptions } from './loop.js';
export { ToolRegistry, subset } from './registry.js';
export {
  createMemoryTools, createSearchTool, createReadTool, createListTool, createWriteTool,
  DISTILL_TOOL_WHITELIST, AUDIT_TOOL_WHITELIST,
} from './memory-tools.js';
export type { MemoryToolContext } from './memory-tools.js';
export {
  createDistillPreset, createAuditPreset,
  DISTILL_SYSTEM_PROMPT, AUDIT_SYSTEM_PROMPT,
} from './presets.js';
export type { PresetConfig } from './presets.js';
export * from './types.js';
