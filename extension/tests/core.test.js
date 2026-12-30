const test = require('node:test');
const assert = require('node:assert/strict');

const core = require('../core.js');

const {
  getHostname,
  getSiteKey,
  isHostInSite,
  isSameSite,
  isIpHost,
  normalizeDomain,
  cookieKey,
  dedupeCookies,
  isCookieUsable,
  cookieUrl,
  toSetDetails,
  toRemoveDetails,
  filterCookiesBySite,
  isValidEmail,
  emailToLabel,
  defaultSettings,
  sanitizeSettings,
  normalizeSyncName,
  generateCredential,
  deriveSpaceId,
  encryptPayload,
  decryptPayload,
  mergeProfilesByTime,
  filterTombstones,
  pruneTombstones,
  makeTombstone,
  TOMBSTONE_TTL_MS,
  normalizeLabel,
  sanitizeStringMap,
  sanitizeStorageBag,
  createProfile,
  upsertProfile,
  matchCurrentProfile,
  cloneBySite,
  parseStoredState,
  mergeProfiles,
  buildExportPayload,
  isForeignExport,
  fromForeignExport,
  toForeignExport,
  validateImportPayload,
  isImportableProfile,
  parseEmailList,
  looksLikeEmailList,
  buildPlaceholderProfiles,
  MAX_LABEL_LENGTH,
  formatTimestamp,
  summarizeProfile
} = core;

// ───────────────────────────── 域名归一化 ─────────────────────────────

test('getHostname 支持完整 URL / 协议相对 / 裸 host，非法输入返回空串', () => {
  assert.equal(getHostname('https://www.example.com/a/b?c=1#d'), 'www.example.com');
  assert.equal(getHostname('//cdn.example.com/x.js'), 'cdn.example.com');
  assert.equal(getHostname('example.com:8080/path'), 'example.com');
  assert.equal(getHostname('example.com'), 'example.com');
  assert.equal(getHostname(''), '');
  assert.equal(getHostname(null), '');
  assert.equal(getHostname(123), '');
});

test('getHostname 只接受 http/https，浏览器内部页面不算站点', () => {
  // 回归：曾经 chrome://version 会被解析出 hostname "version"，把内部页面当成正常站点
  assert.equal(getHostname('chrome://version'), '');
  assert.equal(getHostname('chrome-extension://abc/sidepanel.html'), '');
  assert.equal(getHostname('about:blank'), '');
  assert.equal(getHostname('file:///tmp/x.html'), '');
  assert.equal(getHostname('data:text/html,<b>x</b>'), '');
  assert.equal(getHostname('ftp://files.example.com/x'), '');

  assert.equal(getSiteKey('chrome://version'), '');
  assert.equal(getSiteKey('about:blank'), '');
  // 正常站点不受影响
  assert.equal(getSiteKey('https://x.com/a'), 'x.com');
  assert.equal(getSiteKey('http://x.com/a'), 'x.com');
});

test('getSiteKey 把子域归到同一个 eTLD+1', () => {
  assert.equal(getSiteKey('https://www.example.com/x'), 'example.com');
  assert.equal(getSiteKey('https://a.b.example.com/x'), 'example.com');
  assert.equal(getSiteKey('https://example.com'), 'example.com');
  assert.equal(getSiteKey('https://x.com/home'), 'x.com');
});

test('getSiteKey 正确处理多段后缀（不走第三方 PSL 库的近似）', () => {
  assert.equal(getSiteKey('https://www.example.co.uk/a'), 'example.co.uk');
  assert.equal(getSiteKey('https://shop.example.com.cn/x'), 'example.com.cn');
  assert.equal(getSiteKey('https://a.b.example.co.jp'), 'example.co.jp');
});

test('getSiteKey 对 IP / localhost / 单段 host 原样返回', () => {
  assert.equal(getSiteKey('http://192.168.1.10:8080/admin'), '192.168.1.10');
  assert.equal(getSiteKey('http://localhost:3000/'), 'localhost');
  assert.equal(getSiteKey('http://[::1]:8080/x'), '::1');
  assert.equal(isIpHost('192.168.1.10'), true);
  assert.equal(isIpHost('example.com'), false);
  assert.equal(isIpHost('fe80::1'), true);
});

test('getSiteKey 非法输入返回空串而不是抛异常', () => {
  assert.equal(getSiteKey(''), '');
  assert.equal(getSiteKey(null), '');
  assert.equal(getSiteKey(undefined), '');
  assert.equal(getSiteKey({}), '');
});

test('normalizeDomain 去掉前导点 / 方括号 / 统一小写', () => {
  assert.equal(normalizeDomain('.Example.COM'), 'example.com');
  assert.equal(normalizeDomain('[::1]'), '::1');
  assert.equal(normalizeDomain('...a.b'), 'a.b');
  assert.equal(normalizeDomain(null), '');
});

test('isHostInSite 覆盖自身与所有子域，但不跨主域', () => {
  assert.equal(isHostInSite('example.com', 'example.com'), true);
  assert.equal(isHostInSite('www.example.com', 'example.com'), true);
  assert.equal(isHostInSite('.a.b.example.com', 'example.com'), true);
  assert.equal(isHostInSite('notexample.com', 'example.com'), false);
  assert.equal(isHostInSite('example.com.evil.com', 'example.com'), false);
  assert.equal(isHostInSite('other.com', 'example.com'), false);
});

test('isSameSite 基于站点键比较', () => {
  assert.equal(isSameSite('https://www.example.com', 'https://api.example.com'), true);
  assert.equal(isSameSite('https://example.com', 'https://other.com'), false);
  assert.equal(isSameSite('', 'https://example.com'), false);
});

// ───────────────────────────── cookie 唯一键与去重 ─────────────────────────────

test('cookieKey 包含 storeId / partitionKey / domain / path / name', () => {
  const base = { storeId: '0', domain: '.example.com', path: '/', name: 'sid', value: 'a' };
  assert.equal(cookieKey(base), '0||.example.com|/|sid');

  // 任一维度不同即为不同的 cookie
  assert.notEqual(cookieKey(base), cookieKey({ ...base, name: 'other' }));
  assert.notEqual(cookieKey(base), cookieKey({ ...base, path: '/admin' }));
  assert.notEqual(cookieKey(base), cookieKey({ ...base, storeId: '1' }));
  assert.notEqual(
    cookieKey(base),
    cookieKey({ ...base, partitionKey: { topLevelSite: 'https://other.com' } })
  );
});

test('cookieKey 对非法输入返回空串', () => {
  assert.equal(cookieKey(null), '');
  assert.equal(cookieKey('x'), '');
  assert.equal(cookieKey([]), '');
});

test('dedupeCookies 按唯一键去重，后者胜', () => {
  const list = [
    { storeId: '0', domain: '.example.com', path: '/', name: 'sid', value: 'old' },
    { storeId: '0', domain: '.example.com', path: '/', name: 'sid', value: 'new' },
    { storeId: '0', domain: '.example.com', path: '/', name: 'other', value: 'keep' }
  ];
  const out = dedupeCookies(list);
  assert.equal(out.length, 2);
  assert.equal(out.find((c) => c.name === 'sid').value, 'new');
  assert.equal(out.find((c) => c.name === 'other').value, 'keep');
});

test('dedupeCookies 丢弃非对象元素，非法输入返回空数组', () => {
  assert.deepEqual(dedupeCookies([null, 'x', 1]), []);
  assert.deepEqual(dedupeCookies(null), []);
});

// ───────────────────────────── cookie 可用性与序列化 ─────────────────────────────

test('isCookieUsable：session cookie 永远可用，过期 cookie 被剔除', () => {
  const now = 1_700_000_000_000;
  const session = { name: 'sid', domain: '.example.com', value: 'v' };
  assert.equal(isCookieUsable(session, now), true);

  const alive = { ...session, expirationDate: now / 1000 + 3600 };
  assert.equal(isCookieUsable(alive, now), true);

  const expired = { ...session, expirationDate: now / 1000 - 1 };
  assert.equal(isCookieUsable(expired, now), false);
});

test('isCookieUsable 拒绝缺字段的畸形 cookie', () => {
  const now = 1_700_000_000_000;
  assert.equal(isCookieUsable({ domain: '.a.com', value: 'v' }, now), false, '缺 name');
  assert.equal(isCookieUsable({ name: 'n', value: 'v' }, now), false, '缺 domain');
  assert.equal(isCookieUsable({ name: 'n', domain: '.a.com' }, now), false, '缺 value');
  assert.equal(isCookieUsable(null, now), false);
});

test('cookieUrl 从 domain/path/secure 反推 url（域 cookie 与 host-only 都能拼）', () => {
  assert.equal(
    cookieUrl({ domain: '.example.com', path: '/', secure: true }),
    'https://example.com/'
  );
  assert.equal(
    cookieUrl({ domain: 'www.example.com', path: '/admin', secure: false }),
    'http://www.example.com/admin'
  );
  assert.equal(cookieUrl({ domain: '::1', path: '/', secure: false }), 'http://[::1]/');
  assert.equal(cookieUrl({ domain: '.example.com' }), 'http://example.com/');
  assert.equal(cookieUrl(null), '');
});

test('toSetDetails：host-only cookie 不传 domain（否则 __Host- 前缀会被拒）', () => {
  // 回归：曾经无条件传 domain，导致 __Host-session-csrf 这类 cookie
  // 写入时报 "Failed to parse or set cookie"。__Host- 前缀的硬性要求之一
  // 就是不能有 Domain 属性。
  const hostOnly = {
    name: '__Host-session-csrf', domain: 'example.com', path: '/',
    value: 'v', secure: true, httpOnly: true, hostOnly: true
  };
  const details = toSetDetails(hostOnly);
  assert.equal('domain' in details, false, 'host-only 不应传 domain');
  assert.equal(details.url, 'https://example.com/', 'url 已确定主机');

  // 域 cookie（带前导点）仍要显式传 domain 才能覆盖子域
  const domainCookie = { name: 'sid', domain: '.example.com', path: '/', value: 'v' };
  assert.equal(toSetDetails(domainCookie).domain, '.example.com');
});

test('toSetDetails：__Host- 与 __Secure- 前缀组合都能构造出合法参数', () => {
  const cases = [
    { name: '__Host-x', domain: 'a.com', path: '/', value: 'v', secure: true },
    { name: '__Secure-x', domain: 'a.com', path: '/', value: 'v', secure: true },
    { name: '__Secure-x', domain: '.a.com', path: '/', value: 'v', secure: true }
  ];
  for (const c of cases) {
    const d = toSetDetails(c);
    assert.ok(d, c.name + ' 应能构造');
    // __Host- 必须 host-only（无 domain）
    if (c.name.startsWith('__Host-')) assert.equal('domain' in d, false);
  }
});

