/**
 * DSH 宿主桥接——做到「接入宿主后挂载即可」的最后一段代码。
 * 当前未挂载；本模块只提供注入式桥接契约与组装函数。
 * 接入宿主后，宿主只需实现 DshBridgeHost 三个方法（pre-step / 会话消息 / 会话 id），
 * 调 attachDshBridge 即完成全部接线，无需再改插件代码。
 * 零 @deepseek-ai/* import。
 */
import { installSessionTools, type DshHostContext, type AdapterDeps, type InstallResult } from './adapter.js';
import { createRecallDeps, createSessionResolver, createFlashbackCards, type SessionMessage } from './resolvers.js';
import { bufferInput, isMaintenanceMemory, peekBufferedCount, peekLastBuffered, syncMaintenance, takeBufferedInput } from '../core/config/maintenance.js';
import { appendJournal } from '../core/guard/important-log.js';
import { defaultMemoryRoot, pluginRoot, resolvePortableMemoryRoot } from '../core/config/portable.js';

/** 宿主需提供的三件事（接入宿主后实现这三个方法即可） */
export interface DshBridgeHost {
  /** 注册工具的 ctx */
  ctx: DshHostContext;
  /** 当前会话 id */
  getSessionId(): string;
  /** 当前会话消息（给证据指针回查用；序号与模型看到的编号一致） */
  getSessionMessages(): SessionMessage[];
  /** 注册每步前钩子：fn 在该步模型调用前执行（接闪回预热）；返回 disposer 可注销 */
  onPreStep(fn: () => Promise<void>): void | (() => void);
  /** 注册每步末钩子：fn 在该步结束后执行（接查重额度清零）；返回 disposer 可注销 */
  onStepEnd(fn: () => void): void | (() => void);
  /** 维护结束、恢复注入时交出预存输入（宿主负责送回会话；不提供则插件保留并记日志） */
  onResumeBuffered?(entries: Array<{ at: number; sessionId?: string; index?: number; kind: string; text: string }>): void | Promise<void>;
}

export interface BridgeConfig {
  /** 记忆根；缺省用插件自带 `<插件根>/data/memory`（要跟随「记住的位置」请先调 resolveBridgeMemoryRoot） */
  memoryRoot?: string;
  /** 插件根（维护信号与锁放这里；默认自动探测） */
  pluginDir?: string;
  /** 同 claimKey 异结论检测（可选，接审判层） */
  hasClaimKeyConflict?: (key: string, conclusion: string) => Promise<boolean>;
  /** 写入记忆（接 writer；默认用 writeDistilledItem 的适配） */
  write: AdapterDeps['write'];
  /** 闪回卡上限 */
  flashbackLimit?: number;
}

export interface BridgeResult {
  install: InstallResult;
  /** 手动清理（测试/卸载用） */
  dispose: () => void;
}

/** 宿主挂载前解析记忆根（便携规则：env > 记住的位置 > 插件 data/memory） */
export async function resolveBridgeMemoryRoot(pluginDir?: string): Promise<string> {
  const r = await resolvePortableMemoryRoot({ ...(pluginDir ? { pluginDir } : {}) });
  return r.memoryRoot;
}

/**
 * 一次性桥接：组装三个真实 resolver → 装四件套 → 挂 pre-step/stepEnd。
 * 接入宿主后宿主只需调这一个函数。
 */
