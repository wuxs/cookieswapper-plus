'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const core = require('../core.js');
const source = fs.readFileSync(path.join(__dirname, '../background.js'), 'utf8');
const origin = 'https://app.example.com';
const rule = { enabled: true, minutes: 60, origin, tabId: 4 };

async function boot(stored = {}, alarms = new Map()) {
  const tab = { id: 4, url: origin + '/edit?doc=private' };
  const calls = [];
  const session = {};
  const chrome = {
    storage: { session: {
      get: async key => ({ [key]: structuredClone(session[key]) }),
      set: async data => Object.assign(session, structuredClone(data)),
      remove: async key => { delete session[key]; }
    }, local: {
      get: async key => ({ [key]: structuredClone(stored[key]) }),
      set: async data => { Object.assign(stored, structuredClone(data)); }
    } },
    alarms: {
      getAll: async () => [...alarms.values()],
      create: async (name, info) => { alarms.set(name, { name, ...info }); },
      clear: async name => alarms.delete(name),
      onAlarm: { addListener() {} }
    },
    tabs: { query: async () => [tab] },
    runtime: { onMessage: { addListener() {} }, sendMessage: async () => {} }
  };
  const worker = vm.createContext({
    CookieSwapperCore: core, importScripts() {}, chrome, URL, AbortController, AbortSignal,
    setTimeout, clearTimeout, console,
    fetch: async (url, options) => { calls.push({ url, options }); return { ok: true }; }
  });
  vm.runInContext(source, worker);
  await worker.queueWrite(() => {});
  return { worker, stored, tab, calls, alarms, session };
}

test('默认无保活任务，只能对当前普通标签页的精确来源开启', async () => {
  const { worker, stored, tab, calls, alarms } = await boot();
  assert.equal(alarms.size, 0);
  for (const patch of [{ origin: 'https://example.com' }, { tabId: 1 }, { minutes: 1 }, { origin: origin + '/a' }]) {
    assert.equal((await worker.handleSetKeepAlive({ ...rule, ...patch })).ok, false);
  }
  tab.incognito = true;
  assert.equal((await worker.handleSetKeepAlive(rule)).ok, false);
  assert.deepEqual(stored, {});
  assert.equal(calls.length + alarms.size, 0);
});

test('保活单独存储，默认访问首页，变更间隔会替换任务，关闭后忽略迟到的闹钟', async () => {
  const { worker, stored, calls, alarms } = await boot();
  await worker.handleSetKeepAlive(rule);
  assert.equal(calls.length, 0);
  assert.deepEqual(Object.keys(stored), ['cws_keep_alive']);
  const alarm = [...alarms.values()][0];
  assert.equal(alarm.periodInMinutes, 60);
  await worker.visitOnAlarm(alarm);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, origin + '/');
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(calls[0].options.redirect, 'manual');
  assert.equal(calls[0].options.credentials, 'include');
  assert.equal(stored.cws_keep_alive[origin].status, 'ok');
  await worker.handleSetKeepAlive({ ...rule, minutes: 15 });
  assert.equal(alarms.size, 1);
  assert.equal(alarms.get(alarm.name).periodInMinutes, 15);
  await worker.visitOnAlarm(alarm);
  const updated = alarms.get(alarm.name);
  await worker.handleSetKeepAlive({ origin, enabled: false });
  assert.equal(alarms.size, 0);
  await worker.visitOnAlarm(updated);
  assert.equal(calls.length, 1);
  assert.deepEqual(stored.cws_keep_alive, {});
});

test('当前页只提取路径，跨标签页、无痕页和非本站页面不能取用', async () => {
  const { worker, tab } = await boot();
  const result = await worker.handleGetKeepAlivePage(rule);
  assert.equal(result.path, '/edit');
  assert.equal(result.omitted, true);
  assert.equal(JSON.stringify(result).includes('private'), false);
  assert.equal((await worker.handleGetKeepAlivePage({ ...rule, tabId: 9 })).ok, false);
  assert.equal((await worker.handleGetKeepAlivePage({ ...rule, origin: 'https://other.test' })).ok, false);
  tab.incognito = true;
  assert.equal((await worker.handleGetKeepAlivePage(rule)).ok, false);
});