test('toSetDetails：session cookie 不带 expirationDate（这是能存下会话态的关键）', () => {
  const session = { name: 'sid', domain: '.example.com', path: '/', value: 'v', secure: true, httpOnly: true };
  const details = toSetDetails(session);
  assert.equal('expirationDate' in details, false);
  assert.equal(details.url, 'https://example.com/');
  assert.equal(details.name, 'sid');
  assert.equal(details.value, 'v');
  assert.equal(details.secure, true);
  assert.equal(details.httpOnly, true);
  assert.equal(details.domain, '.example.com');
});

test('toSetDetails：持久 cookie 保留 expirationDate', () => {
  const persistent = {
    name: 'sid', domain: '.example.com', path: '/', value: 'v',
    expirationDate: 1_800_000_000
  };
  assert.equal(toSetDetails(persistent).expirationDate, 1_800_000_000);
});

test('toSetDetails 归一化 sameSite 并把 none 映射为 no_restriction', () => {
  const base = { name: 'sid', domain: '.a.com', path: '/', value: 'v' };
  assert.equal(toSetDetails({ ...base, sameSite: 'lax' }).sameSite, 'lax');
  assert.equal(toSetDetails({ ...base, sameSite: 'Strict' }).sameSite, 'strict');
  assert.equal(toSetDetails({ ...base, sameSite: 'none' }).sameSite, 'no_restriction');
  assert.equal('sameSite' in toSetDetails({ ...base, sameSite: 'bogus' }), false);
  assert.equal('sameSite' in toSetDetails(base), false);
});

test('toSetDetails 携带 partitionKey 并接受显式 storeId', () => {
  const partitioned = {
    name: 'sid', domain: '.a.com', path: '/', value: 'v',
    partitionKey: { topLevelSite: 'https://top.com' }
  };
  assert.deepEqual(toSetDetails(partitioned).partitionKey, { topLevelSite: 'https://top.com' });
  assert.equal(toSetDetails(partitioned, '5').storeId, '5');
  assert.equal('storeId' in toSetDetails(partitioned), false);
});

test('toSetDetails 对畸形输入返回 null', () => {
  assert.equal(toSetDetails(null), null);
  assert.equal(toSetDetails({ domain: '.a.com', value: 'v' }), null, '缺 name');
  assert.equal(toSetDetails({ name: 'n', value: 'v' }), null, '缺 domain');
});

test('toRemoveDetails 只带 url + name（+ storeId）', () => {
  const cookie = { name: 'sid', domain: '.example.com', path: '/', value: 'v', secure: true };
  assert.deepEqual(toRemoveDetails(cookie), { url: 'https://example.com/', name: 'sid' });
  assert.deepEqual(toRemoveDetails(cookie, '2'), { url: 'https://example.com/', name: 'sid', storeId: '2' });
  assert.equal(toRemoveDetails(null), null);
});

// ───────────────────────────── 按站点筛选 ─────────────────────────────

test('filterCookiesBySite 挑出该站点及其子域的 cookie，不碰其他站', () => {
  const list = [
    { name: 'a', domain: '.example.com', value: '1' },
    { name: 'b', domain: 'www.example.com', value: '2' },
    { name: 'c', domain: '.api.example.com', value: '3' },
    { name: 'd', domain: '.other.com', value: '4' },
    { name: 'e', domain: '.notexample.com', value: '5' }
  ];
  const out = filterCookiesBySite(list, 'example.com');
  assert.deepEqual(out.map((c) => c.name), ['a', 'b', 'c']);
});

test('filterCookiesBySite 在站点键为空时返回空数组（绝不误删全站）', () => {
  const list = [{ name: 'a', domain: '.example.com', value: '1' }];
  assert.deepEqual(filterCookiesBySite(list, ''), []);
  assert.deepEqual(filterCookiesBySite(list, null), []);
  assert.deepEqual(filterCookiesBySite(null, 'example.com'), []);
});

// ───────────────────────────── 标签与会话构造 ─────────────────────────────

test('normalizeLabel 去空白、限长、空则回退', () => {
  assert.equal(normalizeLabel('  账号A  '), '账号A');
  assert.equal(normalizeLabel('', '兜底'), '兜底');
  assert.equal(normalizeLabel('   ', '兜底'), '兜底');
  assert.equal(normalizeLabel(null, null), '未命名会话');
  assert.equal(normalizeLabel('x'.repeat(200)).length, core.MAX_LABEL_LENGTH);
});

test('createProfile 生成 id / stats，并剔除过期 cookie', () => {
  const now = 1_700_000_000_000;
  const profile = createProfile({
    label: '账号A',
    site: 'https://www.example.com/login',
    cookies: [
      { name: 'a', domain: '.example.com', path: '/', value: '1' },
      { name: 'b', domain: '.example.com', path: '/', value: '2', expirationDate: now / 1000 - 10 },
      { name: 'c', domain: '.example.com', path: '/', value: '3' }
    ],
    storages: { 'https://www.example.com': { local: { token: 't' }, session: {} } },
    now: now
  });

  assert.equal(profile.label, '账号A');
  assert.equal(profile.site, 'example.com', '站点键应被归一化');
  assert.equal(profile.cookies.length, 2, '过期 cookie 应被剔除');
  assert.equal(profile.stats.cookieCount, 2);
  assert.equal(profile.stats.originCount, 1);
  assert.equal(profile.createdAt, now);
  assert.equal(profile.updatedAt, now);
  assert.ok(profile.id.startsWith('p_'));
});

test('createProfile 保留传入 id / createdAt（用于导入）', () => {
  const profile = createProfile({
    id: 'p_fixed', createdAt: 111, now: 999, site: 'example.com', label: 'x', cookies: []
  });
  assert.equal(profile.id, 'p_fixed');
  assert.equal(profile.createdAt, 111);
  assert.equal(profile.updatedAt, 999);
});

// ───────────────────────────── storage 快照净化 ─────────────────────────────

test('sanitizeStringMap 只保留字符串值', () => {
  const out = sanitizeStringMap({ a: 'x', b: 1, c: null, d: { nested: true }, e: 'y' });
  assert.deepEqual(out, { a: 'x', e: 'y' });
});

test('sanitizeStringMap 丢弃原型污染键名', () => {
  const out = sanitizeStringMap({ __proto__: 'evil', constructor: 'evil', prototype: 'evil', ok: 'v' });
  assert.deepEqual(Object.keys(out), ['ok']);
  assert.equal(Object.getPrototypeOf(out), Object.prototype, '原型不应被污染');
  assert.equal({}.polluted, undefined);
});

test('sanitizeStorageBag 丢弃空壳来源，保留有内容的', () => {
  const out = sanitizeStorageBag({
    'https://a.com': { local: { token: 't' }, session: {} },
    'https://empty.com': { local: {}, session: {} },
    'https://b.com': { local: {}, session: { tmp: 'x' } }
  });
  assert.deepEqual(Object.keys(out).sort(), ['https://a.com', 'https://b.com']);
  assert.deepEqual(out['https://a.com'].local, { token: 't' });
  assert.deepEqual(out['https://b.com'].session, { tmp: 'x' });
});

test('sanitizeStorageBag 对非对象输入返回空对象', () => {
  assert.deepEqual(sanitizeStorageBag(null), {});
  assert.deepEqual(sanitizeStorageBag('x'), {});
  assert.deepEqual(sanitizeStorageBag([]), {});
});

// ───────────────────────────── 状态读取与合并 ─────────────────────────────

test('parseStoredState 规范化读到的状态，坏数据不炸', () => {
  const empty = { version: core.SCHEMA_VERSION, bySite: {}, settings: defaultSettings() };
  assert.deepEqual(parseStoredState(null), empty);
  assert.deepEqual(parseStoredState('garbage'), empty);

  const state = parseStoredState({
    version: 1,
    bySite: {
      'example.com': [
        { id: 'p1', label: 'A', site: 'example.com', cookies: [{ name: 'n', domain: '.example.com', path: '/', value: 'v' }] },
        { label: 'no id -> dropped' },
        'not an object'
      ],
      '__proto__': [{ id: 'evil' }]
    }
  });
  assert.equal(state.bySite['example.com'].length, 1);
  assert.equal(state.bySite['example.com'][0].stats.cookieCount, 1);
  // 注意：不能用 state.bySite['__proto__'] 判断，那取到的是对象原型而非自定义键
  assert.equal(Object.prototype.hasOwnProperty.call(state.bySite, '__proto__'), false);
  assert.equal(Object.getPrototypeOf(state.bySite), Object.prototype);
});

test('cloneBySite 深拷贝，改动副本不影响原对象', () => {
  const source = {
    'example.com': [
      { id: 'p1', label: 'A', site: 'example.com', cookies: [{ name: 'n', domain: '.example.com', path: '/', value: 'v' }] }
    ]
  };
  const copy = cloneBySite(source);
  copy['example.com'][0].cookies[0].value = 'mutated';
  copy['example.com'][0].label = 'mutated';
  assert.equal(source['example.com'][0].cookies[0].value, 'v');
  assert.equal(source['example.com'][0].label, 'A');
});

test('mergeProfiles：merge 模式同 id 覆盖、新 id 追加', () => {
  const existing = {
    'example.com': [{ id: 'p1', label: '旧', site: 'example.com', cookies: [{ name: 'a', domain: '.example.com', path: '/', value: '1' }] }]
  };
  const incoming = {
    'example.com': [
      { id: 'p1', label: '新', site: 'example.com', cookies: [{ name: 'a', domain: '.example.com', path: '/', value: '2' }] },
      { id: 'p2', label: '另一个', site: 'example.com', cookies: [{ name: 'b', domain: '.example.com', path: '/', value: '3' }] }
    ],
    'other.com': [{ id: 'p3', label: 'C', site: 'other.com', cookies: [{ name: 'c', domain: '.other.com', path: '/', value: '4' }] }]
  };

  const { bySite, imported } = mergeProfiles(existing, incoming, 'merge');
  assert.equal(bySite['example.com'].length, 2);
  assert.equal(bySite['example.com'].find((p) => p.id === 'p1').label, '新');
  assert.equal(bySite['other.com'].length, 1);
  assert.equal(imported.length, 3);
  assert.equal(existing['example.com'][0].label, '旧', '原对象不应被修改');
});

test('mergeProfiles：replace 模式整体覆盖', () => {
  const existing = { 'example.com': [{ id: 'p1', label: '旧', site: 'example.com', cookies: [{ name: 'a', domain: '.example.com', path: '/', value: '1' }] }] };
  const incoming = { 'other.com': [{ id: 'p2', label: '新', site: 'other.com', cookies: [{ name: 'b', domain: '.other.com', path: '/', value: '2' }] }] };

  const { bySite } = mergeProfiles(existing, incoming, 'replace');
  assert.equal(bySite['example.com'], undefined, 'replace 应丢掉旧数据');
  assert.equal(bySite['other.com'].length, 1);
});

