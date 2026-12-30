/**
 * Cookie Swapper —— service worker。
 *
 * 职责：所有跟 chrome.* 打交道的部分。业务规则一律委托给 core.js。
 *
 * MV3 的 service worker 随时可能被回收，持久状态存 chrome.storage.local，
 * 本次浏览器运行期间的健康检查结果存 chrome.storage.session。
 */
'use strict';

importScripts('core.js');
const core = globalThis.CookieSwapperCore;

const STATE_KEY = 'cws_state';

// 同步密码单独存一个键，**不放 settings 里**。
//
// 原因：settings 会被导出进 JSON 文件（见 buildExportPayload 与导出流程），
// 而密码参与解密密钥的派生 —— 让它跟着导出文件走，等于把「账号被盗」这件事
// 顺便分享给了任何拿到导出文件的人。
const SYNC_CRED_KEY = 'cws_sync_cred';

// ───────────────────────────── 状态读写 ─────────────────────────────

async function readState() {
  const bag = await chrome.storage.local.get(STATE_KEY);
  return core.parseStoredState(bag ? bag[STATE_KEY] : null);
}

async function writeState(state) {
  const payload = {};
  payload[STATE_KEY] = {
    version: core.SCHEMA_VERSION,
    bySite: state.bySite,
    // 这里**显式列字段**，漏加一项就会被写成 undefined 从而丢掉整个键。
    // 新增顶层字段时务必记得补在这里。
    settings: core.sanitizeSettings(state.settings)
  };
  await chrome.storage.local.set(payload);
}

// readState → 改 → writeState 不是原子的：中间任何 await（尤其是网络请求）
// 都会让两个并发处理互相覆盖，后写的那个把先写的改动整个丢掉。
// 实测场景：两个标签页同时触发保存，两次状态修改并发到达，
// 结果只存下其中一个账号的改动。
//
// 这里用一个串行队列把「读-改-写」整体排成一条线。MV3 的 service worker
// 是单线程事件循环，所以只要所有改状态的路径都走 mutateState，
// 就不会再有交错。
let stateQueue = Promise.resolve();

function queueWrite(task) {
  const run = stateQueue.then(task);
  stateQueue = run.catch(function () {});
  return run;
}

/**
 * 原子地改状态：读取 → 交给 mutator 改 → 写回。
 * 所有并发调用会排队执行，不会互相覆盖。
 *
 * 注意：mutator 一定会被调用且会在 await 返回前执行完，
 * 所以调用方可以放心在闭包里往外赋值（`let x; await mutateState(s => { x = ... })`），
 * await 之后 x 必定已就绪。
 *
 * @param {(state: object) => (void|Promise<void>)} mutator 就地修改 state
 * @returns {Promise<object>} 改完之后的状态
 */
function mutateState(mutator) {
  return queueWrite(async function () {
    const state = await readState();
    await mutator(state);
    await writeState(state);
    return state;
  });
}

// ───────────────────────────── 标签页辅助 ─────────────────────────────

async function getActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tabs && tabs[0] ? tabs[0] : null;
}

async function findTabsInSite(siteKey) {
  if (!siteKey) return [];
  const tabs = await chrome.tabs.query({});
  return tabs.filter(function (tab) {
    if (!tab || !tab.url) return false;
    if (!/^https?:/i.test(tab.url)) return false;
    return core.isHostInSite(tab.url, siteKey);
  });
}

async function reloadTabsInSite(siteKey) {
  const tabs = await findTabsInSite(siteKey);
  let reloaded = 0;
  for (const tab of tabs) {
    try {
      await chrome.tabs.reload(tab.id);
      reloaded += 1;
    } catch (err) {
      // 标签页可能刚被关闭，忽略
    }
  }
  return reloaded;
}

// ───────────────────────────── Cookie 采集 / 清理 / 恢复 ─────────────────────────────

/** 遍历所有 cookie store（含隐身、容器），拿到当前浏览器里的全部 cookie。 */
async function getAllCookiesAcrossStores() {
  const stores = chrome.cookies.getAllCookieStores
    ? await chrome.cookies.getAllCookieStores()
    : [{ id: undefined }];

  const out = [];
  for (const store of stores) {
    const storeId = store ? store.id : undefined;
    try {
      const batch = await chrome.cookies.getAll(storeId ? { storeId: storeId } : {});
      for (const cookie of batch || []) out.push(cookie);
    } catch (err) {
      // 某个 store 读不到就跳过，不影响其他 store
    }
  }
  return out;
}

/** 采集站点键下所有子域的 cookie。 */
async function collectCookiesForSite(siteKey) {
  const all = await getAllCookiesAcrossStores();
  return core.dedupeCookies(core.filterCookiesBySite(all, siteKey));
}

/** 清掉站点键下所有 cookie（含子域），返回实际删除条数。 */
async function clearCookiesForSite(siteKey) {
  const targets = await collectCookiesForSite(siteKey);
  let removed = 0;
  for (const cookie of targets) {
    const details = core.toRemoveDetails(cookie, cookie.storeId);
    if (!details) continue;
    try {
      const result = await chrome.cookies.remove(details);
      if (result) removed += 1;
    } catch (err) {
      // 某些分区 cookie 无法直接删除，跳过
    }
  }
  return removed;
}

/**
 * 把快照里的 cookie 写回浏览器。
 *
 * 两点刻意的选择：
 *   1. 不传 storeId —— 统一写进默认 store，否则从隐身窗口存的会话恢复后正常窗口看不见。
 *   2. 逐条 try/catch —— 个别分区 cookie 写不进去不应该让整次恢复失败。
 */
async function restoreCookies(cookies) {
  let written = 0;
  let failed = 0;
  for (const cookie of cookies) {
    const details = core.toSetDetails(cookie);
    if (!details) {
      failed += 1;
      continue;
    }
    try {
      const result = await chrome.cookies.set(details);
      if (result) written += 1;
      else failed += 1;
    } catch (err) {
      failed += 1;
    }
  }
  return { written: written, failed: failed };
}

