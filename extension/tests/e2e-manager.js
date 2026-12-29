/** 在 e2e-sidepanel 的临时浏览器里验证定时访问和统计页面。 */
'use strict';
const http = require('node:http');
const path = require('node:path');

module.exports = async function testManager({ context, sw, panel, check }) {
  const shots = process.env.PANEL_SCREENSHOT_DIR;
  const capture = async name => {
    if (shots) await panel.screenshot({ path: path.join(shots, name + '.png'), fullPage: true });
  };
  let visits = 0;
  let edits = 0;
  let customVisits = 0;
  let cloudReads = 0;
  let ciphertext = '';
  const server = http.createServer((req, res) => {
    if (req.url === '/account?view=all' && req.method === 'GET') {
      customVisits++;
      return res.end('account');
    }
    if (req.url === '/edit?draft=1') {
      edits++;
      res.setHeader('Set-Cookie', 'demo=original; Path=/; HttpOnly');
      return res.end('local test');
    }
    if (req.url === '/') {
      visits++;
      if (req.headers.cookie?.includes('demo=original')) {
        res.setHeader('Set-Cookie', 'demo=renewed; Path=/; HttpOnly');
      }
      return res.end('ok');
    }
    if (req.url.startsWith('/api/blob/') && req.method === 'GET') {
      cloudReads++;
      return res.end(JSON.stringify({ version: 7, ciphertext }));
    }
    if (req.url === '/healthz') return res.end('ok');
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  try {
    await panel.setViewportSize({ width: 380, height: 600 });
    await panel.reload();
    await panel.waitForFunction(() => document.querySelector('#site-host').textContent.includes('不支持'));
    check('扩展内部页禁用保活开关', await panel.locator('#keep-toggle').isDisabled());
    await panel.click('#btn-open-manager');
    await panel.click('[data-source="cloud"]');
    await panel.waitForSelector('#btn-manager-config', { timeout: 3000 });
    check('未配置云端时可以直达设置', await panel.isVisible('#btn-manager-config'));
    await panel.click('#btn-manager-back');

    ciphertext = await sw.evaluate(async base => {
      const c = CookieSwapperCore;
      await handleSetSyncConfig({ name: 'demo', url: base, enabled: false });
      await handleSetSyncCredential({ credential: 'local-test' });
      const data = {};
      for (const [site, total, ready] of [
        ['example.com', 12, 10], ['studio.test', 8, 8], ['example.net', 6, 4],
        ['example.org', 3, 0], ['news.test', 2, 1]
      ]) {
        data[site] = Array.from({ length: total }, (_, i) => c.createProfile({
          site, label: '测试 ' + i, cookies: i >= ready ? [] : Array.from({ length: i + 1 },
            (_, j) => ({ name: 'demo' + j, value: 'sample', domain: site, path: '/' }))
        }));
      }
      await mutateState(state => { state.bySite = { 'studio.test': data['studio.test'] }; });
      return c.encryptPayload('demo', 'local-test', { bySite: data });
    }, origin);

    const tab = await context.newPage();
    await tab.goto(origin + '/edit?draft=1');
    await tab.bringToFront();
    // 面板本身作为后台测试页存在，使用 DOM 点击以保持测试站点为当前标签页。
    await panel.evaluate(() => refresh());
    await panel.waitForSelector('#keep-toggle:enabled', { timeout: 4000 });
    await panel.evaluate(() => document.querySelector('#keep-toggle').click());
    await panel.waitForSelector('#keep-toggle:checked:enabled', { timeout: 4000 });
    check('默认 60 分钟，设置按来源保存且不保存路径', await sw.evaluate(async url => {
      const alarms = await chrome.alarms.getAll();
      return alarms.length === 1 && alarms[0].periodInMinutes === 60 &&
        alarms[0].name.endsWith(url) && !JSON.stringify(await readKeepAlive()).includes('draft');
    }, origin));
    await panel.evaluate(() => {
      const select = document.querySelector('#keep-minutes');
      select.value = '30';
      select.dispatchEvent(new Event('change'));
    });
    await panel.waitForSelector('#keep-minutes:enabled', { timeout: 4000 });
    // 将第一次唤醒提前，仍由真实 chrome.alarms 事件驱动。
    await sw.evaluate(async () => {
      const [alarm] = await chrome.alarms.getAll();
      if (alarm.periodInMinutes !== 30) throw Error('保活时间未生效');
      await chrome.alarms.create(alarm.name, { when: Date.now() + 1200, periodInMinutes: 30 });
    });
    await panel.waitForFunction(() => document.querySelector('#keep-result').textContent.includes('访问成功'),
      null, { timeout: 10000 });
    check('定时访问首页时浏览器处理当前会话及站点更新，不打断编辑页',
      visits === 1 && edits === 1 && (await context.cookies(origin)).some(c => c.name === 'demo' && c.value === 'renewed'));
    await panel.evaluate(() => { document.querySelector('#toast').hidden = true; });
    await capture('keep-alive');
    await panel.evaluate(() => {
      document.querySelector('#keep-edit').click();
      document.querySelector('#keep-current').click();
    });
    await panel.waitForFunction(() => document.querySelector('#keep-address').value === '/edit', null, { timeout: 3000 });
    check('使用当前页只填入路径，保存前任务保持原地址', await sw.evaluate(async url =>
      (await readKeepAlive())[url].visitPath === '/', origin));
    await panel.evaluate(() => {
      document.querySelector('#keep-address').value = 'https://other.test/account';
      document.querySelector('#keep-save').click();
    });
    check('跨站地址给出行内错误，不关闭编辑器', await panel.isVisible('#keep-hint.is-error') &&
      await panel.isVisible('#keep-editor'));
    await panel.evaluate(async () => {
      document.querySelector('#keep-home').click();
      if (document.querySelector('#keep-address').value !== '/') throw Error('没有恢复首页');
      document.querySelector('#keep-address').value = '/account?view=all';
      await refresh();
    });
    check('刷新面板不覆盖同一页上的保活地址草稿', (await panel.inputValue('#keep-address')) === '/account?view=all');
    await panel.setViewportSize({ width: 320, height: 600 });
    check('窄侧边栏可以完整显示地址编辑器', await panel.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await capture('keep-address-narrow');
    await panel.setViewportSize({ width: 380, height: 600 });
    await capture('keep-address');
    await panel.evaluate(url => {
      document.querySelector('#keep-address').value = url + '/account?view=all';
      document.querySelector('#keep-save').click();
    }, origin);
    await panel.waitForFunction(() => document.querySelector('#keep-result').textContent === '等待首次访问' &&
      document.querySelector('#keep-editor').hidden, null, { timeout: 4000 });
    await sw.evaluate(async () => {
      const [alarm] = await chrome.alarms.getAll();
      await chrome.alarms.create(alarm.name, { when: Date.now() + 1200, periodInMinutes: 30 });
    });
    await panel.waitForFunction(() => document.querySelector('#keep-result').textContent.includes('访问成功'),
      null, { timeout: 10000 });
    check('浏览器闹钟按自定义路径和参数发起一次访问，不重载原页面', customVisits === 1 && edits === 1 && visits === 1);
    await panel.evaluate(() => { document.querySelector('#toast').hidden = true; });
    await capture('keep-custom');
    await panel.evaluate(() => document.querySelector('#keep-edit').click());
    await tab.close();
    await panel.bringToFront();
    await panel.waitForFunction(() => document.querySelector('#keep-editor').hidden, null, { timeout: 3000 });
    check('切换站点后清除上一个站点的编辑框内容', (await panel.inputValue('#keep-address')) === '');
    await panel.click('#btn-open-manager');
    await panel.waitForSelector('#site-rows tr');
    check('本机统计只列本地站点，未查看云端时不联网读取密文',
      (await panel.textContent('#total-accounts')) === '8' && cloudReads === 0);
    await panel.click('[data-source="cloud"]');
    await panel.waitForSelector('#site-rows tr:nth-child(5)', { timeout: 5000 });
    check('前端区分本机和云端数据，统计包含占位账号', cloudReads === 1 &&
      (await panel.textContent('#total-accounts')) === '31' && (await panel.textContent('#without-cookies')) === '8');
    await capture('cloud-stats');
    await panel.fill('#site-search', 'STUDIO');
    check('域名搜索不区分大小写且保留全局合计', await panel.locator('#site-rows tr').count() === 1 &&
      (await panel.textContent('#total-sites')) === '5');
    await panel.fill('#site-search', 'missing');
    check('域名搜索无结果有明确提示', await panel.isVisible('#detail-empty'));
    await panel.fill('#site-search', '');
    for (const width of [320, 480]) {
      await panel.setViewportSize({ width, height: 600 });
      check(width + 'px 数据管理没有横向溢出', await panel.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await capture('stats-' + width);
    }
    await panel.setViewportSize({ width: 380, height: 600 });
    await panel.click('[data-source="visits"]');
    await panel.waitForSelector('.visit-row');
    check('管理页显示实际保活路径并隐藏查询值', (await panel.textContent('.visit-row strong')) === origin + '/account?…');
    await capture('visit-list');
    await panel.click('.visit-row button');
    await panel.waitForSelector('#detail-empty', { timeout: 3000 });
    check('关闭原标签后仍可从管理页停用任务', await sw.evaluate(async () =>
      !(await chrome.alarms.getAll()).length && !Object.keys(await readKeepAlive()).length));
    await panel.click('#btn-manager-back');
    await panel.click('#btn-open-settings');
    await panel.click('#btn-cloud-stats');
    await panel.waitForSelector('#site-rows tr:nth-child(5)');
    await panel.click('#btn-manager-back');
    check('云同步设置可直达云端统计并返回', await panel.isVisible('#settings-view'));

    await panel.goto(panel.url() + '?mode=popup');
    await panel.click('#btn-open-manager');
    await panel.waitForSelector('#site-rows tr');
    const protectedFromLateResponse = await panel.evaluate(async () => {
      const original = window.send;
      let finish;
      window.send = (type, args) => args?.source === 'cloud'
        ? new Promise(resolve => { finish = resolve; }) : original(type, args);
      document.querySelector('[data-source=cloud]').click();
      document.querySelector('[data-source=local]').click();
      finish({ ok: false, error: '旧响应' });
      await new Promise(resolve => setTimeout(resolve, 0));
      window.send = original;
      return !document.querySelector('#manager-notice').textContent.includes('旧响应');
    });
    await panel.waitForSelector('#site-rows tr');
    check('弹窗快速切换数据来源时丢弃迟到的云端响应', protectedFromLateResponse &&
      await panel.locator('html.popup-mode #site-rows tr').count() === 1);
    await panel.click('[data-source="cloud"]');
    await panel.waitForSelector('#site-rows tr:nth-child(5)');
    check('标准弹窗可显示云端统计，未横向溢出',
      await panel.evaluate(() => document.body.scrollWidth <= 380 && document.body.offsetWidth === 380));
  } finally {
    server.closeAllConnections();
    server.close();
  }
};