test('mergeProfiles 默认走 merge 语义，且忽略非数组站点值', () => {
  const { bySite } = mergeProfiles({}, { 'a.com': 'not-an-array', 'b.com': [{ id: 'p1', site: 'b.com', label: 'x', cookies: [{ name: 'n', domain: '.b.com', path: '/', value: 'v' }] }] });
  assert.equal(bySite['a.com'], undefined);
  assert.equal(bySite['b.com'].length, 1);
});

// ───────────────────────────── 导入导出 ─────────────────────────────

test('buildExportPayload 带 app 标识、版本、导出时间', () => {
  const payload = buildExportPayload({ 'example.com': [{ id: 'p1', label: 'A', site: 'example.com', cookies: [{ name: 'n', domain: '.example.com', path: '/', value: 'v' }] }] }, 1_700_000_000_000);
  assert.equal(payload.app, 'cookieswapper');
  assert.equal(payload.version, core.SCHEMA_VERSION);
  assert.equal(payload.exportedAt, new Date(1_700_000_000_000).toISOString());
  assert.equal(payload.bySite['example.com'].length, 1);
});

test('validateImportPayload 拒绝非 JSON / 非对象 / 错误 app / 过高版本', () => {
  assert.equal(validateImportPayload('{ not json').ok, false);
  assert.equal(validateImportPayload('"a string"').ok, false);
  assert.equal(validateImportPayload('[1,2,3]').ok, false, '数组不是合法顶层');
  assert.equal(validateImportPayload({ app: 'other', version: 1, bySite: {} }).ok, false);
  assert.equal(validateImportPayload({ app: 'cookieswapper', version: 99, bySite: {} }).ok, false);
  assert.equal(validateImportPayload({ app: 'cookieswapper', bySite: {} }).ok, false, '缺 version');
});

test('validateImportPayload 接受合法 JSON 字符串', () => {
  const json = JSON.stringify({
    app: 'cookieswapper',
    version: 1,
    bySite: {
      'example.com': [{ id: 'p1', label: 'A', site: 'example.com', cookies: [{ name: 'n', domain: '.example.com', path: '/', value: 'v' }] }]
    }
  });
  const result = validateImportPayload(json);
  assert.equal(result.ok, true);
  assert.equal(result.dropped, 0);
  assert.equal(result.data.bySite['example.com'].length, 1);
});

test('validateImportPayload 丢弃畸形单条但仍返回 ok（不因个别脏数据整包失败）', () => {
  const result = validateImportPayload({
    app: 'cookieswapper',
    version: 1,
    bySite: {
      'example.com': [
        { id: 'good', label: 'A', site: 'example.com', cookies: [{ name: 'n', domain: '.example.com', path: '/', value: 'v' }] },
        { label: '没有 id' },
        'not-an-object',
        { id: 'empty', label: '空壳', site: 'example.com', cookies: [] },
        { id: 'badcookies', label: '坏 cookie', site: 'example.com', cookies: [{ name: 'x' }] }
      ],
      'not-array.com': 'garbage'
    }
  });

  assert.equal(result.ok, true);
  assert.equal(result.data.bySite['example.com'].length, 1, '只有一条有效');
  assert.equal(result.data.bySite['example.com'][0].id, 'good');
  assert.equal(result.data.bySite['not-array.com'], undefined);
  assert.ok(result.dropped >= 4, '脏数据应被计数，实际 ' + result.dropped);
});

test('validateImportPayload 丢弃彻底的空条目（无邮箱、无 cookie、无 storage）', () => {
  // 判定已放宽为「有邮箱 或 有 cookie 或 有 storage」，所以这里必须三者皆无
  // 才算垃圾。有邮箱的条目是「占位账号」，要保留（见下一条测试）。
  const result = validateImportPayload({
    app: 'cookieswapper',
    version: 1,
    bySite: { 'a.com': [{ id: 'p1', label: '空', site: 'a.com', cookies: [], storages: {} }] }
  });
  assert.equal(result.ok, true);
  assert.equal(result.dropped, 1);
  assert.equal(result.data.bySite['a.com'], undefined);
});

test('validateImportPayload 保留纯邮箱占位账号（无 cookie 也算数）', () => {
  // 用户先登记一批邮箱，之后再逐个登录补 cookie
  const result = validateImportPayload({
    app: 'cookieswapper',
    version: 1,
    bySite: {
      'a.com': [{
        id: 'p1', label: 'holder@example.com', accountEmail: 'holder@example.com',
        site: 'a.com', cookies: [], storages: {}
      }]
    }
  });
  assert.equal(result.ok, true);
  assert.equal(result.dropped, 0, '有邮箱的占位账号不该被丢弃');
  const list = result.data.bySite['a.com'];
  assert.equal(list.length, 1);
  assert.equal(list[0].accountEmail, 'holder@example.com');
  assert.equal(list[0].cookies.length, 0);
});

test('只靠 label 承载邮箱的占位账号也能被识别并保留', () => {
  // 原版插件用 label 存邮箱；sanitizeImportedProfile 会把 label 里的邮箱
  // 提升为 accountEmail，所以这类条目同样要能导入
  const result = validateImportPayload({
    app: 'cookieswapper',
    version: 1,
    bySite: { 'a.com': [{ id: 'p1', label: 'via-label@example.com', site: 'a.com', cookies: [], storages: {} }] }
  });
  assert.equal(result.dropped, 0);
  assert.equal(result.data.bySite['a.com'][0].accountEmail, 'via-label@example.com');
});

test('validateImportPayload 抵御原型污染', () => {
  const evil = JSON.parse('{"app":"cookieswapper","version":1,"bySite":{"__proto__":[{"id":"p1","label":"evil","site":"__proto__","cookies":[{"name":"n","domain":".a.com","path":"/","value":"v"}]}]}}');
  const result = validateImportPayload(evil);
  assert.equal(result.ok, true);
  assert.equal(Object.prototype.hasOwnProperty.call(result.data.bySite, '__proto__'), false);
  assert.equal({}.polluted, undefined);
  assert.equal(Object.getPrototypeOf(result.data.bySite), Object.prototype);

  // 会话内部也带污染键时同样被清掉
  const polluted = validateImportPayload({
    app: 'cookieswapper',
    version: 1,
    bySite: {
      'a.com': [{
        id: 'p1', label: 'A', site: 'a.com',
        cookies: [{ name: 'n', domain: '.a.com', path: '/', value: 'v' }],
        storages: { 'https://a.com': { local: { __proto__: 'x', ok: 'v' }, session: {} } }
      }]
    }
  });
  assert.equal(polluted.ok, true);
  const bag = polluted.data.bySite['a.com'][0].storages['https://a.com'].local;
  assert.deepEqual(Object.keys(bag), ['ok']);
});

// ───────────────────── 示例站点 账号识别与邮箱提取 ─────────────────────

test('isValidEmail 严格校验（假邮箱会覆盖用户填的标签，宁可拒绝）', () => {
  assert.equal(isValidEmail('a@b.com'), true);
  assert.equal(isValidEmail('user.name+tag@sub.example.co.uk'), true);
  assert.equal(isValidEmail('  spaced@example.com  '), true, '首尾空白应被容忍');

  assert.equal(isValidEmail('noatsign'), false);
  assert.equal(isValidEmail('@nolocal.com'), false);
  assert.equal(isValidEmail('nodot@localhost'), false);
  assert.equal(isValidEmail('two@@at.com'), false);
  assert.equal(isValidEmail('has space@a.com'), false);
  assert.equal(isValidEmail(''), false);
  assert.equal(isValidEmail(null), false);
  assert.equal(isValidEmail(123), false);
  assert.equal(isValidEmail('a@' + 'x'.repeat(300) + '.com'), false, '超长应拒绝');
});

test('emailToLabel 用完整邮箱', () => {
  assert.equal(emailToLabel('alice@example.com'), 'alice@example.com');
  assert.equal(emailToLabel('a.b+c@example.com'), 'a.b+c@example.com');
  assert.equal(emailToLabel('not-an-email'), '');
  assert.equal(emailToLabel(null), '');
});

test('createProfile：有邮箱时用邮箱前缀命名，用户填的标签优先', () => {
  const base = { site: 'example.com', cookies: [{ name: 'n', domain: '.example.com', path: '/', value: 'v' }] };

  // 邮箱不区分大小写，Alice@ 与 alice@ 是同一账号，统一规范化为小写
  const auto = createProfile({ ...base, email: 'Alice@Example.com', fallbackLabel: 'example.com' });
  assert.equal(auto.label, 'alice@example.com', '用完整邮箱，不取前缀');
  assert.equal(auto.accountEmail, 'alice@example.com', '邮箱应规范化为小写');

  const manual = createProfile({ ...base, label: '我的主号', email: 'alice@example.com' });
  assert.equal(manual.label, '我的主号', '用户填的名字优先于邮箱');
  assert.equal(manual.accountEmail, 'alice@example.com');

  const noEmail = createProfile({ ...base, fallbackLabel: 'example.com' });
  assert.equal(noEmail.label, 'example.com', '无邮箱时回退到兜底名');
  assert.equal(noEmail.accountEmail, '');

  const badEmail = createProfile({ ...base, email: 'garbage', fallbackLabel: 'example.com' });
  assert.equal(badEmail.label, 'example.com', '无效邮箱不应被用作名称');
  assert.equal(badEmail.accountEmail, '');
});

test('accountEmail 能穿过 cloneBySite 与 summarizeProfile', () => {
  const profile = createProfile({
    site: 'example.com', email: 'alice@example.com',
    cookies: [{ name: 'n', domain: '.example.com', path: '/', value: 'v' }]
  });
  const cloned = cloneBySite({ 'example.com': [profile] });
  assert.equal(cloned['example.com'][0].accountEmail, 'alice@example.com');

  const summary = summarizeProfile(cloned['example.com'][0]);
  assert.equal(summary.accountEmail, 'alice@example.com');
  assert.equal(summary.label, 'alice@example.com');
});

test('导入导出保留 accountEmail，非法值被清空', () => {
  const json = JSON.stringify({
    app: 'cookieswapper', version: 1,
    bySite: {
      'example.com': [
        { id: 'p1', label: 'alice', site: 'example.com', accountEmail: 'ALICE@example.com',
          cookies: [{ name: 'n', domain: '.example.com', path: '/', value: 'v' }] },
        { id: 'p2', label: 'bad', site: 'example.com', accountEmail: 'not-an-email',
          cookies: [{ name: 'm', domain: '.example.com', path: '/', value: 'w' }] }
      ]
    }
  });
  const result = validateImportPayload(json);
  assert.equal(result.ok, true);
  const [first, second] = result.data.bySite['example.com'];
  assert.equal(first.accountEmail, 'alice@example.com', '应规范化为小写');
  assert.equal(second.accountEmail, '', '非法邮箱应被清空');
});

