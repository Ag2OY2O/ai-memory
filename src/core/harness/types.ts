/**
 * 极简 Harness 类型定义
 * 目的：
 * 让插件调用的模型（蒸馏/审计）**也能操作文件和记忆**，
 */

/** 工具定义（OpenAI function calling 格式） */
export interface ToolDef {
  name: string;
  description: string;
  /** JSON Schema */
  parameters: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

/** 工具执行结果 */
export interface ToolResult {
  /** 给模型看的文本结果 */
  content: string;
  /** 是否出错 */
  isError?: boolean;
}

/** 工具实现 */
export interface Tool {
  def: ToolDef;
  /** 执行。不许抛异常，出错也要返回 ToolResult */
  run(args: Record<string, unknown>): Promise<ToolResult>;
}

/** 模型返回的一次工具调用请求 */
export interface ToolCall {
  id: string;
  name: string;
  /** 已解析的参数对象 */
  args: Record<string, unknown>;
}

/** 一轮模型响应 */
export interface LlmTurn {
  /** 文本内容（可能为空） */
  content: string;
  /** 要调用的工具（可能为空） */
  toolCalls: ToolCall[];
  /** 结束原因 */
  finishReason?: string;
}

/** 一次完整的 harness 运行结果 */
export interface HarnessResult {
  ok: boolean;
  /** 最终文本回答 */
  content: string;
  /** 执行了多少轮 */
  rounds: number;
  /** 实际调用了哪些工具（审计用） */
  toolCalls: Array<{ name: string; args: Record<string, unknown>; result: string; isError: boolean }>;
  /** 失败原因 */
  error?: string;
  /** 是否因为达到轮数上限而停止 */
  hitRoundLimit?: boolean;
}

/** Harness 配置 */
export interface HarnessConfig {
  /** 最大工具调用轮数（防死循环） */
  maxRounds: number;
  /** 单次工具结果最大字符数（防上下文爆炸） */
  maxToolResultChars: number;
  /** 是否把工具调用过程打印出来（调试用） */
  verbose?: boolean;
}

export const DEFAULT_HARNESS_CONFIG: HarnessConfig = {
  maxRounds: 8,
  maxToolResultChars: 4000,
  verbose: false,
};
