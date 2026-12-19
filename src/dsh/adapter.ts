/**
 * 零 @deepseek-ai/* import：用注入的 ctx 契约描述宿主能力，mock ctx 可单测。
 * 契约依据
 * ToolDefinition.output 强制（schema + render → ContentBlock[]）
 * ctx.tools.register(def, opts)；ctx.systemPrompt.context({order, provider})
 */
import type { PointerResolver, SessionToolState, FlashbackContext } from './types.js';
import { newSessionToolState } from './types.js';
import { createRecallTools, TOOL_TEXT, systemPromptSection, type RecallDeps } from './recall-tools.js';
import { createRememberTool, type NormalizedRemember } from './remember-tool.js';
import { renderFlashback, FlashbackDeduplicator, CONTEXT_ORDER, FLASHBACK_KIND } from './flashback.js';

/** 最小 ContentBlock 契约（不 import 内核类型） */
export interface ContentBlock { type: 'text'; text: string }

/** ToolDefinition 形状（output 强制） */
export interface DshToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  output: { schema: Record<string, unknown>; render: (args: Record<string, unknown>, value: unknown) => ContentBlock[] };
  execute: (args: Record<string, unknown>, exec?: unknown) => Promise<unknown>;
  isConcurrencySafe?: (args: Record<string, unknown>) => boolean;
}

/** 宿主 ctx 契约（只列用到的能力，避免绑死内核类型） */
export interface DshHostContext {
  // 返回 disposer（0.3.0 内核约定）：可注销注册。旧宿主返回 void 也兼容。
  tools?: { register?: (def: DshToolDefinition, opts?: Record<string, unknown>) => void | (() => void) };
  systemPrompt?: { context?: (c: { order: number; provider: () => string | null }) => void | (() => void) };
}

/** 四件套 + 闪回的全部依赖 */
export interface AdapterDeps {
  recall: RecallDeps;
  resolver: PointerResolver;
  /** 写入一条记忆（接 core/distill/writer 的 writeDistilledItem） */
  write: (args: NormalizedRemember, resolvedSources: string[]) => Promise<{ ok: boolean; path?: string; action?: 'created' | 'appended'; reason?: string }>;
  /** 同 claimKey 异结论检测 */
  hasClaimKeyConflict?: (key: string, conclusion: string) => Promise<boolean>;
  /** 当前会话 id（记住工具用） */
  sessionId: string;
  /**
   * 每轮取闪回卡（传当前用户消息做切分检索，返回空=不注入）。
   * 参数可选：旧实现 `() => Promise<FlashbackContext>` 仍可直接赋值，无需改签名。
   */
  flashbackCards: (message?: string) => Promise<FlashbackContext>;
  /** 每轮结束回调（清 SessionToolState），由宿主 pre-step 钩子调用 */
  onRoundEnd?: (fn: () => void) => void;
  /** 维护模式（数据迁移中）：工具直接返回 error、不注入闪回 */
  isMaintenance?: () => boolean;
}

/** 把内部工具的 run 结果转成 DSH canonical output（工具对象自带 name/description/run） */
function asDefinition(
  tool: { name: string; description: string; run: (a: Record<string, unknown>) => Promise<{ content: string; isError?: boolean }> },
  isMaintenance?: () => boolean,
): DshToolDefinition {
  const run = (a: Record<string, unknown>) => tool.run(a);
  return {
    name: tool.name,
    description: tool.description,
    parameters: { type: 'object', properties: { query: { type: 'string' }, id: { type: 'string' } } },
    output: {
      schema: { type: 'object', properties: { content: { type: 'string' }, isError: { type: 'boolean' } } },
      render: (_args, value) => [{ type: 'text', text: String((value as { content?: string })?.content ?? '') }],
    },
    execute: async (args) => {
      if (isMaintenance?.()) return { content: '维护中：数据迁移进行中，本工具暂不可用，请稍后重试。', isError: true };
      return run(args);
    },
    isConcurrencySafe: () => false,   // 有状态（额度计数），禁止并行
  };
}

export interface InstallResult {
  registered: string[];
  contextInstalled: boolean;
  state: SessionToolState;
  /** 轮前预热闪回，更新 provider 文本；返回 null=无变化（框架 suppress） */
  warm: (message?: string) => Promise<string | null>;
  /** 非 user 轮/空会话：清空注入缓存，确保不闪回（与 warm(undefined) 的旧兼容路径区分） */
  clearFlashback: () => void;
  /** 注销本层注册的工具与 context（宿主热重载/卸载时调用；不调则注册残留在 ctx 上） */
  dispose: () => void;
}

/**
 * 安装四件套到宿主 ctx。
 * 幂等：ctx.tools.register 缺失时只返回注册清单不报错（便于测试/渐进接入）。
 */
export function installSessionTools(ctx: DshHostContext, deps: AdapterDeps): InstallResult {
  const state = newSessionToolState();
  const recall = createRecallTools(deps.recall, state);
  const remember = createRememberTool({
    resolvePointers: (p) => deps.resolver.resolve(p[0]),
    hasClaimKeyConflict: deps.hasClaimKeyConflict,
    write: deps.write,
  }, state, deps.sessionId);
  const all = [...recall, remember];

  const registered: string[] = [];
  const disposers: Array<() => void> = [];
  for (const tool of all) {
    const def = asDefinition(tool, deps.isMaintenance);
    const d = ctx.tools?.register?.(def, { when: () => true });
    if (typeof d === 'function') disposers.push(d);
    registered.push(def.name);
  }

  // 每轮清零查重额度（per-step 独立计数，）
  deps.onRoundEnd?.(() => {
    state.wordRecallCount = 0;
    state.mixedRecallCount = 0;
    state.hardReadIds.clear();
  });

  // 闪回动态上下文：provider 同步返回缓存文本；异步取卡在轮前 warm 完成。
  // 内容没变时 warm 返回 null 并清空缓存 → provider 返回 null → 框架 suppress。
  const dedup = new FlashbackDeduplicator();
  let currentText: string | null = null;
  if (ctx.systemPrompt?.context) {
    const d = ctx.systemPrompt.context({ order: CONTEXT_ORDER, provider: () => currentText });
    if (typeof d === 'function') disposers.push(d);
  }
  const warm = async (message?: string): Promise<string | null> => {
    if (deps.isMaintenance?.()) { currentText = null; return null; }
    const next = await warmFlashback(dedup, deps, message);
    currentText = next;
    return next;
  };

  return {
    registered, contextInstalled: !!ctx.systemPrompt?.context, state, warm,
    // 连同判重指纹一起清：否则下一轮相同卡片会被误判「未变化」而静默不注入
    clearFlashback: () => { currentText = null; dedup.reset(); },
    dispose: () => {
      for (const d of disposers) { try { d(); } catch { /* 宿主已释放注册也无妨 */ } }
      currentText = null;
      dedup.reset();
    },
  };
}

/**
 * 轮前预热闪回：异步取卡 → 判重 → 有变化才更新指纹。
 * 返回本次应注入的文本（null=无变化，框架据此 suppress）。
 * 单独导出便于单测注入假 deps；生产路径由 installSessionTools 调用。
 */
export async function warmFlashback(dedup: FlashbackDeduplicator, deps: AdapterDeps, message?: string): Promise<string | null> {
  const ctx = await deps.flashbackCards(message);
  return dedup.next(ctx);
}

/** 闪回 source kind（供宿主构造消息时用，format v4 要求自带 kind） */
export { FLASHBACK_KIND, CONTEXT_ORDER, renderFlashback, TOOL_TEXT, systemPromptSection };