// ───────────────── 邮箱命名与同账号覆盖 ─────────────────

test('emailToLabel 用完整邮箱而不是 @ 前缀（前缀会撞名）', () => {
  assert.equal(emailToLabel('Alice@Example.com'), 'alice@example.com');
  // 关键：这两个账号前缀相同，只取前缀就无法区分
  assert.equal(emailToLabel('user1@example.com'), 'user1@example.com');
  assert.equal(emailToLabel('user1@example.org'), 'user1@example.org');
  assert.notEqual(emailToLabel('user1@example.com'), emailToLabel('user1@example.org'));
  assert.equal(emailToLabel('not-an-email'), '');
});

test('normalizeLabel 对邮箱豁免长度截断', () => {
  const longEmail = 'a'.repeat(70) + '@example.com';
  assert.equal(normalizeLabel(longEmail).length, longEmail.length, '长邮箱不应被截断');
  assert.equal(normalizeLabel(longEmail), longEmail.toLowerCase());

  // 非邮箱仍然照常截断
  assert.equal(normalizeLabel('x'.repeat(200)).length, MAX_LABEL_LENGTH);
});

test('createProfile 用完整邮箱作为名称', () => {
  const p = createProfile({
    site: 'example.com', email: 'Alice@Example.com',
    cookies: [{ name: 'n', domain: '.example.com', path: '/', value: 'v' }]
  });
  assert.equal(p.label, 'alice@example.com');
  assert.equal(p.accountEmail, 'alice@example.com');
});

test('upsertProfile：同邮箱覆盖而不是新增', () => {
  const oldP = createProfile({ id: 'p_old', site: 'example.com', email: 'a@x.com',
    cookies: [{ name: 'n', domain: '.example.com', path: '/', value: 'old' }] });
  let list = upsertProfile([], oldP).list;
  assert.equal(list.length, 1);

  const newP = createProfile({ id: 'p_new', site: 'example.com', email: 'A@X.com',
    cookies: [{ name: 'n', domain: '.example.com', path: '/', value: 'new' }] });
  const outcome = upsertProfile(list, newP);

  assert.equal(outcome.replaced, true, '同邮箱应覆盖');
  assert.equal(outcome.list.length, 1, '不应新增条目');
  assert.equal(outcome.list[0].cookies[0].value, 'new');
  assert.equal(outcome.list[0].createdAt, oldP.createdAt, '覆盖时保留原 createdAt');
});

test('upsertProfile：不同邮箱各自保留（这是多账号的核心）', () => {
  const a = createProfile({ site: 'example.com', email: 'user1@example.com', cookies: [{ name: 'n', domain: '.example.com', path: '/', value: '1' }] });
  const b = createProfile({ site: 'example.com', email: 'user1@example.org', cookies: [{ name: 'n', domain: '.example.com', path: '/', value: '2' }] });

  let list = upsertProfile([], a).list;
  const outcome = upsertProfile(list, b);
  assert.equal(outcome.replaced, false, '前缀相同但邮箱不同，不应互相覆盖');
  assert.equal(outcome.list.length, 2);
});

test('upsertProfile：同 id 覆盖（重复导入同一文件）', () => {
  const p = createProfile({ id: 'p1', site: 'a.com', label: 'x', cookies: [{ name: 'n', domain: '.a.com', path: '/', value: 'v' }] });
  const list = upsertProfile([], p).list;
  const again = upsertProfile(list, createProfile({ id: 'p1', site: 'a.com', label: 'x2', cookies: [{ name: 'n', domain: '.a.com', path: '/', value: 'w' }] }));
  assert.equal(again.replaced, true);
  assert.equal(again.list.length, 1);
});

test('upsertProfile：双方都无邮箱时按相同名称去重', () => {
  const a = createProfile({ site: 'a.com', label: '手动名', cookies: [{ name: 'n', domain: '.a.com', path: '/', value: '1' }] });
  const b = createProfile({ site: 'a.com', label: '手动名', cookies: [{ name: 'n', domain: '.a.com', path: '/', value: '2' }] });
  const outcome = upsertProfile(upsertProfile([], a).list, b);
  assert.equal(outcome.replaced, true);
  assert.equal(outcome.list.length, 1);
});

test('upsertProfile：有邮箱的不会覆盖手动命名（那可能是另一个账号）', () => {
  const manual = createProfile({ site: 'example.com', label: '我的主号', cookies: [{ name: 'n', domain: '.example.com', path: '/', value: '1' }] });
  const withEmail = createProfile({ site: 'example.com', email: 'alice@example.com', cookies: [{ name: 'n', domain: '.example.com', path: '/', value: '2' }] });
  const outcome = upsertProfile([manual], withEmail);
  assert.equal(outcome.replaced, false);
  assert.equal(outcome.list.length, 2);
});

test('upsertProfile 对非法输入安全', () => {
  assert.deepEqual(upsertProfile(null, null).list, []);
  assert.deepEqual(upsertProfile([], null).replaced, false);
  assert.deepEqual(upsertProfile([], { label: 'no id' }).list, []);
});

// ───────────────── 与原版 cookieswapper 的格式互通 ─────────────────

/** 构造一个原版格式的最小样本（字段名照抄真实导出文件）。 */
function makeForeignExport() {
  return {
    version: 1,
    exportedAt: 1790000201055,
    state: {
      domains: {
        'example.com': {
          entries: [{
            id: 'manual-1789464295013-abc123def456',
            label: 'alice@example.com',
            source: 'manual',
            createdAt: 1789464295013,
            signature: 'f71486047ff5253e0fc0cd6813bd72a2:11474',
            cookies: [
              { name: 'device-id', value: 'v1', domain: 'example.com', path: '/', hostOnly: true,
                secure: true, httpOnly: false, sameSite: 'lax', expirationDate: 4102444800, storeId: '0' },
              { name: '__Secure-session-token', value: 'v2', domain: 'example.com', path: '/',
                hostOnly: true, secure: true, httpOnly: true, sameSite: 'lax', expirationDate: 4102444800, storeId: '0' }
            ],
            siteData: {
              origin: 'https://example.com',
              localStorage: { 'device-id': 'abc', '_account': 'user-xyz' },
              sessionStorage: { '_sli': '1' }
            },
            originUrl: 'https://example.com'
          }]
        }
      }
    }
  };
}

test('isForeignExport 只认原版结构，不误判自家格式', () => {
  assert.equal(isForeignExport(makeForeignExport()), true);
  assert.equal(isForeignExport(buildExportPayload({}, 0)), false);
  assert.equal(isForeignExport({ state: {} }), false);
  assert.equal(isForeignExport({ state: { domains: 'not-object' } }), false);
  assert.equal(isForeignExport(null), false);
});

test('导入原版格式：字段正确映射到内部结构', () => {
  const result = validateImportPayload(makeForeignExport());
  assert.equal(result.ok, true);
  assert.equal(result.sourceFormat, 'cookieswapper.aminox.dev');

  const list = result.data.bySite['example.com'];
  assert.equal(list.length, 1);

  const p = list[0];
  assert.equal(p.id, 'manual-1789464295013-abc123def456');
  assert.equal(p.label, 'alice@example.com');
  assert.equal(p.accountEmail, 'alice@example.com', 'label 是邮箱应被识别为账号');
  assert.equal(p.site, 'example.com');
  assert.equal(p.cookies.length, 2, '两个 cookie 都应保留');
  assert.equal(p.cookies.find((c) => c.name === 'device-id').value, 'v1');
  assert.equal(p.cookies.find((c) => c.httpOnly === true).name, '__Secure-session-token');

  // siteData -> storages
  assert.deepEqual(Object.keys(p.storages), ['https://example.com']);
  assert.equal(p.storages['https://example.com'].local._account, 'user-xyz');
  assert.equal(p.storages['https://example.com'].session._sli, '1');
  assert.equal(p.stats.originCount, 1);

  // 原签名保留，便于往返导出
  assert.equal(p.sourceSignature, 'f71486047ff5253e0fc0cd6813bd72a2:11474');
  assert.equal(p.sourceOriginUrl, 'https://example.com');
});

test('导出兼容格式：结构、字段名与顶层形状都对得上原版', () => {
  const { bySite } = validateImportPayload(makeForeignExport()).data;
  const out = toForeignExport(bySite, 1790000201055);

  assert.deepEqual(Object.keys(out).sort(), ['exportedAt', 'state', 'version']);
  assert.equal(out.version, 1);
  assert.equal(typeof out.exportedAt, 'number', 'exportedAt 应是毫秒数字，与原版一致');
  assert.deepEqual(Object.keys(out.state.domains), ['example.com']);

  const entry = out.state.domains['example.com'].entries[0];
  assert.deepEqual(Object.keys(entry).sort(),
    ['cookies', 'createdAt', 'id', 'label', 'originUrl', 'signature', 'siteData', 'source'].sort());
  assert.equal(entry.id, 'manual-1789464295013-abc123def456');
  assert.equal(entry.source, 'manual');
  assert.equal(entry.signature, 'f71486047ff5253e0fc0cd6813bd72a2:11474', '原签名应原样带回');
  assert.equal(entry.originUrl, 'https://example.com');

  const cookie = entry.cookies.find((c) => c.name === 'device-id');
  assert.deepEqual(Object.keys(cookie).sort(),
    ['domain', 'expirationDate', 'hostOnly', 'httpOnly', 'name', 'path', 'sameSite', 'secure', 'storeId', 'value'].sort());
  assert.equal(cookie.hostOnly, true);
  assert.equal(cookie.expirationDate, 4102444800);

  assert.equal(entry.siteData.origin, 'https://example.com');
  assert.equal(entry.siteData.localStorage._account, 'user-xyz');
  assert.equal(entry.siteData.sessionStorage._sli, '1');
});

test('原版格式往返：导入再导出，关键信息不丢', () => {
  const { bySite } = validateImportPayload(makeForeignExport()).data;
  const out = toForeignExport(bySite, 0);
  const entry = out.state.domains['example.com'].entries[0];
  const original = makeForeignExport().state.domains['example.com'].entries[0];

  assert.equal(entry.id, original.id);
  assert.equal(entry.label, original.label);
  assert.equal(entry.signature, original.signature);
  assert.equal(entry.cookies.length, original.cookies.length);
  assert.deepEqual(entry.siteData, original.siteData);

  // 再导入一次仍然一致（幂等）
  const again = validateImportPayload(out);
  assert.equal(again.ok, true);
  assert.equal(again.data.bySite['example.com'][0].cookies.length, 2);
});

