/**
 * Cookie Swapper Plus —— 侧边栏 / 弹窗 UI。
 *
 * 本文件不做任何 cookie 操作，只负责：读状态 -> 渲染 -> 把用户意图发给 background。
 * 所有用户数据都通过 textContent / createElement 渲染，不使用 innerHTML。
 */
'use strict';

const core = globalThis.CookieSwapperCore;

const appVersion = chrome.runtime.getManifest().version;
for (const label of document.querySelectorAll('.app-version')) {
  label.textContent = 'v' + appVersion;
  label.title = '当前插件版本 ' + appVersion;
}

/** 以标准弹窗方式打开（background 通过 action.setPopup 传入 mode=popup）。 */
if (new URLSearchParams(window.location.search).get('mode') === 'popup') {
  document.documentElement.classList.add('popup-mode');
}

const els = {
  mainView: document.getElementById('main-view'),
  settingsView: document.getElementById('settings-view'),
  managerView: document.getElementById('manager-view'),
  keepToggle: document.getElementById('keep-toggle'),
  keepOptions: document.getElementById('keep-options'),
  keepMinutes: document.getElementById('keep-minutes'),
  keepResult: document.getElementById('keep-result'),
  keepAutoSave: document.getElementById('keep-auto-save'),
  keepSaveResult: document.getElementById('keep-save-result'),
  keepPath: document.getElementById('keep-path'),
  keepEdit: document.getElementById('keep-edit'),
  keepEditor: document.getElementById('keep-editor'),
  keepAddress: document.getElementById('keep-address'),
  keepCurrent: document.getElementById('keep-current'),
  keepHome: document.getElementById('keep-home'),
  keepCancel: document.getElementById('keep-cancel'),
  keepHint: document.getElementById('keep-hint'),
  btnOpenSettings: document.getElementById('btn-open-settings'),
  btnSettingsBack: document.getElementById('btn-settings-back'),
  btnSettingsSave: document.getElementById('btn-settings-save'),
  statusText: document.getElementById('status-text'),
  siteKey: document.getElementById('site-key'),
  siteHost: document.getElementById('site-host'),
  btnSave: document.getElementById('btn-save'),
  btnSaveExit: document.getElementById('btn-save-exit'),
  btnSignOut: document.getElementById('btn-sign-out'),
  uiModeSidepanel: document.getElementById('ui-mode-sidepanel'),
  uiModePopup: document.getElementById('ui-mode-popup'),
  syncStatus: document.getElementById('sync-status'),
  cloudStatus: document.getElementById('cloud-status'),
  cloudStatusText: document.getElementById('cloud-status-text'),
  healthMinutes: document.getElementById('health-minutes'),
  healthDetail: document.getElementById('health-detail'),
  btnHealth: document.getElementById('btn-health'),
  syncName: document.getElementById('sync-name'),
  syncUrl: document.getElementById('sync-url'),
  syncCredential: document.getElementById('sync-credential'),
  btnSyncTogglePassword: document.getElementById('btn-sync-toggle-password'),
  syncHint: document.getElementById('sync-hint'),
  syncToggle: document.getElementById('sync-toggle'),
  btnSyncGenerate: document.getElementById('btn-sync-generate'),
  btnSyncNow: document.getElementById('btn-sync-now'),
  saveForm: document.getElementById('save-form'),
  labelInput: document.getElementById('label-input'),
  saveHint: document.getElementById('save-hint'),
  btnSaveCancel: document.getElementById('btn-save-cancel'),
  btnSaveConfirm: document.getElementById('btn-save-confirm'),
  profileCount: document.getElementById('profile-count'),
  profilesList: document.getElementById('profiles-list'),
  btnExport: document.getElementById('btn-export'),
  exportChoice: document.getElementById('export-choice'),
  btnExportNative: document.getElementById('btn-export-native'),
  btnExportCompat: document.getElementById('btn-export-compat'),
  btnExportCancel: document.getElementById('btn-export-cancel'),
  btnImport: document.getElementById('btn-import'),
  importFile: document.getElementById('import-file'),
  toast: document.getElementById('toast')
};

/** 当前面板对应的站点键，由 GET_STATE 写入。 */
let currentSite = '';
let currentOrigin = '';
let currentTabId = null;
let keepPending = false;
let savedVisitPath = '/';
let refreshRequest = 0;
/** 当前浏览器登录态匹配到的已保存会话（{ profileId, label }），没有则为 null。 */
let currentMatch = null;
/** 待保存的会话是「仅保存」还是「保存并退出」。 */
let pendingSaveMode = 'keep';
let toastTimer = null;

// ───────────────────────────── 基础工具 ─────────────────────────────

function send(type, payload) {
  return chrome.runtime.sendMessage(Object.assign({ type: type }, payload || {}));
}

/** 操作状态只更新无障碍实时区域；视觉反馈统一走底部 Toast 与按钮禁用态。 */
function setStatus(text, variant) {
  els.statusText.textContent = text;
  if (variant) els.statusText.dataset.variant = variant;
}

function showToast(message, variant) {
  els.toast.textContent = message;
  els.toast.classList.remove('is-error', 'is-success');
  if (variant === 'error') els.toast.classList.add('is-error');
  if (variant === 'success') els.toast.classList.add('is-success');
  els.toast.hidden = false;

  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { els.toast.hidden = true; }, 3600);
}

/** 统一处理 background 返回的 {ok:false,error} 形态，失败时抛出让调用方中断。 */
function unwrap(response, fallbackMessage) {
  if (!response || response.ok !== true) {
    throw new Error((response && response.error) || fallbackMessage);
  }
  return response;
}

function setButtonsDisabled(disabled) {
  els.btnSave.disabled = disabled;
  els.btnSaveExit.disabled = disabled;
  els.btnSignOut.disabled = disabled;
  els.btnExport.disabled = disabled;
  els.btnImport.disabled = disabled;
}