// ───────────────────────────── 页面 web storage 读写 ─────────────────────────────
//
// 这两个函数通过 chrome.scripting.executeScript 注入到页面里执行，
// 所以它们**不能引用本文件作用域内的任何变量**（会被序列化后单独执行）。

function collectStorageInPage() {
  const out = { origin: location.origin, local: {}, session: {} };
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      out.local[key] = localStorage.getItem(key);
    }
  } catch (err) { /* 某些上下文禁用 localStorage */ }
  try {
    for (let i = 0; i < sessionStorage.length; i += 1) {
      const key = sessionStorage.key(i);
      out.session[key] = sessionStorage.getItem(key);
    }
  } catch (err) { /* 同上 */ }
  return out;
}

function applyStorageInPage(bag) {
  const local = (bag && bag.local) || {};
  const session = (bag && bag.session) || {};
  let count = 0;
  try {
    localStorage.clear();
    for (const key of Object.keys(local)) {
      localStorage.setItem(key, local[key]);
      count += 1;
    }
  } catch (err) { /* 忽略 */ }
  try {
    sessionStorage.clear();
    for (const key of Object.keys(session)) {
      sessionStorage.setItem(key, session[key]);
      count += 1;
    }
  } catch (err) { /* 忽略 */ }
  return count;
}

function clearStorageInPage() {
  let count = 0;
  try {
    count += localStorage.length;
    localStorage.clear();
  } catch (err) { /* 忽略 */ }
  try {
    count += sessionStorage.length;
    sessionStorage.clear();
  } catch (err) { /* 忽略 */ }
  return count;
}

/** 注入权限排除的页面（chrome://、扩展页、应用商店）直接返回 null，不报错。 */
function isInjectableUrl(url) {
  if (typeof url !== 'string') return false;
  return /^https?:/i.test(url);
}

async function readTabStorage(tab) {
  if (!tab || !tab.id || !isInjectableUrl(tab.url)) return null;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: collectStorageInPage
    });
    const first = results && results[0];
    return first && first.result ? first.result : null;
  } catch (err) {
    return null;
  }
}

async function writeTabStorage(tab, bag) {
  if (!tab || !tab.id || !isInjectableUrl(tab.url)) return 0;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: applyStorageInPage,
      args: [bag]
    });
    const first = results && results[0];
    return first && typeof first.result === 'number' ? first.result : 0;
  } catch (err) {
    return 0;
  }
}

async function clearTabStorage(tab) {
  if (!tab || !tab.id || !isInjectableUrl(tab.url)) return 0;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: clearStorageInPage
    });
    const first = results && results[0];
    return first && typeof first.result === 'number' ? first.result : 0;
  } catch (err) {
    return 0;
  }
}

// 保活规则只存本机，独立于快照的导入、导出和同步。每个来源有独立的周期。
const KEEP_ALIVE_KEY = 'cws_keep_alive';
const ALARM_PREFIX = 'cws-visit:';
const HEALTH_ALARM = 'cws-cloud-health';
const HEALTH_KEY = 'cws_cloud_health';

// 面板只订阅业务通知，避免把整个存储变更（包括同步密码与会话内容）发过去。
if (chrome.storage.local.onChanged) {
  chrome.storage.local.onChanged.addListener(function (changes) {
    if (changes[KEEP_ALIVE_KEY]) {
      const sites = core.sanitizeKeepAlive(changes[KEEP_ALIVE_KEY].newValue);
      chrome.runtime.sendMessage({ type: 'KEEP_ALIVE_STATE', sites }).catch(function () {});
    }
    if (changes[STATE_KEY]) {
      chrome.runtime.sendMessage({ type: 'LOCAL_DATA_CHANGED' }).catch(function () {});
    }
  });
}

async function readKeepAlive() {
  const bag = await chrome.storage.local.get(KEEP_ALIVE_KEY);
  return core.sanitizeKeepAlive(bag[KEEP_ALIVE_KEY]);
}

function tabOrigin(tab) {
  return tab && !tab.incognito && !tab.pendingUrl ? core.keepAliveOrigin(tab.url) : '';
}

function scheduleVisit(origin, rule) {
  const name = ALARM_PREFIX + origin;
  if (!rule) return chrome.alarms.clear(name);
  return chrome.alarms.create(name, { periodInMinutes: rule.minutes });
}

// 限于普通窗口默认 Cookie 存储和本次保活地址，不扫描其他站点、容器或无痕窗口。
async function renewalTarget(url, state) {
  const cookies = await chrome.cookies.getAll({ url });
  const profiles = state.bySite[core.getSiteKey(url)] || [];
  return { cookies, profile: core.matchRenewalProfile(profiles, cookies, url) };
}

async function restoreVisits() {
  const sites = await readKeepAlive();
  const alarms = await chrome.alarms.getAll();
  for (const alarm of alarms) {
    if (!alarm.name.startsWith(ALARM_PREFIX)) continue;
    const origin = alarm.name.slice(ALARM_PREFIX.length);
    if (!Object.hasOwn(sites, origin)) await chrome.alarms.clear(alarm.name);
    else if (sites[origin].minutes === alarm.periodInMinutes) delete sites[origin];
  }
  // 已存在的任务保留原触发时间，避免每次唤醒 worker 都推迟下一次访问。
  for (const [origin, rule] of Object.entries(sites)) await scheduleVisit(origin, rule);
}

/** 用户点击「使用当前页」后才读取路径，查询参数和片段不自动填入。 */
async function handleGetKeepAlivePage(message) {
  const tab = await getActiveTab();
  if (!message.origin || tabOrigin(tab) !== message.origin || tab.id !== message.tabId) {
    return { ok: false, error: '当前页面已切换，请重新确认站点' };
  }
  const url = new URL(tab.url);
  return { ok: true, path: url.pathname, omitted: Boolean(url.search || url.hash) };
}