test('自家格式导出没有 sourceSignature 时生成形状一致的占位签名', () => {
  const { bySite } = toNative();
  const out = toForeignExport(bySite, 0);
  const entry = out.state.domains['example.com'].entries[0];

  assert.match(entry.signature, /^[0-9a-f]{32}:\d+$/, '占位签名应形如 md5:长度');
  assert.equal(Number(entry.signature.split(':')[1]), JSON.stringify(entry.cookies).length);
});

function toNative() {
  const p = createProfile({
    id: 'p_local', site: 'example.com', email: 'new@example.com',
    cookies: [{ name: 'n', domain: 'example.com', path: '/', value: 'v', secure: true }]
  });
  return { bySite: { 'example.com': [p] } };
}

test('toForeignCookie 由 domain 前导点推断 hostOnly', () => {
  const { bySite } = validateImportPayload({
    app: 'cookieswapper', version: 1,
    bySite: {
      'a.com': [{ id: 'p1', label: 'x', site: 'a.com',
        cookies: [
          { name: 'dom', domain: '.a.com', path: '/', value: '1' },
          { name: 'host', domain: 'a.com', path: '/', value: '2' }
        ] }]
    }
  }).data;
  const cookies = toForeignExport(bySite, 0).state.domains['a.com'].entries[0].cookies;
  assert.equal(cookies.find((c) => c.name === 'dom').hostOnly, false, '带前导点是域 cookie');
  assert.equal(cookies.find((c) => c.name === 'host').hostOnly, true);
});

test('导入原版格式时彻底的空条目被丢弃，且不误判为失败', () => {
  const foreign = makeForeignExport();
  foreign.state.domains['example.com'].entries.push({ id: 'empty', label: 'x', cookies: [], siteData: {} });
  const result = validateImportPayload(foreign);
  assert.equal(result.ok, true);
  assert.equal(result.data.bySite['example.com'].length, 1, '三者皆无的条目应被丢弃');
});

test('导入原版格式时纯邮箱占位账号被保留', () => {
  // 原版兼容路径与本扩展格式路径必须用同一套判定，
  // 否则同一种数据在某个入口被静默丢掉
  const foreign = makeForeignExport();
  foreign.state.domains['example.com'].entries.push({
    id: 'holder', label: 'holder@example.com', cookies: [], siteData: {}
  });
  const result = validateImportPayload(foreign);
  assert.equal(result.ok, true);
  assert.equal(result.data.bySite['example.com'].length, 2, '占位账号应被保留');
  const holder = result.data.bySite['example.com'].find((p) => p.label === 'holder@example.com');
  assert.ok(holder, '应能找到占位账号');
  assert.equal(holder.accountEmail, 'holder@example.com');
  assert.equal(holder.cookies.length, 0);
});

test('原版格式没有可用会话时明确报错', () => {
  const empty = { version: 1, exportedAt: 0, state: { domains: { 'a.com': { entries: [] } } } };
  const result = validateImportPayload(empty);
  assert.equal(result.ok, false);
  assert.match(result.errors.join(''), /没有可导入的会话/);
});


// ───────────────────────────── 展示辅助 ─────────────────────────────

test('formatTimestamp 给出人类可读的相对时间', () => {
  const now = 1_700_000_000_000;
  assert.equal(formatTimestamp(now - 10_000, now), '刚刚');
  assert.equal(formatTimestamp(now - 5 * 60_000, now), '5 分钟前');
  assert.equal(formatTimestamp(now - 3 * 3600_000, now), '3 小时前');
  assert.equal(formatTimestamp(now - 2 * 86400_000, now), '2 天前');
  assert.equal(formatTimestamp(0, now), '—');
  assert.equal(formatTimestamp(null, now), '—');
});

test('formatTimestamp 超过 30 天回退到日期', () => {
  const now = 1_700_000_000_000;
  const old = now - 60 * 86400_000;
  assert.match(formatTimestamp(old, now), /^\d{4}-\d{2}-\d{2}$/);
});

test('summarizeProfile 只暴露 UI 需要的字段，不带 cookie 明细', () => {
  const now = 1_700_000_000_000;
  const profile = createProfile({
    label: '账号A',
    site: 'example.com',
    cookies: [{ name: 'n', domain: '.example.com', path: '/', value: 'secret' }],
    storages: { 'https://example.com': { local: { token: 'secret' }, session: {} } },
    now: now
  });

  const summary = summarizeProfile(profile, now);
  assert.equal(summary.label, '账号A');
  assert.equal(summary.cookieCount, 1);
  assert.equal(summary.originCount, 1);
  assert.equal(summary.updatedLabel, '刚刚');
  assert.equal('cookies' in summary, false, '摘要不应带 cookie 明细');
  assert.equal('storages' in summary, false);
  assert.equal(JSON.stringify(summary).includes('secret'), false);
  assert.equal(summarizeProfile(null), null);
});

// ───────────────── 批量导入纯邮箱占位账号 ─────────────────

test('parseEmailList 容忍各种分隔符、注释、表格包装', () => {
  // 换行
  assert.deepEqual(parseEmailList('a@x.com\nb@x.com').emails, ['a@x.com', 'b@x.com']);
  // 逗号 / 分号 / 制表符 / 空格混用 —— 从聊天记录或表格直接粘进来都能用
  assert.deepEqual(parseEmailList('a@x.com,b@x.com;c@x.com\td@x.com e@x.com').emails,
    ['a@x.com', 'b@x.com', 'c@x.com', 'd@x.com', 'e@x.com']);
  // # 注释行与空行跳过
  assert.deepEqual(parseEmailList('# 备注\n\na@x.com\n\n  \nb@x.com\n').emails, ['a@x.com', 'b@x.com']);
  // 表格/引号包装
  assert.deepEqual(parseEmailList('<a@x.com>, "b@x.com", c@x.com').emails,
    ['a@x.com', 'b@x.com', 'c@x.com']);
});

test('parseEmailList 去重并统一小写，非法片段计入 dropped', () => {
  const mixed = parseEmailList('A@X.com\na@x.com\n这不是邮箱\n12345\nb@x.com');
  assert.deepEqual(mixed.emails, ['a@x.com', 'b@x.com'], '重复与大小写差异应合并');
  assert.equal(mixed.dropped, 2, '两个非邮箱片段');

  // 空输入不抛异常
  assert.deepEqual(parseEmailList(''), { emails: [], dropped: 0 });
  assert.deepEqual(parseEmailList('   \n  '), { emails: [], dropped: 0 });
  assert.deepEqual(parseEmailList(null), { emails: [], dropped: 0 });
  assert.deepEqual(parseEmailList(undefined), { emails: [], dropped: 0 });
});

test('looksLikeEmailList 不抢 JSON 的地盘', () => {
  assert.equal(looksLikeEmailList('a@x.com'), true);
  assert.equal(looksLikeEmailList('# 注释\na@x.com'), true);
  // JSON 形状必须留给 JSON 路径处理，否则会被当成「一堆认不出的邮箱」
  assert.equal(looksLikeEmailList('{"app":"cookieswapper"}'), false);
  assert.equal(looksLikeEmailList('[{"id":"p1"}]'), false);
  assert.equal(looksLikeEmailList('hello world'), false);
  assert.equal(looksLikeEmailList(''), false);
  assert.equal(looksLikeEmailList(null), false);
});

test('validateImportPayload 走邮箱列表路径需要站点，缺站点时明确报错', () => {
  const noSite = validateImportPayload('a@x.com\nb@x.com');
  assert.equal(noSite.ok, false);
  assert.match(noSite.errors.join(''), /归属站点/, '必须说清为什么不能导，而不是静默失败');

  const withSite = validateImportPayload('a@x.com\nb@x.com', { site: 'example.com' });
  assert.equal(withSite.ok, true);
  assert.equal(withSite.sourceFormat, 'email-list');
  assert.equal(withSite.imported, 2);
  const list = withSite.data.bySite['example.com'];
  assert.equal(list.length, 2);
  // 占位账号：有邮箱、无 cookie
  assert.deepEqual(list.map((p) => p.accountEmail), ['a@x.com', 'b@x.com']);
  assert.deepEqual(list.map((p) => p.label), ['a@x.com', 'b@x.com'], 'label 用完整邮箱');
  assert.ok(list.every((p) => p.cookies.length === 0), '占位账号不该有 cookie');
  // id 必须互不相同
  assert.equal(new Set(list.map((p) => p.id)).size, 2);
});

test('邮箱列表导入是幂等的：重复导入同一份不产生重复账号', () => {
  const list = 'a@x.com\nb@x.com\nc@x.com';
  const first = validateImportPayload(list, { site: 'example.com' });
  const second = validateImportPayload(list, { site: 'example.com' });

  // id 由 (站点, 邮箱) 派生，所以两次完全一致
  assert.deepEqual(
    first.data.bySite['example.com'].map((p) => p.id),
    second.data.bySite['example.com'].map((p) => p.id)
  );

  const merged = mergeProfiles(first.data.bySite, second.data.bySite);
  assert.equal(merged.bySite['example.com'].length, 3, '重复导入不该堆出 6 条');
});

test('占位账号之后登录保存真实 cookie 时被同邮箱覆盖', () => {
  const now = 1_700_000_000_000;
  const placeholders = validateImportPayload('me@x.com', { site: 'example.com' });
  const before = placeholders.data.bySite['example.com'][0];
  assert.equal(before.cookies.length, 0);

  // 用户登录后点「保存当前会话」
  const real = createProfile({
    site: 'example.com', email: 'me@x.com', now: now + 5000,
    cookies: [{ name: 'sess', domain: 'example.com', path: '/', value: 'v' }]
  });
  const merged = mergeProfiles(placeholders.data.bySite, { 'example.com': [real] });
  const list = merged.bySite['example.com'];

  assert.equal(list.length, 1, '同邮箱应覆盖而不是新增');
  assert.equal(list[0].cookies.length, 1, 'cookie 应被补上');
  assert.equal(list[0].createdAt, before.createdAt, 'createdAt 保留，占位时间仍有意义');
});

test('buildPlaceholderProfiles 对无站点或空列表返回空数组', () => {
  assert.deepEqual(buildPlaceholderProfiles(['a@x.com'], ''), []);
  assert.deepEqual(buildPlaceholderProfiles([], 'example.com'), []);
  assert.deepEqual(buildPlaceholderProfiles(null, 'example.com'), []);
});