// ───────────────────────────── 渲染 ─────────────────────────────

function visitLabel(rule) {
  if (!rule.lastAt) return '等待首次访问';
  const labels = { ok: '访问成功', redirect: '发生跳转', error: '访问失败' };
  const time = new Date(rule.lastAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  const today = new Date(rule.lastAt).toDateString() === new Date().toDateString();
  return (today ? time : core.formatTimestamp(rule.lastAt)) + ' · ' + labels[rule.status];
}

// 仅在编辑时展示完整查询参数。
function visitPathLabel(path = '/') {
  return path.replace(/\?.*$/, '?…');
}

function keepAddressHint(text, error) {
  els.keepHint.textContent = text || '只选本站只读页面，请勿填写密码或令牌。';
  els.keepHint.classList.toggle('is-error', Boolean(error));
  els.keepAddress.setAttribute('aria-invalid', String(Boolean(error)));
}

function editKeepAddress(open) {
  els.keepEditor.hidden = !open;
  els.keepEdit.parentElement.hidden = open;
  els.keepEdit.setAttribute('aria-expanded', String(open));
  els.keepAddress.value = open ? savedVisitPath : '';
  keepAddressHint();
  if (open) els.keepAddress.select();
}

async function useCurrentPage() {
  const origin = currentOrigin;
  const tabId = currentTabId;
  try {
    const page = unwrap(await send('GET_KEEP_ALIVE_PAGE', { origin, tabId }), '读取当前页面失败');
    if (tabId !== currentTabId || origin !== currentOrigin || els.keepEditor.hidden) return;
    els.keepAddress.value = page.path;
    keepAddressHint(page.omitted ? '只填入了路径，已略过查询参数和 # 片段。' : '');
    els.keepAddress.focus();
  } catch (err) {
    keepAddressHint(err.message, true);
  }
}

function renewalLabel(rule) {
  const labels = {
    saved: '已保存新有效期', unchanged: '有效期未变', skipped: '访问未成功，已跳过',
    unmatched: '未能确认原会话，请核对后手动保存', error: '保存失败，下次保活时重试'
  };
  return labels[rule.saveStatus] || '等待下次保活';
}

let savedAccountLabels = new Map();

function renderKeepAlive(rule) {
  const path = rule?.visitPath || '/';
  if (!rule || savedVisitPath !== path) editKeepAddress(false);
  savedVisitPath = path;
  els.keepPath.textContent = path === '/' ? '首页 /' : visitPathLabel(path);
  els.keepPath.title = currentOrigin + visitPathLabel(path);
  els.keepToggle.disabled = !currentOrigin || keepPending;
  els.keepToggle.checked = Boolean(rule);
  els.keepOptions.hidden = !rule;
  els.keepEdit.disabled = els.keepMinutes.disabled = keepPending;
  els.keepMinutes.value = String(rule ? rule.minutes : 60);
  els.keepResult.textContent = rule ? visitLabel(rule) : '';
  els.keepResult.classList.toggle('is-error', Boolean(rule && rule.status === 'error'));
  els.keepResult.title = '仅表示页面访问结果，登录是否续期由网站决定';
  const target = rule?.saveProfileId;
  els.keepAutoSave.disabled = keepPending || !rule || (!target && !currentMatch);
  els.keepAutoSave.checked = Boolean(target);
  els.keepSaveResult.classList.toggle('is-error', rule?.saveStatus === 'error');
  if (target) {
    const label = savedAccountLabels.get(target);
    els.keepSaveResult.textContent = !label ? '未找到绑定账号，请关闭自动保存'
      : '「' + label + '」' + (target === currentMatch?.profileId ? renewalLabel(rule) : '未匹配当前账号，暂停保存');
  } else {
    els.keepSaveResult.textContent = currentMatch
      ? '保活成功后，仅更新「' + currentMatch.label + '」中值未变的 Cookie'
      : '请先登录并保存当前会话';
  }
}

async function changeKeepAlive(address, autoSave) {
  const origin = currentOrigin;
  const tabId = currentTabId;
  const enabled = els.keepToggle.checked;
  const minutes = Number(els.keepMinutes.value);
  keepPending = true;
  els.keepAutoSave.disabled = els.keepEdit.disabled = els.keepToggle.disabled = els.keepMinutes.disabled = true;
  for (const field of els.keepEditor.elements) field.disabled = true;
  try {
    const result = unwrap(await send('SET_KEEP_ALIVE', {
      origin, tabId, enabled, minutes, address, autoSave, profileId: currentMatch?.profileId
    }), '无法保存保活设置');
    if (tabId !== currentTabId || origin !== currentOrigin) return;
    if (address !== undefined) editKeepAddress(false);
    if (autoSave !== undefined) {
      showToast(autoSave ? '已开启自动保存 Cookie 有效期' : '已关闭自动保存', 'success');
      return;
    }
    showToast(enabled ? '每 ' + minutes + ' 分钟访问 ' + origin + visitPathLabel(result.rule.visitPath) : '已关闭页面保活', 'success');
  } catch (err) {
    if (address !== undefined && !els.keepEditor.hidden) keepAddressHint(err.message, true);
    else showToast(err.message, 'error');
  } finally {
    for (const field of els.keepEditor.elements) field.disabled = false;
    keepPending = false;
    await refresh();
  }
}

function renderSite(state) {
  if (currentTabId !== state.tabId || currentOrigin !== state.origin) editKeepAddress(false);
  currentOrigin = state.origin || '';
  currentTabId = state.tabId;
  savedAccountLabels = new Map((state.profiles || []).map(p => [p.id, p.label]));
  renderKeepAlive(state.keepAlive);
  els.siteKey.textContent = state.site || '—';
  els.siteHost.textContent = currentOrigin || state.host || '当前标签页不支持此扩展';

  const usable = Boolean(state.canOperate);
  els.btnSave.disabled = !usable;
  els.btnSaveExit.disabled = !usable;
  els.btnSignOut.disabled = !usable;

  // 当前登录态已匹配到某条已保存会话时，按钮语义从「新建保存」变成
  // 「直接更新这条已有会话」，不再弹出要求输入名称的表单。
  const matched = currentMatch && currentMatch.profileId;
  els.btnSave.textContent = matched ? '更新当前会话' : '保存当前会话';
  els.btnSaveExit.textContent = matched ? '更新并退出' : '保存并退出';
  const targetLabel = matched ? String(currentMatch.label || '') : '';
  els.btnSave.title = matched
    ? '当前登录会话与已保存会话「' + targetLabel + '」相同，点击直接更新'
    : '';
  els.btnSaveExit.title = matched
    ? '更新已保存会话「' + targetLabel + '」并退出当前登录'
    : '';
}

/** 显示方式选择：弹窗 vs 侧边栏。 */
function setUiModeToggle(isPopup) {
  els.uiModePopup.checked = isPopup;
  els.uiModeSidepanel.checked = !isPopup;
}

function renderUiMode(state) {
  setUiModeToggle(state.uiMode === 'popup');
}

/** 进入 / 退出设置页。 */
function openSettings() {
  closeSaveForm();
  els.mainView.hidden = true;
  els.settingsView.hidden = false;
  document.title = '设置 - Cookie Swapper Plus';
  window.scrollTo(0, 0);
  refresh();
}

function closeSettings() {
  setPasswordVisibility(false);
  els.settingsView.hidden = true;
  els.mainView.hidden = false;
  document.title = 'Cookie Swapper Plus';
  refresh();
}

/**
 * 图标路径表。全部是 24×24 viewBox 的单色描边图形，
 * 用 currentColor 取色，所以 hover / is-primary / is-danger 的字色变化会自动生效。
 */
const ACTION_ICONS = {
  stats: 'M3 3v18h18M8 16v-5M13 16V5M18 16V8',
  // 对勾：应用这份快照
  apply: 'M20 6 9 17l-5-5',
  // 向右的箭头进入框内：登录（把身份送进去）
  login: 'M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4M10 17l5-5-5-5M15 12H3',
  // 两张纸：复制
  copy: 'M9 9h10v10H9zM5 15H4V4h11v1',
  eye: 'M2 12Q6 4.8 12 4.8T22 12Q18 19.2 12 19.2T2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
  eyeOff: 'M3 3l18 18M9.5 5.1Q10.7 4.8 12 4.8 18 4.8 22 12Q21 14 19 16M6 6.8Q3.7 8.7 2 12Q6 19.2 12 19.2 15 19.2 17.5 17.5M9.9 9.9a3 3 0 0 0 4.2 4.2',
  shuffle: 'M3 6h2c5 0 9 12 14 12h2M17.5 14.5 21 18l-3.5 3.5M3 18h2c1.8 0 3.5-1.6 5.2-3.6M13.8 9.6C15.5 7.6 17.2 6 19 6h2M17.5 2.5 21 6l-3.5 3.5',
  // 笔：重命名
  rename: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z',
  // 垃圾桶：删除
  remove: 'M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6',
  // 齿轮：设置
  settings: 'M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.7l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2zM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
  // 左箭头：返回
  back: 'M19 12H5M12 19l-7-7 7-7'
};

/** 造一个内联 SVG 图标。aria-hidden —— 可访问名称交给按钮的 aria-label。 */
function buildIcon(name) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('icon-glyph');

  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', ACTION_ICONS[name]);
  svg.append(path);
  return svg;
}

