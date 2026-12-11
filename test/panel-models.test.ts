import { describe, it, expect } from 'vitest';
import { MODEL_FIELDS, MODEL_ROLES, ROLE_CN, providerEnv, roleEnv, localPresetEnv, readModelValues, toEnvPatch } from '../src/panel/models.js';
import { SETTINGS_TABS, SETTINGS_FIELDS, buildSettingsView, localModelPresetPatch, modelSettingsPatch } from '../src/panel/settings.js';

describe('本地模型设置字段', () => {
  it('设置页有「模型」标签页，按本地服务 + 六类 role 分组', () => {
    const tab = SETTINGS_TABS.find(t => t.key === 'models');
    expect(tab).toBeTruthy();
    expect(tab!.groups[0]).toBe('本地服务');
    for (const r of MODEL_ROLES) expect(tab!.groups).toContain(ROLE_CN[r]);
  });
  it('字段清单覆盖本地 baseUrl / 协议 / 每类 role 的 provider 与模型', () => {
    expect(MODEL_FIELDS.some(f => f.key === providerEnv('local', 'BASE_URL'))).toBe(true);
    for (const r of MODEL_ROLES) {
      expect(MODEL_FIELDS.some(f => f.key === roleEnv(r, 'PROVIDER'))).toBe(true);
      expect(MODEL_FIELDS.some(f => f.key === roleEnv(r, 'MODEL'))).toBe(true);
    }
  });
  it('路由链决策档可显式选角色（指到本地 role）', () => {
    const f = SETTINGS_FIELDS.find(x => x.path.join('.') === 'rerank.decisionRole');
    expect(f).toBeTruthy();
    expect(f!.tab).toBe('rerank');
    expect(f!.kind).toBe('select');
    expect(f!.options).toContain('llm');
  });

  it('一键本地预设：六类 role 全部指向 local 与同一 baseUrl', () => {
    const patch = localPresetEnv('http://127.0.0.1:11434/v1', 'qwen2.5:7b');
    expect(patch[providerEnv('local', 'BASE_URL')]).toBe('http://127.0.0.1:11434/v1');
    for (const r of MODEL_ROLES) {
      expect(patch[roleEnv(r, 'PROVIDER')]).toBe('local');
      expect(patch[roleEnv(r, 'MODEL')]).toBe('qwen2.5:7b');
    }
  });
  it('值回填与写回过滤：只读已有值、空 key 不写回', () => {
    const env = { [providerEnv('local', 'BASE_URL')]: 'http://x', [roleEnv('decision', 'MODEL')]: 'm' };
    const vals = readModelValues(env);
    expect(vals[providerEnv('local', 'BASE_URL')]).toBe('http://x');
    expect(toEnvPatch({ ...vals, [providerEnv('local', 'API_KEY')]: '' })).toEqual(env);
  });
  it('一键预设与保存：生成可写回 patch，普通空串可清空、secret 空串不覆盖', () => {
    const preset = localModelPresetPatch('http://127.0.0.1:11434/v1', 'local-llm');
    expect(preset[roleEnv('llm', 'PROVIDER')]).toBe('local');
    const saved = modelSettingsPatch({
      [roleEnv('llm', 'MODEL')]: '',
      [providerEnv('local', 'API_KEY')]: '',
    });
    expect(saved[roleEnv('llm', 'MODEL')]).toBe('');
    expect(saved[providerEnv('local', 'API_KEY')]).toBeUndefined();
  });

  it('buildSettingsView 用第三参数填充模型字段值', () => {
    const dp = { memoryRoot: '/m', source: 'default' as const, installRoot: null, currentRoot: null, longestStay: null };
    const view = buildSettingsView({}, dp, { [roleEnv('llm', 'MODEL')]: 'local-llm' });
    const tab = view.find(v => v.key === 'models')!;
    const rows = tab.groups.flatMap(g => g.rows);
    expect(rows.find(r => r.field.path[0] === roleEnv('llm', 'MODEL'))!.value).toBe('local-llm');
  });
});
