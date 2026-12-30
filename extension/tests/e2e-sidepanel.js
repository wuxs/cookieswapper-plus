/**
 * 侧边栏列表行的渲染 —— 端到端验证。
 *
 * 现有其他 E2E 都只测 service worker 里的逻辑，这个文件测**侧边栏真实渲染出的 DOM**。
 * 起因是一个很容易漏的 bug 面：操作按钮组（应用/登录、复制邮箱、重命名、删除）
 * 原先在三个地方各写一份 —— 初次渲染、重命名取消后的还原、删除取消后的还原。
 * 加一颗按钮要改三处，漏一处就会出现「取消编辑后按钮少了一个」这种怪现象。
 * 现在抽成了 buildActionButtons 单一来源，这里就是它的回归测试。
 *
 * 做法：直接打开扩展的 sidepanel.html，在里面调 renderProfileRow 造各种账号，
 * 断言渲染出的按钮、文案、class。不依赖真实站点，所以跑得快也稳定。
 *
 * 运行：PLAYWRIGHT_PATH=... CHROME_PATH=... node tests/e2e-sidepanel.js
 */
'use strict';
const path = require('path');
const os = require('os');
const fs = require('fs');
const { sleep, waitForServiceWorker } = require('./e2e-helpers.js');

const EXT_DIR = path.resolve(__dirname, '..');

function resolvePlaywright() {
  for (const c of [process.env.PLAYWRIGHT_PATH, 'playwright', 'playwright-core'].filter(Boolean)) {
    try { return require(c); } catch (err) { /* 试下一个 */ }
  }
  return null;
}
function resolveChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const root = path.join(os.homedir(), '.cache/ms-playwright');
  if (!fs.existsSync(root)) return null;
  for (const dir of fs.readdirSync(root)) {
    const exe = path.join(root, dir, 'chrome-linux', 'chrome');
    if (fs.existsSync(exe)) return exe;
  }
  return null;
}

const playwright = resolvePlaywright();
const CHROME = resolveChrome();
if (!playwright || !CHROME) {
  console.log('跳过侧边栏 E2E：缺少 playwright 或 Chromium。');
  process.exit(0);
}