function setActionIcon(button, name, label) {
  button.setAttribute('aria-label', label);
  button.title = label;
  button.replaceChildren(buildIcon(name));
}

/**
 * 造一颗操作按钮。
 *
 * 显示的是图标而不是文字 —— 侧边栏只有 ~320px 宽，写成文字时四颗按钮
 * 横排会超宽，排成 2×2 又白白占掉两行高度。图标紧凑得多，能排成一行。
 *
 * 语义靠 aria-label + title 承载：title 给鼠标用户看悬停提示，
 * aria-label 给读屏软件（也是测试用来定位按钮的稳定标识 ——
 * 图标本身没有文字，没法用 textContent 找）。
 *
 * @param {string} name    图标名（见 ACTION_ICONS）
 * @param {string} label   可访问名称 / 悬停提示
 */
function buildActionButton(name, label, className, handler) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'icon-btn ' + className;
  setActionIcon(button, name, label);
  button.addEventListener('click', handler);
  return button;
}

/**
 * 组装一行的操作按钮组。
 *
 * 单独抽出来是因为这三颗按钮要在**四个地方**保持一致：初次渲染、
 * 重命名/删除被取消后的还原、以及行内正在编辑时的还原。
 * 之前这三处各写一份，加一颗按钮要改三处、漏一处就会出现
 * 「取消重命名后按钮少了一个」这种怪 bug。
 */
function buildActionButtons(profile, row, actions) {
  const loggedIn = hasLoginState(profile);
  const buttons = [
    // 没保存过登录态的账号，点它的语义是「登出当前账号、准备手动登这个」，
    // 所以是「登录」而不是「应用」—— 应用暗示有东西可写进去，但它没有
    loggedIn
      ? buildActionButton('apply', '应用', 'is-primary', function () { applyProfile(profile, row); })
      : buildActionButton('login', '登录（先退出当前账号）', 'is-primary', function () { applyProfile(profile, row); })
  ];

  // 只有认得出邮箱的账号才给复制按钮 —— 复制一个空串没有意义
  if (profile.accountEmail) {
    buttons.push(buildActionButton('copy', '复制邮箱', '', function () {
      copyAccountEmail(profile, row, actions);
    }));
  }

  buttons.push(
    buildActionButton('rename', '重命名', '', function () { startRename(profile, row, actions); }),
    buildActionButton('remove', '删除', 'is-danger', function () { startDelete(profile, row, actions); })
  );

  return buttons;
}

