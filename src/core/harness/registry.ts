/**
 * 工具注册表
 * 按名字注册，按白名单分发。
 * 为什么要白名单：
 */
import type { Tool, ToolDef, ToolResult } from './types.js';

export class ToolRegistry {
  private tools = new Map<string, Tool>();

  /** 注册一个工具 */
  register(tool: Tool): this {
    this.tools.set(tool.def.name, tool);
    return this;
  }

  /** 批量注册 */
  registerAll(tools: Tool[]): this {
    for (const t of tools) this.register(t);
    return this;
  }

  /** 是否已注册 */
  has(name: string): boolean {
    return this.tools.has(name);
  }

  /** 列出所有工具定义（发给模型用） */
  defs(): ToolDef[] {
    return [...this.tools.values()].map(t => t.def);
  }

  /** 按名字取工具 */
  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  /**
   * 执行一个工具调用。
   * 三条纪律：
   * 1. 工具不存在 → 返回错误文本（不抛异常，让模型自己处理）
   * 2. 工具抛异常 → 捕获并返回错误文本
   * 3. 结果超长 → 截断（防上下文爆炸）
   */
  async execute(
    name: string,
    args: Record<string, unknown>,
    maxChars: number,
  ): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      const available = [...this.tools.keys()].join(', ') || '（无）';
      return {
        content: `错误：没有名为「${name}」的工具。可用工具：${available}`,
        isError: true,
      };
    }

    try {
      const r = await tool.run(args ?? {});
      // 截断超长结果
      if (r.content.length > maxChars) {
        return {
          ...r,
          content: r.content.slice(0, maxChars) + `\n…（结果过长，已截断，原长 ${r.content.length} 字符）`,
        };
      }
      return r;
    } catch (e) {
      return {
        content: `工具「${name}」执行失败：${String(e).slice(0, 300)}`,
        isError: true,
      };
    }
  }

  /** 已注册的工具名 */
  names(): string[] {
    return [...this.tools.keys()];
  }
}

/**
 * 按白名单过滤出一个子注册表。
 * 用途：给审计模型一个「没有 write」的视图。
 */
export function subset(registry: ToolRegistry, allow: string[]): ToolRegistry {
  const sub = new ToolRegistry();
  for (const name of allow) {
    const t = registry.get(name);
    if (t) sub.register(t);
  }
  return sub;
}