function handleSetKeepAlive(message) {
  return queueWrite(async function () {
    const { origin, enabled, minutes } = message;
    if (!origin || core.keepAliveOrigin(origin) !== origin || typeof enabled !== 'boolean') {
      return { ok: false, error: '无效的保活设置' };
    }
    const sites = await readKeepAlive();
    const previous = sites[origin];
    if (enabled) {
      const tab = await getActiveTab();
      if (tabOrigin(tab) !== origin || tab.id !== message.tabId) {
        return { ok: false, error: '当前页面已切换，请重新确认站点' };
      }
      if (!core.KEEP_ALIVE_MINUTES.includes(minutes)) return { ok: false, error: '请选择保活间隔' };
      // 只调整间隔时保留已保存的地址。换地址后，旧访问结果不再适用。
      const input = message.address === undefined ? previous?.visitPath || '/' : message.address;
      const address = core.parseKeepAliveAddress(origin, input);
      if (!address.ok) return address;
      const samePage = previous?.visitPath === address.path;
      sites[origin] = {
        minutes, visitPath: address.path,
        lastAt: samePage ? previous.lastAt : 0,
        status: samePage ? previous.status : ''
      };
      if (message.autoSave === true) {
        const { profile } = await renewalTarget(origin + address.path, await readState());
        if (!profile || profile.id !== message.profileId) {
          return { ok: false, error: '无法在该地址唯一识别账号，请确认当前会话已保存，且保活地址需要登录' };
        }
        sites[origin].saveProfileId = profile.id;
        sites[origin].saveStatus = '';
      } else if (message.autoSave === undefined && previous?.saveProfileId) {
        sites[origin].saveProfileId = previous.saveProfileId;
        sites[origin].saveStatus = samePage ? previous.saveStatus : '';
      }
    } else {
      delete sites[origin];
    }
    // 单独切换自动保存不需要推迟下一次保活。
    const reschedule = !enabled || previous?.minutes !== minutes || previous.visitPath !== sites[origin].visitPath;
    if (reschedule) await scheduleVisit(origin, sites[origin]);
    try {
      await chrome.storage.local.set({ [KEEP_ALIVE_KEY]: sites });
    } catch (err) {
      if (reschedule) await scheduleVisit(origin, previous);
      throw err;
    }
    return { ok: true, rule: sites[origin] || null };
  });
}

// 访问前后分别验证账号。提交时重新读快照，不覆盖请求期间的编辑或删除。
async function saveRenewal(url, id, before) {
  if (before === undefined) return 'error';
  if (!before || before.id !== id) return 'unmatched';
  const state = await readState();
  const { profile, cookies } = await renewalTarget(url, state);
  if (!profile || profile.id !== id || profile.updatedAt !== before.updatedAt) return 'unmatched';
  if (!core.saveCookieExpirations(profile, cookies)) return 'unchanged';
  await writeState(state);
  return 'saved';
}

async function visitOnAlarm(alarm) {
  if (!alarm.name.startsWith(ALARM_PREFIX)) return;
  const origin = alarm.name.slice(ALARM_PREFIX.length);
  const sites = await readKeepAlive();
  if (!Object.hasOwn(sites, origin) || sites[origin].minutes !== alarm.periodInMinutes) return;

  // 地址已经过同源校验。由浏览器处理当前登录态，不跟随跳转，不读响应正文。
  const { visitPath: path, saveProfileId } = sites[origin];
  let before;
  if (saveProfileId) {
    try {
      const { profile } = await renewalTarget(origin + path, await readState());
      before = profile && { id: profile.id, updatedAt: profile.updatedAt };
    } catch (err) {
      // Cookie 读取失败不影响原有保活。
    }
  }
  const controller = new AbortController();
  const timer = setTimeout(function () { controller.abort(); }, 15000);
  let status = 'error';
  try {
    const response = await fetch(origin + path, {
      method: 'GET', credentials: 'include', redirect: 'manual', cache: 'no-store',
      referrerPolicy: 'no-referrer', signal: controller.signal
    });
    if (response.type === 'opaqueredirect') status = 'redirect';
    else if (response.ok) status = 'ok';
    if (response.body) await response.body.cancel();
  } catch (err) {
    // 网络失败留待下一轮，状态不包含网址参数、响应内容或异常详情。
  } finally {
    clearTimeout(timer);
  }
  const saved = await queueWrite(async function () {
    const latest = await readKeepAlive();
    const rule = latest[origin];
    if (rule?.visitPath !== path || rule.minutes !== alarm.periodInMinutes || rule.saveProfileId !== saveProfileId) return;
    rule.lastAt = Date.now();
    rule.status = status;
    if (saveProfileId) {
      try {
        rule.saveStatus = status === 'ok' ? await saveRenewal(origin + path, saveProfileId, before) : 'skipped';
      } catch (err) {
        rule.saveStatus = 'error';
      }
    }
    await chrome.storage.local.set({ [KEEP_ALIVE_KEY]: latest });
    return rule.saveStatus === 'saved';
  });
  if (saved) await autoSyncIfEnabled();
}

if (chrome.alarms) {
  chrome.alarms.onAlarm.addListener(function (alarm) {
    if (alarm.name === HEALTH_ALARM) {
      handleCheckCloudHealth(alarm).catch(function () { console.warn('无法更新云端健康状态'); });
      return;
    }
    visitOnAlarm(alarm).catch(function () { console.warn('无法更新页面保活状态'); });
  });
  queueWrite(restoreVisits).catch(function () { console.warn('无法恢复页面保活任务'); });
  queueWrite(restoreHealthAlarm).catch(function () { console.warn('无法恢复云端健康检查'); });
}

// ───────────────────────────── 业务操作 ─────────────────────────────

/** 当前标签页所处的站点键；不可注入的页面返回 ''。 */
function siteKeyForTab(tab) {
  if (!tab || !tab.url) return '';
  return core.getSiteKey(tab.url);
}