/**
 * 把文本写进剪贴板。**只做写入**，不做任何 UI 反馈 ——
 * 按钮态反馈与 toast 由调用方决定（「复制邮箱」要改按钮，登录流程不需要）。
 *
 * 必须在用户点击触发的调用栈里尽早调用：中间夹太多 await 会丢掉用户手势，
 * 剪贴板写入会被浏览器拒绝。所以登录流程里它是**第一步**，在清 cookie 之前。
 *
 * @returns {Promise<boolean>} 是否写入成功（失败不抛，由调用方决定怎么提示）
 */
async function writeClipboard(text) {
  if (!text) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (err) {
    // 剪贴板可能被策略禁用（如文档未聚焦）
    return false;
  }
}

/**
 * 复制账号邮箱到剪贴板（带按钮反馈）。
 *
 * 扩展页是安全上下文，直接调 navigator.clipboard 即可，不需要额外权限，
 * 也不需要往页面注入内容脚本（那是给「填充」用的，这里只是读剪贴板）。
 */
async function copyAccountEmail(profile, row, actions) {
  const email = profile.accountEmail;
  if (!email) {
    showToast('这个账号没有可复制的邮箱', 'error');
    return;
  }

  try {
    const ok = await writeClipboard(email);
    if (!ok) throw new Error('浏览器拒绝了剪贴板写入');
    showToast('已复制 ' + email, 'success');

    // 按钮临时变成「已复制」给个即时反馈 —— toast 在面板底部，
    // 而用户视线停在列表上，可能看不到。
    //
    // 按钮本身是图标没有文字，所以这里给它们加一个 is-copied 类：
    // 复制那颗换成对勾（视觉反馈），同时用 aria-label 让读屏与测试能识别状态。
    const buttons = buildActionButtons(profile, row, actions);
    const copyIndex = buttons.findIndex(function (b) { return b.getAttribute('aria-label') === '复制邮箱'; });
    if (copyIndex === -1) return;

    const copied = buildActionButton('apply', '已复制', 'is-copied', function () {});
    buttons[copyIndex] = copied;
    actions.replaceChildren(...buttons);

    setTimeout(function () {
      // 这 1.2 秒里用户可能点了重命名/删除，按钮组已被换成表单 ——
      // 只有当「已复制」那颗还在时才还原，否则会把用户的编辑界面冲掉
      const stillThere = Array.prototype.some.call(
        actions.querySelectorAll('.icon-btn'),
        function (b) { return b.getAttribute('aria-label') === '已复制'; }
      );
      if (stillThere) actions.replaceChildren(...buildActionButtons(profile, row, actions));
    }, 1200);
  } catch (err) {
    // 剪贴板可能被策略禁用（如文档未聚焦），如实报错而不是假装成功
    setStatus('复制失败', 'error');
    showToast('复制失败：' + (err && err.message ? err.message : '浏览器拒绝了剪贴板写入'), 'error');
  }
}

function renderEmptyState() {
  const empty = document.createElement('div');
  empty.className = 'empty-state';
  empty.textContent = currentSite
    ? '该站点暂无保存的会话'
    : '打开一个网页后即可保存它的登录会话';
  els.profilesList.replaceChildren(empty);
}

/**
 * 这个账号有没有保存过登录态。
 * cookieCount 为 0 基本就是「纯邮箱占位账号」（导入邮箱列表造出来的），
 * 或者是快照里的 cookie 全过期了。
 */
function hasLoginState(profile) {
  return Number(profile.cookieCount || 0) > 0;
}

function renderProfileRow(profile) {
  const row = document.createElement('div');
  row.className = 'profile-row';
  row.dataset.profileId = profile.id;
  row.dataset.accountEmail = profile.accountEmail || '';

  const loggedIn = hasLoginState(profile);
  if (!loggedIn) row.classList.add('is-placeholder');

  const main = document.createElement('div');
  main.className = 'profile-main';

  const titleLine = document.createElement('div');
  titleLine.className = 'profile-title-line';

  const label = document.createElement('div');
  label.className = 'profile-label';
  label.textContent = profile.label;
  label.title = profile.label;
  titleLine.append(label);

  const meta = document.createElement('div');
  meta.className = 'profile-meta';
  const cookieCount = Number(profile.cookieCount || 0);
  const parts = [cookieCount ? cookieCount + ' 个 Cookie' : '无登录态'];
  if (profile.updatedLabel) parts.push('更新于 ' + profile.updatedLabel);
  meta.textContent = parts.join(' · ');

  main.append(titleLine, meta);

  const actions = document.createElement('div');
  actions.className = 'profile-actions';
  actions.append(...buildActionButtons(profile, row, actions));

  row.append(main, actions);
  return row;
}

function renderProfiles(profiles) {
  // 显示「已保存登录态的 / 总数」，让进度一眼可见 ——
  // 导入一批占位账号后逐个登录，最关心的就是这个数什么时候涨满。
  const ready = profiles.filter(hasLoginState).length;
  els.profileCount.textContent = ready + '/' + profiles.length;
  els.profileCount.title = '已保存登录态 ' + ready + ' 个，共 ' + profiles.length + ' 个账号';

  if (!profiles.length) {
    renderEmptyState();
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const profile of profiles) fragment.append(renderProfileRow(profile));
  els.profilesList.replaceChildren(fragment);
}

async function refresh() {
  const request = ++refreshRequest;
  try {
    const state = unwrap(await send('GET_STATE'), '读取状态失败');
    if (request !== refreshRequest) return;
    currentSite = state.site || '';
    currentMatch = state.currentMatch && state.currentMatch.profileId ? state.currentMatch : null;
    renderSite(state);
    renderUiMode(state);
    renderProfiles(state.profiles || []);
    await refreshSync();
  } catch (err) {
    if (request !== refreshRequest) return;
    setStatus('读取失败', 'error');
    showToast(err.message, 'error');
  }
}