test('isImportableProfile 的判定边界', () => {
  // 有邮箱即算数（占位账号）
  assert.equal(isImportableProfile({ accountEmail: 'a@x.com', cookies: [], storages: {} }), true);
  // 有 cookie 或 storage 也算
  assert.equal(isImportableProfile({ accountEmail: '', cookies: [{ name: 'n' }], storages: {} }), true);
  assert.equal(isImportableProfile({ accountEmail: '', cookies: [], storages: { 'https://a.com': {} } }), true);
  // 三者皆无才是垃圾
  assert.equal(isImportableProfile({ accountEmail: '', cookies: [], storages: {} }), false);
  assert.equal(isImportableProfile({}), false);
  assert.equal(isImportableProfile(null), false);
  assert.equal(isImportableProfile('x'), false);
  // 非法邮箱不算数
  assert.equal(isImportableProfile({ accountEmail: 'not-an-email', cookies: [], storages: {} }), false);
});

test('占位账号不得覆盖已有登录态（回归：导入邮箱列表曾清空已登录账号的 cookie）', () => {
  const now = 1_700_000_000_000;
  const cookies = (n) => Array.from({ length: n }, (_, i) => (
    { name: 'c' + i, domain: 'example.com', path: '/', value: 'v' }));

  // 已登录账号：23 个 cookie
  const logged = createProfile({
    site: 'example.com', email: 'me@x.com', now: now, cookies: cookies(23)
  });
  // 导入邮箱列表造出的占位账号：同邮箱、无 cookie
  const placeholder = buildPlaceholderProfiles(['me@x.com'], 'example.com', now + 5000)[0];

  const merged = mergeProfiles({ 'example.com': [logged] }, { 'example.com': [placeholder] });
  const kept = merged.bySite['example.com'][0];

  assert.equal(merged.bySite['example.com'].length, 1, '同邮箱仍应合为一条');
  assert.equal(kept.cookies.length, 23, '登录态必须原样保留，不能被空账号抹掉');
  assert.equal(kept.id, logged.id, '应保留原条目而非替换');
  assert.equal(merged.imported[0].skippedEmpty, true, '应如实标记「被跳过」');
});

test('反向：真实会话仍能覆盖占位账号（登录后补 cookie 的正常流程）', () => {
  const now = 1_700_000_000_000;
  const placeholder = buildPlaceholderProfiles(['new@x.com'], 'example.com', now)[0];
  const real = createProfile({
    site: 'example.com', email: 'new@x.com', now: now + 1000,
    cookies: [{ name: 'sess', domain: 'example.com', path: '/', value: 'v' }]
  });

  const merged = mergeProfiles({ 'example.com': [placeholder] }, { 'example.com': [real] });
  const kept = merged.bySite['example.com'][0];

  assert.equal(kept.cookies.length, 1, '占位账号应被补齐');
  assert.equal(kept.createdAt, placeholder.createdAt, 'createdAt 保留');
  assert.notEqual(merged.imported[0].skippedEmpty, true, '这不是跳过，是真覆盖');
});

test('双方都有数据时正常覆盖仍生效（修复不能过度保守）', () => {
  const now = 1_700_000_000_000;
  const cookies = (n) => Array.from({ length: n }, (_, i) => (
    { name: 'c' + i, domain: 'example.com', path: '/', value: 'v' }));

  const old = createProfile({ site: 'example.com', email: 'z@x.com', now: now, cookies: cookies(3) });
  const fresh = createProfile({ site: 'example.com', email: 'z@x.com', now: now + 1000, cookies: cookies(9) });
  const merged = mergeProfiles({ 'example.com': [old] }, { 'example.com': [fresh] });

  assert.equal(merged.bySite['example.com'][0].cookies.length, 9, '新的真实会话应覆盖旧的');
});

test('只有 storage 没有 cookie 的账号也不算「空」，不该被占位覆盖', () => {
  const now = 1_700_000_000_000;
  const withStorage = createProfile({
    site: 'example.com', email: 's@x.com', now: now,
    storages: { 'https://example.com': { local: { token: 'v' }, session: {} } }
  });
  const placeholder = buildPlaceholderProfiles(['s@x.com'], 'example.com', now + 5000)[0];

  const merged = mergeProfiles({ 'example.com': [withStorage] }, { 'example.com': [placeholder] });
  const kept = merged.bySite['example.com'][0];

  assert.equal(Object.keys(kept.storages).length, 1, '网页存储也是登录态的一部分，不能被抹掉');
  assert.equal(merged.imported[0].skippedEmpty, true);
});

// ───────────────── 设置 ─────────────────

test('sanitizeSettings 只认白名单字段，默认使用侧边栏', () => {
  const OFF = { uiMode: 'sidepanel', sync: { enabled: false, name: 'default', url: '', spaceId: '', healthMinutes: 5 } };
  assert.deepEqual(defaultSettings(), OFF);

  // 同步会在后台传数据，默认必须是关的（界面默认侧边栏）
  assert.deepEqual(sanitizeSettings(null), OFF);
  assert.deepEqual(sanitizeSettings(undefined), OFF);
  assert.deepEqual(sanitizeSettings('garbage'), OFF);
  assert.deepEqual(sanitizeSettings({}), OFF);

  assert.equal(sanitizeSettings({ uiMode: 'popup' }).uiMode, 'popup');
  assert.equal(sanitizeSettings({ uiMode: 'window' }).uiMode, 'sidepanel');
  assert.equal(sanitizeSettings({ uiMode: 1 }).uiMode, 'sidepanel');
  // 白名单之外的字段被丢弃
  assert.deepEqual(sanitizeSettings({ uiMode: 'popup', evil: 'x' }).evil, undefined);
});

test('sanitizeSettings 净化 sync 配置，且凭据绝不落在 settings 里', () => {
  const s = sanitizeSettings({
    sync: { enabled: true, name: '  Work  ', url: '  https://sync.example.com  ', spaceId: 'abc123' }
  });
  assert.equal(s.sync.enabled, true);
  assert.equal(s.sync.name, 'work', '名称应去空白并统一小写');
  assert.equal(s.sync.url, 'https://sync.example.com', 'URL 应去掉首尾空白');
  assert.equal(s.sync.spaceId, 'abc123');

  // 非布尔 / 非字符串一律回落
  const bad = sanitizeSettings({ sync: { enabled: 'yes', name: 123, url: 123, spaceId: null } });
  assert.deepEqual(bad.sync, { enabled: false, name: 'default', url: '', spaceId: '', healthMinutes: 5 });
  assert.deepEqual(sanitizeSettings({ sync: 'garbage' }).sync, { enabled: false, name: 'default', url: '', spaceId: '', healthMinutes: 5 });
  assert.equal(sanitizeSettings({ sync: { name: '  ' } }).sync.name, 'default', '空名称回落 default');
  assert.equal(sanitizeSettings({ sync: { name: 'x'.repeat(100) } }).sync.name.length, 64);
  assert.equal(normalizeSyncName('  MySpace  '), 'myspace');
  assert.equal(normalizeSyncName(null), '');

  // 超长输入被截断（防止有人拿超长串塞爆存储或请求）
  assert.equal(sanitizeSettings({ sync: { url: 'x'.repeat(900) } }).sync.url.length, 500);
  assert.equal(sanitizeSettings({ sync: { spaceId: 'y'.repeat(300) } }).sync.spaceId.length, 128);

  // **关键**：settings 会被导出进 JSON 文件，凭据（等于解密密钥）绝不能进这里
  const withCred = sanitizeSettings({ sync: { enabled: true, url: 'https://x', credential: 'SECRET' } });
  assert.equal(JSON.stringify(withCred).includes('SECRET'), false, '凭据不该出现在 settings 里');
  assert.deepEqual(Object.keys(withCred.sync).sort(), ['enabled', 'healthMinutes', 'name', 'spaceId', 'url']);
});

test('定时检查默认 5 分钟，允许关闭且不接受任意间隔或带凭据的地址', () => {
  for (const healthMinutes of [0, 5, 15, 30, 60]) {
    assert.equal(sanitizeSettings({ sync: { healthMinutes } }).sync.healthMinutes, healthMinutes);
  }
  for (const healthMinutes of [-1, 1, 9999, '0', null]) {
    assert.equal(sanitizeSettings({ sync: { healthMinutes } }).sync.healthMinutes, 5);
  }
  assert.equal(core.healthEndpoint('https://sync.test/sub///'), 'https://sync.test/sub/healthz');
  for (const url of ['', 'http:', 'file:///tmp', 'https://a:b@test', 'https://test?', 'https://test#fragment']) {
    assert.equal(core.healthEndpoint(url), '');
  }
});

test('自动保存需要唯一且完整的身份匹配，排除共享标志、过期、不同路径与冲突', () => {
  const url = 'https://app.example.com/account';
  const uid = { name: 'uid', value: 'test-user', domain: '.example.com', path: '/' };
  const sid = { ...uid, name: 'sid', value: 'sample', path: '/account' };
  const other = { ...uid, name: 'session', domain: 'other.example.com' };
  const profile = { id: '1', cookies: [uid, sid, other, { ...sid, path: '/accounts' }] };
  const match = (cookies, profiles = [profile]) => core.matchRenewalProfile(profiles, cookies, url);
  assert.equal(match([uid, sid]), profile);
  assert.equal(match([uid, sid], [profile, { ...profile, deleted: true }]), profile);
  assert.equal(match([uid, sid], [profile, { ...profile, id: '2' }]), null);
  for (const cookies of [[], [uid], [sid], [uid, { ...sid, value: 'different' }],
    [uid, { ...sid, expirationDate: 1 }], [uid, { ...sid, storeId: '1' }]]) {
    assert.equal(match(cookies), null);
  }
  for (const name of ['lang', 'logged_in', 'csrf_token', 'XSRF-TOKEN']) {
    const cookies = [{ ...uid, name }];
    assert.equal(match(cookies, [{ id: '1', cookies }]), null);
  }
});

test('只保存已有同值 Cookie 的网站有效期，不加入新值，保留其他属性与网页存储', () => {
  const c = { name: 'uid', domain: 'test', value: 'sample', expirationDate: 300, path: '/' };
  const profile = { cookies: [c], updatedAt: 10, storages: { test: { local: { theme: 'dark' } } } };
  const original = structuredClone(profile);
  for (const patch of [{ value: 'different' }, { name: 'new' }, { path: '/admin' }, { storeId: '1' },
    { secure: true }, { httpOnly: true }, { expirationDate: 1 }, { expirationDate: undefined }]) {
    assert.equal(core.saveCookieExpirations(profile, [{ ...c, expirationDate: 400, ...patch }], 2000), false);
  }
  assert.deepEqual(profile, original);
  assert.equal(core.saveCookieExpirations(profile, [{ ...c, expirationDate: 400 }], 2000), true);
  assert.equal(core.saveCookieExpirations(profile, [{ ...c }], 3000), false);
  assert.deepEqual(profile, { ...original, cookies: [{ ...original.cookies[0], expirationDate: 400 }], updatedAt: 2000 });
});