async function handleGetState() {
  const tab = await getActiveTab();
  const site = siteKeyForTab(tab);
  const origin = tabOrigin(tab);
  const keepAlive = origin ? (await readKeepAlive())[origin] : null;
  const state = await readState();
  // 墓碑只是同步用的标记，不该出现在列表里
  const list = core.filterTombstones(
    site && Array.isArray(state.bySite[site]) ? { [site]: state.bySite[site] } : {}
  )[site] || [];

  // 识别当前浏览器里的登录态是否就是某条已保存会话。
  // 只做展示/交互提示用：识别失败不影响正常保存，调用方仍然可以走新建流程。
  let currentMatch = null;
  if (site && list.some(function (profile) {
    return Array.isArray(profile.cookies) && profile.cookies.length > 0;
  })) {
    try {
      const liveCookies = await collectCookiesForSite(site);
      const matched = core.matchCurrentProfile(list, liveCookies);
      if (matched) {
        currentMatch = { profileId: matched.profileId, label: matched.label };
      }
    } catch (err) {
      currentMatch = null;
    }
  }

  return {
    ok: true,
    site: site,
    host: tab ? core.getHostname(tab.url) : '',
    origin: origin,
    keepAlive: keepAlive || null,
    tabId: tab && tab.id ? tab.id : null,
    canOperate: Boolean(site) && isInjectableUrl(tab && tab.url),
    // 点击工具栏图标时的打开方式：sidepanel（默认）或 popup
    uiMode: state.settings.uiMode,
    currentMatch: currentMatch,
    profiles: list.map(function (profile) {
      return core.summarizeProfile(profile);
    })
  };
}

async function handleSaveProfile(message) {
  const tab = await getActiveTab();
  if (!tab) return { ok: false, error: '找不到当前标签页' };

  const site = siteKeyForTab(tab);
  if (!site) return { ok: false, error: '当前页面不支持保存会话（非 http/https 页面）' };

  const cookies = await collectCookiesForSite(site);
  const snapshot = await readTabStorage(tab);
  const storages = {};
  if (snapshot && snapshot.origin) {
    storages[snapshot.origin] = { local: snapshot.local, session: snapshot.session };
  }

  if (!cookies.length && !Object.keys(storages).length) {
    return { ok: false, error: '当前站点没有可保存的 Cookie 或网页存储，请确认已登录' };
  }

  const targetId = typeof message.targetId === 'string' ? message.targetId : '';

  // 同一账号（同邮箱）再次保存时直接覆盖，不新增重复条目。
  // upsert 依赖读到的当前列表，必须放进队列，否则并发保存会互相覆盖。
  // targetId 是 UI 根据当前登录态匹配到的已有会话：命中时直接原地更新它，
  // 保留原 id / 名称 / 创建时间，不要求用户再输入一次名字。
  let outcome = null;
  let savedProfile = null;
  let targetError = '';
  await mutateState(function (state) {
    const list = Array.isArray(state.bySite[site]) ? state.bySite[site] : [];
    let target = null;
    if (targetId) {
      target = list.find(function (p) {
        return p && p.id === targetId && p.deleted !== true;
      });
      if (!target) {
        targetError = '要更新的会话不存在，可能已被删除';
        return;
      }
    }

    const nextProfile = core.createProfile({
      id: target ? target.id : undefined,
      label: target ? target.label : message.label,
      fallbackLabel: core.getHostname(tab.url),
      site: site,
      cookies: cookies,
      storages: storages,
      createdAt: target ? target.createdAt : undefined,
      email: target ? target.accountEmail : undefined,
      sourceSignature: target ? target.sourceSignature : '',
      sourceOriginUrl: target ? target.sourceOriginUrl : ''
    });
    outcome = core.upsertProfile(list, nextProfile);
    state.bySite[site] = outcome.list;
    savedProfile = outcome.list.find(function (p) { return p && p.id === nextProfile.id; }) || nextProfile;
  });
  if (targetError) return { ok: false, error: targetError };
  const profile = savedProfile;

  let signedOut = false;
  if (message.mode === 'exit') {
    await clearCookiesForSite(site);
    await clearTabStorage(tab);
    await reloadTabsInSite(site);
    signedOut = true;
  }

  // 新存的会话要尽快同步出去，别的设备才用得上。
  // 失败静默（只更新同步状态），绝不影响「保存」这个主操作的成功返回。
  await autoSyncIfEnabled();

  return {
    ok: true,
    site: site,
    signedOut: signedOut,
    replaced: outcome.replaced,
    profile: core.summarizeProfile(profile)
  };
}

async function handleApplyProfile(message) {
  const state = await readState();
  const site = core.getSiteKey(message.site);
  if (!site) return { ok: false, error: '站点参数无效' };

  const list = Array.isArray(state.bySite[site]) ? state.bySite[site] : [];
  const profile = list.find(function (p) { return p.id === message.id; });
  // 墓碑不能拿来「应用」—— 它没有 cookie 可写，应用它等于静默登出当前账号，
  // 而用户看到的是一条已被删除的记录，不该还能点
  if (!profile || profile.deleted === true) {
    return { ok: false, error: '找不到该会话，可能已被删除' };
  }

  const tab = await getActiveTab();

  // 顺序很重要：先清干净当前会话（防串号），再写入新会话，最后刷新。
  const cleared = await clearCookiesForSite(site);

  const usable = profile.cookies.filter(function (c) { return core.isCookieUsable(c); });
  const restored = await restoreCookies(usable);

  // web storage 按 origin 精确匹配：不同子域是各自独立的 localStorage。
  let storageKeys = 0;
  let storageSkipped = 0;
  if (tab && tab.url) {
    let origin = '';
    try {
      origin = new URL(tab.url).origin;
    } catch (err) {
      origin = '';
    }
    const bag = origin ? profile.storages[origin] : null;
    if (bag) storageKeys = await writeTabStorage(tab, bag);
    else storageSkipped = Object.keys(profile.storages).length;
  }

  const reloaded = await reloadTabsInSite(site);

  return {
    ok: true,
    site: site,
    cleared: cleared,
    cookiesWritten: restored.written,
    cookiesFailed: restored.failed,
    expiredSkipped: profile.cookies.length - usable.length,
    storageKeys: storageKeys,
    storageSkipped: storageSkipped,
    reloaded: reloaded
  };
}

async function handleSignOutSite(message) {
  const tab = await getActiveTab();
  const site = core.getSiteKey(message.site) || siteKeyForTab(tab);
  if (!site) return { ok: false, error: '当前页面不支持退出会话' };

  const cleared = await clearCookiesForSite(site);
  const storageKeys = await clearTabStorage(tab);
  const reloaded = await reloadTabsInSite(site);

  return { ok: true, site: site, cleared: cleared, storageKeys: storageKeys, reloaded: reloaded };
}