// ───────────────────────────── 保存会话 ─────────────────────────────

function openSaveForm(mode) {
  pendingSaveMode = mode;
  els.saveForm.hidden = false;
  els.labelInput.value = '';
  els.labelInput.placeholder = '例如：账号 A（留空则使用域名）';
  els.saveHint.textContent = '';
  els.labelInput.focus();
}

function closeSaveForm() {
  els.saveForm.hidden = true;
  els.labelInput.value = '';
}

/**
 * 提交保存（targetId 为空 = 新建；非空 = 直接更新匹配到的那条已有会话）。
 * 新建走表单，更新是按钮一键完成，结果反馈与 toast 复用同一套文案。
 */
async function persistSave(label, mode, targetId) {
  els.btnSave.disabled = true;
  els.btnSaveExit.disabled = true;
  els.btnSaveConfirm.disabled = true;
  setStatus('保存中…', 'busy');

  try {
    const payload = { label: label, mode: mode };
    if (targetId) payload.targetId = targetId;
    const result = unwrap(await send('SAVE_PROFILE', payload), '保存失败');
    closeSaveForm();
    await refresh();

    const suffix = result.signedOut ? '，已退出当前登录' : '';
    const verb = result.replaced ? '已更新' : '已保存';
    setStatus(result.replaced ? '已更新' : '已保存', 'success');
    showToast(verb + '会话「' + result.profile.label + '」' + suffix, 'success');
  } catch (err) {
    setStatus('保存失败', 'error');
    showToast(err.message, 'error');
  } finally {
    els.btnSaveConfirm.disabled = false;
    els.btnSave.disabled = false;
    els.btnSaveExit.disabled = false;
  }
}

async function confirmSave() {
  return persistSave(els.labelInput.value.trim(), pendingSaveMode, '');
}

/** 点「保存当前会话 / 保存并退出」：已匹配到已有会话就直接更新，否则弹出名称表单。 */
function handleSaveButton(mode) {
  if (currentMatch && currentMatch.profileId) {
    persistSave(currentMatch.label || '', mode, currentMatch.profileId);
    return;
  }
  openSaveForm(mode);
}

// ───────────────────────────── 应用会话 ─────────────────────────────

async function applyProfile(profile, row) {
  row.classList.add('is-busy');
  setStatus('切换中…', 'busy');

  // 点「登录」（没有登录态的账号）时，顺手把邮箱复制好 ——
  // 这个动作的下一步必然是去登录页输入邮箱，少一步手工复制。
  //
  // 复制必须是**第一步**，在清 cookie 与刷新标签页之前：
  //   - 剪贴板写入依赖用户手势，中间夹网络请求会丢掉手势导致被拒；
  //   - 万一后面的切换失败，邮箱也已经到手了，不算白点。
  let copied = false;
  if (!hasLoginState(profile) && profile.accountEmail) {
    copied = await writeClipboard(profile.accountEmail);
  }

  try {
    const result = unwrap(
      await send('APPLY_PROFILE', { site: currentSite, id: profile.id }),
      '切换会话失败'
    );

    const notes = [];
    notes.push('已写入 ' + result.cookiesWritten + ' 个 Cookie');
    if (result.storageKeys) notes.push('恢复 ' + result.storageKeys + ' 项网页存储');
    if (result.cookiesFailed) notes.push(result.cookiesFailed + ' 个写入失败');

    if (copied) {
      // 说清「已登出 + 邮箱已在剪贴板」，用户才知道下一步该做什么
      showToast('已退出当前账号，邮箱 ' + profile.accountEmail + ' 已复制，去登录页粘贴即可', 'success');
      setStatus('待登录', 'success');
    } else {
      setStatus('已切换', 'success');
      showToast('已切换到「' + profile.label + '」：' + notes.join('，'), 'success');
    }
    await refresh();
  } catch (err) {
    setStatus('切换失败', 'error');
    showToast(err.message, 'error');
    row.classList.remove('is-busy');
  }
}

// ───────────────────────────── 重命名 ─────────────────────────────

function startRename(profile, row, actions) {
  const form = document.createElement('div');
  form.className = 'rename-form';

  const input = document.createElement('input');
  input.className = 'text-input';
  input.type = 'text';
  input.maxLength = core.MAX_LABEL_LENGTH;
  input.value = profile.label;

  const confirm = document.createElement('button');
  confirm.type = 'button';
  confirm.className = 'icon-btn is-primary';
  confirm.textContent = '确定';

  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'icon-btn';
  cancel.textContent = '取消';

  const restore = function () {
    actions.replaceChildren(...buildActionButtons(profile, row, actions));
  };

  const commit = async function () {
    const label = input.value.trim();
    if (!label || label === profile.label) {
      restore();
      return;
    }
    confirm.disabled = true;
    try {
      unwrap(await send('RENAME_PROFILE', { site: currentSite, id: profile.id, label: label }), '重命名失败');
      setStatus('已重命名', 'success');
      showToast('已重命名为「' + label + '」', 'success');
      await refresh();
    } catch (err) {
      setStatus('重命名失败', 'error');
      showToast(err.message, 'error');
      restore();
    }
  };

  confirm.addEventListener('click', commit);
  cancel.addEventListener('click', restore);
  input.addEventListener('keydown', function (event) {
    if (event.key === 'Enter') commit();
    if (event.key === 'Escape') restore();
  });

  form.append(input, confirm, cancel);
  actions.replaceChildren(form);
  input.focus();
  input.select();
}

// ───────────────────────────── 删除 ─────────────────────────────

