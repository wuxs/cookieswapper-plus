/**
 * E2E 共用的等待工具。
 */
'use strict';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 取到 service worker 并等它**真正初始化完成**。
 *
 * 为什么不能只 `waitForEvent('serviceworker')`：那个事件在 worker 的脚本
 * 还没解析完时就可能触发，此时 evaluate 会拿到半初始化的全局对象 ——
 * 表现是 `ReferenceError: handleXxx is not defined`，而且**间歇性发生**
 * （取决于机器负载与脚本大小，同一份代码时好时坏）。
 *
 * 一度因为 background.js 变大 + manifest 多了 content_scripts，
 * 这个缝隙从"偶尔"变成"约一半概率"失败。产品代码没问题，
 * 是测试的时序假设不成立。
 *
 * 所以这里轮询到一个必然存在的函数可用了才算就绪。
 *
 * @returns {Promise<object|null>} 就绪的 worker；超时返回 null
 */
async function waitForServiceWorker(context, timeoutMs = 20000) {
  let sw = context.serviceWorkers()[0];
  if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: timeoutMs }).catch(() => null);
  if (!sw) return null;

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // handleImportProfiles 是 background.js 里的函数声明，顶层解析完即存在，
    // 用它当"脚本已跑完"的探针最合适（核心业务函数，不会消失）。
    const ready = await sw.evaluate(() => typeof handleImportProfiles === 'function').catch(() => false);
    if (ready) return sw;
    await sleep(5);
  }
  return null;
}

module.exports = { sleep, waitForServiceWorker };
