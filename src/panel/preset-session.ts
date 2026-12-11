/**
 * 预设编辑会话（状态机，纯数据层）。
 *
 * 流程：进入编辑（预显示默认值）→ 改配置 → 确定 → 命名 → 保存 → 恢复进入前配置。
 * 每步返回给宿主的文案：在做什么 / 怎么做 / 后果。
 */
import { savePreset, type PresetStore, type SaveResult } from './presets.js';
import { getDefaultConfig } from './defaults.js';
import type { AiMemoryConfig } from '../core/types/config.js';

export type PresetEditStep = 'editing' | 'naming' | 'saved' | 'cancelled';

export interface PresetEditSession {
  tab: string;
  step: PresetEditStep;
  /** 进入编辑前的配置快照（保存/取消后恢复它） */
  before: AiMemoryConfig;
  /** 编辑中的配置（初始为默认值） */
  draft: AiMemoryConfig;
  /** 命名步骤的提示 */
  prompt: string;
  /** 操作说明 */
  how: string;
  /** 后果说明 */
  consequence: string;
}

export interface PresetEditResult {
  session: PresetEditSession;
  /** 保存结果（仅 saved 步骤有） */
  save?: SaveResult;
}

/** 进入编辑：预显示默认配置，记住进入前配置 */
export function startPresetEdit(tab: string, current: AiMemoryConfig): PresetEditSession {
  return {
    tab,
    step: 'editing',
    before: JSON.parse(JSON.stringify(current)) as AiMemoryConfig,
    draft: getDefaultConfig(),
    prompt: '正在编辑「' + tab + '」的自定义预设',
    how: '当前显示的是默认配置，按需修改；改完点「确定」进入命名。',
    consequence: '此时不会改动正在使用的配置；点「取消」会原样恢复进入前的配置。',
  };
}

/** 确定：进入命名步骤 */
export function confirmPresetEdit(session: PresetEditSession, draft: AiMemoryConfig): PresetEditSession {
  return {
    ...session,
    step: 'naming',
    draft: JSON.parse(JSON.stringify(draft)) as AiMemoryConfig,
    prompt: '给这套预设起个名字',
    how: '输入名称后点「保存」。每个标签页最多保存 3 套，同名会被拒绝。',
    consequence: '保存后，当前配置会恢复成进入编辑前的样子；这套预设只在你点「使用」时才会生效。',
  };
}

/** 保存：落盘并恢复进入前配置 */
export async function savePresetEdit(
  store: PresetStore, session: PresetEditSession, name: string,
): Promise<PresetEditResult> {
  const r = await savePreset(store, session.tab, name, session.draft as unknown as Record<string, unknown>);
  if (!r.ok) {
    const why = r.reason === 'limit' ? '该标签页已有 3 套预设，请先删除一套'
      : r.reason === 'duplicate' ? '已有同名预设，请换个名字'
      : '名称不能为空';
    return {
      session: { ...session, step: 'naming', prompt: '保存失败：' + why, how: '修改名称后重试，或点「取消」。', consequence: '当前配置未改变。' },
      save: r,
    };
  }
  return {
    session: {
      ...session,
      step: 'saved',
      draft: session.before,
      prompt: '已保存预设「' + r.preset.name + '」',
      how: '当前配置已恢复为进入编辑前的状态。',
      consequence: '这套预设不会自动生效；需要时在「使用自定义预设」里选择它。',
    },
    save: r,
  };
}

/** 取消：恢复进入前配置 */
export function cancelPresetEdit(session: PresetEditSession): PresetEditSession {
  return {
    ...session,
    step: 'cancelled',
    draft: session.before,
    prompt: '已取消编辑',
    how: '当前配置已恢复为进入编辑前的状态。',
    consequence: '没有保存任何预设。',
  };
}
