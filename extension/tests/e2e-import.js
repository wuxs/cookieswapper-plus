/**
 * 与原版 cookieswapper.aminox.dev 的格式互通 —— 端到端验证。
 *
 * 用一个内联的原版格式样本（字段名照抄真实导出文件）走完整流程：
 * 导入 -> 落盘 -> 重复导入（同邮箱覆盖）-> 导出兼容格式 -> 再导入。
 * 还会真的把一个会话应用到浏览器，确认 cookie 写得进去。
 *
 * 如果你手上有原版导出的真实文件，可指定路径做更强的验证：
 *   REAL_EXPORT=/path/to/cookieswapper-export.json \
 *   PLAYWRIGHT_PATH=... CHROME_PATH=... node tests/e2e-import.js
 */
'use strict';

const os = require('os');
const fs = require('fs');
const path = require('path');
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
  console.log('跳过格式互通 E2E：缺少 playwright 或 Chromium。');
  process.exit(0);
}

const PROFILE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cws-import-'));
const results = [];

function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? '  → ' + detail : ''}`);
}
const evalSW = (sw, expr) => sw.evaluate(new Function('return (async () => { ' + expr + ' })()'));

/** 原版格式样本，字段与真实导出文件一致。 */
function makeSample(seed) {
  return {
    version: 1,
    exportedAt: 1790000201055,
    state: {
      domains: {
        'example.com': {
          entries: [
            {
              id: 'manual-1-entry-alpha',
              label: 'alice@example.com',
              source: 'manual',
              createdAt: 1789464295013,
              signature: 'f71486047ff5253e0fc0cd6813bd72a2:11474',
              cookies: [
                { name: 'device-id', value: 'v' + seed, domain: 'example.com', path: '/',
                  hostOnly: true, secure: true, httpOnly: false, sameSite: 'lax',
                  expirationDate: 4102444800, storeId: '0' },
                // __Host- 前缀：不能有 Domain 属性，写错会被 Chrome 拒绝
                { name: '__Host-session-csrf', value: 'c' + seed, domain: 'example.com', path: '/',
                  hostOnly: true, secure: true, httpOnly: true, sameSite: 'lax',
                  expirationDate: 4102444800, storeId: '0' },
                // 域 cookie：带前导点，需要显式 domain
                { name: '__Secure-session-token.0', value: 's' + seed, domain: '.example.com',
                  path: '/', hostOnly: false, secure: true, httpOnly: true, sameSite: 'lax',
                  expirationDate: 4102444800, storeId: '0' }
              ],
              siteData: {
                origin: 'https://example.com',
                localStorage: { 'device-id': 'did-' + seed, '_account': 'user-' + seed },
                sessionStorage: { '_sli': '1' }
              },
              originUrl: 'https://example.com'
            },
            {
              id: 'manual-2-entry-beta',
              label: 'bob@example.com',
              source: 'manual',
              createdAt: 1789464295014,
              signature: 'abcdef0123456789abcdef0123456789:999',
              cookies: [
                { name: 'device-id', value: 'b' + seed, domain: 'example.com', path: '/',
                  hostOnly: true, secure: true, httpOnly: false, sameSite: 'lax',
                  expirationDate: 4102444800, storeId: '0' }
              ],
              siteData: { origin: 'https://example.com', localStorage: { 'device-id': 'did-b' }, sessionStorage: {} },
              originUrl: 'https://example.com'
            }
          ]
        }
      }
    }
  };
}

async function main() {
  const realPath = process.env.REAL_EXPORT;
  let payload;
  let expected;

  if (realPath && fs.existsSync(realPath)) {
    payload = fs.readFileSync(realPath, 'utf8');
    const parsed = JSON.parse(payload);
    const domains = parsed.state.domains || {};
    const domainKey = Object.keys(domains)[0];
    const entries = (domainKey && domains[domainKey] && domains[domainKey].entries) || [];
    expected = { count: entries.length, first: entries[0] ? entries[0].label : '' };
    check('读取真实导出文件', true, `${realPath}（${expected.count} 个会话）`);
  } else {
    payload = JSON.stringify(makeSample('1'));
    expected = { count: 2, first: 'alice@example.com' };
    check('使用内联原版格式样本', true, `${expected.count} 个会话`);
    if (realPath) check('REAL_EXPORT 指定的文件存在', false, realPath + ' 不存在，已回退到样本');
  }

  const context = await playwright.chromium.launchPersistentContext(PROFILE_DIR, {
    headless: true,
    executablePath: CHROME,
    args: [`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`, '--no-sandbox']
  });

  const sw = await waitForServiceWorker(context);
  if (!sw) { check('扩展 service worker 已启动', false); await context.close(); return; }
  check('扩展 service worker 已启动', true);

  await evalSW(sw, `globalThis.__payload = ${JSON.stringify(payload)}; return true;`);

  // ── 导入 ──
  const imp = await evalSW(sw, `return await handleImportProfiles({json: globalThis.__payload, mode:'merge'})`);
  check('导入原版格式成功', imp.ok === true && imp.imported === expected.count,
    `imported=${imp.imported}, 来源=${imp.sourceFormat}`);
  check('识别为原版格式', imp.sourceFormat === 'cookieswapper.aminox.dev', String(imp.sourceFormat));

  const stored = await evalSW(sw, `const s = await readState();
    return (s.bySite['example.com'] || []).map(p => ({label: p.label, email: p.accountEmail, cookies: p.cookies.length}));`);
  check('会话名为完整邮箱', stored.every((p) => p.label.includes('@') && p.label === p.email),
    JSON.stringify(stored.map((p) => p.label)));
  check('cookie 已导入', stored.every((p) => p.cookies > 0), JSON.stringify(stored.map((p) => p.cookies)));

  // ── 重复导入应识别为更新 ──
  const imp2 = await evalSW(sw, `return await handleImportProfiles({json: globalThis.__payload, mode:'merge'})`);
  const count2 = await evalSW(sw, `const s = await readState(); return (s.bySite['example.com'] || []).length;`);
  check('重复导入不产生重复账号（同邮箱覆盖）',
    count2 === expected.count && imp2.replaced === expected.count,
    `count=${count2}, replaced=${imp2.replaced}`);

  // ── 导出兼容格式并校验形状 ──
  const exp = await evalSW(sw, `return await handleExportProfiles({format:'compatible'})`);
  check('导出兼容格式', exp.ok === true && exp.count === expected.count, `count=${exp.count}`);

  const out = JSON.parse(exp.json);
  check('顶层结构为 version/exportedAt/state.domains',
    typeof out.version === 'number' && typeof out.exportedAt === 'number' &&
    isPlain(out.state && out.state.domains),
    JSON.stringify(Object.keys(out)));

  const firstEntry = out.state.domains['example.com'].entries[0];
  check('条目字段与原版一致',
    ['id', 'label', 'source', 'createdAt', 'signature', 'cookies', 'siteData', 'originUrl']
      .every((k) => k in firstEntry),
    JSON.stringify(Object.keys(firstEntry)));
  check('signature 形状为 <32 hex>:<len>', /^[0-9a-f]{32}:\d+$/.test(firstEntry.signature),
    firstEntry.signature);
  check('siteData 结构与原版一致',
    firstEntry.siteData.origin === 'https://example.com' &&
    isPlain(firstEntry.siteData.localStorage) && isPlain(firstEntry.siteData.sessionStorage),
    JSON.stringify(Object.keys(firstEntry.siteData)));

  // ── 兼容格式可再导入（往返）──
  await evalSW(sw, `globalThis.__out = ${JSON.stringify(exp.json)}; return true;`);
  const re = await evalSW(sw, `return await handleImportProfiles({json: globalThis.__out, mode:'merge'})`);
  check('兼容格式可再次导入', re.ok === true && re.imported === expected.count, `imported=${re.imported}`);

  // ── 真的应用到浏览器：验证 __Host- 这类 cookie 写得进去 ──
  const applied = await evalSW(sw, `const s = await readState();
    const p = s.bySite['example.com'][0];
    const r = await handleApplyProfile({site:'example.com', id:p.id});
    const cs = await chrome.cookies.getAll({domain:'example.com'});
    return {ok:r.ok, written:r.cookiesWritten, failed:r.cookiesFailed,
            live:cs.length, hostCookie: cs.some(c => c.name === '__Host-session-csrf')};`);
  check('应用会话：所有 cookie 都写入成功（含 __Host- 前缀）',
    applied.ok === true && applied.written > 0 && applied.failed === 0,
    JSON.stringify(applied));
  check('__Host- 前缀 cookie 确实存在于浏览器', applied.hostCookie === true, String(applied.hostCookie));

  // ── 批量导入纯邮箱占位账号（走完 background 的完整链路）──
  const emailList = [
    '# 一批新账号，还没登录过',
    'fresh1@example.com',
    'fresh2@example.com, fresh3@example.com',
    '',
    'fresh2@example.com',        // 重复，应被合并
    '这不是邮箱'                  // 应计入 dropped
  ].join('\n');

  const bulk = await evalSW(sw, `return await handleImportProfiles({
    json: ${JSON.stringify(emailList)}, mode: 'merge', site: 'example.com' })`);
  check('邮箱列表被识别并导入（走 background 链路）',
    bulk.ok === true && bulk.sourceFormat === 'email-list' && bulk.imported === 3,
    `ok=${bulk.ok} format=${bulk.sourceFormat} imported=${bulk.imported}`);
  check('无法识别的行如实计入 dropped',
    bulk.dropped === 1, `dropped=${bulk.dropped}`);

  const placeholders = await evalSW(sw, `
    const s = await readState();
    return (s.bySite['example.com'] || [])
      .filter(p => p.accountEmail && p.accountEmail.startsWith('fresh'))
      .map(p => ({email: p.accountEmail, label: p.label, cookies: p.cookies.length}));`);
  check('占位账号已落库且无 cookie',
    placeholders.length === 3 && placeholders.every(p => p.cookies === 0),
    JSON.stringify(placeholders));
  check('占位账号的 label 用完整邮箱',
    placeholders.every(p => p.label === p.email), JSON.stringify(placeholders.map(p => p.label)));

  // 重复导入同一份列表应幂等
  const bulkAgain = await evalSW(sw, `return await handleImportProfiles({
    json: ${JSON.stringify(emailList)}, mode: 'merge', site: 'example.com' })`);
  const countAfter = await evalSW(sw, `
    const s = await readState();
    return (s.bySite['example.com'] || []).filter(p => p.accountEmail.startsWith('fresh')).length;`);
  check('重复导入邮箱列表是幂等的（不堆重复账号）',
    countAfter === 3 && bulkAgain.replaced === 3,
    `count=${countAfter}, replaced=${bulkAgain.replaced}`);

  // 缺站点时必须明确报错，而不是静默失败
  const noSite = await evalSW(sw, `return await handleImportProfiles({
    json: ${JSON.stringify('orphan@example.com')}, mode: 'merge', site: '' })`);
  check('邮箱列表缺站点时明确报错',
    noSite.ok === false && /站点/.test(noSite.error || ''), JSON.stringify(noSite));

  // 占位账号可被应用（= 清掉当前登录态，即「登出」语义），且不报错
  const placeholderId = await evalSW(sw, `
    const s = await readState();
    const p = (s.bySite['example.com'] || []).find(x => x.accountEmail === 'fresh1@example.com');
    return p ? p.id : '';`);
  const appliedPlaceholder = await evalSW(sw, `
    return await handleApplyProfile({site:'example.com', id:${JSON.stringify(placeholderId)}})`);
  const liveAfter = await evalSW(sw, `const cs = await chrome.cookies.getAll({domain:'example.com'}); return cs.length;`);
  check('应用空账号不报错（语义=登出，写 0 个 cookie）',
    appliedPlaceholder.ok === true && appliedPlaceholder.cookiesWritten === 0,
    `ok=${appliedPlaceholder.ok} written=${appliedPlaceholder.cookiesWritten}`);
  check('应用空账号后当前登录 cookie 被清空',
    liveAfter === 0, `剩余 cookie=${liveAfter}`);

  await context.close();
}

function isPlain(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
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