test('parseStoredState 保留 settings 并能从坏数据恢复默认', () => {
  const on = parseStoredState({ version: 1, bySite: {}, settings: { uiMode: 'popup' } });
  assert.equal(on.settings.uiMode, 'popup');

  // 旧版本存储里没有 settings —— 必须回落到默认关，而不是 undefined
  const legacy = parseStoredState({ version: 1, bySite: {} });
  assert.deepEqual(legacy.settings, defaultSettings());
});

// ───────────────── 端到端加密同步 ─────────────────

test('generateCredential 产出高熵且 URL 安全的凭据', () => {
  const a = generateCredential();
  const b = generateCredential();
  assert.ok(a.length >= 40, '长度应足够（32 字节 base64url 约 43 字符）');
  // URL 安全字符集：避免 + / = 在 URL、shell、聊天工具里被转义或截断
  assert.match(a, /^[A-Za-z0-9_-]+$/, '不该含 + / = 等需转义的字符');
  assert.notEqual(a, b, '两次生成必须不同');
});

test('deriveSpaceId：名称 + 凭据共同决定空间 ID', async () => {
  const a = 'credential-alpha';
  const b = 'credential-beta';
  const idA = await deriveSpaceId('work', a);
  assert.equal(idA.length, 64, 'SHA-256 十六进制应为 64 字符');
  assert.equal(await deriveSpaceId('work', a), idA, '同名称+同凭据必须稳定得到同一 ID（多设备同步的前提）');
  assert.equal(await deriveSpaceId('  WORK  ', a), idA, '名称规范化后应命中同一空间');
  assert.notEqual(await deriveSpaceId('work', b), idA, '不同凭据必须得到不同 ID');
  assert.notEqual(await deriveSpaceId('home', a), idA, '不同名称必须得到不同 ID');
  // 空值不该产出可用 ID
  assert.equal(await deriveSpaceId('', a), '');
  assert.equal(await deriveSpaceId('work', ''), '');
  assert.equal(await deriveSpaceId(null, a), '');
  assert.equal(await deriveSpaceId('work', null), '');
});

test('encryptPayload / decryptPayload 往返一致，且密文里看不到明文', async () => {
  const cred = 'test-credential';
  const payload = {
    bySite: { 'example.com': [{ id: 'p1', accountEmail: 'a@x.com',
      cookies: [{ name: 'sess', value: 'SUPER-SECRET-TOKEN' }] }] }
  };
  const cipher = await encryptPayload('work', cred, payload);
  assert.ok(cipher.length > 0);

  // 这是整个设计的意义所在：密文里绝不该出现明文
  assert.equal(cipher.includes('SUPER-SECRET-TOKEN'), false, '密文泄露了明文');
  assert.equal(cipher.includes('a@x.com'), false, '密文泄露了邮箱');

  const back = await decryptPayload('work', cred, cipher);
  assert.deepEqual(back, payload, '解密应还原出原对象');
});

test('decryptPayload 对错名称 / 错凭据 / 损坏密文返回 null 而不抛', async () => {
  const cipher = await encryptPayload('work', 'right-credential', { hello: 'world' });

  // 另一台设备用了不同凭据或不同名称 —— 要能从容处理，不能崩
  assert.equal(await decryptPayload('work', 'wrong-credential', cipher), null);
  assert.equal(await decryptPayload('home', 'right-credential', cipher), null, '名称不同也解不开');
  // 被篡改（AES-GCM 认证标签会拒绝）
  assert.equal(await decryptPayload('work', 'right-credential', 'AAAA' + cipher.slice(4)), null);
  // 坏输入
  assert.equal(await decryptPayload('work', 'right-credential', ''), null);
  assert.equal(await decryptPayload('work', 'right-credential', null), null);
  assert.equal(await decryptPayload('work', 'right-credential', 'not-base64!!!'), null);
  assert.equal(await decryptPayload('work', 'right-credential', 'AAAA'), null, '短于 IV 长度');
});

test('每次加密的密文都不同（IV 随机）', async () => {
  const cred = 'same-credential';
  const payload = { same: 'data' };
  const a = await encryptPayload('work', cred, payload);
  const b = await encryptPayload('work', cred, payload);
  assert.notEqual(a, b, 'IV 必须随机，否则相同明文会产生相同密文');
  // 但都能解回同一个值
  assert.deepEqual(await decryptPayload('work', cred, a), payload);
  assert.deepEqual(await decryptPayload('work', cred, b), payload);
});

// ── 合并 ──

const mkRemote = (id, email, updatedAt, extra) => Object.assign({
  id: id, accountEmail: email, site: 'example.com', updatedAt: updatedAt,
  cookies: [{ name: 's', domain: 'example.com', path: '/', value: 'v' }], storages: {}
}, extra || {});

test('mergeProfilesByTime：远端新增会被收下', () => {
  const r = mergeProfilesByTime({}, { 'example.com': [mkRemote('p1', 'a@x.com', 100)] });
  assert.equal(r.bySite['example.com'].length, 1);
  assert.equal(r.changed, true, '本地应从「没有」变为「有」');
});

test('mergeProfilesByTime：时间戳新者胜（双向都测）', () => {
  // 远端更新 → 取远端
  const newerRemote = mergeProfilesByTime(
    { 'example.com': [mkRemote('p1', 'a@x.com', 100)] },
    { 'example.com': [mkRemote('p1', 'a@x.com', 200, { cookies: [{ name: 'remote-new' }] })] }
  );
  assert.equal(newerRemote.bySite['example.com'][0].cookies[0].name, 'remote-new');
  assert.equal(newerRemote.changed, true);

  // 本地更新 → 保留本地，且不该标记为 changed（避免无意义的回写）
  const olderRemote = mergeProfilesByTime(
    { 'example.com': [mkRemote('p1', 'a@x.com', 300, { cookies: [{ name: 'local-new' }] })] },
    { 'example.com': [mkRemote('p1', 'a@x.com', 200)] }
  );
  assert.equal(olderRemote.bySite['example.com'][0].cookies[0].name, 'local-new');
  assert.equal(olderRemote.changed, false, '本地更新时不该报告 changed');
});

test('墓碑防止已删除的账号复活（双向同步最容易出的 bug）', () => {
  // 设备 A 删除了账号并上传墓碑；设备 B 本地还有副本且时间更旧。
  // 若没有墓碑机制，B 会按「新者胜」把自己的副本传回去，删掉的账号自己复活。
  const localCopy = mkRemote('p1', 'a@x.com', 100);
  const tombstone = makeTombstone(localCopy, 500);

  const r = mergeProfilesByTime({ 'example.com': [localCopy] }, { 'example.com': [tombstone] });

  assert.equal(r.bySite['example.com'][0].deleted, true, '墓碑应覆盖更旧的副本');
  assert.equal(r.changed, true);
  // 墓碑只是同步标记，不该出现在 UI 里
  assert.equal((filterTombstones(r.bySite)['example.com'] || []).length, 0, '删除应生效');
});

test('删除标记经本地读写和双端反复合并仍不可见，且不保留旧数据', () => {
  const site = 'example.com';
  const live = mkRemote('p1', 'a@x.com', 100);
  const marker = makeTombstone(live, 200);
  const reload = (bySite) => parseStoredState(JSON.parse(JSON.stringify({ bySite }))).bySite;
  let a = reload({ [site]: [{ ...live, ...marker }] });
  let b = { [site]: [live] };
  for (let i = 0; i < 2; i++) {
    b = reload(mergeProfilesByTime(b, a).bySite);
    a = reload(mergeProfilesByTime(a, b).bySite);
    for (const side of [a, b]) {
      assert.deepEqual(side[site], [marker]);
      assert.deepEqual(filterTombstones(side), {});
    }
  }
  const replacement = mkRemote('p2', 'a@x.com', 300, { createdAt: 300 });
  assert.deepEqual(upsertProfile(a[site], replacement).list, [replacement]);
});

test('同毫秒的删除优先于编辑，更新的编辑仍按原规则胜出', () => {
  const live = mkRemote('p1', 'a@x.com', 200);
  const deleted = makeTombstone(live, 200);
  const merge = (a, b) => mergeProfilesByTime({ 'example.com': [a] }, { 'example.com': [b] });
  assert.deepEqual(merge(live, deleted).bySite['example.com'], [deleted]);
  assert.deepEqual(merge(deleted, live).bySite['example.com'], [deleted]);
  const newer = { ...live, updatedAt: 201 };
  assert.deepEqual(merge(deleted, newer).bySite['example.com'], [newer]);
});

test('同毫秒编辑同一条时保留云端已提交的版本，重复同步不再变化', () => {
  const a = mkRemote('p1', '', 200, { label: 'A' });
  const b = { ...a, label: 'B' };
  const cloud = { 'example.com': [a] };
  const r = mergeProfilesByTime({ 'example.com': [b] }, cloud);
  assert.equal(r.changed, true);
  assert.deepEqual(r.bySite, cloud);
  assert.equal(mergeProfilesByTime(r.bySite, cloud).changed, false);
});

test('makeTombstone 带上时间戳与被删账号的标识', () => {
  const t = makeTombstone({ id: 'p1', accountEmail: 'a@x.com', site: 'example.com' }, 12345);
  assert.equal(t.deleted, true);
  assert.equal(t.updatedAt, 12345);
  assert.equal(t.accountEmail, 'a@x.com');
  assert.equal(t.id, 'p1');
});

test('pruneTombstones 清掉过期墓碑、保留新墓碑与正常条目', () => {
  const now = 1_700_000_000_000;
  const old = makeTombstone({ id: 'old', site: 'example.com' }, now - TOMBSTONE_TTL_MS - 1);
  const fresh = makeTombstone({ id: 'fresh', site: 'example.com' }, now - 1000);
  const live = mkRemote('live', 'a@x.com', now - 5000);

  const kept = pruneTombstones({ 'example.com': [old, fresh, live] }, now)['example.com'];
  assert.equal(kept.length, 2, '过期墓碑应被清掉');
  assert.equal(kept.some((p) => p.id === 'old'), false);
  assert.equal(kept.some((p) => p.id === 'fresh'), true);
  assert.equal(kept.some((p) => p.id === 'live'), true, '正常条目不能被当成墓碑清掉');
});