async function handleRenameProfile(message) {
  const site = core.getSiteKey(message.site);
  if (!site) return { ok: false, error: '找不到该会话' };

  let renamed = null;
  await mutateState(function (state) {
    const list = Array.isArray(state.bySite[site]) ? state.bySite[site] : [];
    const profile = list.find(function (p) { return p.id === message.id && p.deleted !== true; });
    if (!profile) return;
    profile.label = core.normalizeLabel(message.label, profile.label);
    profile.updatedAt = Date.now();
    renamed = profile;
  });

  if (!renamed) return { ok: false, error: '找不到该会话' };
  return { ok: true, profile: core.summarizeProfile(renamed) };
}

async function handleDeleteProfile(message) {
  const site = core.getSiteKey(message.site);
  if (!site) return { ok: false, error: '找不到该会话' };

  // 判断与删除必须在一个队列里完成，否则并发的两个删除请求
  // 会各自读到「还在」的快照，都以为删成功了
  let deleted = false;
  await mutateState(function (state) {
    const list = state.bySite[site];
    if (!Array.isArray(list)) return;
    const target = list.find(function (p) { return p.id === message.id && p.deleted !== true; });
    if (!target) return;
    deleted = true;

    // **留墓碑而不是直接删掉**：直接删的话，另一台设备不知道「删除」发生过，
    // 下次同步会按「新者胜」把它本地的副本传回来 —— 删掉的账号自己复活。
    // 墓碑带时间戳，让「删除」这个事实也能参与比较。
    //
    // 只有开了同步才需要墓碑，否则白白占着本地存储。
    const tombstone = state.settings && state.settings.sync && state.settings.sync.enabled
      ? core.makeTombstone(target, Date.now())
      : null;

    const kept = list.filter(function (p) { return p.id !== message.id; });
    if (tombstone) kept.push(tombstone);
    state.bySite[site] = kept;
  });

  if (!deleted) return { ok: false, error: '找不到该会话' };

  // 删除是最需要立刻同步的操作 —— 否则别的设备还可能用到已删的账号
  await autoSyncIfEnabled();

  return { ok: true, deleted: message.id };
}

// ───────────────────────────── 图标打开方式 ─────────────────────────────
//
// 两种模式：
//   sidepanel —— 点工具栏图标展开 Chrome 侧边栏（默认）
//   popup     —— 点图标弹出标准 action popup（同一个页面带 ?mode=popup 打开）
//
// chrome.action.setPopup 与 sidePanel.setPanelBehavior 的状态可能随浏览器重启重置，
// 所以启动、安装、以及设置变更时都重新应用一次。

const POPUP_URL = 'sidepanel.html?mode=popup';

async function applyUiMode(mode) {
  const usePopup = mode === 'popup';
  const failures = [];
  if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
    try {
      await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: !usePopup });
    } catch (err) {
      failures.push('侧边栏设置失败');
    }
  }
  if (chrome.action && chrome.action.setPopup) {
    try {
      await chrome.action.setPopup({ popup: usePopup ? POPUP_URL : '' });
    } catch (err) {
      failures.push('弹窗设置失败');
    }
  }
  if (failures.length) throw new Error(failures.join('；'));
}

async function applyUiModeFromState() {
  try {
    const state = await readState();
    await applyUiMode(state.settings.uiMode);
  } catch (err) { /* 读取失败时保持浏览器默认（侧边栏） */ }
}

/** 切换「弹窗 / 侧边栏」打开方式。只接受两个枚举值。 */
async function handleSetUiMode(message) {
  const mode = message && message.uiMode;
  if (!core.isUiMode(mode)) {
    return { ok: false, error: 'uiMode 必须是 sidepanel 或 popup' };
  }
  try {
    await applyUiMode(mode);
  } catch (err) {
    return { ok: false, error: '切换打开方式失败：' + (err && err.message ? err.message : String(err)) };
  }
  let settings = null;
  await mutateState(function (state) {
    state.settings = core.sanitizeSettings(
      Object.assign({}, state.settings, { uiMode: mode })
    );
    settings = state.settings;
  });
  return { ok: true, settings: settings };
}

// ───────────────────────────── 同步 ─────────────────────────────
//
// 云端是**纯中转**：没有注册/登录/用户表，空间 ID 由用户名和密码共同派生，
// 两者匹配就能同步。载荷在本机加密后才上传，
// **服务端拿不到解密能力**。
//
// 冲突合并只能在客户端做 —— 服务端看不到载荷里的 updatedAt，
// 它只提供乐观锁（版本不符返回 409）。所以流程是：
//   拉取 → 解密 → 按 updatedAt 合并 → 上传；409 就重跑一轮。

/** 读同步密码。没有则返回空串。 */
async function readSyncCredential() {
  const bag = await chrome.storage.local.get(SYNC_CRED_KEY);
  const value = bag ? bag[SYNC_CRED_KEY] : null;
  return typeof value === 'string' ? value : '';
}

async function writeSyncCredential(credential) {
  const payload = {};
  payload[SYNC_CRED_KEY] = typeof credential === 'string' ? credential : '';
  await chrome.storage.local.set(payload);
}

/** 同步状态（给 UI 看的），存在内存里即可 —— 它只是「上次同步的结果」。 */
let lastSyncState = { at: 0, ok: false, message: '' };

function setSyncState(ok, message) {
  lastSyncState = { at: Date.now(), ok: ok, message: message };
  chrome.runtime.sendMessage({
    type: 'SYNC_STATE',
    state: lastSyncState
  }).catch(function () {
    // 侧边栏没开着，没人听，正常
  });
}

/** 拼同步端点的 URL，容忍用户只填了主机名或带尾斜杠。 */
function syncEndpoint(baseUrl, spaceId) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!base || !spaceId) return '';
  return base + '/api/blob/' + encodeURIComponent(spaceId);
}

