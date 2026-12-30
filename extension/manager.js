/* 数据管理视图与主面板共用导航和消息工具。只接收统计结果，不保留账号明细。 */
'use strict';

(function initManager() {
  const byId = function (id) { return document.getElementById(id); };
  const view = els.managerView;
  const back = byId('btn-manager-back');
  const refreshButton = byId('btn-manager-refresh');
  const configButton = byId('btn-manager-config');
  const sources = view.querySelectorAll('[data-source]');
  const search = byId('site-search');
  const summary = byId('data-summary');
  const detail = byId('data-detail');
  const notice = byId('manager-message');
  const note = byId('data-note');
  const table = byId('site-table');
  const rows = byId('site-rows');
  const visits = byId('visit-rows');
  const empty = byId('detail-empty');
  let source = 'local';
  let request = 0;
  let entries = [];
  let returnToSettings = false;

  function openManager(fromSettings) {
    returnToSettings = fromSettings;
    if (fromSettings) setPasswordVisibility(false);
    els.mainView.hidden = els.settingsView.hidden = true;
    view.hidden = false;
    document.title = '数据管理 - Cookie Swapper Plus';
    window.scrollTo(0, 0);
    back.focus();
    selectSource(fromSettings ? 'cloud' : 'local');
  }

  function closeManager(configure) {
    request++;
    view.hidden = true;
    entries = [];
    rows.replaceChildren();
    visits.replaceChildren();
    if (returnToSettings) {
      els.settingsView.hidden = false;
      document.title = '设置 - Cookie Swapper Plus';
      byId('btn-cloud-stats').focus();
    } else if (configure) {
      openSettings();
    } else {
      els.mainView.hidden = false;
      document.title = 'Cookie Swapper Plus';
      refresh();
      byId('btn-open-manager').focus({ preventScroll: true });
      window.scrollTo(0, 0);
    }
  }

  function selectSource(next) {
    source = next;
    for (const button of sources) button.setAttribute('aria-pressed', String(button.dataset.source === source));
    search.value = '';
    load();
  }

  function showSummary(stats) {
    const totals = stats.totals;
    byId('total-sites').textContent = stats.sites.length;
    byId('total-accounts').textContent = totals.accounts;
    byId('total-cookies').textContent = totals.cookies;
    byId('with-cookies').textContent = totals.withCookies;
    byId('without-cookies').textContent = totals.accounts - totals.withCookies;
    summary.hidden = false;
  }

  function buildSiteRow(entry) {
    const row = document.createElement('tr');
    const name = document.createElement('th');
    name.scope = 'row';
    name.textContent = entry.site;
    // 总长度对应账号数，蓝色段表示有 Cookie 的账号。搜索时保留相同比例尺。
    const bar = document.createElement('div');
    bar.className = 'site-bar';
    bar.style.width = (entry.accounts / entries[0].accounts * 100) + '%';
    const filled = document.createElement('span');
    filled.style.width = (entry.withCookies / entry.accounts * 100) + '%';
    bar.append(filled);
    name.append(bar);
    const accounts = document.createElement('td');
    accounts.textContent = entry.accounts;
    const cookies = document.createElement('td');
    cookies.textContent = entry.cookies;
    row.title = '含 Cookie ' + entry.withCookies + ' 个，无 Cookie ' + (entry.accounts - entry.withCookies) + ' 个';
    accounts.setAttribute('aria-label', entry.accounts + ' 个账号，' + row.title);
    row.append(name, accounts, cookies);
    return row;
  }

  function buildVisitRow(entry) {
    const row = document.createElement('div');
    row.className = 'visit-row';
    const info = document.createElement('div');
    info.className = 'visit-info';
    const name = document.createElement('strong');
    name.textContent = entry.site + visitPathLabel(entry.visitPath);
    const status = document.createElement('p');
    status.classList.toggle('is-error', entry.status === 'error');
    status.textContent = '每 ' + entry.minutes + ' 分钟 · ' + visitLabel(entry);
    info.append(name, status);
    if (entry.saveProfileId) {
      const save = document.createElement('p');
      save.classList.toggle('is-error', entry.saveStatus === 'error');
      save.textContent = '自动保存 Cookie 有效期 · ' + renewalLabel(entry);
      info.append(save);
    }
    const stop = document.createElement('button');
    stop.type = 'button';
    stop.className = 'btn btn-ghost btn-small';
    stop.textContent = '关闭';
    stop.setAttribute('aria-label', '关闭 ' + entry.site + ' 的页面保活');
    stop.addEventListener('click', async function () {
      stop.disabled = true;
      try {
        unwrap(await send('SET_KEEP_ALIVE', { origin: entry.site, enabled: false }), '关闭保活失败');
        showToast('已关闭 ' + entry.site + ' 的页面保活', 'success');
      } catch (err) {
        stop.disabled = false;
        showToast(err.message, 'error');
      }
    });
    row.append(info, stop);
    return row;
  }

  function renderList() {
    const keyword = search.value.toLowerCase().trim();
    const matches = entries.filter(function (entry) { return entry.site.toLowerCase().includes(keyword); });
    const isVisits = source === 'visits';
    table.hidden = isVisits || !matches.length;
    visits.hidden = !isVisits;
    empty.hidden = Boolean(matches.length);
    empty.textContent = keyword ? '没有匹配的域名' : isVisits ? '还没有开启页面保活的站点'
      : source === 'cloud' ? '云端还没有账号' : '保存或导入会话后，即可查看站点明细';
    const list = isVisits ? visits : rows;
    const fragment = document.createDocumentFragment();
    for (const entry of matches) fragment.append(isVisits ? buildVisitRow(entry) : buildSiteRow(entry));
    list.replaceChildren(fragment);
  }

  async function load() {
    const id = ++request;
    const isVisits = source === 'visits';
    const cloud = source === 'cloud';
    refreshButton.disabled = true;
    summary.hidden = detail.hidden = configButton.hidden = true;
    notice.hidden = false;
    byId('manager-notice').textContent = cloud ? '正在读取并解密云端数据…' : '正在读取本机数据…';
    note.textContent = cloud ? '按已保存的同步设置读取，仅在本机解密。查看时不会合并或上传。' : '';
    try {
      const result = isVisits ? await send('GET_KEEP_ALIVE') : await send('GET_SITE_STATS', { source });
      if (id !== request) return;
      configButton.hidden = !(result && result.needsConfig);
      unwrap(result, '读取失败，请重试');
      if (isVisits) {
        entries = Object.keys(result.sites).sort().map(function (origin) {
          return { site: origin, ...result.sites[origin] };
        });
        byId('detail-title').textContent = '已开启 · ' + entries.length;
        note.textContent = '在当前站点打开「页面保活」即可添加。仅本机生效，访问成功不代表登录已续期。';
      } else {
        entries = result.stats.sites;
        showSummary(result.stats);
        byId('detail-title').textContent = '站点明细';
        note.textContent = (cloud ? '云端版本 ' + result.version + ' · 只读查看，不会合并或上传。' : '本机统计包含尚未同步的账号。')
          + 'Cookie 数量按快照统计，不代表当前登录状态。';
      }
      renderList();
      notice.hidden = true;
      detail.hidden = false;
    } catch (err) {
      if (id !== request) return;
      byId('manager-notice').textContent = err.message;
    } finally {
      if (id === request) refreshButton.disabled = false;
    }
  }

  for (const button of sources) {
    button.addEventListener('click', function () {
      if (source !== button.dataset.source) selectSource(button.dataset.source);
    });
  }
  for (const button of [byId('btn-open-manager'), byId('btn-cloud-stats')]) {
    button.prepend(buildIcon('stats'));
    button.addEventListener('click', function () { openManager(button.id === 'btn-cloud-stats'); });
  }
  search.addEventListener('input', renderList);
  refreshButton.addEventListener('click', load);
  back.append(buildIcon('back'));
  back.addEventListener('click', function () { closeManager(false); });
  configButton.addEventListener('click', function () { closeManager(true); });

  chrome.runtime.onMessage.addListener(function (message) {
    if (message.type === 'KEEP_ALIVE_STATE') {
      if (!els.mainView.hidden && !keepPending) renderKeepAlive(message.sites[currentOrigin]);
      if (!view.hidden && source === 'visits') load();
    }
    if (message.type === 'LOCAL_DATA_CHANGED' && !view.hidden && source === 'local') load();
  });
})();
