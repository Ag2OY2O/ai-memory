import { describe, it, expect } from 'vitest';
import { MemoryPresetStore, savePreset, listPresets, deletePreset, getPreset, applyPresetToConfig, MAX_PRESETS_PER_TAB } from '../src/panel/presets.js';
import { checkMinDependencies, dependencyBanner } from '../src/panel/dependencies.js';
import { MINIMAL_DEFAULT_CONFIG, getDefaultConfig, isDefaultConfig } from '../src/panel/defaults.js';
import { buildSettingsPage } from '../src/panel/settings.js';

describe('用户预设存储', () => {
  it('每 tab 最多 3 套，第 4 套被拒', async () => {
    const s = new MemoryPresetStore();
    for (let i = 1; i <= MAX_PRESETS_PER_TAB; i++) {
      expect((await savePreset(s, 'basic', 'p' + i, { a: i })).ok).toBe(true);
    }
    const r = await savePreset(s, 'basic', 'p4', { a: 4 });
    expect(r.ok).toBe(false);
    expect((r as { reason: string }).reason).toBe('limit');
  });
  it('同名拒绝、空名拒绝', async () => {
    const s = new MemoryPresetStore();
    await savePreset(s, 'basic', 'x', {});
    expect((await savePreset(s, 'basic', 'x', {})).ok).toBe(false);
    expect((await savePreset(s, 'basic', '  ', {})).ok).toBe(false);
  });
  it('tab 之间互不影响', async () => {
    const s = new MemoryPresetStore();
    await savePreset(s, 'basic', 'a', {});
    expect(await listPresets(s, 'search')).toHaveLength(0);
  });
  it('删除与读取', async () => {
    const s = new MemoryPresetStore();
    await savePreset(s, 'basic', 'a', { v: 1 });
    expect((await getPreset(s, 'basic', 'a'))?.values).toEqual({ v: 1 });
    expect(await deletePreset(s, 'basic', 'a')).toBe(true);
    expect(await listPresets(s, 'basic')).toHaveLength(0);
  });
  it('套用预设：深合并只覆盖预设里的键', () => {
    const cfg = { search: { topK: 8, poolSize: 20 }, mood: { enabled: false } };
    const out = applyPresetToConfig(cfg, { search: { topK: 12 } });
    expect(out.search.topK).toBe(12);
    expect(out.search.poolSize).toBe(20);
    expect(out.mood.enabled).toBe(false);
  });
});

describe('最低依赖', () => {
  it('未配置蒸馏/审判 → 横幅列出两项', () => {
    const r = checkMinDependencies({}, {});
    expect(r.satisfied).toBe(false);
    expect(r.missing).toEqual(['蒸馏模型', '审判模型']);
    expect(dependencyBanner(r)).toContain('蒸馏模型');
  });
  it('配置 llm + decision 角色 → 满足，横幅消失', () => {
    const env = {
      AI_MEMORY_ROLE_LLM_PROVIDER: 'local', AI_MEMORY_ROLE_LLM_MODEL: 'm',
      AI_MEMORY_ROLE_DECISION_PROVIDER: 'local', AI_MEMORY_ROLE_DECISION_MODEL: 'm',
    };
    const r = checkMinDependencies({}, env);
    expect(r.satisfied).toBe(true);
    expect(dependencyBanner(r)).toBeNull();
  });
});

describe('最低依赖默认配置', () => {
  it('向量与混合检索默认关闭', () => {
    expect(MINIMAL_DEFAULT_CONFIG.search.useVector).toBe(false);
    expect(MINIMAL_DEFAULT_CONFIG.vector.enabled).toBe(false);
  });
  it('默认配置被冻结，取副本可改', () => {
    expect(Object.isFrozen(MINIMAL_DEFAULT_CONFIG)).toBe(true);
    const c = getDefaultConfig();
    c.search.topK = 99;
    expect(MINIMAL_DEFAULT_CONFIG.search.topK).not.toBe(99);
  });
  it('isDefaultConfig 识别默认值', () => {
    expect(isDefaultConfig(getDefaultConfig())).toBe(true);
    expect(isDefaultConfig({ ...getDefaultConfig(), idleDistillMinutes: 99 })).toBe(false);
  });
});

describe('设置页整页视图', () => {
  it('横幅 + 各 tab 预设状态', () => {
    const dp = { memoryRoot: '/m', source: 'default' as const, installRoot: null, currentRoot: null, longestStay: null };
    const page = buildSettingsPage({}, dp, {}, {
      presets: { basic: [{ name: 'a', values: {}, createdAt: 'x' }] },
      dependencies: checkMinDependencies({}, {}),
    });
    expect(page.banner).toContain('未满足');
    const basic = page.tabs.find(t => t.key === 'basic')!;
    expect(basic.presets).toHaveLength(1);
    expect(basic.canAddPreset).toBe(true);
  });
});
