/**
 * 图标打开方式（侧边栏 / 标准弹窗）—— background 逻辑测试。
 *
 * 在 Node vm 里加载 background.js，用假的 chrome.action / sidePanel 验证：
 *   - 默认设置打开侧边栏（setPopup 空、openPanelOnActionClick=true）
 *   - 切到 popup 时 setPopup 指向 sidepanel.html?mode=popup
 *   - 切回 sidepanel 时清空 popup 并恢复侧边栏行为
 *   - 非法 uiMode 被拒绝且不改存储
 *   - service worker 启动时会按已保存的设置重新应用
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const core = require('../core.js');

const source = fs.readFileSync(path.join(__dirname, '../background.js'), 'utf8');

function loadWorker(initialState, options = {}) {
  const calls = { popups: [], behaviors: [] };
  let stored = initialState ? JSON.parse(JSON.stringify(initialState)) : null;

  const chrome = {
    storage: {
      local: {
        get: async (key) => ({ [key]: stored }),
        set: async (payload) => {
          stored = JSON.parse(JSON.stringify(payload.cws_state));
        }
      }
    },
    action: {
      setPopup: async (details) => {
        if (options.failPopup) throw new Error('popup denied');
        calls.popups.push(details.popup);
      }
    },
    sidePanel: {
      setPanelBehavior: async (details) => { calls.behaviors.push(details.openPanelOnActionClick); }
    },
    runtime: {
      onMessage: { addListener() {} },
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} }
    }
  };

  const context = vm.createContext({
    CookieSwapperCore: core,
    importScripts() {},
    chrome,
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
    console
  });
  vm.runInContext(source, context);
  return {
    ctx: context,
    calls,
    getStored: () => stored
  };
}

test('默认设置使用侧边栏，启动时应用 openPanelOnActionClick=true', async () => {
  const w = loadWorker(null);
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(w.calls.popups, ['']);
  assert.deepEqual(w.calls.behaviors, [true]);
});

test('切换到 popup 保存设置并设置 action popup', async () => {
  const w = loadWorker(null);
  await new Promise((r) => setImmediate(r));
  w.calls.popups.length = 0;
  w.calls.behaviors.length = 0;

  const result = await w.ctx.handleSetUiMode({ uiMode: 'popup' });
  assert.equal(result.ok, true);
  assert.equal(result.settings.uiMode, 'popup');
  assert.equal(w.getStored().settings.uiMode, 'popup');
  assert.deepEqual(w.calls.popups, ['sidepanel.html?mode=popup']);
  assert.deepEqual(w.calls.behaviors, [false]);

  const back = await w.ctx.handleSetUiMode({ uiMode: 'sidepanel' });
  assert.equal(back.ok, true);
  assert.equal(back.settings.uiMode, 'sidepanel');
  assert.deepEqual(w.calls.popups, ['sidepanel.html?mode=popup', '']);
  assert.deepEqual(w.calls.behaviors, [false, true]);
});

test('非法 uiMode 被拒绝，不写存储也不改浏览器设置', async () => {
  const w = loadWorker(null);
  await new Promise((r) => setImmediate(r));
  w.calls.popups.length = 0;
  w.calls.behaviors.length = 0;

  for (const bad of [undefined, null, 'popupx', 1, true]) {
    const result = await w.ctx.handleSetUiMode({ uiMode: bad });
    assert.equal(result.ok, false);
  }
  assert.deepEqual(w.calls.popups, []);
  assert.deepEqual(w.calls.behaviors, []);
  assert.equal(w.getStored(), null);
});

test('浏览器 API 应用失败时返回错误且不保存设置', async () => {
  const w = loadWorker(null, { failPopup: true });
  await new Promise((r) => setImmediate(r));

  const result = await w.ctx.handleSetUiMode({ uiMode: 'popup' });
  assert.equal(result.ok, false);
  assert.match(result.error, /弹窗设置失败/);
  assert.equal(w.getStored(), null, '失败时不应写入设置');
});

test('service worker 启动时按已保存的 popup 模式重新应用', async () => {
  const w = loadWorker({
    version: 1,
    bySite: {},
    settings: { uiMode: 'popup', sync: { enabled: false, name: 'default', url: '', spaceId: '', healthMinutes: 5 } }
  });
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(w.calls.popups, ['sidepanel.html?mode=popup']);
  assert.deepEqual(w.calls.behaviors, [false]);
});

test('parseStoredState 保留 uiMode；非法值回落到 sidepanel', () => {
  const popup = core.parseStoredState({
    version: 1, bySite: {}, settings: { uiMode: 'popup' }
  });
  assert.equal(popup.settings.uiMode, 'popup');

  const legacy = core.parseStoredState({ version: 1, bySite: {} });
  assert.equal(legacy.settings.uiMode, 'sidepanel');

  const bad = core.parseStoredState({ version: 1, bySite: {}, settings: { uiMode: 'window' } });
  assert.equal(bad.settings.uiMode, 'sidepanel');
});