const PROFILE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cws-panel-'));
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? '  → ' + detail : ''}`);
}

async function main() {
  const context = await playwright.chromium.launchPersistentContext(PROFILE_DIR, {
    headless: true,
    executablePath: CHROME,
    args: [`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`, '--no-sandbox']
  });

  // 「点登录自动复制邮箱」那条要读回剪贴板验证，headless 下不给权限会挂起
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);

  const sw = await waitForServiceWorker(context);
  if (!sw) { check('扩展 service worker 已启动', false); await context.close(); return; }
  check('扩展 service worker 已启动', true);

  const extensionId = sw.url().split('/')[2];
  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  await sleep(400);

  const version = await sw.evaluate(() => 'v' + chrome.runtime.getManifest().version);
  const homeVersion = panel.locator('#main-view .app-version');
  check('首页显示当前加载的扩展版本', await homeVersion.isVisible() && await homeVersion.textContent() === version);
  await panel.click('#btn-open-settings');
  await panel.locator('#settings-view').waitFor({ state: 'visible' });
  const settingsVersion = panel.locator('#settings-view .app-version');
  check('设置页版本与扩展清单一致', await settingsVersion.isVisible() && await settingsVersion.textContent() === version);
  const credentialsUi = await panel.evaluate(() => {
    const username = document.getElementById('sync-name');
    const password = document.getElementById('sync-credential');
    return {
      usernameLabel: document.querySelector('label[for="sync-name"]').textContent.trim(),
      passwordLabel: document.querySelector('label[for="sync-credential"]').textContent.trim(),
      passwordType: password.type,
      grouped: username.closest('.sync-credentials') !== null &&
        username.closest('.sync-credentials') === password.closest('.sync-credentials'),
      usernameBeforePassword: Boolean(username.compareDocumentPosition(password) & Node.DOCUMENT_POSITION_FOLLOWING),
      urlSeparate: document.getElementById('sync-url').closest('.sync-credentials') === null
    };
  });
  check('同步设置把用户名和密码放在同一组，且密码默认隐藏',
    credentialsUi.usernameLabel === '用户名' && credentialsUi.passwordLabel === '密码' &&
    credentialsUi.passwordType === 'password' && credentialsUi.grouped &&
    credentialsUi.usernameBeforePassword && credentialsUi.urlSeparate, JSON.stringify(credentialsUi));
  const passwordIcons = await panel.evaluate(() =>
    [...document.querySelectorAll('.password-row button')].map(button => ({
      label: button.getAttribute('aria-label'),
      iconOnly: button.textContent === '' && Boolean(button.title && button.querySelector('svg[aria-hidden=true]'))
    })));
  check('密码栏只保留显示和随机生成图标，均有悬停提示和读屏名称', passwordIcons.every(icon => icon.iconOnly) &&
    passwordIcons.map(icon => icon.label).join('/') === '显示密码/生成随机密码');
  await panel.fill('#sync-credential', 'demo-pass');
  const hiddenValue = await panel.evaluate(() => document.getElementById('sync-credential').type);
  await panel.keyboard.press('Tab');
  await panel.keyboard.press('Space');
  const shownValue = await panel.evaluate(() => document.getElementById('sync-credential').type);
  check('键盘可显示密码并切换眼睛图标状态',
    await panel.locator('#btn-sync-toggle-password[aria-label="隐藏密码"][aria-pressed=true] svg').isVisible());
  await panel.click('#btn-sync-toggle-password');
  const hiddenAgain = await panel.evaluate(() => document.getElementById('sync-credential').type);
  check('密码显示/隐藏按钮只切换输入框类型，不改变输入内容',
    hiddenValue === 'password' && shownValue === 'text' && hiddenAgain === 'password' &&
    await panel.inputValue('#sync-credential') === 'demo-pass');
  await panel.click('#btn-sync-generate');
  check('随机密码填入输入框且不会自动保存', await panel.evaluate(async () => {
    const field = document.getElementById('sync-credential');
    return field.type === 'text' && field.value.length > 12 && !(await send('GET_SYNC_STATE')).hasCredential;
  }));
  await panel.fill('#sync-credential', 'test-only');
  await panel.click('#btn-settings-save');
  await panel.waitForFunction(() => document.getElementById('sync-credential').placeholder.includes('已保存'));
  for (const width of [280, 320, 380]) {
    await panel.setViewportSize({ width, height: 750 });
    check(width + 'px 眼睛在密码框内，随机按钮在框外右侧且上下对齐', await panel.evaluate(() => {
      const field = document.getElementById('sync-credential');
      const box = field.closest('.password-field').getBoundingClientRect();
      const eye = document.getElementById('btn-sync-toggle-password').getBoundingClientRect();
      const shuffle = document.getElementById('btn-sync-generate').getBoundingClientRect();
      const font = getComputedStyle(field);
      const ctx = document.createElement('canvas').getContext('2d');
      ctx.font = font.font;
      const fits = ctx.measureText(field.placeholder).width <= field.clientWidth -
        parseFloat(font.paddingLeft) - parseFloat(font.paddingRight);
      return fits && document.documentElement.scrollWidth <= innerWidth &&
        eye.left >= field.getBoundingClientRect().right && eye.right <= box.right &&
        eye.top >= box.top && eye.bottom <= box.bottom &&
        shuffle.left > box.right && shuffle.top === box.top && shuffle.bottom === box.bottom;
    }));
  }
  check('保存后密码框清空并恢复隐藏，已有密码不回显', await panel.evaluate(async () => {
    const field = document.getElementById('sync-credential');
    return (await send('GET_SYNC_STATE')).hasCredential && field.type === 'password' && !field.value;
  }));
  // 后续健康检查场景使用尚未配置密码的临时浏览器。
  await panel.evaluate(async () => {
    await send('SET_SYNC_CREDENTIAL', { credential: '' });
    await refreshSync();
  });
  await panel.setViewportSize({ width: 1280, height: 720 });
  await panel.click('#btn-settings-back');
  await panel.locator('#main-view').waitFor({ state: 'visible' });

  // 使用本地 HTTP 服务走真实的 UI → 消息 → worker → 网络探测链路。
  let healthStatus = 200;
  let healthBody = 'ok';
  const healthServer = require('http').createServer((req, res) => {
    res.writeHead(req.url === '/healthz' ? healthStatus : 404);
    res.end(healthBody);
  });
  await new Promise((resolve) => healthServer.listen(0, '127.0.0.1', resolve));
  healthServer.unref();
  context.on('close', () => { healthServer.closeAllConnections(); healthServer.close(); });
  const healthUrl = 'http://127.0.0.1:' + healthServer.address().port;

  check('未配置云端时显示灰色状态', await panel.evaluate(() =>
    document.getElementById('cloud-status-text').textContent === '云端未配置' &&
    !document.getElementById('cloud-status').matches('.is-ok, .is-error')));
  await panel.evaluate(async (url) => {
    await send('SET_SYNC_CONFIG', { url, enabled: false });
    await refreshSync(true);
  }, healthUrl);
  await panel.locator('#cloud-status.is-ok').waitFor();
  check('没有密码、未启用同步时仍能独立探测云端可用', await panel.evaluate(() =>
    document.getElementById('cloud-status-text').textContent === '云端可用' &&
    document.getElementById('sync-status').textContent === '缺密码'));

  healthStatus = 503;
  await panel.evaluate(() => refreshSync(true));
  await panel.locator('#cloud-status.is-error').waitFor();
  check('服务故障时显示红点和错误原因', await panel.evaluate(() =>
    document.getElementById('cloud-status-text').textContent === '云端不可用' &&
    document.getElementById('cloud-status').title.includes('503')));

  healthStatus = 200;
  healthBody = '<html>登录</html>';
  await panel.evaluate(() => refreshSync(true));
  await panel.locator('#cloud-status.is-error').waitFor();
  check('HTTP 200 的代理登录页不被误判为可用', await panel.evaluate(() =>
    document.getElementById('cloud-status-text').textContent === '云端不可用'));

  healthBody = 'ok';
  await panel.evaluate(() => refreshSync(true));
  await panel.locator('#cloud-status.is-ok').waitFor();
  check('服务恢复后状态回到绿点', true);

  const healthRace = await panel.evaluate(async () => {
    const realSend = window.send;
    let finishOld;
    let calls = 0;
    window.send = async function () {
      calls += 1;
      return await new Promise((resolve) => { finishOld = resolve; });
    };
    try {
      const old = refreshCloudHealth('https://old.example.com', true);
      await refreshCloudHealth('https://old.example.com', true);
      const checking = document.getElementById('cloud-status-text').textContent;
      await refreshCloudHealth('');
      finishOld({ ok: true, url: 'https://old.example.com', available: true });
      await old;
      return { calls, checking, final: document.getElementById('cloud-status-text').textContent };
    } finally { window.send = realSend; }
  });
  check('重复刷新合并在途请求，检查中显示灰点', healthRace.calls === 1 && healthRace.checking === '云端检查中');
  check('清除配置后，旧请求不得把灰点改回绿点', healthRace.final === '云端未配置');
  const healthCache = await panel.evaluate(async () => {
    const realSend = window.send;
    const url = 'https://cache.example.com';
    let calls = 0;
    window.send = async function () {
      calls += 1;
      return { ok: true, url, available: true };
    };
    try {
      await refreshCloudHealth(url, true);
      await refreshCloudHealth(url);
      const cachedCalls = calls;
      await refreshCloudHealth(url, true);
      return { cachedCalls, forcedCalls: calls };
    } finally { window.send = realSend; }
  });
  check('30 秒内复用检查结果，主动刷新可绕过缓存',
    healthCache.cachedCalls === 1 && healthCache.forcedCalls === 2);
  await panel.evaluate(() => refreshSync(true));
  await panel.locator('#cloud-status.is-ok').waitFor();

  const healthForm = await panel.evaluate(async () => {
    const toggle = document.getElementById('sync-toggle');
    toggle.checked = true;
    await refreshCloudHealth(cloudHealthUrl, true);
    const unchanged = toggle.checked;
    toggle.checked = false;
    return unchanged;
  });
  check('健康检查不覆盖尚未保存的同步开关', healthForm);

  // 注入一个渲染小工具：把纯数据喂给页面里真实的 renderProfileRow。
  // 定义成页面全局函数，后续几次 evaluate 直接复用。
  await panel.evaluate(() => {
    window.makeRenderHelper = function () {
      const host = document.createElement('div');
      host.className = 'test-render-host';
      document.body.append(host);
      const render = function (spec) {
        const profile = Object.assign({
          id: 'p_test', accountEmail: '', site: 'example.com',
          cookieCount: 1, originCount: 0, updatedLabel: '刚刚'
        }, spec);
        const row = renderProfileRow(profile);
        // 把 profile 挂到 row 上：applyProfile / startRename 这些都要它，
        // 调用方不该再手写一份（手写的那份一旦和渲染用的不一致，测试就假过了）
        row.__profile = profile;
        host.append(row);
        return row;
      };
      // 行内的按钮有两种形态：
      //   - 常态是纯图标按钮，没有文字，只能靠 aria-label 识别；
      //   - 编辑态（确定/取消/删除）是文字按钮，用 textContent。
      // 所以这里两者都取，返回可读的那个。
      const labelOf = function (b) {
        return b.getAttribute('aria-label') || b.textContent || '';
      };
      const labelsOf = function (row) {
        return [...row.querySelectorAll('.icon-btn')].map(labelOf);
      };
      return { render: render, labelsOf: labelsOf };
    };
  });

  // ── 按钮组：有邮箱 / 无邮箱 / 占位账号 ──
  const buttons = await panel.evaluate((specs) => {
    const { render, labelsOf } = makeRenderHelper();
    const rows = specs.map(render);
    return {
      withEmail: labelsOf(rows[0]),
      noEmail: labelsOf(rows[1]),
      placeholder: labelsOf(rows[2]),
      placeholderClass: rows[2].classList.contains('is-placeholder')
    };
  }, [
    { label: 'a@x.com', accountEmail: 'a@x.com' },
    { label: '127.0.0.1', accountEmail: '' },
    { label: 'p@x.com', accountEmail: 'p@x.com', cookieCount: 0 }
  ]);

  check('有邮箱的账号：应用 / 复制邮箱 / 重命名 / 删除',
    JSON.stringify(buttons.withEmail) === JSON.stringify(['应用', '复制邮箱', '重命名', '删除']),
    JSON.stringify(buttons.withEmail));
  check('认不出邮箱的账号不给复制按钮（复制空串没意义）',
    JSON.stringify(buttons.noEmail) === JSON.stringify(['应用', '重命名', '删除']),
    JSON.stringify(buttons.noEmail));
  check('没有登录态的账号按钮显示「登录」而不是「应用」',
    buttons.placeholder[0] === '登录（先退出当前账号）' && buttons.placeholder.includes('复制邮箱'),
    JSON.stringify(buttons.placeholder));
  check('占位账号带虚线边框样式（is-placeholder）',
    buttons.placeholderClass === true);
  // ── 第二行摘要：Cookie 数量与更新时间 ──
  const meta = await panel.evaluate((specs) => {
    const { render } = makeRenderHelper();
    const rows = specs.map(render);
    return {
      withCookies: rows[0].querySelector('.profile-meta').textContent,
      placeholder: rows[1].querySelector('.profile-meta').textContent
    };
  }, [
    { label: 'a@x.com', accountEmail: 'a@x.com', cookieCount: 3, updatedLabel: '刚刚' },
    { label: 'p@x.com', accountEmail: 'p@x.com', cookieCount: 0, updatedLabel: '5 分钟前' }
  ]);

  check('第二行显示 Cookie 数量与更新时间',
    meta.withCookies === '3 个 Cookie · 更新于 刚刚', JSON.stringify(meta.withCookies));
  check('占位账号第二行显示无登录态',
    meta.placeholder === '无登录态 · 更新于 5 分钟前', JSON.stringify(meta.placeholder));

  // ── 复制按钮：点击反馈 + 还原 ──
  const copyFlow = await panel.evaluate(async (spec) => {
    const { render } = makeRenderHelper();
    const row = render(spec);
    const actions = row.querySelector('.profile-actions');
    const labelOf = (b) => b.getAttribute('aria-label') || b.textContent || '';
    const labels = () => [...actions.querySelectorAll('.icon-btn')].map(labelOf);

    const copyBtn = [...actions.querySelectorAll('.icon-btn')].find((b) => labelOf(b) === '复制邮箱');
    copyBtn.click();
    await new Promise((r) => setTimeout(r, 300));
    const afterClick = labels();

    await new Promise((r) => setTimeout(r, 1400));
    return { afterClick: afterClick, afterRestore: labels() };
  }, { label: 'cp@x.com', accountEmail: 'cp@x.com' });

  check('点复制后按钮变成「已复制」状态',
    copyFlow.afterClick[1] === '已复制', JSON.stringify(copyFlow.afterClick));
  check('1.2 秒后按钮还原为「复制邮箱」且四颗齐全',
    JSON.stringify(copyFlow.afterRestore) === JSON.stringify(['应用', '复制邮箱', '重命名', '删除']),
    JSON.stringify(copyFlow.afterRestore));

  // ── 取消编辑后按钮必须完整还原（本次抽函数修掉的 bug 面）──
  const cancelFlow = await panel.evaluate(async (spec) => {
    const { render } = makeRenderHelper();
    const row = render(spec);
    const actions = row.querySelector('.profile-actions');
    const labelOf = (b) => b.getAttribute('aria-label') || b.textContent || '';
    const labels = () => [...actions.querySelectorAll('.icon-btn')].map(labelOf);
    const clickLabel = async (text) => {
      const b = [...actions.querySelectorAll('.icon-btn')].find((x) => labelOf(x) === text);
      if (!b) throw new Error('找不到按钮：' + text + '（现有 ' + JSON.stringify(labels()) + '）');
      b.click();
      await new Promise((r) => setTimeout(r, 150));
    };

    // 进删除确认再取消
    await clickLabel('删除');
    const inDelete = actions.textContent.includes('确认删除');
    await clickLabel('取消');
    const afterDeleteCancel = labels();

    // 进重命名再取消（Esc）
    await clickLabel('重命名');
    const inRename = !!actions.querySelector('input');
    const input = actions.querySelector('input');
    if (input) {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    }
    await new Promise((r) => setTimeout(r, 200));
    return { inDelete: inDelete, afterDeleteCancel: afterDeleteCancel,
             inRename: inRename, afterRenameCancel: labels() };
  }, { label: 'cn@x.com', accountEmail: 'cn@x.com' });

  check('进删除确认态', cancelFlow.inDelete === true);
  check('取消删除后四颗按钮完整还原',
    JSON.stringify(cancelFlow.afterDeleteCancel) === JSON.stringify(['应用', '复制邮箱', '重命名', '删除']),
    JSON.stringify(cancelFlow.afterDeleteCancel));
  check('进重命名态（出现输入框）', cancelFlow.inRename === true);
  check('取消重命名后四颗按钮完整还原（曾因三处各写一份而漏掉复制按钮）',
    JSON.stringify(cancelFlow.afterRenameCancel) === JSON.stringify(['应用', '复制邮箱', '重命名', '删除']),
    JSON.stringify(cancelFlow.afterRenameCancel));

  // ── 点「登录」（占位账号）时自动复制邮箱 ──
  // 这个动作的下一步必然是去登录页输入邮箱，所以顺手复制省一步。
  // 直接调 applyProfile 并 stub 掉 send：真发消息给 SW 会真的去清 cookie，
  // 那不是这里要测的（切号本身由别的 E2E 覆盖）。
  const loginCopy = await panel.evaluate(async () => {
    const { render } = makeRenderHelper();
    const row = render({
      label: 'login@x.com', accountEmail: 'login@x.com', cookieCount: 0 // 占位账号
    });

    const realSend = window.send;
    let sentType = null;
    window.send = async function (type) {
      sentType = type;
      return { ok: true, site: 'example.com', cleared: 0, cookiesWritten: 0,
               cookiesFailed: 0, storageKeys: 0, reloaded: 0 };
    };
    // refresh() 会去问 SW 要状态，这里一并 stub 掉，避免噪声
    const realRefresh = window.refresh;
    window.refresh = async function () {};

    try {
      // 用渲染时那份 profile，保证测的是真实数据流
      await applyProfile(row.__profile, row);
      const copied = await navigator.clipboard.readText();
      return { copied: copied, sentType: sentType, toast: document.getElementById('toast').textContent };
    } finally {
      window.send = realSend;
      window.refresh = realRefresh;
    }
  });

  check('点「登录」时邮箱被自动复制到剪贴板',
    loginCopy.copied === 'login@x.com', JSON.stringify(loginCopy.copied));
  check('自动复制后仍正常发起切换请求',
    loginCopy.sentType === 'APPLY_PROFILE', String(loginCopy.sentType));
  check('提示文案说清「已退出 + 邮箱已复制」',
    /已复制/.test(loginCopy.toast) && /登录页/.test(loginCopy.toast),
    JSON.stringify(loginCopy.toast));

  // ── 计数 chip：显示「已保存登录态 / 总数」 ──
  const counter = await panel.evaluate(() => {
    const mk = (email, cookies) => ({
      id: 'p_' + email, label: email, accountEmail: email, site: 'example.com',
      cookieCount: cookies, originCount: 0, updatedLabel: '刚刚'
    });
    // 模拟导入一批占位账号后逐个登录的进度：4 个已备好、6 个还是空的
    const list = [];
    for (let i = 0; i < 4; i += 1) list.push(mk('ready' + i + '@x.com', 20));
    for (let i = 0; i < 6; i += 1) list.push(mk('ph' + i + '@x.com', 0));
    renderProfiles(list);
    const chip = document.getElementById('profile-count');
    const r = chip.getBoundingClientRect();
    // 先读下来再改，否则后面那次 renderProfiles 会覆盖掉这里的值
    const text = chip.textContent;
    const width = Math.round(r.width);
    const height = Math.round(r.height);

    // 空列表时也要能看（0/0 而不是崩掉）
    renderProfiles([]);
    const emptyText = document.getElementById('profile-count').textContent;

    return { text: text, width: width, height: height, emptyText: emptyText };
  });

  check('计数显示「已保存登录态 / 总数」',
    counter.text === '4/10', JSON.stringify(counter.text));
  check('计数不换行（单行 chip）',
    counter.height < 30, `${counter.width}×${counter.height}`);
  check('空列表显示 0/0 而不是报错',
    counter.emptyText === '0/0', JSON.stringify(counter.emptyText));

  // ── 布局：四颗按钮排成一行，不溢出行宽 ──
  // 侧边栏只有 ~320px 宽，四颗横排会超出并对邮箱名挤到频繁截断。
  // 这里量真实几何位置，防止以后改 CSS 悄悄退回一行。
  await panel.setViewportSize({ width: 320, height: 800 });
  const layout = await panel.evaluate(() => {
    const { render } = makeRenderHelper();
    // accountEmail 必须给，否则复制按钮不渲染，测不到四颗按钮的布局
    const row = render({
      label: 'a-very-long-account-name@example.com',
      accountEmail: 'a-very-long-account-name@example.com'
    });
    const actions = row.querySelector('.profile-actions');
    const btns = [...actions.querySelectorAll('.icon-btn')];
    const rowRect = row.getBoundingClientRect();
    const tops = btns.map((b) => Math.round(b.getBoundingClientRect().top));
    const labelW = Math.round(row.querySelector('.profile-label').getBoundingClientRect().width);

    return {
      buttonCount: btns.length,
      // 按 top 归组数出有几行
      rows: new Set(tops).size,
      overflowRight: btns.some((b) => {
        const r = b.getBoundingClientRect();
        return r.right > rowRect.right + 1;
      }),
      labelW: labelW,
      rowW: Math.round(rowRect.width),
      // 图标按钮应当接近正方形（24×24），而不是被文字撑宽的矩形
      sizes: btns.map((b) => {
        const r = b.getBoundingClientRect();
        return Math.round(r.width) + 'x' + Math.round(r.height);
      }),
      squareButtons: btns.every((b) => {
        const r = b.getBoundingClientRect();
        return Math.abs(r.width - r.height) <= 2 && r.width <= 32;
      })
    };
  });

  check('四颗按钮排成一行（图标比文字紧凑，一行放得下）',
    layout.buttonCount === 4 && layout.rows === 1,
    `按钮数=${layout.buttonCount} 行数=${layout.rows}`);
  check('按钮不溢出行宽',
    layout.overflowRight === false, `行宽=${layout.rowW}`);
  check('账号名仍留有足够宽度（图标没有把它挤没）',
    layout.labelW > layout.rowW * 0.4,
    `账号名 ${layout.labelW}px / 行 ${layout.rowW}px`);
  check('按钮是正方形图标按钮（不是带文字的宽按钮）',
    layout.squareButtons === true, JSON.stringify(layout.sizes));

  // 清理渲染夹具，只检查真实面板在不同宽度下的布局。
  await panel.evaluate(() => {
    document.querySelectorAll('.test-render-host').forEach((host) => host.remove());
    renderSite({ site: 'example.com', host: 'example.com', canOperate: true });
    renderUiMode({ uiMode: 'sidepanel' });
    document.getElementById('toast').hidden = true;
  });
  for (const width of [320, 360, 480, 1280]) {
    await panel.setViewportSize({ width, height: 900 });
    const actions = await panel.evaluate(() => {
      const buttons = [...document.querySelectorAll('.action-grid > button')];
      const rects = buttons.map((button) => button.getBoundingClientRect());
      return {
        count: buttons.length,
        oneRow: new Set(rects.map((r) => Math.round(r.top))).size === 1,
        fits: buttons.every((b) => b.scrollWidth <= b.clientWidth),
        noOverflow: document.documentElement.scrollWidth <= innerWidth
      };
    });
    check(width + 'px：三个会话按钮单行显示，文字完整且无横向溢出',
      actions.count === 3 && actions.oneRow && actions.fits && actions.noOverflow, JSON.stringify(actions));
    if (process.env.PANEL_SCREENSHOT_DIR) {
      fs.mkdirSync(process.env.PANEL_SCREENSHOT_DIR, { recursive: true });
      await panel.screenshot({ path: path.join(process.env.PANEL_SCREENSHOT_DIR, 'panel-' + width + '.png'), fullPage: true });
    }
  }

  await require('./e2e-manager.js')({ context, sw, panel, check });
  await context.close();
}

(async () => {
  try {
    await main();
  } catch (err) {
    check('执行过程未抛未捕获异常', false, err && err.message ? err.message : String(err));
  } finally {
    try { fs.rmSync(PROFILE_DIR, { recursive: true, force: true }); } catch (e) { /* noop */ }
    const passed = results.filter((r) => r.ok).length;
    console.log(`\n──────── ${passed}/${results.length} 通过 ────────`);
    for (const f of results.filter((r) => !r.ok)) console.log('  ❌ ' + f.name + (f.detail ? ' → ' + f.detail : ''));
    setTimeout(() => process.exit(results.some((r) => !r.ok) ? 1 : 0), 300);
  }
})();