/** 从已保存的配置派生同步地址。结果只供 worker 内部使用。 */
async function getSyncTarget() {
  const credential = await readSyncCredential();
  if (!credential) return { ok: false, error: '还没有填写同步密码' };

  const before = await readState();
  const name = before.settings.sync.name;
  if (!core.normalizeSyncName(name)) return { ok: false, error: '还没有配置用户名' };

  const spaceId = await core.deriveSpaceId(name, credential);
  if (!spaceId) return { ok: false, error: '无法派生空间 ID（浏览器不支持 WebCrypto？）' };

  // 本地配置与 credential 分开读：url/name 在 settings，credential 在自己的键
  const url = before.settings && before.settings.sync ? before.settings.sync.url : '';
  const endpoint = syncEndpoint(url, spaceId);
  if (!endpoint) return { ok: false, error: '还没有配置同步服务器地址' };
  return { ok: true, name, credential, endpoint, spaceId, savedSpaceId: before.settings.sync.spaceId };
}

/** 统计不会触发合并、上传或写入本机，也不向面板返回账号和 Cookie 明细。 */
async function handleGetSiteStats(message) {
  if (message.source === 'local') {
    const state = await readState();
    return { ok: true, stats: core.summarizeSites(state.bySite) };
  }
  if (message.source !== 'cloud') return { ok: false, error: '请选择数据来源' };
  const target = await getSyncTarget();
  if (!target.ok) return { ok: false, error: target.error, needsConfig: true };
  const remote = await fetchRemote(target.endpoint, AbortSignal.timeout(15000));
  if (!remote.ok) return remote;
  const bySite = remote.empty ? {} : await decodeRemote(target.name, target.credential, remote.ciphertext);
  if (!bySite || (!remote.empty && !remote.ciphertext)) {
    return { ok: false, error: '云端数据无法解密，请检查同步设置' };
  }
  return { ok: true, stats: core.summarizeSites(bySite), version: remote.version };
}

/** 执行一轮完整同步。 */
async function runSync() {
  const target = await getSyncTarget();
  if (!target.ok) return target;
  const { name, credential, spaceId, endpoint } = target;

  // 用 spaceId 写进 settings，UI 上能看到「当前空间」便于核对是否同一份数据
  if (target.savedSpaceId !== spaceId) {
    await mutateState(function (state) {
      state.settings = core.sanitizeSettings(Object.assign({}, state.settings, {
        sync: Object.assign({}, state.settings.sync, { spaceId: spaceId })
      }));
    });
  }

  try {
    // 最多重试 3 轮：每次 409 都说明期间有别的设备写过，
    // 拉最新版重新合并即可。3 轮还冲突就放弃并如实报告。
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const remote = await fetchRemote(endpoint);
      if (!remote.ok) return remote;

      // 首次上传（服务端 404）：没有远端内容可合并，直接推本地
      const remoteBySite = remote.empty
        ? {}
        : await decodeRemote(name, credential, remote.ciphertext);
      if (remoteBySite === null) {
        setSyncState(false, '解密失败：用户名或密码与云端数据不匹配');
        return { ok: false, error: '解密失败：用户名或密码与云端数据不匹配' };
      }

      // 在同一次排队操作里读取最新数据并合并，避免覆盖拉取或解密期间的本地删除。
      let changed = false;
      const state = await mutateState(function (s) {
        const merged = core.mergeProfilesByTime(s.bySite, remoteBySite);
        changed = merged.changed;
        s.bySite = core.pruneTombstones(merged.bySite, Date.now());
      });

      const ciphertext = await core.encryptPayload(name, credential, { bySite: state.bySite });
      if (!ciphertext) return { ok: false, error: '加密失败' };

      const pushed = await pushRemote(endpoint, ciphertext, remote.version);
      if (pushed.conflict) continue; // 有别的设备写过，重跑一轮

      if (!pushed.ok) {
        setSyncState(false, pushed.error || '上传失败');
        return pushed;
      }

      const summary = '已同步（服务端版本 ' + pushed.version + '）';
      setSyncState(true, summary);
      return { ok: true, changed: changed, version: pushed.version, message: summary };
    }

    setSyncState(false, '多次冲突，请稍后重试');
    return { ok: false, error: '多次冲突，请稍后重试' };
  } catch (err) {
    // 网络异常等：只记状态，不往外抛
    const message = err && err.message ? err.message : String(err);
    setSyncState(false, message);
    return { ok: false, error: message };
  }
}

/** 拉取远端密文。404 视为「还没数据」而不是错误。 */
async function fetchRemote(endpoint, signal) {
  try {
    const response = await fetch(endpoint, { method: 'GET', cache: 'no-store', signal: signal });
    if (response.status === 404) return { ok: true, empty: true, version: 0, ciphertext: '' };
    if (!response.ok) return { ok: false, error: '拉取失败（HTTP ' + response.status + '）' };

    const body = await response.json();
    return {
      ok: true,
      empty: false,
      version: typeof body.version === 'number' ? body.version : 0,
      ciphertext: typeof body.ciphertext === 'string' ? body.ciphertext : ''
    };
  } catch (err) {
    return { ok: false, error: '连不上同步服务器：' + (err && err.message ? err.message : err) };
  }
}

/**
 * 解密远端载荷。
 *
 * @returns {object|null} bySite 对象；凭据不匹配或格式损坏时返回 null
 *                        （用来区分「空数据」与「解不开」，两者要分开处理）
 */
async function decodeRemote(name, credential, ciphertext) {
  if (!ciphertext) return {};
  const payload = await core.decryptPayload(name, credential, ciphertext);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const bySite = payload.bySite;
  return bySite && typeof bySite === 'object' && !Array.isArray(bySite) ? bySite : {};
}

/** 上传密文。带乐观锁版本；409 表示期间有别的设备写过。 */
async function pushRemote(endpoint, ciphertext, version) {
  try {
    const response = await fetch(endpoint, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        // body 是 base64 字符串，服务端原样存。版本从 0 起，与服务端约定一致。
        'If-Match': String(version || 0)
      },
      body: ciphertext,
      cache: 'no-store'
    });

    if (response.status === 409) return { ok: false, conflict: true };
    if (!response.ok) {
      return { ok: false, error: '上传失败（HTTP ' + response.status + '）' };
    }
    const body = await response.json().catch(function () { return {}; });
    return { ok: true, version: typeof body.version === 'number' ? body.version : version + 1 };
  } catch (err) {
    return { ok: false, error: '上传失败：' + (err && err.message ? err.message : err) };
  }
}

