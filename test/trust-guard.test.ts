import { describe, it, expect } from 'vitest';
import { assertTrustUnchanged, TrustMutationError } from '../src/core/store/trust-guard.js';

describe('trust 不可变守卫（修补层②）', () => {
  it('trust 未变时不抛错', () => {
    expect(() => assertTrustUnchanged('mem-1', 'agent_inferred', 'agent_inferred', '追加')).not.toThrow();
    expect(() => assertTrustUnchanged('mem-2', 'user_stated', 'user_stated', '合并')).not.toThrow();
  });

  it('trust 被改动时抛 TrustMutationError', () => {
    expect(() => assertTrustUnchanged('mem-3', 'agent_inferred', 'user_stated', '蒸馏追加 sources'))
      .toThrow(TrustMutationError);
  });

  it('错误信息包含记忆 id、前后值与上下文', () => {
    try {
      assertTrustUnchanged('mem-4', 'agent_inferred', 'user_stated', 'organizer 合并');
      throw new Error('应当抛错但没有');
    } catch (e) {
      expect(e).toBeInstanceOf(TrustMutationError);
      const msg = (e as Error).message;
      expect(msg).toContain('mem-4');
      expect(msg).toContain('agent_inferred');
      expect(msg).toContain('user_stated');
      expect(msg).toContain('organizer 合并');
    }
  });
});
