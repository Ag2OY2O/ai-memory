/**
 * 设置页数据层
 * 字段清单是本文件唯一真相，UI 自动渲染、脏检测自动生效。
 * 本模块只提供数据与动作契约（渲染由宿主完成）；数据目录为专项：
 * 展示三位置 + 修改即触发安全迁移（维护模式）。
 */
import { DEFAULT_CONFIG, type AiMemoryConfig } from '../core/types/config.js';
import { migrateDataRoot, type MigrateResult } from '../core/config/migrate.js';
import { MODEL_FIELDS, MODEL_ROLES, ROLE_CN, localPresetEnv, readModelValues, toEnvPatch } from './models.js';
import { MAX_PRESETS_PER_TAB, type UserPreset } from './presets.js';
import { dependencyBanner, type DependencyReport } from './dependencies.js';

export type FieldKind = 'text' | 'number' | 'switch' | 'select' | 'path' | 'secret';

export interface SettingsField {
  tab: string;
  group: string;
  /** 配置路径（相对 config 根）；special 字段不使用此路径 */
  path: string[];
  label: string;
  kind: FieldKind;
  options?: readonly string[];
  hint?: string;
  /** 数据目录专项：值来自运行时位置状态，修改触发迁移 */
  special?: 'dataDir';
}

export interface SettingsTabDef {
  key: string;
  cn: string;
  groups: string[];
}

export const SETTINGS_TABS: SettingsTabDef[] = [
  { key: 'basic', cn: '基础', groups: ['存储', 'Git'] },
  { key: 'distill', cn: '蒸馏', groups: ['触发'] },
  { key: 'search', cn: '检索', groups: ['召回'] },
  { key: 'rerank', cn: '重排', groups: ['档位'] },
  { key: 'vector', cn: '向量', groups: ['模型'] },
  { key: 'mood', cn: '心情', groups: ['开关'] },
  { key: 'models', cn: '模型', groups: ['本地服务', ...MODEL_ROLES.map(r => ROLE_CN[r])] },
];

const RERANK_LEVELS = ['none', 'rule', 'vector', 'cross', 'llm'];

/** 字段清单：加字段只改这里 */
export const SETTINGS_FIELDS: SettingsField[] = [
  { tab: 'basic', group: '存储', path: ['dataDir'], label: '数据目录', kind: 'path', special: 'dataDir', hint: '修改后自动迁移数据（维护模式，失败停手保留旧数据）' },
  { tab: 'basic', group: '存储', path: ['memoryRoot'], label: '记忆根目录（覆盖）', kind: 'path', hint: '留空则用数据目录下的 memory/' },
  { tab: 'basic', group: 'Git', path: ['autoInitGit'], label: '自动 git init', kind: 'switch' },
  { tab: 'basic', group: 'Git', path: ['autoCommit'], label: '自动提交', kind: 'switch' },
  { tab: 'distill', group: '触发', path: ['idleDistillMinutes'], label: '空闲触发（分钟）', kind: 'number' },
  { tab: 'distill', group: '触发', path: ['distillMaxCandidates'], label: '最大候选数', kind: 'number' },
  { tab: 'search', group: '召回', path: ['search', 'topK'], label: '返回条数', kind: 'number' },
  { tab: 'search', group: '召回', path: ['search', 'poolSize'], label: '候选池大小', kind: 'number' },
  { tab: 'search', group: '召回', path: ['search', 'useVector'], label: '启用向量通道', kind: 'switch' },
  { tab: 'search', group: '召回', path: ['search', 'minVectorScore'], label: '最小向量分', kind: 'number' },
  { tab: 'rerank', group: '档位', path: ['rerank', 'maxLevel'], label: '最高档', kind: 'select', options: RERANK_LEVELS },
  { tab: 'rerank', group: '档位', path: ['rerank', 'defaultLevel'], label: '默认档', kind: 'select', options: RERANK_LEVELS },
  { tab: 'rerank', group: '档位', path: ['rerank', 'decisionRole'], label: '决策档模型角色（可指本地）', kind: 'select', options: MODEL_ROLES, hint: '在「模型」标签页把该 role 的 baseUrl/model 配成本地服务' },
  { tab: 'vector', group: '模型', path: ['vector', 'enabled'], label: '启用向量', kind: 'switch' },
  { tab: 'vector', group: '模型', path: ['vector', 'baseUrl'], label: 'baseUrl（可填本地）', kind: 'text' },
  { tab: 'vector', group: '模型', path: ['vector', 'model'], label: '模型名', kind: 'text' },
  { tab: 'vector', group: '模型', path: ['vector', 'dbPath'], label: 'LanceDB 目录（相对记忆根）', kind: 'path' },
  { tab: 'mood', group: '开关', path: ['mood', 'enabled'], label: '启用心情', kind: 'switch' },
  { tab: 'mood', group: '开关', path: ['mood', 'styleOnly'], label: '只影响风格', kind: 'switch' },
];