/**
 * 本地数据变更后的推送钩子。
 *
 * 刻意**不**散落在各个 mutateState 调用点 —— 那样容易漏。
 * 统一在 handler 末尾调一次，让「改完就同步」有个单一入口。
 * 失败静默（只更新同步状态），绝不影响本地操作。
 */
async function autoSyncIfEnabled() {
  const state = await readState();
  if (!state.settings || !state.settings.sync || !state.settings.sync.enabled) return;
  if (!(await readSyncCredential())) return;
  await runSync();
}

/** 同步配置（URL / 开关）中的用户名。密码单独走 SET_SYNC_CREDENTIAL。 */
async function handleSetSyncConfig(message) {
  const patch = {};
  if (typeof message.enabled === 'boolean') patch.enabled = message.enabled;
  if (typeof message.url === 'string') patch.url = message.url;
  if (typeof message.name === 'string') patch.name = message.name;
  if (core.HEALTH_MINUTES.includes(message.healthMinutes)) patch.healthMinutes = message.healthMinutes;

  let settings = null;
  await mutateState(function (state) {
    state.settings = core.sanitizeSettings(Object.assign({}, state.settings, {
      sync: Object.assign({}, state.settings.sync, patch)
    }));
    settings = state.settings;
  });

  if (chrome.alarms) await queueWrite(restoreHealthAlarm);

  // 用户名参与空间派生：用户名改了之后刷新展示用 spaceId（有密码时才谈得上）
  if (typeof patch.name === 'string') {
    const credential = await readSyncCredential();
    if (credential) {
      const spaceId = await core.deriveSpaceId(settings.sync.name, credential);
      if (spaceId && settings.sync.spaceId !== spaceId) {
        await mutateState(function (state) {
          state.settings = core.sanitizeSettings(Object.assign({}, state.settings, {
            sync: Object.assign({}, state.settings.sync, { spaceId: spaceId })
          }));
          settings = state.settings;
        });
      }
    }
  }
  return { ok: true, settings: settings };
}

/**
 * 设置或清除同步密码。
 *
 * 传空串 = 清除（同时关掉同步开关，避免留下「开着但没密码」的怪状态）。
 * 换密码会指向另一个空间 —— 这是有意的，UI 上要让用户确认。
 */
async function handleSetSyncCredential(message) {
  const credential = typeof message.credential === 'string' ? message.credential.trim() : '';
  await writeSyncCredential(credential);

  if (!credential) {
    await mutateState(function (state) {
      state.settings = core.sanitizeSettings(Object.assign({}, state.settings, {
        sync: Object.assign({}, state.settings.sync, { enabled: false, spaceId: '' })
      }));
    });
    return { ok: true, hasCredential: false, spaceId: '' };
  }

  const state = await readState();
  const spaceId = await core.deriveSpaceId(state.settings.sync.name, credential);
  if (spaceId && state.settings.sync.spaceId !== spaceId) {
    await mutateState(function (s) {
      s.settings = core.sanitizeSettings(Object.assign({}, s.settings, {
        sync: Object.assign({}, s.settings.sync, { spaceId: spaceId })
      }));
    });
  }
  return { ok: true, hasCredential: true, spaceId: spaceId };
}

/** 手动触发同步（UI 按钮）。 */
async function handleSyncNow() {
  return await runSync();
}

function healthBase(sync) {
  return sync.url.replace(/\/+$/, '');
}

// 定时探测无需构建所有账号的 Cookie 和网页存储副本。
async function readSyncSettings() {
  const data = await chrome.storage.local.get(STATE_KEY);
  return core.sanitizeSettings(data[STATE_KEY]?.settings).sync;
}

async function restoreHealthAlarm() {
  const sync = await readSyncSettings();
  const url = healthBase(sync);
  const minutes = core.healthEndpoint(url) ? sync.healthMinutes : 0;
  const alarm = (await chrome.alarms.getAll()).find(a => a.name === HEALTH_ALARM);
  if (!minutes && alarm) await chrome.alarms.clear(HEALTH_ALARM);
  if (minutes && alarm?.periodInMinutes !== minutes) {
    await chrome.alarms.create(HEALTH_ALARM, { periodInMinutes: minutes });
  }
  const last = (await chrome.storage.session.get(HEALTH_KEY))[HEALTH_KEY];
  if (last && last.url !== url) await chrome.storage.session.remove(HEALTH_KEY);
}

// 手动检查和闹钟共用同一个在途请求。只在本次浏览器会话内保存最近结果。
const healthRequests = new Map();
async function handleCheckCloudHealth(alarm) {
  const sync = await readSyncSettings();
  const url = healthBase(sync);
  if (!url) return { ok: true, url: '', available: false, message: '尚未配置中转服务器地址' };
  const endpoint = core.healthEndpoint(url);
  if (!endpoint) return { ok: true, url, available: false, message: '请填写不含凭据、查询参数或片段的 HTTP 或 HTTPS 地址' };
  const scheduled = alarm?.name === HEALTH_ALARM;
  if (scheduled && (!sync.healthMinutes || sync.healthMinutes !== alarm.periodInMinutes)) return;
  if (healthRequests.has(url)) return healthRequests.get(url);
  const request = probeCloud(url, endpoint).then(async function (result) {
    result.checkedAt = Date.now();
    await queueWrite(async function () {
      const current = await readSyncSettings();
      if (healthBase(current) !== url || (scheduled && current.healthMinutes !== sync.healthMinutes)) return;
      await chrome.storage.session.set({ [HEALTH_KEY]: result });
      chrome.runtime.sendMessage({ type: 'CLOUD_HEALTH_STATE', result }).catch(function () {});
    });
    return result;
  }).finally(function () { healthRequests.delete(url); });
  healthRequests.set(url, request);
  return request;
}