export function attachDshBridge(host: DshBridgeHost, cfg: BridgeConfig): BridgeResult {
  // 记忆根：显式优先；不传则用插件自带 data/memory（宿主可在挂载前用
  // resolveBridgeMemoryRoot 拿「记住的当前位置」，迁移后重新挂载即跟随）
  const root = cfg.memoryRoot ?? defaultMemoryRoot();
  const deps: AdapterDeps = {
    recall: createRecallDeps(root),
    resolver: createSessionResolver(host.getSessionMessages()),
    write: cfg.write,
    hasClaimKeyConflict: cfg.hasClaimKeyConflict,
    sessionId: host.getSessionId(),
    flashbackCards: createFlashbackCards(root, cfg.flashbackLimit),
    isMaintenance: () => isMaintenanceMemory(),
  };

  let endFn: (() => void) | null = null;
  deps.onRoundEnd = (fn) => { endFn = fn; };
  const install = installSessionTools(host.ctx, deps);

  // 每步前：维护中则暂停注入并暂存输入；恢复后把预存输入交还宿主
  const pluginDir = cfg.pluginDir ?? pluginRoot();
  let wasMaintenance = false;
  // 去重键含 sessionId（index 只在当前会话内有意义）
  let lastBuffered: { sessionId: string; index: number; content: string } | null = null;

  /** 递交预存输入：优先宿主回调；失败/缺回调则写回并如实记日志（写回失败记 error） */
  const flushBuffered = async (
    items: Array<{ at: number; sessionId?: string; index?: number; kind: string; text: string }>,
    reason: string,
  ): Promise<void> => {
    if (!items.length) return;
    let why = reason;
    if (host.onResumeBuffered) {
      try {
        await host.onResumeBuffered(items);
        return;
      } catch (e) {
        why = '递交失败：' + (e instanceof Error ? e.message : String(e));
      }
    }
    const results = await Promise.all(items.map(it => bufferInput(pluginDir, it)));
    const lost = results.filter(ok => !ok).length;
    if (lost > 0) {
      await appendJournal(root, 'error', '预存输入写回失败（可能丢失）', lost + ' 条；原因：' + why);
    } else {
      await appendJournal(root, 'warn', '预存输入已保留待递交', items.length + ' 条；原因：' + why);
    }
  };
  const hookDisposers: Array<() => void> = [];
  const preDisposer = host.onPreStep(async () => {
    const inMaintenance = await syncMaintenance(pluginDir);
    if (inMaintenance) {
      wasMaintenance = true;
      // 进程重启后无内存种子：从缓冲文件最后一条恢复，避免重复缓冲
      if (!lastBuffered) {
        const seed = await peekLastBuffered(pluginDir);
        if (seed) lastBuffered = { sessionId: seed.sessionId ?? '', index: seed.index ?? -1, content: seed.text };
      }
      const msgs = host.getSessionMessages();
      const last = msgs[msgs.length - 1];
      const sid = host.getSessionId();
      const dup = !!last && !!lastBuffered && lastBuffered.sessionId === sid
        && (lastBuffered.index === last.index || lastBuffered.index === -1)
        && lastBuffered.content === last.content;
      if (last && !dup) {
        const wrote = await bufferInput(pluginDir, { sessionId: sid, index: last.index, kind: 'session-message', text: last.content });
        if (wrote) {
          lastBuffered = { sessionId: sid, index: last.index, content: last.content };
        } else {
          // 写失败不登记去重键，否则后续 pre-step 会误判重复导致输入永久丢失
          await appendJournal(root, 'error', '维护期间输入暂存失败', 'sessionId=' + sid + ' index=' + last.index);
        }
      }
      return; // 暂停注入，等迁移结束
    }
    if (wasMaintenance) {
      wasMaintenance = false;
      lastBuffered = null;
      await flushBuffered(await takeBufferedInput(pluginDir), '维护结束');
    } else if (host.onResumeBuffered) {
      // 残留重试：递交失败写回的条目，下次正常 pre-step 再试
      if ((await peekBufferedCount(pluginDir)) > 0) {
        await flushBuffered(await takeBufferedInput(pluginDir), '残留重试');
      }
    }
    // 正常轮：取最后一条消息，仅当它是 user 时才把内容交给 warm；
    // 非 user 轮（或空会话）调 clearFlashback 清空注入缓存，不闪回
    const msgs = host.getSessionMessages();
    const last = msgs[msgs.length - 1];
    if (last?.role === 'user') await install.warm(last.content);
    else install.clearFlashback(); // 非 user 轮/空会话：不闪回，且清掉上一轮残留卡
  });
  if (typeof preDisposer === 'function') hookDisposers.push(preDisposer);
  const endDisposer = host.onStepEnd(() => { endFn?.(); });
  if (typeof endDisposer === 'function') hookDisposers.push(endDisposer);

  return {
    install,
    dispose: () => {
      endFn = null;
      // 逐个注销宿主钩子（宿主返回 disposer 时），防热重载重复注册
      for (const d of hookDisposers) { try { d(); } catch { /* 宿主已释放也无妨 */ } }
      install.dispose();
    },
  };
}
