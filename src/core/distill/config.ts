/**
 * 蒸馏相关配置（全部可配，不留硬编码）
 * 设计的默认值：
 * 检索条数 6、每条 686 字、查询数 3
 */
export interface DistillConfig {
  /** 空闲多久触发（分钟） */
  idleMinutes: number;
  /** 同一会话两次蒸馏的最小间隔（分钟）；0 = 不限流 */
  minIntervalMinutes: number;
  /** 单次蒸馏最多产出多少条候选 */
  maxCandidates: number;

  /** 两段式：第一段判断查什么 */
  retrievalQueries: {
    /** 最多生成几个查询 */
    maxQueries: number;
    /** 第一段看全文还是后半段 */
    fullConversation: boolean;
  };

  /** 两段式：检索相关旧记忆 */
  relatedMemory: {
    /** 最多取几条 */
    topK: number;
    /** 每条最多多少字（超出截断） */
    maxCharsPerItem: number;
    /** 是否传全文（否则只传结论摘要） */
    fullText: boolean;
  };

  /** 质量阈值 */
  quality: {
    projectMin: number;
    globalMin: number;
  };

  /** 模型选择 */
  model: {
    /** 'session' = 复用当前会话模型；'custom' = 独立配置 */
    source: 'session' | 'custom';
    /** custom 时使用 */
    baseUrl?: string;
    apiKey?: string;
    model?: string;
  };
}

export const DEFAULT_DISTILL_CONFIG: DistillConfig = {
  idleMinutes: 14,
  // 设计 ：同一会话每小时最多蒸馏一次；每次发起刷新窗口
  minIntervalMinutes: 60,
  maxCandidates: 20,

  retrievalQueries: {
    maxQueries: 3,
    fullConversation: true,
  },

  relatedMemory: {
    topK: 6,
    maxCharsPerItem: 686,
    fullText: true,
  },

  quality: {
    projectMin: 68,
    globalMin: 86,
  },

  model: {
    source: 'session',
  },
};

/** 截断文本到指定字数（安全处理中文与 emoji） */
export function truncate(text: string, maxChars: number): string {
  if (!text || text.length <= maxChars) return text ?? '';
  const cut = text.slice(0, maxChars);
  // 避免切在代理对中间（emoji 等）
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) return cut.slice(0, -1) + '…';
  return cut + '…';
}