test('mergeProfilesByTime：跨设备 id 不同时按邮箱识别为同一账号', () => {
  // 占位账号的 id 是 (站点, 邮箱) 派生的，手存的不是 —— 不能只按 id 匹配，
  // 否则同一账号会在两台设备上各存一份、同步后变成两条。
  const r = mergeProfilesByTime(
    { 'example.com': [mkRemote('local-id', 'a@x.com', 100)] },
    { 'example.com': [mkRemote('remote-id', 'a@x.com', 200)] }
  );
  assert.equal(r.bySite['example.com'].length, 1, '同邮箱应合并为一条，而非堆两条');
  assert.equal(r.bySite['example.com'][0].id, 'remote-id', '取了更新的远端版本');
});

test('mergeProfilesByTime 对空集与坏输入返回空而不抛', () => {
  assert.deepEqual(mergeProfilesByTime({}, {}).bySite, {});
  assert.deepEqual(mergeProfilesByTime(null, null).bySite, {});
  assert.deepEqual(mergeProfilesByTime('x', 123).bySite, {});
  // 远端条目缺 id 一律丢弃
  assert.deepEqual(mergeProfilesByTime({}, { 'a.com': [{ accountEmail: 'a@x.com' }] }).bySite, {});
  // 不修改调用方传入的对象
  const local = { 'a.com': [mkRemote('p1', 'a@x.com', 1)] };
  const snapshot = JSON.stringify(local);
  mergeProfilesByTime(local, { 'a.com': [mkRemote('p1', 'a@x.com', 999, { cookies: [{ name: 'x' }] })] });
  assert.equal(JSON.stringify(local), snapshot, '合并不该就地改到入参');
});

test('mergeProfilesByTime 抵御原型污染', () => {
  const r = mergeProfilesByTime(
    JSON.parse('{"__proto__":[{"id":"evil","cookies":[]}]}'),
    JSON.parse('{"__proto__":[{"id":"evil2","cookies":[]}]}')
  );
  assert.equal(Object.prototype.hasOwnProperty.call(r.bySite, '__proto__'), false);
  assert.equal({}.polluted, undefined);
});

// ───────────────────────────── 当前登录态匹配 ─────────────────────────────

function matchCookie(name, value, extra) {
  return Object.assign({
    name: name,
    value: value,
    domain: '.example.com',
    path: '/',
    storeId: '0',
    expirationDate: 4102444800,
    secure: true,
    httpOnly: true,
    sameSite: 'lax'
  }, extra || {});
}

test('matchCurrentProfile：当前会话命中已保存账号，非身份 cookie 变化不影响', () => {
  const alice = createProfile({
    id: 'p_alice', label: 'Alice', site: 'example.com', now: 1000,
    cookies: [matchCookie('sessionid', 'aaa'), matchCookie('theme', 'dark')]
  });
  const bob = createProfile({
    id: 'p_bob', label: 'Bob', site: 'example.com', now: 1000,
    cookies: [matchCookie('sessionid', 'bbb'), matchCookie('theme', 'dark')]
  });
  const match = matchCurrentProfile(
    [alice, bob],
    [matchCookie('sessionid', 'aaa'), matchCookie('theme', 'light')],
    2000
  );
  assert.equal(match.profileId, 'p_alice');
  assert.equal(match.label, 'Alice');
});

test('matchCurrentProfile：同站点另一个未保存账号不会被误判为已有会话', () => {
  const alice = createProfile({
    id: 'p_alice', label: 'Alice', site: 'example.com', now: 1000,
    cookies: [matchCookie('sessionid', 'aaa'), matchCookie('theme', 'dark')]
  });
  const match = matchCurrentProfile(
    [alice],
    [matchCookie('sessionid', 'bbb'), matchCookie('theme', 'dark')],
    2000
  );
  assert.equal(match, null);
});

test('matchCurrentProfile：允许单个会话 cookie 轮换，只要其它身份 cookie 仍一致', () => {
  const saved = createProfile({
    id: 'p_gh', label: 'GitHub', site: 'example.com', now: 1000,
    cookies: [
      matchCookie('_gh_sess', 'old-rotating'),
      matchCookie('user_session', 'stable-session'),
      matchCookie('dotcom_user', 'alice'),
      matchCookie('theme', 'dark')
    ]
  });
  const match = matchCurrentProfile(
    [saved],
    [
      matchCookie('_gh_sess', 'new-rotating'),
      matchCookie('user_session', 'stable-session'),
      matchCookie('dotcom_user', 'alice'),
      matchCookie('theme', 'light')
    ],
    2000
  );
  assert.equal(match.profileId, 'p_gh');
});

test('matchCurrentProfile：没有身份类 cookie 时按完整快照保守匹配', () => {
  const saved = createProfile({
    id: 'p_plain', label: 'Plain', site: 'example.com', now: 1000,
    cookies: [matchCookie('alpha', '1'), matchCookie('beta', '2')]
  });
  const same = matchCurrentProfile(
    [saved],
    [matchCookie('alpha', '1'), matchCookie('beta', '2'), matchCookie('gamma', '3')],
    2000
  );
  assert.equal(same.profileId, 'p_plain');

  const changed = matchCurrentProfile(
    [saved],
    [matchCookie('alpha', '1'), matchCookie('beta', 'changed')],
    2000
  );
  assert.equal(changed, null, '同 key 不同值视为冲突，不误认');
});

test('matchCurrentProfile：忽略墓碑、无登录态会话和过期 cookie', () => {
  const tombstone = createProfile({
    id: 'p_dead', label: 'Dead', site: 'example.com', now: 1000,
    cookies: [matchCookie('sessionid', 'aaa')]
  });
  tombstone.deleted = true;
  const placeholder = createProfile({
    id: 'p_empty', label: 'holder@example.com', site: 'example.com', now: 1000, cookies: []
  });
  const noUsable = createProfile({
    id: 'p_expired', label: 'Expired', site: 'example.com', now: 1000,
    cookies: [matchCookie('sessionid', 'aaa')]
  });
  noUsable.cookies[0].expirationDate = 1;

  const match = matchCurrentProfile(
    [tombstone, placeholder, noUsable],
    [matchCookie('sessionid', 'aaa')],
    2000
  );
  assert.equal(match, null);
  assert.equal(matchCurrentProfile([], [matchCookie('sessionid', 'aaa')], 2000), null);
  assert.equal(matchCurrentProfile([tombstone], [], 2000), null);
});

test('matchCurrentProfile：多条候选选择身份 cookie 重合更多的一条', () => {
  const first = createProfile({
    id: 'p_a', label: 'A', site: 'example.com', now: 1000,
    cookies: [matchCookie('sessionid', 'shared'), matchCookie('username', 'alice')]
  });
  const second = createProfile({
    id: 'p_b', label: 'B', site: 'example.com', now: 2000,
    cookies: [matchCookie('sessionid', 'shared'), matchCookie('username', 'bob')]
  });
  const match = matchCurrentProfile(
    [first, second],
    [matchCookie('sessionid', 'shared'), matchCookie('username', 'alice')],
    3000
  );
  assert.equal(match.profileId, 'p_a');
});
test('matchCurrentProfile：共享的 csrf 类 cookie 不能掩盖会话 cookie 冲突', () => {
  const saved = createProfile({
    id: 'p_a', label: 'A', site: 'example.com', now: 1000,
    cookies: [matchCookie('csrftoken', 'same'), matchCookie('sessionid', 'aaa')]
  });
  const match = matchCurrentProfile(
    [saved],
    [matchCookie('csrftoken', 'same'), matchCookie('sessionid', 'bbb')],
    2000
  );
  assert.equal(match, null);
});

test('保活按精确来源分组，旧版规则升级后继续访问首页', () => {
  assert.equal(core.keepAliveOrigin('https://App.example.com:8443/report?date=now#chart'), 'https://app.example.com:8443');
  assert.equal(core.keepAliveOrigin('http://localhost:7070/'), 'http://localhost:7070');
  for (const url of ['chrome://newtab', 'about:blank', 'example.com', 'https://a:b@x.test', null]) {
    assert.equal(core.keepAliveOrigin(url), '');
  }
  assert.deepEqual(core.sanitizeKeepAlive({
    'https://example.com': { minutes: 60, path: '/ignored' },
    'https://other.test/submit': { minutes: 15 },
    'https://other.test': { minutes: 0 },
    'file:///': { minutes: 60 },
    '': { minutes: 60 }
  }), { 'https://example.com': { minutes: 60, visitPath: '/', lastAt: 0, status: '' } });
});

test('自定义保活地址接受站内路径和同源网址，保留普通查询参数', () => {
  const origin = 'https://app.example.com';
  for (const input of ['/account?view=all', 'https://APP.example.com:443/account?view=all', ' /reports/../account?view=all ']) {
    assert.deepEqual(core.parseKeepAliveAddress(origin, input), { ok: true, path: '/account?view=all' });
  }
  assert.equal(core.parseKeepAliveAddress(origin, '/').path, '/');
  assert.equal(core.parseKeepAliveAddress(origin, '/中文').path, '/%E4%B8%AD%E6%96%87');
});

test('保存与恢复保活任务时都拒绝跨站、歧义地址、凭据和页面片段', () => {
  const origin = 'https://app.example.com';
  for (const input of [
    '', 'relative', '//app.example.com/a', '/\\app.example.com', '/foo/..//example.com', null,
    'http://app.example.com/', 'https://app.example.com:1234/', 'https://other.example.com/',
    'https://u:p@app.example.com/', 'file:///home/', 'data:,example', '/#/home',
    '/account?access_token=test', '/account?%70assword=demo', '/a\nb'
  ]) {
    assert.equal(core.parseKeepAliveAddress(origin, input).ok, false, String(input));
    assert.deepEqual(core.sanitizeKeepAlive({ [origin]: { minutes: 15, visitPath: input } }), {});
  }
});

test('站点统计按账号数排序，忽略删除标记，计入占位账号，不泄漏明细', () => {
  const profile = { label: 'private', cookies: [{ value: 'hidden' }, { value: 'hidden2' }] };
  const deleted = { deleted: true, cookies: [{}] };
  const summary = core.summarizeSites({
    'gone.test': [deleted], 'empty.test': [], 'two.test': [profile, deleted],
    'many.test': [profile, { cookies: [], accountEmail: 'demo@test.local' }, null],
    'one.test': [profile]
  });
  assert.deepEqual(summary, {
    totals: { accounts: 4, withCookies: 3, cookies: 6 },
    sites: [
      { site: 'many.test', accounts: 2, withCookies: 1, cookies: 2 },
      { site: 'one.test', accounts: 1, withCookies: 1, cookies: 2 },
      { site: 'two.test', accounts: 1, withCookies: 1, cookies: 2 }
    ]
  });
  assert.deepEqual(core.summarizeSites(null), {
    totals: { accounts: 0, withCookies: 0, cookies: 0 }, sites: []
  });
});
