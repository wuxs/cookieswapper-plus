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
  const chrome = {
    storage: { local: {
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
    runtime: { onMessage: { addListener() {} } }
  };
  const worker = vm.createContext({
    CookieSwapperCore: core, importScripts() {}, chrome, URL, AbortController, AbortSignal,
    setTimeout, clearTimeout, console,
    fetch: async (url, options) => { calls.push({ url, options }); return { ok: true }; }
  });
  vm.runInContext(source, worker);
  await worker.queueWrite(() => {});
  return { worker, stored, tab, calls, alarms };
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