export interface DataPathView {
  memoryRoot: string;
  source: 'env' | 'remembered' | 'default';
  installRoot: string | null;
  currentRoot: string | null;
  longestStay: { root: string; totalMs: number } | null;
}

export interface SettingsRow { field: SettingsField; value: unknown }
export interface SettingsGroupView { name: string; rows: SettingsRow[] }
export interface SettingsTabView {
  key: string;
  cn: string;
  groups: SettingsGroupView[];
  /** 该 tab 的用户预设（最多 3 套） */
  presets: UserPreset[];
  /** 是否还能新增预设 */
  canAddPreset: boolean;
}

function getAt(obj: unknown, path: string[]): unknown {
  let cur: unknown = obj;
  for (const k of path) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

/** 构建设置页视图：字段值 + 数据目录三位置 */
export interface SettingsViewOptions {
  /** tabKey → 该 tab 的用户预设 */
  presets?: Record<string, UserPreset[]>;
  /** 最低依赖报告（决定顶部横幅） */
  dependencies?: DependencyReport;
}

export function buildSettingsView(
  config: Partial<AiMemoryConfig>, dataPath: DataPathView,
  modelEnv: Record<string, string | undefined> = {},
  opts: SettingsViewOptions = {},
): SettingsTabView[] {
  // 逐字段回退：partial 的嵌套子树（如只给 search.useVector）不会把整棵 search 清空
  const pick = (path: string[]): unknown => {
    const v = getAt(config, path);
    return v === undefined ? getAt(DEFAULT_CONFIG, path) : v;
  };
  return SETTINGS_TABS.map(t => ({
    key: t.key,
    cn: t.cn,
    presets: opts.presets?.[t.key] ?? [],
    canAddPreset: (opts.presets?.[t.key]?.length ?? 0) < MAX_PRESETS_PER_TAB,
    groups: t.groups.map(g => ({
      name: g,
      rows: [
        ...SETTINGS_FIELDS
          .filter(f => f.tab === t.key && f.group === g)
          .map(f => ({
            field: f,
            value: f.special === 'dataDir' ? dataPath : pick(f.path),
          })),
        ...MODEL_FIELDS
          .filter(f => f.tab === t.key && f.group === g)
          .map(f => ({
            field: {
              tab: f.tab, group: f.group, path: [f.key], label: f.label,
              kind: f.kind, options: f.options ? [...f.options] : undefined,
              hint: f.hint,
            } as SettingsField,
            value: readModelValues(modelEnv)[f.key] ?? '',
          })),
      ],
    })),
  }));
}

/** 设置页整页视图：顶部横幅 + 各 tab */
export interface SettingsPageView {
  /** 最低依赖未满足时的横幅文案；满足时为 null */
  banner: string | null;
  tabs: SettingsTabView[];
}

export function buildSettingsPage(
  config: Partial<AiMemoryConfig>, dataPath: DataPathView,
  modelEnv: Record<string, string | undefined> = {},
  opts: SettingsViewOptions = {},
): SettingsPageView {
  return {
    banner: opts.dependencies ? dependencyBanner(opts.dependencies) : null,
    tabs: buildSettingsView(config, dataPath, modelEnv, opts),
  };
}

/** 一键把六类 role 指向本地服务：返回待写回 .env 的键值（宿主负责落盘） */
export function localModelPresetPatch(baseUrl: string, model: string, api = 'openai'): Record<string, string> {
  return toEnvPatch(localPresetEnv(baseUrl, model, api), MODEL_FIELDS);
}

/** 设置页保存模型字段：返回待写回 .env 的键值（secret 空串不覆盖，普通空串可清空） */
export function modelSettingsPatch(values: Record<string, string>): Record<string, string> {
  return toEnvPatch(values, MODEL_FIELDS);
}

/** 改数据目录：走安全迁移（维护模式 + finally 解锁） */
export async function applyDataDirChange(opts: {
  currentRoot: string;
  to: string;
  pluginDir: string;
}): Promise<MigrateResult> {
  return migrateDataRoot({ from: opts.currentRoot, to: opts.to, pluginDir: opts.pluginDir });
}

/** 设置页「重要日志」栏：复用 data.ts 的唯一实现（error 红 / warn 黄 / info 默认） */
export { buildJournalView as buildJournalRows } from './data.js';