test('自定义地址只更新本机任务，修改间隔与重启后仍访问同一个地址', async () => {
  const { worker, stored, alarms, calls } = await boot();
  const address = origin + '/account?view=all';
  await worker.handleSetKeepAlive({ ...rule, address });
  const alarm = [...alarms.values()][0];
  assert.equal(alarms.size, 1);
  assert.equal(calls.length, 0);
  assert.equal(alarm.name.includes('/account'), false);
  assert.equal(stored.cws_keep_alive[origin].visitPath, '/account?view=all');
  const bad = await worker.handleSetKeepAlive({ ...rule, address: 'https://other.example.com/' });
  assert.equal(bad.ok, false);
  assert.equal(alarms.get(alarm.name), alarm);
  await worker.handleSetKeepAlive({ ...rule, minutes: 30 });
  const next = await boot(stored);
  await next.worker.visitOnAlarm(next.alarms.get(alarm.name));
  assert.equal(next.calls[0].url, address);
  assert.equal(next.calls[0].options.redirect, 'manual');
  assert.equal(stored.cws_keep_alive[origin].status, 'ok');
  const home = await next.worker.handleSetKeepAlive({ ...rule, address: '/' });
  assert.equal(home.rule.visitPath, '/');
  assert.equal(home.rule.status, '');
  assert.equal(home.rule.lastAt, 0);
});

test('旧页面响应不能覆盖新地址的保活结果', async () => {
  const { worker, stored, alarms } = await boot();
  await worker.handleSetKeepAlive(rule);
  worker.fetch = async () => {
    await worker.handleSetKeepAlive({ ...rule, address: '/new' });
    return { ok: true };
  };
  await worker.visitOnAlarm([...alarms.values()][0]);
  assert.equal(stored.cws_keep_alive[origin].visitPath, '/new');
  assert.equal(stored.cws_keep_alive[origin].lastAt, 0);
});

test('worker 唤醒不延后已有任务，恢复丢失的任务且不影响其他闹钟', async () => {
  const stored = { cws_keep_alive: { [origin]: { minutes: 60 } } };
  const alarms = new Map([['other', { name: 'other' }]]);
  await boot(stored, alarms);
  const existing = [...alarms.values()].find(a => a.periodInMinutes === 60);
  assert.ok(existing);
  await boot(stored, alarms);
  assert.equal(alarms.get(existing.name), existing);
  await boot({}, alarms);
  assert.deepEqual([...alarms.keys()], ['other']);
});

test('请求失败、跳转单独标记，请求期间关闭后不能被旧结果重新打开', async () => {
  const { worker, alarms, stored } = await boot();
  await worker.handleSetKeepAlive(rule);
  const alarm = [...alarms.values()][0];
  worker.fetch = async () => { throw Error('network'); };
  await worker.visitOnAlarm(alarm);
  assert.equal(stored.cws_keep_alive[origin].status, 'error');
  worker.fetch = async () => ({ type: 'opaqueredirect' });
  await worker.visitOnAlarm(alarm);
  assert.equal(stored.cws_keep_alive[origin].status, 'redirect');
  worker.fetch = async () => {
    await worker.handleSetKeepAlive({ origin, enabled: false });
    return { ok: true };
  };
  await worker.visitOnAlarm(alarm);
  assert.deepEqual(stored.cws_keep_alive, {});
});

