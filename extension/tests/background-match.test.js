/**
 * 当前登录态匹配 + 已有会话原地更新 —— background 集成测试。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const core = require('../core.js');

const source = fs.readFileSync(path.join(__dirname, '../background.js'), 'utf8');

function cookie(name, value, extra) {
  return Object.assign({
    name: name,
    value: value,
    domain: '.example.com',
    path: '/',
    storeId: '0',
    expirationDate: 4102444800,
    secure: true,
    httpOnly: true,
    sameSite: 'lax'
  }, extra || {});
}

function loadWorker(initialState, liveCookies) {
  let stored = JSON.parse(JSON.stringify(initialState));
  const chrome = {
    storage: {
      local: {
        get: async (key) => ({ [key]: stored }),
        set: async (payload) => {
          stored = JSON.parse(JSON.stringify(payload.cws_state));
        }
      }
    },
    cookies: {
      getAllCookieStores: async () => [{ id: '0' }],
      getAll: async () => JSON.parse(JSON.stringify(liveCookies))
    },
    tabs: {
      query: async () => [{
        id: 1,
        url: 'https://example.com/',
        title: 'Example'
      }],
      reload: async () => {},
      update: async () => {}
    },
    scripting: {
      executeScript: async () => []
    },
    action: {
      setPopup: async () => {}
    },
    sidePanel: {
      setPanelBehavior: async () => {}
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
    chrome: chrome,
    URL: URL,
    AbortController: AbortController,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    console: console
  });
  vm.runInContext(source, context);
  return {
    ctx: context,
    getStored: () => stored
  };
}

function initialState(cookies) {
  return {
    version: core.SCHEMA_VERSION,
    bySite: {
      'example.com': [{
        id: 'p_existing',
        label: '工作账号',
        accountEmail: '',
        site: 'example.com',
        createdAt: 1000,
        updatedAt: 2000,
        cookies: cookies,
        storages: {},
        stats: { cookieCount: cookies.length, originCount: 0 }
      }]
    },
    settings: core.defaultSettings()
  };
}

test('GET_STATE 返回当前登录匹配到的已保存会话', async () => {
  const savedCookies = [cookie('sessionid', 'aaa'), cookie('theme', 'dark')];
  const w = loadWorker(initialState(savedCookies), [cookie('sessionid', 'aaa'), cookie('theme', 'light')]);
  await new Promise((r) => setImmediate(r));
  const state = await w.ctx.handleGetState();
  assert.equal(state.ok, true);
  assert.equal(state.currentMatch.profileId, 'p_existing');
  assert.equal(state.currentMatch.label, '工作账号');
});

test('SAVE_PROFILE 带 targetId 时原地更新已有会话，保留 id / 名称 / createdAt', async () => {
  const savedCookies = [cookie('sessionid', 'aaa')];
  const liveNew = [cookie('sessionid', 'aaa'), cookie('extra', 'fresh')];
  const w = loadWorker(initialState(savedCookies), liveNew);
  await new Promise((r) => setImmediate(r));

  const result = await w.ctx.handleSaveProfile({
    targetId: 'p_existing',
    label: 'ignored by target update',
    mode: 'keep'
  });
  assert.equal(result.ok, true);
  assert.equal(result.replaced, true);
  assert.equal(result.profile.id, 'p_existing');
  assert.equal(result.profile.label, '工作账号');

  const list = w.getStored().bySite['example.com'];
  assert.equal(list.length, 1, '不能新增重复条目');
  assert.equal(list[0].id, 'p_existing');
  assert.equal(list[0].label, '工作账号');
  assert.equal(list[0].createdAt, 1000);
  assert.ok(list[0].updatedAt > 2000);
  const names = list[0].cookies.map((c) => c.name).sort();
  assert.deepEqual(names, ['extra', 'sessionid']);
});

test('SAVE_PROFILE 带不存在的 targetId 时报错且不创建新会话', async () => {
  const savedCookies = [cookie('sessionid', 'aaa')];
  const w = loadWorker(initialState(savedCookies), [cookie('sessionid', 'aaa')]);
  await new Promise((r) => setImmediate(r));

  const result = await w.ctx.handleSaveProfile({
    targetId: 'p_missing',
    label: '新账号',
    mode: 'keep'
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /不存在/);
  assert.equal(w.getStored().bySite['example.com'].length, 1);
});
