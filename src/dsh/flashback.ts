/**
 * DSH 会话适配层 · 闪回动态上下文（ B）
 * 通道 A：systemPrompt.context 动态 provider。
 * 本机 0.2.1-rc.5 实测：动态 context 落地为 user/message + source.kind=runtime-context，
 */
import { createHash } from 'node:crypto';
import { FLASHBACK_SOURCE_KIND, type FlashbackContext, type FlashbackCard, type MoodPrefix } from './types.js';

/** section/context 段位（ 施工结论 4：写死避免与框架预留冲突） */
export const SECTION_ORDER = 700;
export const CONTEXT_ORDER = 150;

/** 闪回卡上限（D 六卡） */
export const MAX_FLASHBACK_CARDS = 6;
/** 心情前缀上限 40 字 */
export const MAX_MOOD_CHARS = 40;

/** 内容指纹（sha256 前 16 位）—— 判重用，内容没变就不重发 */
export function fingerprint(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/** 心情前缀文本：非空且截到 40 字 */
export function moodText(mood: MoodPrefix | undefined): string {
  if (!mood || !mood.text.trim()) return '';
  const t = mood.text.replace(/\s+/g, ' ').trim();
  return t.length <= MAX_MOOD_CHARS ? t : t.slice(0, MAX_MOOD_CHARS);
}

/**
 * 渲染单张闪回卡。卡面标题 ≤14 字由上层保证（fallbackTitle）；
 * 这里只做展示拼装，不修改任何记忆正文（正文冻结）。
 */
export function renderCard(card: FlashbackCard): string {
  const cat = card.category ? `[${card.category}] ` : '';
  // 适用条件截断到 20 字：闪回每轮注入 6 张卡，太长会撑爆预算
  const app = card.applicability ? '（适用：' + card.applicability.slice(0, 20) + '）' : '';
  return `- ${cat}${card.title}${app}：${card.conclusion}`;
}

/**
 * 渲染完整闪回上下文文本。
 * 空输入（无卡无心情）→ 返回空串；provider 拿到空串应 suppressRuntimeContext。
 */
export function renderFlashback(ctx: FlashbackContext): string {
  const mood = moodText(ctx.mood);
  const cards = ctx.cards.slice(0, MAX_FLASHBACK_CARDS);
  if (!mood && !cards.length) return '';
  const parts: string[] = [];
  if (mood) parts.push(`心情：${mood}`);
  if (cards.length) {
    parts.push('值得回想的事：');
    parts.push(...cards.map(renderCard));
  }
  return parts.join('\n');
}

/**
 * 内容指纹判重器：
 * - 内容变化 → 返回新文本并更新指纹
 * - 内容相同 → 返回 null（框架侧据此 suppress，不制造 user 消息）
 * - 首次调用即使空串也算「有变化」由调用方决定是否注册；这里空串一律 null
 */
export class FlashbackDeduplicator {
  private last: string | null = null;

  /** 返回 null 表示「与上次相同，不注册」 */
  next(ctx: FlashbackContext): string | null {
    const text = renderFlashback(ctx);
    const fp = fingerprint(text);
    if (fp === this.last) return null;
    this.last = fp;
    return text || null;
  }

  /** 当前指纹（诊断用） */
  current(): string | null {
    return this.last;
  }

  /** 新会话重置 */
  reset(): void {
    this.last = null;
  }
}

/** 供 8b 挂载时读取的 source kind 常量（显式的单独模块，避免与注入消息构造循环依赖） */
export const FLASHBACK_KIND = FLASHBACK_SOURCE_KIND;