async function renewalFixture() {
  const cookie = { name: 'uid', value: 'test-a', domain: 'app.example.com', path: '/', storeId: '0',
    expirationDate: Math.floor(Date.now() / 1000) + 1800 };
  const profile = core.createProfile({
    id: 'a', label: 'A', site: origin, cookies: [cookie], now: 123,
    storages: { [origin]: { local: { theme: 'dark' } } }
  });
  const other = { ...profile, id: 'b', label: 'B', cookies: [{ ...cookie, value: 'test-b' }] };
  const test = await boot({ cws_state: { bySite: { 'example.com': [profile, other] } } });
  const live = { ...cookie };
  const reads = [];
  test.worker.chrome.cookies = { getAll: async query => {
    reads.push(query.url);
    return [{ ...live }];
  } };
  const set = patch => test.worker.handleSetKeepAlive({ ...rule, ...patch });
  const enable = () => set({ autoSave: true, profileId: 'a' });
  const visit = () => test.worker.visitOnAlarm(test.alarms.get('cws-visit:' + origin));
  const profiles = () => test.stored.cws_state.bySite['example.com'];
  return { ...test, live, reads, set, enable, visit, profiles };
}

test('自动保存需主动绑定当前账号，普通保活不查 Cookie，改间隔保留绑定', async () => {
  const { set, enable, visit, profiles, live, reads, stored, worker } = await renewalFixture();
  await set({ address: '/account' });
  await visit();
  assert.deepEqual(reads, []);
  assert.equal((await set({ autoSave: true, profileId: 'b' })).ok, false);
  assert.equal((await enable()).ok, true);
  const before = structuredClone(profiles());
  const updated = await set({ minutes: 15 });
  assert.equal(updated.rule.saveProfileId, 'a');
  let syncCount = 0;
  worker.autoSyncIfEnabled = async () => { syncCount++; };
  worker.fetch = async () => { live.expirationDate += 120; return { ok: true }; };
  await visit();
  assert.equal(stored.cws_keep_alive[origin].saveStatus, 'saved');
  assert.equal(reads.length, 4);
  assert.ok(reads.every(url => url === origin + '/account'));
  assert.equal(profiles()[0].cookies[0].expirationDate, live.expirationDate);
  assert.deepEqual(profiles()[0].storages, before[0].storages);
  assert.deepEqual(profiles()[1], before[1]);
  const stamp = profiles()[0].updatedAt;
  worker.fetch = async () => ({ ok: true });
  await visit();
  assert.equal(stored.cws_keep_alive[origin].saveStatus, 'unchanged');
  assert.equal(syncCount, 1);
  assert.equal(profiles()[0].updatedAt, stamp);
  await set({ autoSave: false });
  assert.equal(stored.cws_keep_alive[origin].saveProfileId, undefined);
  assert.equal(JSON.stringify(stored.cws_keep_alive).includes('test-a'), false);
});

test('自动保存跳过切号、退出、失败、跳转、读取异常和保活期间用户操作', async () => {
  for (const scenario of ['switched', 'logout', 'rotated', 'error', 'redirect', 'readError', 'disabled', 'edited', 'deleted']) {
    const { set, enable, visit, profiles, live, stored, worker } = await renewalFixture();
    await enable();
    if (scenario === 'switched') live.value = 'test-b';
    if (scenario === 'readError') worker.chrome.cookies.getAll = async () => { throw Error('test'); };
    worker.fetch = async () => {
      live.expirationDate += 360;
      if (scenario === 'logout') live.value = '';
      if (scenario === 'rotated') live.value = 'changed';
      if (scenario === 'error') return { ok: false };
      if (scenario === 'redirect') return { type: 'opaqueredirect' };
      if (scenario === 'disabled') await set({ autoSave: false });
      if (scenario === 'edited') profiles()[0].updatedAt++;
      if (scenario === 'deleted') profiles()[0] = { id: 'a', deleted: true };
      return { ok: true };
    };
    await visit();
    const saved = profiles()[0];
    if (scenario === 'deleted') assert.equal(saved.deleted, true);
    else assert.equal(saved.cookies[0].expirationDate, live.expirationDate - 360, scenario);
    assert.equal(profiles()[1].updatedAt, 123);
    const statuses = { error: 'skipped', redirect: 'skipped', readError: 'error', disabled: undefined };
    assert.equal(stored.cws_keep_alive[origin].saveStatus,
      Object.hasOwn(statuses, scenario) ? statuses[scenario] : 'unmatched', scenario);
  }
});

