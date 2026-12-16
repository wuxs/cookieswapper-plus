/**
 * Cookie Swapper 端到端验证。
 *
 * 用 playwright 的 launchPersistentContext 加载扩展（它会正确处理带扩展的
 * Chromium 启动与 CDP），起一个本地 HTTP 站点模拟"需要登录的网站"，
 * 完整走一遍：保存两个账号 → 来回切换 → 退出 → 导入导出。
 *
 * 运行前需要 playwright 与一个 Chromium：
 *   PLAYWRIGHT_PATH=/path/to/playwright CHROME_PATH=/path/to/chrome node tests/e2e.js
 *
 * 未设置时脚本会尝试常见位置；找不到就跳过并给出提示（不算失败）。
 */
'use strict';

const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { sleep, waitForServiceWorker } = require('./e2e-helpers.js');

const EXT_DIR = path.resolve(__dirname, '..');

function resolvePlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_PATH,
    'playwright',
    'playwright-core'
  ].filter(Boolean);
  for (const c of candidates) {
    try { return require(c); } catch (err) { /* 试下一个 */ }
  }
  return null;
}

function resolveChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const roots = [
    path.join(os.homedir(), '.cache/ms-playwright'),
    '/usr/bin/google-chrome',
    '/usr/bin/chromium'
  ];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    if (fs.statSync(root).isFile()) return root;
    for (const dir of fs.readdirSync(root)) {
      const exe = path.join(root, dir, 'chrome-linux', 'chrome');
      if (fs.existsSync(exe)) return exe;
    }
  }
  return null;
}

const playwright = resolvePlaywright();
const CHROME = resolveChrome();

if (!playwright || !CHROME) {
  console.log('跳过 E2E：缺少 playwright 或 Chromium。');
  console.log('  playwright:', playwright ? 'OK' : '未找到（用 PLAYWRIGHT_PATH 指定）');
  console.log('  chromium  :', CHROME || '未找到（用 CHROME_PATH 指定）');
  process.exit(0);
}

const PROFILE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cws-e2e-'));
let origin = '';
let server = null;
const results = [];