/** 只探测服务存活，不读取同步密码或传输会话数据。 */
async function probeCloud(url, endpoint) {
  const controller = new AbortController();
  const timer = setTimeout(function () { controller.abort(); }, 5000);
  try {
    const response = await fetch(endpoint, {
      cache: 'no-store', credentials: 'omit', redirect: 'error', signal: controller.signal
    });
    const available = response.status === 200 && (await response.text()).trim() === 'ok';
    return {
      ok: true, url: url, available: available,
      message: available ? '中转服务器可用' : '健康检查未通过（HTTP ' + response.status + '）'
    };
  } catch (err) {
    return {
      ok: true, url: url, available: false,
      message: controller.signal.aborted ? '连接超时（5 秒）' : '无法连接中转服务器：' + err.message
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 读同步配置给 UI（**不含密码原文**，只告诉有没有）。 */
async function handleGetSyncState() {
  const sync = await readSyncSettings();
  const credential = await readSyncCredential();
  const health = (await chrome.storage.session.get(HEALTH_KEY))[HEALTH_KEY];
  return {
    ok: true,
    settings: sync,
    health: health?.url === healthBase(sync) ? health : null,
    hasCredential: Boolean(credential),
    lastSync: lastSyncState,
    supported: typeof crypto !== 'undefined' && Boolean(crypto.subtle)
  };
}

async function handleExportProfiles(message) {
  const state = await readState();
  const site = message && message.site ? core.getSiteKey(message.site) : '';

  // 墓碑不进导出文件：它只是同步用的标记，导出去既没用又会让人困惑
  // （导入方会看到一条没有 cookie 的「幽灵账号」）
  let bySite = core.filterTombstones(state.bySite);
  if (site) {
    const scoped = {};
    if (Array.isArray(bySite[site])) scoped[site] = bySite[site];
    bySite = scoped;
  }

  // 两种格式：默认本扩展格式（带 app 标识、可校验）；
  // 需要导回原版 cookieswapper 时用 compatible。
  const format = message && message.format === 'compatible' ? 'compatible' : 'native';
  const payload = format === 'compatible'
    ? core.toForeignExport(bySite)
    : core.buildExportPayload(bySite);

  const scoped = payload.bySite || (payload.state && payload.state.domains) || {};
  const count = Object.keys(scoped).reduce(function (sum, key) {
    const bucket = scoped[key];
    const list = Array.isArray(bucket) ? bucket : (bucket && bucket.entries) || [];
    return sum + list.length;
  }, 0);

  return { ok: true, json: JSON.stringify(payload, null, 2), count: count, format: format };
}

async function handleImportProfiles(message) {
  // 站点用于「邮箱列表」路径 —— 纯邮箱文本不含域名，无法自行判断归属。
  // UI 会传当前站点；没传就回退到当前标签页（用户多半正停在目标站点上）。
  let site = core.getSiteKey(message.site);
  if (!site) {
    const tab = await getActiveTab();
    site = siteKeyForTab(tab);
  }

  const result = core.validateImportPayload(message.json, { site: site });
  if (!result.ok) {
    return { ok: false, error: result.errors.join('；') || '导入数据无效' };
  }

  // 合并必须在队列里做：它依赖读到的当前 bySite。
  let merged = null;
  await mutateState(function (state) {
    merged = core.mergeProfiles(state.bySite, result.data.bySite, message.mode);
    state.bySite = merged.bySite;
  });

  // 统计有多少条是覆盖了已有账号（同邮箱），让 UI 能说清「导入」还是「更新」
  const replaced = merged.imported.filter(function (item) { return item.replaced; }).length;
  // 占位账号撞上已有登录态被跳过——必须让用户知道，否则「导入 20 条」
  // 和「实际只新增 15 条」对不上会让人怀疑数据丢了
  const keptLoginState = merged.imported.filter(function (item) { return item.skippedEmpty; }).length;

  return {
    ok: true,
    imported: merged.imported.length,
    replaced: replaced,
    keptLoginState: keptLoginState,
    sourceFormat: result.sourceFormat || 'cookieswapper',
    dropped: result.dropped,
    warnings: result.errors
  };
}

// ───────────────────────────── 消息路由 ─────────────────────────────

const HANDLERS = {
  GET_STATE: handleGetState,
  SET_KEEP_ALIVE: handleSetKeepAlive,
  GET_KEEP_ALIVE_PAGE: handleGetKeepAlivePage,
  GET_KEEP_ALIVE: async function () { return { ok: true, sites: await readKeepAlive() }; },
  GET_SITE_STATS: handleGetSiteStats,
  SET_UI_MODE: handleSetUiMode,
  GET_SYNC_STATE: handleGetSyncState,
  CHECK_CLOUD_HEALTH: function () { return handleCheckCloudHealth(); },
  SET_SYNC_CONFIG: handleSetSyncConfig,
  SET_SYNC_CREDENTIAL: handleSetSyncCredential,
  SYNC_NOW: handleSyncNow,
  SAVE_PROFILE: handleSaveProfile,
  APPLY_PROFILE: handleApplyProfile,
  SIGN_OUT_SITE: handleSignOutSite,
  RENAME_PROFILE: handleRenameProfile,
  DELETE_PROFILE: handleDeleteProfile,
  EXPORT_PROFILES: handleExportProfiles,
  IMPORT_PROFILES: handleImportProfiles
};

chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  const handler = message && HANDLERS[message.type];
  if (!handler) return false;

  Promise.resolve()
    .then(function () { return handler(message, sender); })
    .then(function (result) { sendResponse(result); })
    .catch(function (err) {
      sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
    });

  return true; // 保持消息通道开启以支持异步回复
});

// 按存储的设置应用图标点击行为。service worker 重启后要重新应用一次。
applyUiModeFromState();
if (chrome.runtime.onInstalled && chrome.runtime.onInstalled.addListener) {
  chrome.runtime.onInstalled.addListener(function () { applyUiModeFromState(); });
}
if (chrome.runtime.onStartup && chrome.runtime.onStartup.addListener) {
  chrome.runtime.onStartup.addListener(function () { applyUiModeFromState(); });
}