test('云端检查与同步开关无关，恢复时不推迟任务，修改间隔、关闭和清空地址会更新闹钟', async () => {
  const { worker, alarms, calls, stored } = await boot();
  const name = 'cws-cloud-health';
  const url = 'https://cloud.example/api/';
  await worker.handleSetSyncConfig({ url, enabled: false });
  const alarm = alarms.get(name);
  assert.equal(alarm.periodInMinutes, 5);
  await boot(stored, alarms);
  assert.equal(alarms.get(name), alarm);
  await worker.handleSetSyncConfig({ healthMinutes: 15 });
  assert.equal(alarms.get(name).periodInMinutes, 15);
  await worker.handleCheckCloudHealth(alarm);
  await worker.handleSetSyncConfig({ healthMinutes: 0 });
  assert.equal(alarms.has(name), false);
  await worker.handleCheckCloudHealth(alarm);
  assert.equal(calls.length, 0);
  await worker.handleSetSyncConfig({ healthMinutes: 5 });
  await worker.handleCheckCloudHealth(alarm);
  assert.equal(calls[0].url, url + 'healthz');
  assert.equal(calls[0].options.credentials, 'omit');
  assert.equal((await worker.handleGetSyncState()).health.available, false);
  await worker.handleSetSyncConfig({ url: '' });
  assert.equal((await worker.handleGetSyncState()).health, null);
  assert.equal(alarms.has(name), false);
  await worker.handleSetSyncConfig({ url: 'https://cloud.example/?key=abc' });
  assert.equal(alarms.has(name), false);
});

test('后台检查与立即检查合并请求，旧服务器迟到的响应不会覆盖新服务器的状态', async () => {
  const { worker, alarms, session } = await boot();
  await worker.handleSetSyncConfig({ url: 'https://old.example' });
  let finish;
  let requests = 0;
  worker.fetch = async () => {
    requests++;
    await new Promise(resolve => { finish = resolve; });
    return { status: 200, text: async () => 'ok' };
  };
  const first = worker.handleCheckCloudHealth(alarms.get('cws-cloud-health'));
  const second = worker.handleCheckCloudHealth();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests, 1);
  await worker.handleSetSyncConfig({ url: 'https://new.example' });
  worker.fetch = async () => ({ status: 503 });
  await worker.handleCheckCloudHealth();
  finish();
  await Promise.all([first, second]);
  assert.equal(session.cws_cloud_health.url, 'https://new.example');
  assert.equal(session.cws_cloud_health.available, false);
  assert.ok(session.cws_cloud_health.checkedAt);
});

test('云端统计只读，未配置、空空间、HTTP 失败和损坏密文各自处理', async () => {
  const { worker, stored, calls } = await boot();
  const stats = () => worker.handleGetSiteStats({ source: 'cloud' });
  assert.equal((await stats()).needsConfig, true);
  assert.equal(calls.length, 0);
  stored.cws_sync_cred = 'test-password';
  stored.cws_state = { settings: { sync: { name: 'test', url: 'https://cloud.example' } } };
  const before = structuredClone(stored);
  worker.fetch = async () => ({ status: 404 });
  assert.equal((await stats()).stats.totals.accounts, 0);
  worker.fetch = async () => ({ ok: false, status: 503 });
  assert.match((await stats()).error, /503/);
  worker.fetch = async () => ({ ok: true, json: async () => ({ version: 4, ciphertext: 'invalid' }) });
  assert.match((await stats()).error, /解密/);
  assert.deepEqual(stored, before);
});