function startDelete(profile, row, actions) {
  const confirmText = document.createElement('span');
  confirmText.className = 'confirm-text';
  confirmText.textContent = '确认删除？';

  const yes = document.createElement('button');
  yes.type = 'button';
  yes.className = 'icon-btn is-danger';

  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'icon-btn';
  cancel.textContent = '取消';

  const restore = function () {
    actions.replaceChildren(...buildActionButtons(profile, row, actions));
  };

  // 二次确认：第一次点击把按钮变成「确认删除」，再点一次才真的删。
  yes.textContent = '删除';
  yes.addEventListener('click', async function () {
    if (yes.textContent !== '确认删除') {
      yes.textContent = '确认删除';
      return;
    }
    yes.disabled = true;
    try {
      unwrap(await send('DELETE_PROFILE', { site: currentSite, id: profile.id }), '删除失败');
      setStatus('已删除', 'success');
      showToast('已删除会话「' + profile.label + '」', 'success');
      await refresh();
    } catch (err) {
      setStatus('删除失败', 'error');
      showToast(err.message, 'error');
      restore();
    }
  });
  cancel.addEventListener('click', restore);

  actions.replaceChildren(confirmText, yes, cancel);
}

// ───────────────────────────── 退出当前会话 ─────────────────────────────

async function signOutCurrentSite() {
  setStatus('退出中…', 'busy');
  setButtonsDisabled(true);

  try {
    const result = unwrap(await send('SIGN_OUT_SITE', { site: currentSite }), '退出失败');
    setStatus('已退出', 'success');
    showToast('已清除 ' + result.cleared + ' 个 Cookie，页面已刷新', 'success');
  } catch (err) {
    setStatus('退出失败', 'error');
    showToast(err.message, 'error');
  } finally {
    // refresh 会按当前站点重新决定按钮可用态，不要在这里强行打开
    await refresh();
  }
}

// ───────────────────────────── 云同步 ─────────────────────────────
//
// 云端是**纯中转**：没有注册/登录，用户名和密码共同决定空间和密钥。
// 载荷在本机加密后才上传，服务端拿不到解密能力 —— 忘记任一项就永远打不开云端数据。

const CLOUD_HEALTH_CACHE_MS = 30000;
let cloudHealthUrl = '';
let cloudHealthCheckedAt = 0;
let cloudHealthRequest = 0;
let cloudHealthPending = false;

function renderCloudHealth(variant, text, detail) {
  els.cloudStatus.classList.remove('is-ok', 'is-error');
  if (variant) els.cloudStatus.classList.add('is-' + variant);
  els.cloudStatusText.textContent = text;
  els.cloudStatus.title = (detail ? detail + ' · ' : '') + '点击打开设置';
  els.healthDetail.textContent = detail || text;
  els.healthDetail.classList.toggle('is-error', variant === 'error');
  els.btnHealth.disabled = !cloudHealthUrl || cloudHealthPending;
  els.btnHealth.title = '检查已保存的中转服务器地址';
}

function displayHealth(result) {
  cloudHealthCheckedAt = result.checkedAt || Date.now();
  const time = new Date(cloudHealthCheckedAt).toLocaleString('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit'
  });
  renderCloudHealth(result.available ? 'ok' : 'error', result.available ? '云端可用' : '云端不可用',
    time + ' · ' + (result.message || ''));
}

function loadHealth(conf, last, force) {
  const url = (conf.url || '').trim().replace(/\/+$/, '');
  if (url && url !== cloudHealthUrl) {
    cloudHealthRequest++;
    cloudHealthUrl = url;
    cloudHealthPending = false;
    cloudHealthCheckedAt = 0;
  }
  if (url && (!force || !conf.healthMinutes) && !cloudHealthPending) {
    if (last?.url === url && (!conf.healthMinutes || Date.now() - last.checkedAt < conf.healthMinutes * 60000)) {
      displayHealth(last);
      return;
    }
    if (!conf.healthMinutes) {
      renderCloudHealth('', '云端待检查', '定时检查已关闭，可手动检查已保存的地址');
      return;
    }
  }
  refreshCloudHealth(url, force);
}

/** 合并重复检查，并丢弃切换服务器前尚未完成的旧结果。 */
async function refreshCloudHealth(baseUrl, force) {
  const url = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!url) {
    cloudHealthRequest += 1;
    cloudHealthUrl = '';
    cloudHealthPending = false;
    cloudHealthCheckedAt = 0;
    renderCloudHealth('', '云端未配置', '尚未配置中转服务器地址');
    return;
  }
  if (url === cloudHealthUrl && (cloudHealthPending || (!force && Date.now() - cloudHealthCheckedAt < CLOUD_HEALTH_CACHE_MS))) return;

  cloudHealthUrl = url;
  cloudHealthPending = true;
  const request = ++cloudHealthRequest;
  renderCloudHealth('', '云端检查中', '正在检查中转服务器是否可用');
  try {
    const result = unwrap(await send('CHECK_CLOUD_HEALTH'), '健康检查失败');
    if (request !== cloudHealthRequest) return;
    if (result.url !== url) {
      renderCloudHealth('', '云端待检查', '服务器配置已变更，等待重新检查');
      return;
    }
    displayHealth(result);
  } catch (err) {
    if (request !== cloudHealthRequest) return;
    cloudHealthCheckedAt = Date.now();
    renderCloudHealth('error', '云端不可用', err.message);
  } finally {
    if (request === cloudHealthRequest) {
      cloudHealthPending = false;
      els.btnHealth.disabled = !cloudHealthUrl;
    }
  }
}

/** 密码输入框默认只显示圆点，允许用户临时查看已输入内容。 */
function setPasswordVisibility(visible) {
  els.syncCredential.type = visible ? 'text' : 'password';
  setActionIcon(els.btnSyncTogglePassword, visible ? 'eyeOff' : 'eye', visible ? '隐藏密码' : '显示密码');
  els.btnSyncTogglePassword.setAttribute('aria-pressed', String(visible));
}

