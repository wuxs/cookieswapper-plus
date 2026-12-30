const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const core = require('../core.js');

const source = fs.readFileSync(path.join(__dirname, '../background.js'), 'utf8');

function loadWorker(url, fetch, timers = {}) {
  const context = vm.createContext({
    CookieSwapperCore: core, importScripts() {}, fetch, URL, AbortController,
    setTimeout: timers.setTimeout || setTimeout,
    clearTimeout: timers.clearTimeout || clearTimeout,
    chrome: {
      storage: {
        local: { get: async () => ({ cws_state: { settings: { sync: { url } } } }) },
        session: { set: async () => {} }
      },
      runtime: { onMessage: { addListener() {} }, sendMessage: async () => {} }
    }
  });
  vm.runInContext(source, context);
  return context;
}

test('未配置云端时不发网络请求', async () => {
  const worker = loadWorker('', () => assert.fail('未配置地址不应联网'));
  const result = await worker.handleCheckCloudHealth();
  assert.equal(result.ok, true);
  assert.equal(result.url, '');
  assert.equal(result.available, false);
});

test('健康检查保留部署子路径，且不携带凭据或会话数据', async () => {
  const worker = loadWorker('https://sync.example.com/cws///', async (url, options) => {
    assert.equal(url, 'https://sync.example.com/cws/healthz');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.redirect, 'error');
    assert.equal(options.body, undefined);
    assert.equal(options.headers, undefined);
    return { status: 200, text: async () => 'ok\n' };
  });
  const result = await worker.handleCheckCloudHealth();
  assert.equal(result.available, true);
  assert.equal(result.url, 'https://sync.example.com/cws');
});

test('错误 HTTP 状态或代理登录页都不算云端可用', async () => {
  for (const [status, body] of [[503, 'ok'], [200, '<html>登录</html>'], [204, '']]) {
    const worker = loadWorker('https://sync.example.com', async () => ({ status, text: async () => body }));
    const result = await worker.handleCheckCloudHealth();
    assert.equal(result.available, false, String(status) + ': ' + body);
  }
});

test('不合法或非 HTTP 地址在发请求前被拒绝', async () => {
  for (const url of ['file:///tmp/cws', 'not-a-url', 'https://user:pass@example.com', 'https://example.com?q=1', 'https://example.com#hash']) {
    const worker = loadWorker(url, () => assert.fail('不应访问：' + url));
    const result = await worker.handleCheckCloudHealth();
    assert.equal(result.available, false);
  }
});

test('网络错误作为不可用状态返回，不中断本地操作', async () => {
  const worker = loadWorker('https://sync.example.com', async () => { throw new Error('Failed to fetch'); });
  const result = await worker.handleCheckCloudHealth();
  assert.equal(result.ok, true);
  assert.equal(result.available, false);
  assert.match(result.message, /Failed to fetch/);
});

test('请求和响应体读取均受 5 秒超时保护，并清理定时器', async () => {
  for (const stallBody of [false, true]) {
    let timeoutCallback;
    let cleared = false;
    const worker = loadWorker('https://sync.example.com', async (url, options) => {
      const stalled = () => new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new Error('aborted')));
        queueMicrotask(timeoutCallback);
      });
      return stallBody ? { status: 200, text: stalled } : stalled();
    }, {
      setTimeout(callback, ms) {
        assert.equal(ms, 5000);
        timeoutCallback = callback;
        return 1;
      },
      clearTimeout(id) { assert.equal(id, 1); cleared = true; }
    });
    const result = await worker.handleCheckCloudHealth();
    assert.equal(result.available, false);
    assert.match(result.message, /超时/);
    assert.equal(cleared, true);
  }
});
