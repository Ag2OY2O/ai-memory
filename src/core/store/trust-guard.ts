/**
 * trust 字段不可变性守卫（ 修补层②）
 * 规则：读入的 trust 必须与写出的 trust 完全一致，否则抛错并记审计。
 * 唯一例外：显式人工纠正入口（未来 CLI trust --set）可绕过本守卫。
 */
import type { TrustLevel } from '../types/index.js';

export class TrustMutationError extends Error {
  constructor(
    public readonly memoryId: string,
    public readonly from: TrustLevel,
    public readonly to: TrustLevel,
    public readonly context: string,
  ) {
    super(
      `trust 不可变：记忆 ${memoryId} 在「${context}」中被从 ${from} 改为 ${to}。` +
      `若确需改变请走显式人工纠正入口。`,
    );
    this.name = 'TrustMutationError';
  }
}

/** 断言 trust 未被改动；改动即抛错 */
export function assertTrustUnchanged(
  memoryId: string,
  before: TrustLevel,
  after: TrustLevel,
  context: string,
): void {
  if (before !== after) {
    throw new TrustMutationError(memoryId, before, after, context);
  }
}
