/**
 * Cookie Swapper —— 纯逻辑核心。
 *
 * 本文件不引用任何 chrome.* API，因此可以同时被：
 *   1. service worker（background.js 通过 importScripts 引入，挂到 globalThis.CookieSwapperCore）
 *   2. Node 单测（tests/core.test.js 通过 require 引入）
 * 复用。所有跟浏览器耦合的代码都留在 background.js。
 */
(function initCookieSwapperCore(globalObject) {
  'use strict';

  const APP_ID = 'cookieswapper';
  const SCHEMA_VERSION = 1;
  const MAX_LABEL_LENGTH = 60;
  const KEEP_ALIVE_MINUTES = Object.freeze([15, 30, 60, 120]);
  const HEALTH_MINUTES = Object.freeze([0, 5, 15, 30, 60]);

  function healthEndpoint(base) {
    if (!keepAliveOrigin(base) || /[?#\\\u0000-\u001f]/.test(base)) return '';
    return new URL(base.replace(/\/+$/, '') + '/healthz').href;
  }

  // 开关以完整来源为单位，默认只访问首页。
  function keepAliveOrigin(input) {
    if (typeof input !== 'string' || !/^https?:\/\//i.test(input)) return '';
    try {
      const url = new URL(input);
      return url.username || url.password ? '' : url.origin;
    } catch (err) {
      return '';
    }
  }

  /** 仅接受站内绝对路径或同源网址。持久化前和恢复任务时使用同一套规则。 */
  function parseKeepAliveAddress(origin, input) {
    const text = typeof input === 'string' ? input.trim() : '';
    const invalid = { ok: false, error: '请输入以 / 开头的站内路径或当前站点的完整网址' };
    if (!origin || keepAliveOrigin(origin) !== origin || !/^(?:\/(?!\/)|https?:\/\/)/i.test(text)) return invalid;
    if (/[\\\u0000-\u001f\u007f]/.test(text)) return invalid;
    let url;
    try {
      url = new URL(text, origin);
    } catch (err) {
      return invalid;
    }
    if (url.origin !== origin) return { ok: false, error: '请使用与当前页面协议、域名和端口相同的地址' };
    if (url.pathname.startsWith('//') || url.username || url.password) return invalid;
    if (url.hash) return { ok: false, error: '后台请求不执行页面脚本，请填写不含 # 片段的地址' };
    for (const key of url.searchParams.keys()) {
      if (/^(?:.*[_-])?(?:token|password|passwd|secret|session|sessionid|sid|auth|signature|api[_-]?key)$/i.test(key)) {
        return { ok: false, error: '请移除地址中的登录凭据或敏感参数' };
      }
    }
    return { ok: true, path: url.pathname + url.search };
  }

  function sanitizeKeepAlive(raw) {
    const sites = {};
    if (!isPlainObject(raw)) return sites;
    for (const [origin, rule] of Object.entries(raw)) {
      if (!origin || keepAliveOrigin(origin) !== origin || !isPlainObject(rule)) continue;
      if (!KEEP_ALIVE_MINUTES.includes(rule.minutes)) continue;
      const address = parseKeepAliveAddress(origin, rule.visitPath === undefined ? '/' : rule.visitPath);
      if (!address.ok) continue;
      sites[origin] = {
        minutes: rule.minutes,
        visitPath: address.path,
        lastAt: Number.isFinite(rule.lastAt) ? rule.lastAt : 0,
        status: ['ok', 'redirect', 'error'].includes(rule.status) ? rule.status : ''
      };
      // 旧版保活任务不会自动获得写入快照的权限。
      if (typeof rule.saveProfileId === 'string' && rule.saveProfileId.trim()) {
        sites[origin].saveProfileId = rule.saveProfileId;
        sites[origin].saveStatus = ['saved', 'unchanged', 'unmatched', 'error', 'skipped'].includes(rule.saveStatus)
          ? rule.saveStatus : '';
      }
    }
    return sites;
  }

  /** 这些键名一旦作为对象键写入，会污染原型链，导入 / 存储读取时一律丢弃。 */
  const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

  /**
   * 近似公共后缀表：命中这些「两段式」后缀时，站点键取最后三段而非两段。
   * 没有引入第三方 PSL 库，这里是保守近似——命中不了就退回两段，
   * 最坏结果是同一主域的多个子域被分到不同桶（切换时看着别扭），
   * 而不会把不同主域并到一起（那会误删别人的 cookie）。
   */
  const MULTI_PART_SUFFIXES = new Set([
    'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'net.uk', 'sch.uk',
    'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn',
    'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
    'co.jp', 'or.jp', 'ne.jp', 'ac.jp', 'go.jp',
    'com.br', 'net.br', 'org.br', 'com.hk', 'com.tw', 'com.sg', 'com.my',
    'co.kr', 'or.kr', 'co.in', 'net.in', 'org.in', 'co.nz', 'net.nz',
    'co.za', 'com.mx', 'com.ar', 'com.tr', 'com.sa', 'com.ua', 'co.il',
    'com.vn', 'com.ph', 'com.pk', 'com.eg', 'com.ng', 'com.co',
    'co.id', 'or.id', 'com.es', 'com.pl', 'com.ru', 'co.th'
  ]);

  const VALID_SAME_SITE = new Set(['no_restriction', 'lax', 'strict', 'unspecified']);

  function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  }

  function isDangerousKey(key) {
    return DANGEROUS_KEYS.has(key);
  }

  /** 去掉前导点、方括号、端口，统一小写。用于把 cookie.domain 和 URL hostname 拉到同一形式比较。 */
  function normalizeDomain(input) {
    if (typeof input !== 'string') return '';
    return input.trim().toLowerCase().replace(/^\.+/, '').replace(/^\[/, '').replace(/\]$/, '');
  }

  function isIpHost(host) {
    if (!host) return false;
    if (host.includes(':')) return true; // IPv6
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(host); // IPv4
  }

  /** 假邮箱比没有邮箱更糟（会覆盖掉用户自己填的标签），所以严格校验。 */
  function isValidEmail(value) {
    if (typeof value !== 'string') return false;
    const email = value.trim();
    if (!email || email.length > 254) return false;
    if (/\s/.test(email)) return false;
    return /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(email);
  }

  /**
   * 邮箱直接作为会话名（用完整邮箱，不取 @ 前缀）。
   *
   * 刻意不截断成前缀：前缀相同的两个不同邮箱会撞名，切号时无法区分。
   * 邮箱已在 isValidEmail 里限长 254，这里不再受 MAX_LABEL_LENGTH 约束。
   */
  function emailToLabel(email) {
    if (!isValidEmail(email)) return '';
    return email.trim().toLowerCase();
  }

  /**
   * 从 URL 或裸 host 里安全取出 hostname。取不到就返回 ''，绝不抛。
   */
  function getHostname(input) {
    if (typeof input !== 'string') return '';
    const raw = input.trim();
    if (!raw) return '';

    if (raw.includes('://') || raw.startsWith('//')) {
      // 只认 http/https。否则 chrome://version 会被解析出 hostname "version"，
      // 让浏览器内部页面看起来像个正常站点。
      const normalized = raw.startsWith('//') ? 'http:' + raw : raw;
      if (!/^https?:\/\//i.test(normalized)) return '';
      try {
        return new URL(normalized).hostname.toLowerCase();
      } catch (err) {
        return '';
      }
    }

    const hostPart = raw.split('/')[0].split('?')[0].split('#')[0];
    // 形如 about:blank / mailto:x 的伪协议：冒号后面不是纯数字端口就不是 host
    if (/:[^0-9]/.test(hostPart)) return '';
    try {
      return new URL('http://' + hostPart).hostname.toLowerCase();
    } catch (err) {
      return normalizeDomain(hostPart.replace(/:\d+$/, ''));
    }
  }

  /**
   * URL / host -> 站点键（近似 eTLD+1）。
   * 例：https://www.example.co.uk/a/b -> example.co.uk
   *     https://a.b.example.com/x     -> example.com
   *     192.168.1.10 / localhost      -> 原样
   */
  function getSiteKey(input) {
    const host = normalizeDomain(getHostname(input));
    if (!host) return '';
    if (isIpHost(host)) return host;

    const labels = host.split('.').filter(Boolean);
    if (labels.length <= 2) return labels.join('.');

    const lastTwo = labels.slice(-2).join('.');
    if (MULTI_PART_SUFFIXES.has(lastTwo)) return labels.slice(-3).join('.');
    return lastTwo;
  }

  /** host 是否落在某个站点键之下（含其自身与所有子域）。 */
  function isHostInSite(host, siteKey) {
    const h = normalizeDomain(getHostname(host));
    const s = normalizeDomain(siteKey);
    if (!h || !s) return false;
    return h === s || h.endsWith('.' + s);
  }

  function isSameSite(a, b) {
    const ka = getSiteKey(a);
    const kb = getSiteKey(b);
    return Boolean(ka) && ka === kb;
  }

  /**
   * cookie 唯一键。storeId / partitionKey 都入键，
   * 否则同名 cookie 在不同 store（隐身、容器、CHIPS 分区）会互相覆盖。
   */
  function cookieKey(cookie) {
    if (!isPlainObject(cookie)) return '';
    return [
      cookie.storeId || '',
      cookie.partitionKey ? JSON.stringify(cookie.partitionKey) : '',
      cookie.domain || '',
      cookie.path || '/',
      cookie.name || ''
    ].join('|');
  }

  /** 按 cookieKey 去重，后者覆盖前者（保留先出现的位置）。 */
  function dedupeCookies(list) {
    const map = new Map();
    if (!Array.isArray(list)) return [];
    for (const cookie of list) {
      if (!isPlainObject(cookie)) continue;
      const key = cookieKey(cookie);
      if (!key) continue;
      map.set(key, cookie);
    }
    return Array.from(map.values());
  }

  /**
   * cookie 是否还值得恢复。
   * session cookie（无 expirationDate）永远可用；有过期时间的则要求尚未到期。
   */
  function isCookieUsable(cookie, nowMs) {
    if (!isPlainObject(cookie)) return false;
    if (typeof cookie.name !== 'string' || !cookie.name) return false;
    if (typeof cookie.domain !== 'string' || !cookie.domain) return false;
    if (typeof cookie.value !== 'string') return false;

    if (typeof cookie.expirationDate === 'number' && Number.isFinite(cookie.expirationDate)) {
      const now = typeof nowMs === 'number' ? nowMs : Date.now();
      if (cookie.expirationDate * 1000 <= now) return false;
    }
    return true;
  }

  /**
   * 从 cookie 反推一个可用的 url —— chrome.cookies.set / remove 只认 url + name，
   * 不认 domain + path，所以必须先拼回来。chip:
   * domain 带前导点时是域 cookie，不带时是 host-only cookie，两种都能拼出合法 url。
   */
  function cookieUrl(cookie) {
    if (!isPlainObject(cookie)) return '';
    const host = normalizeDomain(cookie.domain);
    if (!host) return '';
    const hostPart = host.includes(':') ? '[' + host + ']' : host;
    const path = typeof cookie.path === 'string' && cookie.path.startsWith('/') ? cookie.path : '/';
    const scheme = cookie.secure ? 'https' : 'http';
    return scheme + '://' + hostPart + path;
  }

  function normalizeSameSite(value) {
    if (typeof value !== 'string') return '';
    const lower = value.toLowerCase();
    if (lower === 'none') return 'no_restriction';
    return VALID_SAME_SITE.has(lower) ? lower : '';
  }

  /**
   * cookie -> chrome.cookies.set 的参数。
   *
   * 关键点：Cookies API 没有「这是 session cookie」这样的开关，
   * **不传** expirationDate 写进去的就是 session cookie。
   * 所以这里只在源 cookie 确实带 expirationDate 时才带上它。
   */
  function toSetDetails(cookie, storeId) {
    if (!isPlainObject(cookie)) return null;
    const url = cookieUrl(cookie);
    if (!url || typeof cookie.name !== 'string' || !cookie.name) return null;

    const details = {
      url: url,
      name: cookie.name,
      value: typeof cookie.value === 'string' ? cookie.value : '',
      secure: Boolean(cookie.secure),
      httpOnly: Boolean(cookie.httpOnly)
    };

    if (typeof cookie.path === 'string' && cookie.path.startsWith('/')) details.path = cookie.path;

    // host-only cookie（domain 不带前导点）不能显式传 domain：
    //   - url 已经确定了主机，传了反而可能被 Chrome 判为非法
    //   - 更要命的是 __Host- 前缀的 cookie 强制要求「无 Domain 属性」，
    //     传了 domain 会直接报 Failed to parse or set cookie
    // 域 cookie（domain 带前导点）才需要显式指定 domain 才能覆盖所有子域。
    const domain = typeof cookie.domain === 'string' ? cookie.domain : '';
    if (domain.startsWith('.')) details.domain = domain;

    const sameSite = normalizeSameSite(cookie.sameSite);
    if (sameSite) details.sameSite = sameSite;

    if (typeof cookie.expirationDate === 'number' && Number.isFinite(cookie.expirationDate)) {
      details.expirationDate = cookie.expirationDate;
    }
    if (cookie.partitionKey && isPlainObject(cookie.partitionKey)) {
      details.partitionKey = cookie.partitionKey;
    }
    if (typeof storeId === 'string' && storeId) details.storeId = storeId;

    return details;
  }

  function toRemoveDetails(cookie, storeId) {
    if (!isPlainObject(cookie)) return null;
    const url = cookieUrl(cookie);
    if (!url || typeof cookie.name !== 'string' || !cookie.name) return null;
    const details = { url: url, name: cookie.name };
    if (typeof storeId === 'string' && storeId) details.storeId = storeId;
    return details;
  }

  /** 切换前清理用：挑出属于该站点键（含所有子域）的 cookie。 */
  function filterCookiesBySite(list, siteKey) {
    if (!Array.isArray(list)) return [];
    const key = normalizeDomain(siteKey);
    if (!key) return [];
    return list.filter(function (cookie) {
      return isPlainObject(cookie) && isHostInSite(cookie.domain, key);
    });
  }

  function normalizeLabel(label, fallback) {
    const raw = typeof label === 'string' ? label.trim() : '';
    const backup = typeof fallback === 'string' ? fallback.trim() : '';
    const name = raw || backup || '未命名会话';
    // 邮箱豁免长度限制：卡到 60 字符会让长邮箱的两个账号变得无法区分
    if (isValidEmail(name)) return name.toLowerCase();
    return name.length > MAX_LABEL_LENGTH ? name.slice(0, MAX_LABEL_LENGTH) : name;
  }

  function makeProfileId(nowMs, randomValue) {
    const time = typeof nowMs === 'number' ? nowMs : Date.now();
    const rand = typeof randomValue === 'number' ? randomValue : Math.random();
    return 'p_' + time.toString(36) + '_' + Math.floor(rand * 0xffffff).toString(36);
  }

  /** 只保留 string -> string 的键值对，并丢弃原型污染键名。 */
  function sanitizeStringMap(raw) {
    const out = {};
    if (!isPlainObject(raw)) return out;
    for (const key of Object.keys(raw)) {
      if (isDangerousKey(key)) continue;
      if (typeof raw[key] === 'string') out[key] = raw[key];
    }
    return out;
  }

  /**
   * 规范化 web storage 快照，结构为：
   *   { "https://example.com": { local: {k:v}, session: {k:v} } }
   * 空的原声（local + session 都空）会被整条丢弃，避免存一堆空壳。
   */
  function sanitizeStorageBag(raw) {
    const out = {};
    if (!isPlainObject(raw)) return out;
    for (const origin of Object.keys(raw)) {
      if (isDangerousKey(origin)) continue;
      const entry = raw[origin];
      if (!isPlainObject(entry)) continue;
      const local = sanitizeStringMap(entry.local);
      const session = sanitizeStringMap(entry.session);
      if (!Object.keys(local).length && !Object.keys(session).length) continue;
      out[origin] = { local: local, session: session };
    }
    return out;
  }

  function cloneProfile(profile) {
    if (!isPlainObject(profile)) return null;
    // 删除标记只保留合并用的字段，不能在读取时变成空白账号。
    if (profile.deleted === true) {
      return makeTombstone({
        id: typeof profile.id === 'string' ? profile.id : '',
        accountEmail: isValidEmail(profile.accountEmail) ? profile.accountEmail.trim().toLowerCase() : '',
        site: getSiteKey(profile.site)
      }, entryTimestamp(profile));
    }
    const cookies = Array.isArray(profile.cookies)
      ? profile.cookies.filter(isPlainObject).map(function (c) { return Object.assign({}, c); })
      : [];
    const storages = sanitizeStorageBag(profile.storages);
    return {
      id: typeof profile.id === 'string' ? profile.id : '',
      label: typeof profile.label === 'string' ? profile.label : '',
      accountEmail: isValidEmail(profile.accountEmail) ? profile.accountEmail.trim().toLowerCase() : '',
      // 从原插件导入时留下的原始标识，导出兼容格式时原样带回
      sourceSignature: typeof profile.sourceSignature === 'string' ? profile.sourceSignature : '',
      sourceOriginUrl: typeof profile.sourceOriginUrl === 'string' ? profile.sourceOriginUrl : '',
      site: getSiteKey(profile.site),
      createdAt: typeof profile.createdAt === 'number' ? profile.createdAt : 0,
      updatedAt: typeof profile.updatedAt === 'number' ? profile.updatedAt : 0,
      cookies: cookies,
      storages: storages,
      stats: {
        cookieCount: cookies.length,
        originCount: Object.keys(storages).length
      }
    };
  }

  /** bySite 的深拷贝 + 规范化。读 chrome.storage / 导入 / 导出前都过一遍。 */
  function cloneBySite(bySite) {
    const out = {};
    if (!isPlainObject(bySite)) return out;
    for (const site of Object.keys(bySite)) {
      if (isDangerousKey(site)) continue;
      const list = Array.isArray(bySite[site]) ? bySite[site] : [];
      const kept = [];
      for (const raw of list) {
        const profile = cloneProfile(raw);
        if (profile && profile.id) kept.push(profile);
      }
      if (kept.length) out[site] = kept;
    }
    return out;
  }

  /** 同步用户名的规范化：去空白、小写、限长。用户名与密码共同决定空间和密钥。 */
  function normalizeSyncName(value) {
    if (typeof value !== 'string') return '';
    return value.trim().toLowerCase().slice(0, 64);
  }

  /** 默认设置。同步会在后台传数据，默认关闭更安全。 */
  function defaultSettings() {
    return {
      uiMode: 'sidepanel', // sidepanel | popup
      sync: { enabled: false, name: 'default', url: '', spaceId: '', healthMinutes: 5 }
    };
  }

  /** 界面打开方式白名单：侧边栏（默认）或标准 action popup。 */
  function isUiMode(value) {
    return value === 'sidepanel' || value === 'popup';
  }

  /** 设置的净化：只认白名单里的字段，其余一律回落到默认值。 */
  function sanitizeSettings(raw) {
    const out = defaultSettings();
    if (!isPlainObject(raw)) return out;
    if (isUiMode(raw.uiMode)) out.uiMode = raw.uiMode;

    // 同步配置。注意**凭据不在这里** —— settings 会被导出进 JSON 文件，
    // 而凭据等于解密密钥，绝不能让它在导出文件里溜出去。凭据单独存。
    const sync = isPlainObject(raw.sync) ? raw.sync : {};
    out.sync = {
      enabled: sync.enabled === true,
      healthMinutes: HEALTH_MINUTES.includes(sync.healthMinutes) ? sync.healthMinutes : out.sync.healthMinutes,
      name: normalizeSyncName(sync.name) || 'default',
      url: typeof sync.url === 'string' ? sync.url.trim().slice(0, 500) : '',
      spaceId: typeof sync.spaceId === 'string' ? sync.spaceId.trim().slice(0, 128) : ''
    };
    return out;
  }

  // ───────────────── 端到端加密同步 ─────────────────
  //
  // 模型：云端是**纯中转**，没有注册/登录/用户表。
  // 用户名和密码由用户设置，知道两者才能同步、不知道就不能。
  //
  //   name（用户名）+ credential（密码） ──SHA-256──────► spaceId   发给服务端当分区键；原文不出本机
  //                                      └─PBKDF2(200k)─► AES-GCM 密钥   只在本机内存，永不上传
  //
  // 用户名也会进入派生输入：只有「用户名 + 密码」都对得上，才能得到同一个 spaceId
  // 并解出同一份密文。服务端仍然只看到不透明的 spaceId，不知道用户名是什么。
  //
  // 所以服务端拿到的只有：一个不可反推的 ID、版本号、密文长度。
  // cookie 值、邮箱、有几个账号 —— 服务端一概看不到。
  //
  // **代价**：忘记用户名或密码 = 数据永久打不开（密钥不可恢复）。这是端到端
  // 加密的必然结果，UI 上必须提醒用户保管好。

  /** PBKDF2 的固定盐。盐的作用是防彩虹表；输入本身已混合用户名与密码，
   *  固定盐保证「同一用户名 + 同一密码」在多台设备上派生出同一把密钥。 */
  const SYNC_SALT = 'cookieswapper-sync-v2';
  const SYNC_PBKDF2_ITERATIONS = 200000;

  /** 用户名 + 密码 -> 派生输入。用 JSON 数组拼接，避免分隔符歧义。 */
  function syncScopeSecret(name, credential) {
    const normalizedName = normalizeSyncName(name);
    if (!normalizedName) return '';
    if (typeof credential !== 'string' || !credential) return '';
    return 'cookieswapper-sync-v2\n' + JSON.stringify([normalizedName, credential]);
  }

  function haveWebCrypto() {
    return typeof crypto !== 'undefined' && crypto.subtle && typeof crypto.getRandomValues === 'function';
  }

  function bytesToHex(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i += 1) {
      out += bytes[i].toString(16).padStart(2, '0');
    }
    return out;
  }

  function hexToBytes(hex) {
    if (typeof hex !== 'string' || hex.length % 2 !== 0 || /[^0-9a-f]/i.test(hex)) return null;
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i += 1) {
      out[i] = parseInt(hex.substr(i * 2, 2), 16);
    }
    return out;
  }

  /**
   * 生成一个高熵凭据（默认用法）。
   *
   * 用 getRandomValues 而不是 Math.random —— 后者不是密码学安全的，
   * 猜中凭据就等于拿到全部账号。32 字节 base64url ≈ 43 字符，熵足够。
   */
  function generateCredential() {
    if (!haveWebCrypto()) return '';
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    // base64url：避免 + / = 在 URL、shell、聊天工具里被转义或截断
    let bin = '';
    for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  /** 用户名 + 密码 -> 空间 ID（发给服务端的那个）。SHA-256 十六进制，不可反推。 */
  async function deriveSpaceId(name, credential) {
    const secret = syncScopeSecret(name, credential);
    if (!secret) return '';
    if (!haveWebCrypto()) return '';
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
    return bytesToHex(new Uint8Array(digest));
  }

  /** 用户名 + 密码 -> AES-GCM-256 密钥。**只在本机内存里用，绝不上传。** */
  async function deriveKey(name, credential) {
    const secret = syncScopeSecret(name, credential);
    if (!secret) return null;
    if (!haveWebCrypto()) return null;
    const base = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(secret), 'PBKDF2', false, ['deriveKey']
    );
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: new TextEncoder().encode(SYNC_SALT),
        iterations: SYNC_PBKDF2_ITERATIONS, hash: 'SHA-256' },
      base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
    );
  }

  /**
   * 加密任意可 JSON 序列化的载荷。
   * 输出是 base64(IV || 密文) —— IV 随密文一起走，解密方不必另外保存。
   */
  async function encryptPayload(name, credential, payload) {
    const key = await deriveKey(name, credential);
    if (!key) return '';
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plaintext = new TextEncoder().encode(JSON.stringify(payload));
    const cipher = new Uint8Array(
      await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, plaintext)
    );
    const packed = new Uint8Array(iv.length + cipher.length);
    packed.set(iv, 0);
    packed.set(cipher, iv.length);
    let bin = '';
    for (let i = 0; i < packed.length; i += 1) bin += String.fromCharCode(packed[i]);
    return btoa(bin);
  }

  /**
   * 解密。用户名或密码不对、密文被篡改、格式损坏都会返回 null ——
   * **不抛异常**，让调用方能从容处理「另一台设备用了不同凭据」这种情况。
   */
  async function decryptPayload(name, credential, packedBase64) {
    if (typeof packedBase64 !== 'string' || !packedBase64) return null;
    const key = await deriveKey(name, credential);
    if (!key) return null;

    let packed = null;
    try {
      const bin = atob(packedBase64);
      packed = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) packed[i] = bin.charCodeAt(i);
    } catch (err) {
      return null;
    }
    // AES-GCM 的 IV 是 12 字节，短于这个长度说明不是我们产出的格式
    if (packed.length <= 12) return null;

    try {
      const plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: packed.slice(0, 12) }, key, packed.slice(12)
      );
      return JSON.parse(new TextDecoder().decode(plain));
    } catch (err) {
      // 认证标签校验失败：凭据不对或密文被改
      return null;
    }
  }

  // ───────────────── 同步合并 ─────────────────

  /**
   * 删除的**墓碑**。同步里不能直接删条目 ——
   * 否则「A 设备删除 → 上传 → B 设备不知道 → 下次同步按新者胜又把 B 的副本传回来」，
   * 删掉的账号会自己复活。留个带时间戳的墓碑，让「删除」这个事实也能参与比较。
   */
  const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 天后可安全清理

  function makeTombstone(profile, nowMs) {
    const now = typeof nowMs === 'number' ? nowMs : Date.now();
    return {
      id: (profile && profile.id) || '',
      accountEmail: (profile && profile.accountEmail) || '',
      site: (profile && profile.site) || '',
      updatedAt: now,
      deleted: true
    };
  }

  /** 条目在合并里的时间戳：墓碑与正常条目都看 updatedAt。 */
  function entryTimestamp(entry) {
    return isPlainObject(entry) && typeof entry.updatedAt === 'number' && entry.updatedAt > 0
      ? entry.updatedAt
      : 0;
  }

  /**
   * 逐条按 updatedAt 新者胜，合并本地与远端的 bySite。
   *
   * 返回 { bySite, changed }：bySite 是合并结果（含墓碑），
   * changed 表示「本地是否变了」—— 调用方据此决定要不要回写本地存储。
   *
   * 墓碑来自远端时要写进结果里（否则下次又复活），但**不参与 UI 展示**；
   * 呈现层调用 filterTombstones 过滤即可。
   */
  function mergeProfilesByTime(localBySite, remoteBySite) {
    const local = isPlainObject(localBySite) ? localBySite : {};
    const remote = isPlainObject(remoteBySite) ? remoteBySite : {};
    const result = {};
    let changed = false;

    // 先把本地原样搬进来（深拷贝，避免合并过程改到调用方的数据）
    for (const site of Object.keys(local)) {
      if (isDangerousKey(site)) continue;
      const list = Array.isArray(local[site]) ? local[site] : [];
      result[site] = list.map(function (p) { return JSON.parse(JSON.stringify(p)); });
    }

    for (const site of Object.keys(remote)) {
      if (isDangerousKey(site)) continue;
      const incoming = Array.isArray(remote[site]) ? remote[site] : [];
      if (!result[site]) result[site] = [];

      for (const remoteEntry of incoming) {
        if (!isPlainObject(remoteEntry) || !remoteEntry.id) continue;

        // 按 id 找本地对应条目；找不到再按邮箱找（跨设备 id 可能不同 ——
        // 比如邮箱列表导入的占位账号 id 是 (站点, 邮箱) 派生的，但手存的不是）
        const remoteEmail = isValidEmail(remoteEntry.accountEmail)
          ? remoteEntry.accountEmail.trim().toLowerCase() : '';
        const localIndex = result[site].findIndex(function (p) {
          if (!isPlainObject(p)) return false;
          if (p.id === remoteEntry.id) return true;
          if (!remoteEmail) return false;
          const localEmail = isValidEmail(p.accountEmail) ? p.accountEmail.trim().toLowerCase() : '';
          return localEmail && localEmail === remoteEmail;
        });

        const remoteTime = entryTimestamp(remoteEntry);

        if (localIndex === -1) {
          // 本地没有 → 取远端的（含墓碑，让删除也能传播过来）
          result[site].push(JSON.parse(JSON.stringify(remoteEntry)));
          changed = true;
          continue;
        }

        const localEntry = result[site][localIndex];
        const localTime = entryTimestamp(localEntry);
        // 同毫秒先保留删除。其余平局以已提交的云端版本为准，避免双方反复覆盖。
        if (remoteTime === localTime) {
          if (localEntry.deleted === true && remoteEntry.deleted !== true) continue;
          if (JSON.stringify(localEntry) === JSON.stringify(remoteEntry)) continue;
        }
        if (remoteTime >= localTime) {
          result[site][localIndex] = JSON.parse(JSON.stringify(remoteEntry));
          changed = true;
        }
      }

      if (!result[site].length) delete result[site];
    }

    return { bySite: result, changed: changed };
  }

  /** 去掉墓碑，供 UI 渲染使用（墓碑只是同步用的标记）。 */
  function filterTombstones(bySite) {
    const out = {};
    if (!isPlainObject(bySite)) return out;
    for (const site of Object.keys(bySite)) {
      if (isDangerousKey(site)) continue;
      const list = Array.isArray(bySite[site]) ? bySite[site] : [];
      const kept = list.filter(function (p) { return isPlainObject(p) && p.deleted !== true; });
      if (kept.length) out[site] = kept;
    }
    return out;
  }

  /** 只统计快照里的记录，不判断站点是否仍认可登录态。 */
  function summarizeSites(bySite) {
    const totals = { accounts: 0, withCookies: 0, cookies: 0 };
    const sites = [];
    for (const [site, profiles] of Object.entries(filterTombstones(bySite))) {
      const row = { site: site, accounts: profiles.length, withCookies: 0, cookies: 0 };
      for (const profile of profiles) {
        const count = Array.isArray(profile.cookies) ? profile.cookies.length : 0;
        if (count) row.withCookies++;
        row.cookies += count;
      }
      totals.accounts += row.accounts;
      totals.withCookies += row.withCookies;
      totals.cookies += row.cookies;
      sites.push(row);
    }
    sites.sort(function (a, b) { return b.accounts - a.accounts || a.site.localeCompare(b.site); });
    return { totals: totals, sites: sites };
  }

  /** 清理过期墓碑：太老的墓碑留着没有意义，还会让载荷越来越大。 */
  function pruneTombstones(bySite, nowMs) {
    const now = typeof nowMs === 'number' ? nowMs : Date.now();
    const out = {};
    if (!isPlainObject(bySite)) return out;
    for (const site of Object.keys(bySite)) {
      if (isDangerousKey(site)) continue;
      const list = Array.isArray(bySite[site]) ? bySite[site] : [];
      const kept = list.filter(function (p) {
        if (!isPlainObject(p)) return false;
        if (p.deleted !== true) return true;
        return now - entryTimestamp(p) < TOMBSTONE_TTL_MS;
      });
      if (kept.length) out[site] = kept;
    }
    return out;
  }

  function parseStoredState(raw) {
    if (!isPlainObject(raw)) {
      return { version: SCHEMA_VERSION, bySite: {}, settings: defaultSettings() };
    }
    return {
      version: SCHEMA_VERSION,
      bySite: cloneBySite(raw.bySite),
      settings: sanitizeSettings(raw.settings)
    };
  }

  function createProfile(options) {
    const opts = isPlainObject(options) ? options : {};
    const now = typeof opts.now === 'number' ? opts.now : Date.now();

    const cookies = dedupeCookies(opts.cookies).filter(function (c) { return isCookieUsable(c, now); });
    const storages = sanitizeStorageBag(opts.storages);

    // 命名优先级：用户手填 > 自动识别出的登录邮箱 > 调用方给的兜底（通常是域名）
    const email = isValidEmail(opts.email) ? opts.email.trim().toLowerCase() : '';
    const fromEmail = emailToLabel(email);
    const label = normalizeLabel(opts.label, fromEmail || opts.fallbackLabel);

    return {
      id: typeof opts.id === 'string' && opts.id ? opts.id : makeProfileId(now, opts.randomValue),
      label: label,
      // 记下识别到的账号，便于 UI 展示与后续按账号匹配
      accountEmail: email,
      sourceSignature: typeof opts.sourceSignature === 'string' ? opts.sourceSignature : '',
      sourceOriginUrl: typeof opts.sourceOriginUrl === 'string' ? opts.sourceOriginUrl : '',
      site: getSiteKey(opts.site),
      createdAt: typeof opts.createdAt === 'number' ? opts.createdAt : now,
      updatedAt: now,
      cookies: cookies,
      storages: storages,
      stats: {
        cookieCount: cookies.length,
        originCount: Object.keys(storages).length
      }
    };
  }

  /**
   * 把新会话放进站点桶，并处理「同一账号」的覆盖。
   *
   * 覆盖规则按优先级：
   *   1. accountEmail 相同（识别出的登录账号一致）→ 视为同一账号，覆盖
   *   2. id 相同 → 同一条记录的更新，覆盖
   *   3. label 相同且都没邮箱 → 按名字去重，避免重复点保存堆积同名条目
   *
   * 只填了名字、没识别到邮箱的会话不会被有邮箱的会话覆盖 —— 那可能是用户
   * 手动命名的另一个账号。返回是否发生了覆盖，供调用方提示用户。
   */
  function upsertProfile(list, profile) {
    const bucket = Array.isArray(list) ? list.slice() : [];
    if (!isPlainObject(profile) || !profile.id) {
      return { list: bucket, replaced: false };
    }

    const email = isValidEmail(profile.accountEmail) ? profile.accountEmail.trim().toLowerCase() : '';
    const label = typeof profile.label === 'string' ? profile.label : '';

    const index = bucket.findIndex(function (existing) {
      if (!isPlainObject(existing)) return false;
      if (existing.id === profile.id) return true;

      const existingEmail = isValidEmail(existing.accountEmail)
        ? existing.accountEmail.trim().toLowerCase()
        : '';
      if (email && existingEmail && email === existingEmail) return true;
      if (email && !existingEmail) return false;

      // 双方都没有邮箱时，才退化为按名字判断
      if (!email && !existingEmail && label && existing.label === label) return true;
      return false;
    });

    if (index >= 0) {
      const previous = bucket[index];
      // 用户重新添加已删除的账号时，删除标记没有可继承的快照字段。
      if (previous.deleted === true) {
        bucket[index] = profile;
        return { list: bucket, replaced: true, replacedId: previous.id };
      }

      // **纯占位账号不得覆盖已有登录态。**
      //
      // 占位账号（导入邮箱列表造的，没 cookie 没网页存储）和真实已保存的会话
      // 可能撞同一个邮箱。如果放任它覆盖，就会出现「导入一批邮箱 → 已登录账号的
      // 几十个 cookie 被一个空条目抹掉」，而且用户完全看不出发生了什么。
      //
      // 反过来是允许的：真实会话覆盖占位账号，那正是「登录后补 cookie」的正常流程。
      // 所以这里只在**新条目什么都没带、旧条目的东西又更多**时保留旧的。
      const incomingEmpty = !profile.cookies.length && !Object.keys(profile.storages || {}).length;
      const previousHasData = previous.cookies.length > 0 || Object.keys(previous.storages || {}).length > 0;
      if (incomingEmpty && previousHasData) {
        // 什么都不改，只报「已存在」让调用方知道这条被跳过了
        return { list: bucket, replaced: true, skippedEmpty: true, replacedId: previous.id };
      }

      // 覆盖时保留原 createdAt，让「什么时候加进来的」保持有意义。
      // 原插件的签名也一并留着，否则再导出成兼容格式时会退化成占位签名。
      const merged = Object.assign({}, profile, {
        createdAt: typeof previous.createdAt === 'number' ? previous.createdAt : profile.createdAt,
        sourceSignature: profile.sourceSignature || previous.sourceSignature || '',
        sourceOriginUrl: profile.sourceOriginUrl || previous.sourceOriginUrl || ''
      });
      bucket[index] = merged;
      return { list: bucket, replaced: true, replacedId: previous.id };
    }

    bucket.push(profile);
    return { list: bucket, replaced: false };
  }

  /**
   * cookie 名是否像「会话 / 身份」cookie。
   *
   * 纯启发式，不针对任何具体站点：只看名字里有没有会话、令牌、账号之类的词。
   * 用来在比较当前浏览器 cookie 与已保存快照时，识别真正能区分账号的
   * cookie，避免被语言、主题、统计类 cookie 的相同值误导。
   */
  const IDENTITY_COOKIE_NAME_RE = /(sess|jsession|phpsess|sid|auth|token|login|logged|remember|ticket|jwt|cred|credential)/i;
  const IDENTITY_USER_COOKIE_RE = /(?:^|[._-])(?:user|username|userid|user_id|user_session|uid|account|account_id|accountid)$/i;

  function isIdentityCookieName(name) {
    if (typeof name !== 'string' || !name) return false;
    return IDENTITY_COOKIE_NAME_RE.test(name) || IDENTITY_USER_COOKIE_RE.test(name);
  }

  /**
   * 把 cookie 列表折叠成 key -> { name, value } 映射。
   * 只保留仍可用且值非空的 cookie：空值 cookie 往往是开关/占位，拿来匹配会误判。
   */
  function cookieValueMap(cookies, nowMs) {
    const map = new Map();
    for (const cookie of dedupeCookies(cookies)) {
      if (!isCookieUsable(cookie, nowMs)) continue;
      const key = cookieKey(cookie);
      const value = typeof cookie.value === 'string' ? cookie.value : '';
      if (!key || !value) continue;
      map.set(key, { name: cookie.name || '', value: value });
    }
    return map;
  }

  /**
   * 在当前浏览器 cookie 与已保存会话之间找「同一个登录会话」。
   *
   * 返回最匹配的会话摘要（{ profileId, label, accountEmail }），找不到返回 null。
   * 判定保守优先，宁可漏认也不误认而覆盖错账号：
   *   1. 若快照里有名字像身份 cookie 的条目，要求至少一个同名同域的 key
   *      与当前值完全一致，且一致的条数严格多于同 key 但值不同的身份
   *      cookie 条数（允许站点轮换个别会话 cookie，同时其它身份 cookie
   *      保持不变；但 CSRF 令牌这类共享 cookie 不能抵消会话 cookie 冲突）；
   *   2. 若快照里完全没有像身份 cookie 的条目，则要求至少一个 key+value
   *      完全一致、不存在同 key 不同值的冲突，且整体 Jaccard 相似度 >= 0.5；
   *   3. 多条候选时取分数最高者，分数相同取最近更新的。
   *
   * 局限：这是根据 cookie 快照做的启发式判断。如果站点每次都轮换唯一的
   * 身份 cookie，或把登录态只放在 localStorage，就可能识别不出来。
   */
  function matchCurrentProfile(profiles, currentCookies, nowMs) {
    const now = typeof nowMs === 'number' ? nowMs : Date.now();
    const list = Array.isArray(profiles) ? profiles : [];
    const current = cookieValueMap(currentCookies, now);
    if (!current.size) return null;

    let best = null;
    for (const profile of list) {
      if (!isPlainObject(profile) || profile.deleted === true) continue;
      if (!Array.isArray(profile.cookies) || !profile.cookies.length) continue;

      const saved = cookieValueMap(profile.cookies, now);
      if (!saved.size) continue;

      let same = 0;
      let changed = 0;
      let identitySame = 0;
      let identityChanged = 0;
      let savedHasIdentity = false;

      for (const entry of saved) {
        const key = entry[0];
        const cookie = entry[1];
        const identity = isIdentityCookieName(cookie.name);
        if (identity) savedHasIdentity = true;

        const live = current.get(key);
        if (!live) continue;
        const equal = live.value === cookie.value;
        if (equal) same += 1;
        else changed += 1;
        if (identity) {
          if (equal) identitySame += 1;
          else identityChanged += 1;
        }
      }

      const unionTokens = saved.size + current.size - same;
      const jaccard = unionTokens > 0 ? same / unionTokens : 0;

      const matched = savedHasIdentity
        ? identitySame > identityChanged
        : same > 0 && changed === 0 && jaccard >= 0.5;
      if (!matched) continue;

      const score = identitySame * 1000000 + same * 1000 + Math.round(jaccard * 999);
      const updatedAt = typeof profile.updatedAt === 'number' ? profile.updatedAt : 0;
      if (!best || score > best.score || (score === best.score && updatedAt > best.updatedAt)) {
        best = {
          profileId: profile.id,
          label: profile.label || '',
          accountEmail: profile.accountEmail || '',
          score: score,
          updatedAt: updatedAt
        };
      }
    }

    if (!best) return null;
    return {
      profileId: best.profileId,
      label: best.label,
      accountEmail: best.accountEmail
    };
  }

  // 自动保存比列表的「当前会话」提示更严格。只比较保活网址能用的身份
  // Cookie，忽略防伪令牌和通用登录标记，拒绝缺失、冲突和多账号重合。
  function matchRenewalProfile(profiles, cookies, url, now = Date.now()) {
    const { hostname, protocol, pathname } = new URL(url);
    function identity(c) {
      if (!c.value || !isIdentityCookieName(c.name) || /csrf|xsrf|logged|^login$/i.test(c.name)) return false;
      if (c.partitionKey || (c.secure && protocol !== 'https:')) return false;
      const domain = normalizeDomain(c.domain);
      if (hostname !== domain && (c.hostOnly || !hostname.endsWith('.' + domain))) return false;
      const path = c.path || '/';
      return pathname === path || pathname.startsWith(path.endsWith('/') ? path : path + '/');
    }
    const live = cookieValueMap(cookies.filter(identity), now);
    if (!live.size) return null;
    const matches = profiles.filter(function (profile) {
      if (!profile.id || profile.deleted || !Array.isArray(profile.cookies)) return false;
      const saved = profile.cookies.filter(identity);
      return saved.length === live.size && saved.every(function (cookie) {
        return isCookieUsable(cookie, now) && live.get(cookieKey(cookie))?.value === cookie.value;
      });
    });
    return matches.length === 1 ? matches[0] : null;
  }

  // 只记录浏览器收到的有效期。保留原有值和安全属性，不新增 Cookie 或修改网页存储。
  function saveCookieExpirations(profile, cookies, now = Date.now()) {
    const live = new Map(cookies.map(c => [cookieKey(c), c]));
    let changed = false;
    for (const saved of profile.cookies) {
      const current = live.get(cookieKey(saved));
      if (!current || !saved.value || saved.value !== current.value || saved.partitionKey) continue;
      if (!isCookieUsable(saved, now) || !isCookieUsable(current, now)) continue;
      if (!Number.isFinite(saved.expirationDate) || !Number.isFinite(current.expirationDate)) continue;
      if (saved.expirationDate === current.expirationDate) continue;
      if (['hostOnly', 'secure', 'httpOnly', 'sameSite', 'session'].some(k => saved[k] !== current[k])) continue;
      saved.expirationDate = current.expirationDate;
      changed = true;
    }
    if (changed) profile.updatedAt = now;
    return changed;
  }

  /**
   * 导入合并。mode = 'merge'（按 id 覆盖同 id 的旧会话）或 'replace'（整体替换）。
   * 返回 { bySite, imported: [{site, id}] } —— 结果是新对象，不改动入参。
   */
  function mergeProfiles(existingBySite, incomingBySite, mode) {
    const replace = mode === 'replace';
    const result = replace ? {} : cloneBySite(existingBySite);
    const incoming = isPlainObject(incomingBySite) ? incomingBySite : {};
    const imported = [];

    for (const site of Object.keys(incoming)) {
      if (isDangerousKey(site)) continue;
      const list = incoming[site];
      if (!Array.isArray(list)) continue;

      if (!Array.isArray(result[site])) result[site] = [];
      for (const raw of list) {
        const profile = cloneProfile(raw);
        if (!profile || !profile.id) continue;
        const bucket = result[site];
        // 复用 upsert 的覆盖规则：同邮箱视为同一账号，避免重复导入堆出多条
        const outcome = upsertProfile(bucket, profile);
        result[site] = outcome.list;
        imported.push({
          site: site,
          id: profile.id,
          replaced: outcome.replaced,
          // 占位账号撞上已有登录态、被主动跳过的情况，上层要能如实告知用户
          skippedEmpty: Boolean(outcome.skippedEmpty)
        });
      }
      if (!result[site].length) delete result[site];
    }

    return { bySite: result, imported: imported };
  }

  function buildExportPayload(bySite, nowMs) {
    const time = typeof nowMs === 'number' ? nowMs : Date.now();
    return {
      app: APP_ID,
      version: SCHEMA_VERSION,
      exportedAt: new Date(time).toISOString(),
      exportedAtMs: time,
      bySite: cloneBySite(bySite)
    };
  }

  // ─────────────────── 兼容原版 cookieswapper.aminox.dev 的导出格式 ───────────────────
  //
  // 原格式与我们的差异：
  //   顶层     { version, exportedAt(ms 数字), state.domains }  vs  { app, version, bySite }
  //   站点桶   domains[域名].entries[]                          vs  bySite[域名][]
  //   网页存储 entry.siteData.{origin,localStorage,sessionStorage}
  //            vs  storages[origin].{local,session}
  //   cookie   字段名基本一致（都是 chrome.cookies.Cookie）
  //
  // 重叠字段用 siteData 的 origin；cookie 的 hostOnly 我们不需要（domain 带前导点已能表达）。

  function isForeignExport(data) {
    return isPlainObject(data) &&
      isPlainObject(data.state) &&
      isPlainObject(data.state.domains);
  }

  /** 原格式 -> 内部结构。不去校验 signature（那是原插件的内部校验，我们解不出来）。 */
  function fromForeignExport(data) {
    const bySite = {};
    const domains = data.state.domains;

    for (const site of Object.keys(domains)) {
      if (isDangerousKey(site)) continue;
      const bucket = domains[site];
      const entries = isPlainObject(bucket) && Array.isArray(bucket.entries) ? bucket.entries : [];
      const kept = [];

      for (const entry of entries) {
        if (!isPlainObject(entry)) continue;

        const siteData = isPlainObject(entry.siteData) ? entry.siteData : {};
        const origin = typeof siteData.origin === 'string' ? siteData.origin : '';
        const storages = {};
        if (origin) {
          storages[origin] = {
            local: siteData.localStorage,
            session: siteData.sessionStorage
          };
        }

        const rawLabel = typeof entry.label === 'string' ? entry.label : '';
        const profile = sanitizeImportedProfile({
          id: entry.id,
          label: rawLabel,
          // 原插件习惯把邮箱当 label，这里顺带认出来
          accountEmail: isValidEmail(rawLabel) ? rawLabel : '',
          site: site,
          createdAt: entry.createdAt,
          updatedAt: entry.createdAt,
          cookies: entry.cookies,
          storages: storages,
          sourceSignature: typeof entry.signature === 'string' ? entry.signature : '',
          sourceOriginUrl: typeof entry.originUrl === 'string' ? entry.originUrl : ''
        }, site);

        // 与自家格式走同一套判定：有邮箱（占位账号）或有可恢复内容都收
        if (isImportableProfile(profile)) kept.push(profile);
      }
      if (kept.length) bySite[site] = kept;
    }

    return bySite;
  }

  /** 内部结构 -> 原格式。signature 优先沿用导入时保留的，否则生成占位。 */
  function toForeignExport(bySite, nowMs) {
    const time = typeof nowMs === 'number' ? nowMs : Date.now();
    const domains = {};
    const clean = cloneBySite(bySite);

    for (const site of Object.keys(clean)) {
      const entries = clean[site].map(function (profile) {
        const origins = Object.keys(profile.storages);
        const primary = origins[0] || '';
        const bag = profile.storages[primary] || { local: {}, session: {} };
        // 注意：签名里的长度要按**导出后**的 cookie 形状算，不能用内部 cookie，
        // 否则数字与导出内容对不上。
        const cookies = profile.cookies.map(toForeignCookie).filter(Boolean);

        return {
          id: profile.id,
          label: profile.label,
          source: 'manual',
          createdAt: profile.createdAt,
          signature: profile.sourceSignature || makePlaceholderSignature(profile.id, cookies),
          cookies: cookies,
          siteData: {
            origin: primary,
            localStorage: bag.local || {},
            sessionStorage: bag.session || {}
          },
          originUrl: profile.sourceOriginUrl || primary
        };
      });
      domains[site] = { entries: entries };
    }

    return {
      version: 1,
      exportedAt: time,
      state: { domains: domains }
    };
  }

  /**
   * 生成一个形状相同的占位签名。
   *
   * 注意：**我们无法复现原插件的签名算法**（它对 export 文件里的条目做校验，
   * 加了盐，试过多种 md5 组合都不匹配）。所以这个占位值只保证格式一致，
   * 不保证原插件会接受。从原插件导入的条目会原样保留其签名，那部分是可往返的。
   * 我们把长度写进签名，便于识别这是本地生成的。
   */
  function makePlaceholderSignature(id, cookies) {
    const seed = String(id || '');
    let hash = 0;
    for (let i = 0; i < seed.length; i += 1) {
      hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
    }
    // 把长度做成 32 位十六进制，凑够与原版一致的 <32 hex>:<len> 形状
    const left = (hash.toString(16) + hash.toString(16)).slice(0, 32).padEnd(32, '0');
    return left + ':' + JSON.stringify(cookies || []).length;
  }

  function toForeignCookie(cookie) {
    if (!isPlainObject(cookie)) return null;
    const out = {
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: cookie.path || '/',
      hostOnly: typeof cookie.hostOnly === 'boolean'
        ? cookie.hostOnly
        : !String(cookie.domain || '').startsWith('.'),
      secure: Boolean(cookie.secure),
      httpOnly: Boolean(cookie.httpOnly)
    };
    if (cookie.sameSite) out.sameSite = cookie.sameSite;
    if (typeof cookie.expirationDate === 'number') out.expirationDate = cookie.expirationDate;
    if (cookie.storeId) out.storeId = cookie.storeId;
    if (cookie.partitionKey) out.partitionKey = cookie.partitionKey;
    return out;
  }

  /**
   * 一条导入条目是否值得保留。
   *
   * 三条导入路径（本扩展格式、原版兼容格式、邮箱列表）必须用**同一套判定**，
   * 否则会出现「同一种数据在某个入口被静默丢掉」的怪现象 ——
   * 这两处历史上就靠注释里写「保持一致」来维持，改一处忘另一处是必然。
   *
   * 旧判定是「必须有 cookie 或 storage」，它假设了「会话 = 一份可恢复的登录态」。
   * 现在用户还要拿列表当**账号名册**用（先登记邮箱占位，之后再登录补 cookie），
   * 所以「有可标识的账号」本身就算数。
   *
   * 放宽的同时不能把垃圾收进来，因此只认这些：
   *   - 有合法邮箱（占位账号的意义所在），或
   *   - 有 cookie / 有网页存储（有可恢复内容）
   * 三者皆无才是真垃圾。
   */
  function isImportableProfile(profile) {
    if (!isPlainObject(profile)) return false;
    if (isValidEmail(profile.accountEmail)) return true;
    if (Array.isArray(profile.cookies) && profile.cookies.length) return true;
    if (isPlainObject(profile.storages) && Object.keys(profile.storages).length) return true;
    return false;
  }

  function sanitizeImportedProfile(raw, siteKey) {
    if (!isPlainObject(raw)) return null;
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (!id) return null;

    const now = Date.now();
    const cookies = Array.isArray(raw.cookies)
      ? dedupeCookies(raw.cookies).filter(function (c) { return isCookieUsable(c, now); })
      : [];
    const storages = sanitizeStorageBag(raw.storages);

    // label 若本身就是邮箱（原插件的做法），顺带当作账号标识，
    // 这样导入后能立刻享受「同邮箱覆盖」而不是堆成重复条目。
    const labelEmail = isValidEmail(raw.label) ? raw.label.trim().toLowerCase() : '';
    const explicitEmail = isValidEmail(raw.accountEmail) ? raw.accountEmail.trim().toLowerCase() : '';

    return {
      id: id,
      label: normalizeLabel(raw.label, siteKey),
      accountEmail: explicitEmail || labelEmail,
      sourceSignature: typeof raw.sourceSignature === 'string' ? raw.sourceSignature : '',
      sourceOriginUrl: typeof raw.sourceOriginUrl === 'string' ? raw.sourceOriginUrl : '',
      site: getSiteKey(raw.site) || getSiteKey(siteKey),
      createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : now,
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : now,
      cookies: cookies,
      storages: storages,
      stats: {
        cookieCount: cookies.length,
        originCount: Object.keys(storages).length
      }
    };
  }

  /**
   * 把一段纯文本当成邮箱列表解析成占位账号。
   *
   * 场景：用户手上只有一批邮箱（没有 cookie、没登录过），想先登记进列表，
   * 之后逐个登录再补 cookie。
   *
   * 容忍的分隔符：换行、逗号、分号、制表符、空白。这样从聊天记录、
   * 表格单元格、CSV 直接粘进来都能用，不必先手工整理格式。
   * 以 # 开头的行当注释跳过（方便用户在列表里写备注）。
   *
   * 返回 { emails, dropped }：emails 是去重后的小写邮箱；
   * dropped 是不像邮箱的片段数，用来在 UI 上如实提示「有几条没认出来」。
   */
  function parseEmailList(text) {
    const out = { emails: [], dropped: 0 };
    if (typeof text !== 'string' || !text.trim()) return out;

    const seen = new Set();
    for (const rawLine of text.split(/\r\n|\n|\r/)) {
      const line = rawLine.trim();
      if (!line || line[0] === '#') continue;

      // 一行里可能塞了多个邮箱（逗号/分号/空格分隔），逐个试
      const parts = line.split(/[,;\t\s]+/).filter(Boolean);
      for (const part of parts) {
        // 容忍从表格里复制来的常见包装：尖括号、引号、末尾逗号
        const candidate = part.replace(/^[<"'(]+/, '').replace(/[>"'),;]+$/, '').trim();
        if (!candidate) continue;

        if (!isValidEmail(candidate)) {
          out.dropped += 1;
          continue;
        }
        const email = candidate.toLowerCase();
        if (seen.has(email)) continue; // 列表里重复出现只算一次，不算错
        seen.add(email);
        out.emails.push(email);
      }
    }
    return out;
  }

  /**
   * 一段文本是否「看起来是邮箱列表」。
   *
   * 判据是宽松的：只要不是 JSON（调用方已经排除）且里面至少能认出**一个**
   * 合法邮箱，就当邮箱列表处理。宁可宽松也不轻易报「格式不认识」——
   * 用户粘进来的东西格式五花八门，认出一个就能用，认错的代价只是
   * 那一条被计入 dropped 并在 UI 上提示。
   */
  function looksLikeEmailList(text) {
    if (typeof text !== 'string') return false;
    const trimmed = text.trim();
    // 明显是 JSON 的交给 JSON 路径处理，别抢
    if (!trimmed || trimmed[0] === '{' || trimmed[0] === '[') return false;
    return parseEmailList(trimmed).emails.length > 0;
  }

  /**
   * 邮箱列表 -> 占位账号 profile。
   *
   * 站点归属必须由调用方给：纯邮箱列表本身不含域名信息。
   * 没有站点就没法归档（bySite 是按站点组织的），此时返回 null 让上层报错，
   * 而不是静默塞到某个臆测的站点下。
   */
  function buildPlaceholderProfiles(emails, siteKey, nowMs) {
    const site = getSiteKey(siteKey);
    if (!site || !Array.isArray(emails)) return [];
    const now = typeof nowMs === 'number' ? nowMs : Date.now();

    return emails.map(function (email) {
      return createProfile({
        site: site,
        email: email,
        // label 用完整邮箱，与自动识别账号时的命名一致（见 emailToLabel 的注释）
        label: emailToLabel(email),
        cookies: [],
        storages: {},
        // id 由 (站点, 邮箱) 派生，不掺随机数也不掺序号：
        //   - makeProfileId 的随机部分只有 24 位，同一毫秒造几十个条目会撞；
        //   - 掺序号则同一邮箱在不同批次里拿到不同 id，重复导入时白白换 id。
        // 确定性 id 让重复导入完全幂等（配合 upsertProfile 的按邮箱覆盖）。
        id: 'p_email_' + site + '_' + email
      });
    });
  }

  /**
   * 校验并规范化导入数据。坏掉的单条会被丢掉并计入 dropped，
   * 但整体结构正确时仍然返回 ok:true —— 避免一个手滑的字段导致整包白导。
   *
   * @param {string|object} input
   * @param {object} [options] options.site 用于邮箱列表路径（列表本身不含域名）
   */
  function validateImportPayload(input, options) {
    const opts = isPlainObject(options) ? options : {};

    // 邮箱列表路径：不是 JSON 对象，但能认出邮箱。
    // 放在 JSON 解析**之前** —— 纯邮箱文本 JSON.parse 必然失败，
    // 早一步识别才能给出「这是邮箱列表」而不是「JSON 解析失败」的提示。
    if (typeof input === 'string' && looksLikeEmailList(input)) {
      const parsed = parseEmailList(input);
      const site = getSiteKey(opts.site);
      if (!site) {
        return {
          ok: false, data: null, dropped: parsed.dropped,
          errors: ['邮箱列表需要先确定归属站点：请先打开目标站点的页面再导入']
        };
      }
      const profiles = buildPlaceholderProfiles(parsed.emails, site, opts.now);
      return {
        ok: true,
        data: { bySite: { [site]: profiles } },
        dropped: parsed.dropped,
        errors: parsed.dropped
          ? [parsed.dropped + ' 条内容不像邮箱，已跳过']
          : [],
        sourceFormat: 'email-list',
        imported: profiles.length
      };
    }

    let data = input;
    if (typeof input === 'string') {
      try {
        data = JSON.parse(input);
      } catch (err) {
        return { ok: false, data: null, dropped: 0, errors: ['JSON 解析失败：' + (err && err.message ? err.message : '未知错误')] };
      }
    }

    if (!isPlainObject(data)) {
      return { ok: false, data: null, dropped: 0, errors: ['导入内容不是一个对象'] };
    }

    // 原版 cookieswapper.aminox.dev 的导出格式：自动识别并转换
    if (isForeignExport(data)) {
      const bySite = fromForeignExport(data);
      const count = Object.keys(bySite).reduce(function (sum, key) {
        return sum + bySite[key].length;
      }, 0);
      if (!count) {
        return { ok: false, data: null, dropped: 0, errors: ['文件中没有可导入的会话'] };
      }
      return {
        ok: true,
        data: { bySite: bySite },
        dropped: 0,
        errors: [],
        sourceFormat: 'cookieswapper.aminox.dev',
        imported: count
      };
    }

    const fatal = [];
    if (data.app !== APP_ID) fatal.push('app 标识不匹配（期望 "' + APP_ID + '"）');
    if (typeof data.version !== 'number' || data.version > SCHEMA_VERSION) {
      fatal.push('版本号不受支持（当前支持 ' + SCHEMA_VERSION + '）');
    }
    if (!isPlainObject(data.bySite)) fatal.push('缺少 bySite 字段');
    if (fatal.length) return { ok: false, data: null, dropped: 0, errors: fatal };

    const bySite = {};
    const errors = [];
    let dropped = 0;

    for (const site of Object.keys(data.bySite)) {
      if (isDangerousKey(site)) {
        dropped += 1;
        continue;
      }
      const list = data.bySite[site];
      if (!Array.isArray(list)) {
        dropped += 1;
        errors.push('站点 ' + site + ' 的内容不是数组，已跳过');
        continue;
      }

      const kept = [];
      for (const raw of list) {
        const profile = sanitizeImportedProfile(raw, site);
        if (!profile) {
          dropped += 1;
          continue;
        }
        // 与另两条导入路径共用判定：有邮箱的占位账号要保留
        if (!isImportableProfile(profile)) {
          dropped += 1;
          continue;
        }
        kept.push(profile);
      }
      if (kept.length) bySite[site] = kept;
    }

    return { ok: true, data: { bySite: bySite }, dropped: dropped, errors: errors };
  }

  function pad2(value) {
    return value < 10 ? '0' + value : String(value);
  }

  function formatTimestamp(ms, nowMs) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '—';
    const now = typeof nowMs === 'number' ? nowMs : Date.now();
    const diff = now - ms;

    if (diff < 60 * 1000) return '刚刚';
    if (diff < 60 * 60 * 1000) return Math.floor(diff / (60 * 1000)) + ' 分钟前';
    if (diff < 24 * 60 * 60 * 1000) return Math.floor(diff / (60 * 60 * 1000)) + ' 小时前';
    if (diff < 30 * 24 * 60 * 60 * 1000) return Math.floor(diff / (24 * 60 * 60 * 1000)) + ' 天前';

    const date = new Date(ms);
    return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate());
  }

  /** 侧边栏展示用的摘要，避免把整个 cookie 数组发到 UI。 */
  function summarizeProfile(profile, nowMs) {
    if (!isPlainObject(profile)) return null;
    return {
      id: profile.id,
      label: profile.label,
      accountEmail: profile.accountEmail || '',
      site: profile.site,
      cookieCount: profile.stats ? profile.stats.cookieCount : 0,
      originCount: profile.stats ? profile.stats.originCount : 0,
      createdAt: profile.createdAt,
      updatedAt: profile.updatedAt,
      updatedLabel: formatTimestamp(profile.updatedAt, nowMs)
    };
  }

  const api = {
    APP_ID: APP_ID,
    SCHEMA_VERSION: SCHEMA_VERSION,
    MAX_LABEL_LENGTH: MAX_LABEL_LENGTH,
    KEEP_ALIVE_MINUTES: KEEP_ALIVE_MINUTES,
    HEALTH_MINUTES: HEALTH_MINUTES,
    healthEndpoint: healthEndpoint,
    matchRenewalProfile: matchRenewalProfile,
    saveCookieExpirations: saveCookieExpirations,
    keepAliveOrigin: keepAliveOrigin,
    parseKeepAliveAddress: parseKeepAliveAddress,
    sanitizeKeepAlive: sanitizeKeepAlive,
    summarizeSites: summarizeSites,
    DANGEROUS_KEYS: DANGEROUS_KEYS,
    MULTI_PART_SUFFIXES: MULTI_PART_SUFFIXES,

    isPlainObject: isPlainObject,
    isDangerousKey: isDangerousKey,
    normalizeDomain: normalizeDomain,
    isIpHost: isIpHost,
    getHostname: getHostname,
    getSiteKey: getSiteKey,
    isHostInSite: isHostInSite,
    isSameSite: isSameSite,

    isValidEmail: isValidEmail,
    emailToLabel: emailToLabel,


    defaultSettings: defaultSettings,
    sanitizeSettings: sanitizeSettings,
    normalizeSyncName: normalizeSyncName,
    isUiMode: isUiMode,

    generateCredential: generateCredential,
    deriveSpaceId: deriveSpaceId,
    deriveKey: deriveKey,
    encryptPayload: encryptPayload,
    decryptPayload: decryptPayload,
    mergeProfilesByTime: mergeProfilesByTime,
    filterTombstones: filterTombstones,
    pruneTombstones: pruneTombstones,
    makeTombstone: makeTombstone,
    TOMBSTONE_TTL_MS: TOMBSTONE_TTL_MS,

    cookieKey: cookieKey,
    dedupeCookies: dedupeCookies,
    isCookieUsable: isCookieUsable,
    cookieUrl: cookieUrl,
    normalizeSameSite: normalizeSameSite,
    toSetDetails: toSetDetails,
    toRemoveDetails: toRemoveDetails,
    filterCookiesBySite: filterCookiesBySite,

    normalizeLabel: normalizeLabel,
    makeProfileId: makeProfileId,
    sanitizeStringMap: sanitizeStringMap,
    sanitizeStorageBag: sanitizeStorageBag,
    cloneProfile: cloneProfile,
    cloneBySite: cloneBySite,
    parseStoredState: parseStoredState,
    createProfile: createProfile,
    upsertProfile: upsertProfile,
    matchCurrentProfile: matchCurrentProfile,
    isIdentityCookieName: isIdentityCookieName,
    mergeProfiles: mergeProfiles,
    buildExportPayload: buildExportPayload,
    isForeignExport: isForeignExport,
    fromForeignExport: fromForeignExport,
    toForeignExport: toForeignExport,
    makePlaceholderSignature: makePlaceholderSignature,
    validateImportPayload: validateImportPayload,
    isImportableProfile: isImportableProfile,
    parseEmailList: parseEmailList,
    looksLikeEmailList: looksLikeEmailList,
    buildPlaceholderProfiles: buildPlaceholderProfiles,

    formatTimestamp: formatTimestamp,
    summarizeProfile: summarizeProfile
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }

  globalObject.CookieSwapperCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