/** 读同步配置并渲染。**不回显密码原文**（background 只告诉有没有）。 */
async function refreshSync(forceHealth, preserveDraft) {
  try {
    const result = unwrap(await send('GET_SYNC_STATE'), '读取同步状态失败');
    const conf = result.settings || {};

    // 后台自动保存触发同步时，不覆盖用户正在编辑的设置。
    if (!preserveDraft) {
      if (document.activeElement !== els.syncName) els.syncName.value = conf.name || 'default';
      if (document.activeElement !== els.syncUrl) els.syncUrl.value = conf.url || '';
      els.syncToggle.checked = Boolean(conf.enabled);
      els.healthMinutes.value = String(conf.healthMinutes);
    }
    loadHealth(conf, result.health, forceHealth);

    els.syncStatus.classList.remove('is-ok', 'is-error');
    els.syncStatus.title = '';
    if (!result.supported) {
      els.syncStatus.textContent = '浏览器不支持';
      els.syncStatus.classList.add('is-error');
    } else if (!conf.url) {
      els.syncStatus.textContent = '未配置';
    } else if (!result.hasCredential) {
      els.syncStatus.textContent = '缺密码';
    } else if (result.lastSync && result.lastSync.at) {
      els.syncStatus.textContent = result.lastSync.ok ? '已同步' : '同步出错';
      els.syncStatus.classList.add(result.lastSync.ok ? 'is-ok' : 'is-error');
      els.syncStatus.title = result.lastSync.message || '';
    } else {
      els.syncStatus.textContent = '待同步';
    }

    // 密码框空着时给个占位提示，说明「留空 = 不修改」
    els.syncCredential.placeholder = result.hasCredential ? '已保存，可留空' : '请输入同步密码';
  } catch (err) {
    els.syncStatus.textContent = '读取失败';
    els.syncStatus.classList.add('is-error');
    refreshCloudHealth('');
    renderCloudHealth('', '云端未知', '读取同步配置失败');
  }
}

/** 生成一份高熵随机密码填进输入框（尚未保存）。 */
function generateSyncCredential() {
  const credential = core.generateCredential();
  if (!credential) {
    showToast('浏览器不支持 WebCrypto，无法生成密码', 'error');
    return;
  }
  els.syncCredential.value = credential;
  setPasswordVisibility(true);
  showToast('已生成随机密码，请先备份再保存', 'success');
}

/** 保存设置页的全部改动：显示方式 + 同步地址/开关 + 可选的密码。 */
async function saveSettings() {
  els.btnSettingsSave.disabled = true;
  try {
    const mode = els.uiModePopup.checked ? 'popup' : 'sidepanel';
    const modeResult = unwrap(await send('SET_UI_MODE', { uiMode: mode }), '保存显示方式失败');
    setUiModeToggle(Boolean(modeResult.settings && modeResult.settings.uiMode === 'popup'));

    const name = els.syncName.value.trim();
    if (!name) {
      throw new Error('请填写用户名');
    }
    await unwrap(await send('SET_SYNC_CONFIG', {
      name: name,
      url: els.syncUrl.value.trim(),
      healthMinutes: Number(els.healthMinutes.value),
      enabled: els.syncToggle.checked
    }), '保存同步设置失败');

    const credential = els.syncCredential.value.trim();
    if (credential) {
      const saved = unwrap(await send('SET_SYNC_CREDENTIAL', { credential: credential }), '保存密码失败');
      // 保存后立刻清空输入框：不让密钥停留在 DOM 里，也避免它被误复制到别处
      els.syncCredential.value = '';
      setPasswordVisibility(false);
      showToast('设置已保存（同步空间 ' + String(saved.spaceId).slice(0, 8) + '…）', 'success');
    } else {
      showToast('设置已保存', 'success');
    }
    await refreshSync(true);
  } catch (err) {
    setStatus('保存失败', 'error');
    showToast(err.message, 'error');
    await refreshSync(true);
  } finally {
    els.btnSettingsSave.disabled = false;
  }
}

/** 立即同步（双向：拉取 → 合并 → 上传）。 */
async function syncNow() {
  els.btnSyncNow.disabled = true;
  setStatus('同步中…', 'busy');
  try {
    const result = await send('SYNC_NOW');
    if (!result || result.ok !== true) {
      throw new Error((result && result.error) || '同步失败');
    }
    setStatus('已同步', 'success');
    showToast(result.message || '同步完成', 'success');
    await refresh();
    await refreshSync(true);
  } catch (err) {
    setStatus('同步失败', 'error');
    showToast(err.message, 'error');
    await refreshSync(true);
  } finally {
    els.btnSyncNow.disabled = false;
  }
}

// ───────────────────────────── 导入导出 ─────────────────────────────

/** 待确认的导出格式；点「导出」先出选择，避免默认值不合预期。 */
function startExport() {
  els.exportChoice.hidden = false;
}