function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? '  → ' + detail : ''}`);
}

/**
 * 模拟一个需要登录的站点。
 *
 * 关键：只有 /login 会下发 cookie，中性页 / 绝不重发。
 * 否则扩展切换后自动刷新的那一下会被服务器重新种上旧账号，掩盖真实结果。
 */
function startServer() {
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url, origin);
      const headers = { 'Content-Type': 'text/html; charset=utf-8' };
      const account = url.pathname === '/login' ? url.searchParams.get('account') : null;

      if (account) {
        headers['Set-Cookie'] = [
          `session=${account}; Path=/`,
          `http_only=${account}; Path=/; HttpOnly`,
          `persistent=${account}; Path=/; Max-Age=86400`
        ];
      }
      const seed = account
        ? `try{localStorage.setItem('token',${JSON.stringify(account)});
               sessionStorage.setItem('stoken',${JSON.stringify(account)});}catch(e){}`
        : '';

      res.writeHead(200, headers);
      res.end(`<!doctype html><html><body><div id="out"></div><script>
        ${seed}
        document.getElementById('out').textContent = 'token=' + localStorage.getItem('token');
      </script></body></html>`);
    });
    server.listen(0, '127.0.0.1', () => {
      origin = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
}

function evalSW(sw, expression) {
  return sw.evaluate(new Function('return (async () => { ' + expression + ' })()'));
}

async function main() {
  await startServer();
  check('本地测试站点已启动', true, origin);

  const context = await playwright.chromium.launchPersistentContext(PROFILE_DIR, {
    headless: true,
    executablePath: CHROME,
    args: [`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`, '--no-sandbox']
  });

  const sw = await waitForServiceWorker(context);
  if (!sw) {
    check('扩展 service worker 已启动', false, '20s 内未就绪');
    await context.close();
    return;
  }
  check('扩展 service worker 已启动', true);

  const page = await context.newPage();
  await page.goto(`${origin}/login?account=A`, { waitUntil: 'domcontentloaded' });
  await sleep(600);

  // ── 关键假设：不传 expirationDate 写入的就是 session cookie ──
  await evalSW(sw, `await chrome.cookies.set({url:${JSON.stringify(origin + '/')}, name:'probe', value:'x'})`);
  const probe = await evalSW(sw, `const c = await chrome.cookies.get({url:${JSON.stringify(origin + '/')}, name:'probe'});
    return {has: !!c, hasExpiry: c ? ('expirationDate' in c) : null, session: c ? c.session : null};`);
  check('cookies.set 不传 expirationDate → session cookie', probe.has && probe.hasExpiry === false, JSON.stringify(probe));
  await evalSW(sw, `await chrome.cookies.remove({url:${JSON.stringify(origin + '/')}, name:'probe'})`);

  // ── 保存两个账号 ──
  const savedA = await evalSW(sw, `return await handleSaveProfile({label:'账号A', mode:'keep'})`);
  check('保存账号A（cookie + 网页存储）',
    savedA.ok === true && savedA.profile.cookieCount >= 3 && savedA.profile.originCount === 1,
    `cookies=${savedA.profile && savedA.profile.cookieCount}`);

  await page.goto(`${origin}/login?account=B`, { waitUntil: 'domcontentloaded' });
  await sleep(800);
  const savedB = await evalSW(sw, `return await handleSaveProfile({label:'账号B', mode:'keep'})`);
  check('保存账号B', savedB.ok === true);

  const stored = await evalSW(sw, `const s = await readState(); return {n: (s.bySite['127.0.0.1']||[]).length};`);
  check('两个会话已持久化到 chrome.storage.local', stored.n === 2, JSON.stringify(stored));

  // 把标签页移出 /login 页：扩展切换后会刷新当前标签页，
  // 若仍停在 login 页会被服务器重新种 cookie，掩盖真实结果。
  await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' }).catch(() => {});
  await sleep(400);

  // ── 核心验收：切到 A，三处状态都应恢复 ──
  const applyA = await evalSW(sw, `return await handleApplyProfile({site:'127.0.0.1', id:${JSON.stringify(savedA.profile.id)}})`);
  check('应用A：无写入失败且恢复了网页存储',
    applyA.ok === true && applyA.cookiesFailed === 0 && applyA.storageKeys > 0, JSON.stringify(applyA));

  await sleep(1500);
  await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' }).catch(() => {});
  await sleep(600);
  const afterA = await evalSW(sw, `const cs = await chrome.cookies.getAll({domain:'127.0.0.1'});
    const pick = n => (cs.find(c => c.name === n) || {}).value;
    const ho = cs.find(c => c.name === 'http_only');
    const [tab] = await chrome.tabs.query({active:true, lastFocusedWindow:true});
    const st = await chrome.scripting.executeScript({target:{tabId:tab.id}, func:()=>({local:localStorage.getItem('token'), session:sessionStorage.getItem('stoken')})});
    return {session:pick('session'), httpOnly:pick('http_only'), persistent:pick('persistent'),
            httpOnlyFlag:ho?ho.httpOnly:null, store:st[0].result};`);
  check('应用A后：普通 cookie = A', afterA.session === 'A', String(afterA.session));
  check('应用A后：HttpOnly cookie 值正确且标志保留',
    afterA.httpOnly === 'A' && afterA.httpOnlyFlag === true, `value=${afterA.httpOnly}, httpOnly=${afterA.httpOnlyFlag}`);
  check('应用A后：持久 cookie = A', afterA.persistent === 'A', String(afterA.persistent));
  check('应用A后：localStorage = A', afterA.store && afterA.store.local === 'A', JSON.stringify(afterA.store));
  check('应用A后：sessionStorage = A', afterA.store && afterA.store.session === 'A', JSON.stringify(afterA.store));

  // ── 切回 B，确认不串号 ──
  await evalSW(sw, `return await handleApplyProfile({site:'127.0.0.1', id:${JSON.stringify(savedB.profile.id)}})`);
  await sleep(1500);
  await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' }).catch(() => {});
  await sleep(600);
  const afterB = await evalSW(sw, `const cs = await chrome.cookies.getAll({domain:'127.0.0.1'});
    const pick = n => (cs.find(c => c.name === n) || {}).value;
    const [tab] = await chrome.tabs.query({active:true, lastFocusedWindow:true});
    const st = await chrome.scripting.executeScript({target:{tabId:tab.id}, func:()=>({local:localStorage.getItem('token')})});
    return {session:pick('session'), httpOnly:pick('http_only'), local:st[0].result.local,
            count:cs.filter(c=>['session','http_only','persistent'].includes(c.name)).length};`);
  check('切回B：cookie = B', afterB.session === 'B' && afterB.httpOnly === 'B', JSON.stringify(afterB));
  check('切回B：localStorage = B', afterB.local === 'B', String(afterB.local));
  check('切回B：无残留（恰好 3 个相关 cookie）', afterB.count === 3, 'count=' + afterB.count);

  // ── 反复横跳 ──
  let flipOk = true, flipDetail = '';
  for (let i = 0; i < 5; i += 1) {
    const useA = i % 2 === 0;
    await evalSW(sw, `return await handleApplyProfile({site:'127.0.0.1', id:${JSON.stringify(useA ? savedA.profile.id : savedB.profile.id)}})`);
    await sleep(1200);
    await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' }).catch(() => {});
    await sleep(400);
    const got = await evalSW(sw, `const c = await chrome.cookies.get({url:${JSON.stringify(origin + '/')}, name:'session'}); return c && c.value;`);
    const want = useA ? 'A' : 'B';
    if (got !== want) { flipOk = false; flipDetail = `第 ${i + 1} 次期望 ${want} 实际 ${got}`; break; }
  }
  check('反复切换 5 次均正确（无串号）', flipOk, flipDetail);

  // ── 退出当前会话 ──
  const signOut = await evalSW(sw, `return await handleSignOutSite({site:'127.0.0.1'})`);
  await sleep(1500);
  await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' }).catch(() => {});
  await sleep(500);
  const left = await evalSW(sw, `const cs = await chrome.cookies.getAll({domain:'127.0.0.1'});
    return cs.filter(c=>['session','http_only','persistent'].includes(c.name)).length;`);
  check('退出会话：浏览器 cookie 清空', signOut.ok === true && left === 0, `cleared=${signOut.cleared}, 残留=${left}`);
  const stillSaved = await evalSW(sw, `const s = await readState(); return (s.bySite['127.0.0.1']||[]).length;`);
  check('退出会话：已保存快照不受影响', stillSaved === 2, 'count=' + stillSaved);

  // ── 导入导出 ──
  const exported = await evalSW(sw, `return await handleExportProfiles({})`);
  check('导出成功且含 2 个会话', exported.ok === true && exported.count === 2, 'count=' + exported.count);

  const bad = await evalSW(sw, `return await handleImportProfiles({json:'{"app":"other","version":1,"bySite":{}}', mode:'merge'})`);
  check('导入错误格式被拒绝', bad.ok === false, String(bad.error));

  const good = await evalSW(sw, `return await handleImportProfiles({json:${JSON.stringify(exported.json)}, mode:'merge'})`);
  check('导入自己的导出文件成功', good.ok === true && good.imported === 2, JSON.stringify(good));

  const proto = await evalSW(sw, `const r = await handleImportProfiles({json:'{"app":"cookieswapper","version":1,"bySite":{"__proto__":[{"id":"e","label":"x","site":"a.com","cookies":[{"name":"n","domain":".a.com","path":"/","value":"v"}]}]}}', mode:'merge'});
    return {ok:r.ok, clean:({}).polluted === undefined};`);
  check('导入含 __proto__ 数据不污染原型', proto.ok === true && proto.clean === true, JSON.stringify(proto));

  // ── 错误处理 ──
  const missing = await evalSW(sw, `return await handleApplyProfile({site:'127.0.0.1', id:'nope'})`);
  check('应用不存在的会话 → 干净报错', missing.ok === false, String(missing.error));

  const badSite = await evalSW(sw, `return await handleApplyProfile({site:'', id:'x'})`);
  check('空站点键 → 拒绝', badSite.ok === false, String(badSite.error));

  // ── 站点键归一化 ──
  const norm = await evalSW(sw, `return [CookieSwapperCore.getSiteKey('https://www.x.com/a'),
    CookieSwapperCore.getSiteKey('https://api.x.com/b'),
    CookieSwapperCore.getSiteKey('https://www.example.co.uk/a'),
    CookieSwapperCore.getSiteKey('chrome://version'),
    CookieSwapperCore.isHostInSite('www.x.com','x.com')];`);
  check('站点键归一化（子域合并 / 多段后缀 / 拒绝内部页面 / 子域判定）',
    norm[0] === 'x.com' && norm[1] === 'x.com' && norm[2] === 'example.co.uk' &&
    norm[3] === '' && norm[4] === true, JSON.stringify(norm));

  await context.close();
}

(async () => {
  try {
    await main();
  } catch (err) {
    check('执行过程未抛未捕获异常', false, err && err.stack ? err.stack.split('\n').slice(0, 4).join(' | ') : String(err));
  } finally {
    if (server) { try { server.close(); } catch (e) { /* noop */ } }
    try { fs.rmSync(PROFILE_DIR, { recursive: true, force: true }); } catch (e) { /* noop */ }

    const passed = results.filter((r) => r.ok).length;
    console.log(`\n──────── ${passed}/${results.length} 通过 ────────`);
    for (const f of results.filter((r) => !r.ok)) console.log('  ❌ ' + f.name + (f.detail ? ' → ' + f.detail : ''));
    setTimeout(() => process.exit(results.some((r) => !r.ok) ? 1 : 0), 300);
  }
})();
