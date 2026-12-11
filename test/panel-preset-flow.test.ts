import { describe, it, expect } from 'vitest';
import { MemoryPresetStore, listPresets } from '../src/panel/presets.js';
import { startPresetEdit, confirmPresetEdit, savePresetEdit, cancelPresetEdit } from '../src/panel/preset-session.js';
import { startRestore, confirmRestore, finishRestore, cancelRestore } from '../src/panel/restore-flow.js';
import { getDefaultConfig } from '../src/panel/defaults.js';

const cfg = () => { const c = getDefaultConfig(); c.search.topK = 42; return c; };

describe('预设编辑会话', () => {
  it('进入编辑：预显示默认值，记住进入前配置', () => {
    const s = startPresetEdit('search', cfg());
    expect(s.step).toBe('editing');
    expect(s.draft.search.topK).toBe(8);
    expect(s.before.search.topK).toBe(42);
    expect(s.prompt).toContain('search');
  });
  it('确定 → 命名 → 保存 → 恢复进入前配置', async () => {
    const store = new MemoryPresetStore();
    let s = startPresetEdit('search', cfg());
    const draft = getDefaultConfig(); draft.search.topK = 12;
    s = confirmPresetEdit(s, draft);
    expect(s.step).toBe('naming');
    const r = await savePresetEdit(store, s, '我的检索');
    expect(r.session.step).toBe('saved');
    expect(r.session.draft.search.topK).toBe(42);
    expect((await listPresets(store, 'search'))[0].name).toBe('我的检索');
  });
  it('保存失败（超 3 套）留在命名步骤', async () => {
    const store = new MemoryPresetStore();
    for (let i = 1; i <= 3; i++) {
      let s = startPresetEdit('search', cfg());
      s = confirmPresetEdit(s, getDefaultConfig());
      await savePresetEdit(store, s, 'p' + i);
    }
    let s = startPresetEdit('search', cfg());
    s = confirmPresetEdit(s, getDefaultConfig());
    const r = await savePresetEdit(store, s, 'p4');
    expect(r.session.step).toBe('naming');
    expect(r.session.prompt).toContain('3 套');
  });
  it('取消恢复进入前配置', () => {
    const s = cancelPresetEdit(startPresetEdit('search', cfg()));
    expect(s.step).toBe('cancelled');
    expect(s.draft.search.topK).toBe(42);
  });
});

describe('恢复默认流程', () => {
  it('二次确认 → 询问保存 → 直接恢复', async () => {
    const store = new MemoryPresetStore();
    let s = startRestore('search', cfg());
    expect(s.step).toBe('confirm');
    s = confirmRestore(s);
    expect(s.step).toBe('ask-save');
    const r = await finishRestore(store, s, { saveFirst: false });
    expect(r.session.step).toBe('done');
    expect(r.session.after.search.topK).toBe(8);
    expect(await listPresets(store, 'search')).toHaveLength(0);
  });
  it('先保存再恢复：预设落盘且配置恢复默认', async () => {
    const store = new MemoryPresetStore();
    let s = confirmRestore(startRestore('search', cfg()));
    const r = await finishRestore(store, s, { saveFirst: true, name: '旧配置' });
    expect(r.session.step).toBe('done');
    expect((await listPresets(store, 'search'))[0].values).toMatchObject({ search: { topK: 42 } });
  });
  it('保存失败不恢复', async () => {
    const store = new MemoryPresetStore();
    let s = confirmRestore(startRestore('search', cfg()));
    const r = await finishRestore(store, s, { saveFirst: true, name: '' });
    expect(r.session.step).toBe('ask-save');
    expect(r.session.prompt).toContain('名称不能为空');
  });
  it('取消恢复不改配置', () => {
    const s = cancelRestore(startRestore('search', cfg()));
    expect(s.step).toBe('cancelled');
    expect(s.before.search.topK).toBe(42);
  });
});