async function exportProfiles(format) {
  els.exportChoice.hidden = true;
  try {
    const result = unwrap(await send('EXPORT_PROFILES', { format: format }), '导出失败');
    if (!result.count) {
      showToast('还没有任何已保存的会话', 'error');
      return;
    }

    const blob = new Blob([result.json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'cookie-swapper-' + new Date().toISOString().slice(0, 10) + '.json';
    link.click();
    URL.revokeObjectURL(url);

    setStatus('已导出', 'success');
    const suffix = format === 'compatible' ? '（原版兼容格式）' : '';
    showToast('已导出 ' + result.count + ' 个会话' + suffix, 'success');
  } catch (err) {
    setStatus('导出失败', 'error');
    showToast(err.message, 'error');
  }
}

async function importProfiles(file) {
  setStatus('导入中…', 'busy');
  try {
    const text = await file.text();
    // 站点一并传上：邮箱列表本身不含域名，background 需要它来定位归属。
    // 也允许 background 回退到当前标签页，所以这里传空也不算错。
    const result = unwrap(
      await send('IMPORT_PROFILES', { json: text, mode: 'merge', site: currentSite }),
      '导入失败'
    );

    const notes = [];
    // 识别到原版格式时说明一下，避免用户以为导入的是自家文件
    if (result.sourceFormat === 'cookieswapper.aminox.dev') notes.push('识别为原版 CookieSwapper 格式');

    if (result.sourceFormat === 'email-list') {
      // 邮箱列表只会造出没有登录态的占位账号，这点必须说清楚，
      // 否则用户会以为导入完就能直接切号
      notes.push('识别为邮箱列表，导入 ' + result.imported + ' 个账号');
      notes.push('这些账号暂无登录态，登录后点「保存当前会话」即可补齐');
    } else {
      notes.push('导入 ' + result.imported + ' 个会话');
    }

    if (result.replaced) notes.push('更新 ' + result.replaced + ' 个已存在的账号');
    if (result.keptLoginState) {
      notes.push('保留 ' + result.keptLoginState + ' 个已有登录态（空账号不会覆盖它们）');
    }
    if (result.dropped) notes.push('跳过 ' + result.dropped + ' 条无法识别的数据');

    setStatus('已导入', 'success');
    showToast(notes.join('，'), 'success');
    await refresh();
  } catch (err) {
    setStatus('导入失败', 'error');
    showToast(err.message, 'error');
  } finally {
    els.importFile.value = '';
  }
}

// ───────────────────────────── 事件绑定 ─────────────────────────────

for (const minutes of core.KEEP_ALIVE_MINUTES) {
  els.keepMinutes.add(new Option(String(minutes), String(minutes)));
}
els.keepToggle.addEventListener('change', function () { changeKeepAlive(); });
els.keepAutoSave.addEventListener('change', function () { changeKeepAlive(undefined, els.keepAutoSave.checked); });
els.keepMinutes.addEventListener('change', function () { changeKeepAlive(); });
els.keepEdit.addEventListener('click', function () { editKeepAddress(true); });
els.keepCurrent.addEventListener('click', useCurrentPage);
els.keepHome.addEventListener('click', function () {
  els.keepAddress.value = '/';
  keepAddressHint();
  els.keepAddress.focus();
});
els.keepCancel.addEventListener('click', function () { editKeepAddress(false); });
els.keepAddress.addEventListener('input', function () { keepAddressHint(); });
els.keepEditor.addEventListener('submit', function (event) {
  event.preventDefault();
  const address = core.parseKeepAliveAddress(currentOrigin, els.keepAddress.value);
  if (!address.ok) {
    keepAddressHint(address.error, true);
    els.keepAddress.focus();
    return;
  }
  changeKeepAlive(address.path);
});

els.btnSave.addEventListener('click', function () { handleSaveButton('keep'); });
els.btnSaveExit.addEventListener('click', function () { handleSaveButton('exit'); });
els.btnSaveCancel.addEventListener('click', closeSaveForm);
els.btnSaveConfirm.addEventListener('click', confirmSave);
els.labelInput.addEventListener('keydown', function (event) {
  if (event.key === 'Enter') confirmSave();
  if (event.key === 'Escape') closeSaveForm();
});

els.btnOpenSettings.append(buildIcon('settings'));
els.cloudStatus.addEventListener('click', openSettings);
els.btnSettingsBack.append(buildIcon('back'));
els.btnOpenSettings.addEventListener('click', openSettings);
els.btnSettingsBack.addEventListener('click', closeSettings);
els.btnSettingsSave.addEventListener('click', saveSettings);

els.btnSignOut.addEventListener('click', signOutCurrentSite);
els.btnExport.addEventListener('click', startExport);
els.btnExportNative.addEventListener('click', function () { exportProfiles('native'); });
els.btnExportCompat.addEventListener('click', function () { exportProfiles('compatible'); });
els.btnExportCancel.addEventListener('click', function () { els.exportChoice.hidden = true; });
els.btnImport.addEventListener('click', function () { els.importFile.click(); });
els.importFile.addEventListener('change', function () {
  const file = els.importFile.files && els.importFile.files[0];
  if (file) importProfiles(file);
});
setPasswordVisibility(false);
setActionIcon(els.btnSyncGenerate, 'shuffle', '生成随机密码');
els.btnSyncTogglePassword.addEventListener('click', function () {
  setPasswordVisibility(els.syncCredential.type === 'password');
});
els.btnSyncGenerate.addEventListener('click', generateSyncCredential);
els.btnSyncNow.addEventListener('click', syncNow);
for (const minutes of core.HEALTH_MINUTES) {
  els.healthMinutes.add(new Option(minutes ? '每 ' + minutes + ' 分钟' : '关闭定时', String(minutes)));
}
els.btnHealth.addEventListener('click', function () { refreshCloudHealth(cloudHealthUrl, true); });

// 切换标签页 / 页面跳转时同步刷新站点与会话列表。
chrome.tabs.onActivated.addListener(function () { if (!els.mainView.hidden) refresh(); });
chrome.tabs.onUpdated.addListener(function (tabId, changeInfo) {
  if (!els.mainView.hidden && (changeInfo.url || changeInfo.status === 'complete')) refresh();
});

// 同步是后台触发的（自动推送 / 定时），完成后要更新同步区显示
chrome.runtime.onMessage.addListener(function (message) {
  if (!message) return;
  if (message.type === 'SYNC_STATE') refreshSync(false, !els.settingsView.hidden);
  if (message.type === 'CLOUD_HEALTH_STATE' && message.result.url === cloudHealthUrl
      && !cloudHealthPending && message.result.checkedAt >= cloudHealthCheckedAt) {
    displayHealth(message.result);
  }
});

refresh();
