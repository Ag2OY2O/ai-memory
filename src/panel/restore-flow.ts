/**
 * 恢复默认流程（状态机，纯数据层）。
 *
 * 流程：点「恢复默认」→ 二次确认 → 询问是否先存为预设 → 执行。
 * 每步返回文案：在做什么 / 怎么做 / 后果。
 */
import { savePreset, type PresetStore, type SaveResult } from './presets.js';
import { getDefaultConfig } from './defaults.js';
import type { AiMemoryConfig } from '../core/types/config.js';

export type RestoreStep = 'confirm' | 'ask-save' | 'done' | 'cancelled';

export interface RestoreSession {
  tab: string;
  step: RestoreStep;
  /** 恢复前的配置（用于「先存预设」） */
  before: AiMemoryConfig;
  /** 恢复后的配置（done 步骤为默认值） */
  after: AiMemoryConfig;
  prompt: string;
  how: string;
  consequence: string;
}

export interface RestoreResult {
  session: RestoreSession;
  save?: SaveResult;
}

/** 第一步：二次确认 */
export function startRestore(tab: string, current: AiMemoryConfig): RestoreSession {
  return {
    tab,
    step: 'confirm',
    before: JSON.parse(JSON.stringify(current)) as AiMemoryConfig,
    after: getDefaultConfig(),
    prompt: '确定要把「' + tab + '」恢复为默认配置吗？',
    how: '点「确定恢复」继续；点「取消」保持现状。',
    consequence: '恢复后当前配置会被默认值覆盖（向量与混合检索会关闭）。',
  };
}

/** 第二步：确认后询问是否先存预设 */
export function confirmRestore(session: RestoreSession): RestoreSession {
  return {
    ...session,
    step: 'ask-save',
    prompt: '恢复前，要先把当前配置保存为用户预设吗？',
    how: '点「先保存再恢复」会先让你命名并保存；点「直接恢复」跳过保存。',
    consequence: '保存后可以随时用「使用自定义预设」找回这套配置；不保存则恢复后无法找回。',
  };
}

/** 第三步：执行恢复（可选先保存） */
export async function finishRestore(
  store: PresetStore, session: RestoreSession,
  opts: { saveFirst: boolean; name?: string },
): Promise<RestoreResult> {
  let save: SaveResult | undefined;
  if (opts.saveFirst) {
    save = await savePreset(store, session.tab, opts.name ?? '', session.before as unknown as Record<string, unknown>);
    if (!save.ok) {
      const why = save.reason === 'limit' ? '该标签页已有 3 套预设，请先删除一套'
        : save.reason === 'duplicate' ? '已有同名预设，请换个名字'
        : '名称不能为空';
      return {
        session: { ...session, step: 'ask-save', prompt: '保存失败：' + why, how: '修改名称后重试，或选择「直接恢复」。', consequence: '配置尚未恢复。' },
        save,
      };
    }
  }
  return {
    session: {
      ...session,
      step: 'done',
      prompt: '已恢复默认配置' + (save?.ok ? '，并保存了预设「' + save.preset.name + '」' : ''),
      how: '当前配置已是最低依赖默认值。',
      consequence: '向量与混合检索已关闭；如需语义检索，请在「向量」标签页重新开启并配置模型。',
    },
    save,
  };
}

/** 取消恢复 */
export function cancelRestore(session: RestoreSession): RestoreSession {
  return {
    ...session,
    step: 'cancelled',
    prompt: '已取消恢复',
    how: '当前配置保持不变。',
    consequence: '没有做任何修改。',
  };
}
