# Cookie Swapper Plus

按域名保存与切换多账号 Cookie 会话的 Chrome 扩展（MV3）。让「换账号」从「退出登录 → 重新登录」变成一次点击。

本项目是通用实现，不针对任何特定网站包含特殊代码或接口适配。

> 项目主页与完整说明见仓库根目录的 [`../README.md`](../README.md)。

## 安装

未打包扩展，直接从本地加载：

1. 打开 `chrome://extensions`
2. 右上角开启「开发者模式」
3. 点「加载已解压的扩展程序」，选择本目录
4. 点击工具栏里的扩展图标即可打开侧边栏（或在设置中切换为标准弹窗）

## 使用

| 操作 | 说明 |
|---|---|
| **保存当前会话** | 把当前站点（含所有子域）的 Cookie 与网页存储存成一个带名字的快照 |
| **保存并退出** | 先保存，再立刻清空该站点登录态并刷新。用于「这个号先收工」 |
| **退出当前会话** | 清空该站点的 Cookie 与网页存储并刷新 |
| **应用** | 先清空当前会话再写入快照，最后自动刷新页面，无需重新登录 |
| **登录** | 没保存过登录态的账号（如导入的纯邮箱占位账号）按钮显示「登录」而非「应用」。点它 = 清空当前登录态，**并把邮箱自动复制到剪贴板**，可直接去登录页粘贴 |
| **复制邮箱** | 把该账号的邮箱复制到剪贴板（认不出邮箱的账号不显示此按钮） |
| **行内图标按钮** | 应用/登录、复制邮箱、重命名、删除都是纯图标，鼠标悬停有提示 |
| **重命名 / 删除** | 管理已保存的快照，删除需二次确认 |
| **云同步** | 可选（默认关）。把账号同步到自建中转服务，端到端加密，用户名 + 密码即密钥 |
| **显示方式** | 开关切换点击工具栏图标的打开方式：标准弹窗或侧边栏（默认侧边栏） |
| **导出全部 / 导入** | 备份、换设备迁移，或分享会话；也支持导入邮箱列表（见下） |

没保存过登录态的占位账号用虚线边框弱化显示，跟真能切的账号区分开。

典型流程：

```
登录账号 A → 保存为「A」 → 退出当前会话
登录账号 B → 保存为「B」
点「A」的应用 → 页面自动刷新，回到 A 的登录态
```

### 批量导入纯邮箱账号（占位）

手上只有一批邮箱、还没登录过时，可以**直接把邮箱列表粘进一个文本文件**再点「导入」，
扩展会自动识别（不用转成 JSON）：

```
# 以 # 开头的行是注释，会被跳过
account1@example.com
account2@example.com, account3@example.com
```

分隔符容忍换行、逗号、分号、制表符、空格，所以从聊天记录、CSV、表格单元格
直接粘进来都能用。重复的邮箱会自动合并，认不出来的行会在提示里如实报「跳过 N 条」。

**导入出来的是「占位账号」——只有名字，没有任何登录态**，因为邮箱列表本身不含 Cookie。
之后逐个登录，登录后点「保存当前会话」即可自动补齐（同邮箱会**覆盖**占位条目，
不会堆出重复项）。

两点需要知道：

- **导入时要先打开目标站点的页面**。纯邮箱列表不含域名，扩展无从判断这批账号属于哪个站点，
  所以站点取自当前标签页；不在受支持的页面上会明确报错，而不是随便塞进某个站点。
- **点占位账号的「应用」等于「登出当前账号」**。它的实现是「先清空当前登录态、再写入快照」，
  而占位账号没有快照可写，结果就是清空。**这是设计如此，不是 bug** ——
  用途是「先退干净，再手动登这个号」。

### 云同步（默认关闭，端到端加密）

在设置页「云同步」区填**用户名**、**密码**与中转服务地址，就能在多台设备间同步账号。
密码输入框默认隐藏内容，可用「显示 / 隐藏」按钮查看，也可点「生成随机密码」。

**云端是纯中转，不是用户系统**：没有注册、没有登录、没有用户表。
**用户名与密码共同决定空间和密钥**：只有两者都对得上，才能命中同一个空间并解密；
换一个用户名或密码就会进入另一个互不可见的空间。两者都不会上传，服务端只看到不透明的空间 ID。

```
用户名 + 密码 ──SHA-256──────► spaceId   发给服务端当分区键；原文不出本机
                └─PBKDF2(200k)─► AES-GCM 密钥   只在本机内存，永不上传
```

所以：服务端只能看到「一个不可反推的 ID、版本号、密文长度」，
**cookie 值、邮箱、有几个账号、用户名一概看不到**。服务端被拖库也拿不到明文。

用法：设备 A 填用户名和密码 → 保存 → 同步；
设备 B 填**相同的用户名和密码** → 保存 → 同步，账号就出现了（含可用的登录态）。

同步时请注意以下情况。

- **用户名或密码丢失/记错 = 云端数据打不开。** 密钥由用户名 + 密码派生、不可恢复，这是端到端加密
  的必然代价。请自行备份密码（它是解密密钥，别丢也别外传）。
- **同步失败绝不影响本地使用。** 网络不通时保存/切号照常工作，只是同步状态会
  显示失败。这是刻意的：同步是附加功能，不该拖垮主功能。
- **删除快照和退出网站是两个操作。** 直接删除不会退出当前网站。启用同步后，删除标记保留 30 天，
  另一台设备同步后会移除旧快照。离线超过 30 天的设备可能重新上传旧副本。
- **同时编辑不同记录会合并。** 同一条记录按设备的 `updatedAt` 保留时间较晚的整条快照，
  包括删除操作。时间精确到同一毫秒时优先保留删除，其余情况保留云端先提交的版本。
  设备时钟偏差可能影响结果。遇到版本冲突会重新拉取并合并，连续 3 次冲突后需手动重试。

服务端是独立项目 [DeadDrop](https://github.com/wuxs/deaddrop)（Go + SQLite，纯 Go 无 CGO），
部署与运行方式见其 README。

接口只有三个，都按 spaceId 分区，**没有鉴权**（spaceId 本身就是通行证）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/blob/{spaceId}` | 取密文与版本 |
| PUT | `/api/blob/{spaceId}` | 写入（`If-Match: <version>` 乐观锁） |
| DELETE | `/api/blob/{spaceId}` | 清空该空间 |

**为什么用乐观锁**：加密后服务端看不到载荷里的 `updatedAt`，
**冲突合并不可能在服务端做**。所以服务端只报冲突（版本不符返回 409），
客户端重跑一轮「拉取 → 解密 → 合并 → 上传」。合并按条目 `updatedAt` 新者胜。

自建部署请注意：**用 HTTPS**。虽然服务端拿不到明文，但明文传输的
`spaceId` 与密文仍可能被中间人拿到（前者可用来撞你的空间）。

## 数据模型

全部数据默认只存在 `chrome.storage.local` 的 `cws_state` 键下，**不联网**。
可选的「云同步」（默认关闭）会把加密后的密文推到你自建的中转服务 —— 见上面「云同步」一节。

```jsonc
{
  "version": 1,
  "settings": { "uiMode": "sidepanel", "sync": { "enabled": false, "name": "default", "url": "", "spaceId": "" } },
  "bySite": {
    "example.com": [                  // 站点键 = 近似 eTLD+1
      {
        "id": "p_xxx",
        "label": "账号 A",
        "accountEmail": "alice@example.com",  // 邮箱命名/占位账号用，可为空
        "site": "example.com",
        "createdAt": 1700000000000,
        "updatedAt": 1700000000000,
        "cookies": [ /* 原样保存的 chrome.cookies.Cookie */ ],
        "storages": {
          "https://example.com": { "local": { "token": "…" }, "session": {} }
        },
        "stats": { "cookieCount": 12, "originCount": 1 }
      }
    ]
  }
}
```

导出的 JSON 在外层多包一层 `app` / `version` / `exportedAt` 作为格式标识，导入时会校验。

## 与原版 CookieSwapper 的格式互通

**导入**会自动识别格式，无需手动选择——原版 `cookieswapper.aminox.dev` 导出的
文件可以直接拖进来。字段映射：

| 原版 | 本扩展 |
|---|---|
| `state.domains[域名].entries[]` | `bySite[域名][]` |
| `entry.siteData.{origin,localStorage,sessionStorage}` | `storages[origin].{local,session}` |
| `entry.label`（原版习惯放邮箱） | `label` + `accountEmail` |
| `entry.signature` / `originUrl` | 原样保留在 `sourceSignature` / `sourceOriginUrl` |

**导出**时点「导出全部」会让你选格式：

- **本扩展格式**：带 `app` 标识，导入时会校验完整性。
- **原版兼容**：生成原版能识别的结构（`version` / `exportedAt` / `state.domains`），
  字段名逐一对齐，从原版导入的条目会**原样带回其原始签名**，往返无损。

一个已知限制：**我们无法复现原版的签名算法**（`signature` 是加盐的 md5，
试过多种组合都不匹配）。所以本扩展自己创建的会话导出成兼容格式时，签名是形状
一致的**占位值**（`<32位hex>:<内容长度>`）。原版若校验该字段，这类条目可能不被接受；
但从原版导入的条目签名是真实的，往返没有问题。

## 实现要点

几个不明显但关键的地方，改代码前值得先看：

- **service worker 无内存状态**。MV3 的 background 随时可能被回收，所有状态只存 `chrome.storage.local`，每次操作读-改-写。
- **session cookie 的存法**。`chrome.cookies.set` 没有「这是 session cookie」的开关——**不传** `expirationDate` 写进去的就是 session cookie。详见 `core.js` 的 `toSetDetails`。
- **host-only cookie 不能传 `domain`**。`domain` 不带前导点即为 host-only，此时 `url` 已确定主机，再传 `domain` 会被 Chrome 拒绝——`__Host-` 前缀的 cookie 硬性要求「无 Domain 属性」，传了会直接报 `Failed to parse or set cookie`。只有带前导点的域 cookie 才需要显式传 `domain`。
- **切换顺序**：先清空当前站点的 cookie → 再写入快照 → 再写网页存储 → 最后刷新。顺序颠倒会串号。
- **清理按站点键匹配**（含所有子域），否则 `www` 清了 `.example.com` 还在，登不出去。
- **恢复时统一写进默认 store**，不沿用源 `storeId`，否则从隐身窗口存的会话恢复后正常窗口看不见。
- **域名归一化是近似实现**。没有引入第三方公共后缀库，命中 `MULTI_PART_SUFFIXES` 白名单时取三段，否则取两段。取向保守：宁可把子域分到不同桶，也不把不同主域并到一起（那会误删别人的 cookie）。
- **导入校验**会丢弃畸形条目并计数，但不因个别脏数据让整包失败；同时过滤 `__proto__` / `constructor` / `prototype` 键名防原型污染。
- **UI 渲染一律走 `textContent` / `createElement`**，不用 `innerHTML`。

## 开发

无构建、无依赖、无框架。改完文件在 `chrome://extensions` 点刷新即可。

```bash
npm test          # 覆盖 core.js 纯逻辑（node --test，零依赖）
npm run test:e2e  # 起真实 Chromium + 本地站点，跑完整切号闭环（需要 playwright）
```

`npm run test:e2e` 需要 playwright 和一个 Chromium，可用环境变量指定：

```bash
PLAYWRIGHT_PATH=/path/to/playwright \
CHROME_PATH=/path/to/chrome-linux/chrome \
npm run test:e2e
```

两者都找不到时脚本会打印提示并跳过（退出码 0），不会让 CI 误判失败。E2E 覆盖了单测覆盖不到的部分：cookie 真的写进了浏览器、HttpOnly 标志保留、切换后 localStorage 一并恢复、反复横跳不串号。

`core.js` 用 UMD 包装，同时被 service worker（`importScripts`）和单测（`require`）加载。新增业务逻辑请优先放进 `core.js` 并补测试——它是最容易被自动化验证的部分。

| 文件 | 职责 |
|---|---|
| `core.js` | 纯逻辑：域名归一化、cookie 序列化、导入校验、加解密与合并。三端可用 |
| `background.js` | service worker：所有 `chrome.*` 调用与消息路由 |
| `sidepanel.{html,css,js}` | 侧边栏 / 弹窗界面，只跟 background 通信 |
| `tests/core.test.js` | `core.js` 的单元测试 |
| `tests/ui-mode.test.js` | 图标打开方式（侧边栏 / 弹窗）的后台逻辑测试 |
| `tests/background-health.test.js` | 云中转健康检查测试 |
| `tests/e2e.js` | 真实浏览器里的切号闭环验证 |
| `tests/e2e-import.js` | 与原版格式互通的端到端验证 |
| `tests/e2e-sidepanel.js` | 侧边栏列表行的真实 DOM 渲染（按钮组、摘要文案、复制反馈） |
| `tests/e2e-sync.js` | 云同步全链路（需先起 DeadDrop 后端，见 `npm run test:sync`） |

`tests/e2e-import.js` 支持用真实文件做更强的验证（默认用内联样本）：

```bash
REAL_EXPORT=/path/to/cookieswapper-export.json node tests/e2e-import.js
```

## 已知限制

- **同一站点同一时刻只有一个活跃会话**。这是浏览器单 cookie jar 的固有限制，本扩展只是把「切换」变得零成本，不是真正的多账号同时在线。
- **不覆盖 IndexedDB / Cache Storage / Service Worker 里的登录态**，只处理 Cookie 与 localStorage / sessionStorage。
- **云同步需要自建服务端**，不是开箱即用的托管服务；且用户名或密码丢失后云端数据不可恢复。
- 域名归一化是白名单近似，罕见的私有后缀可能归不准（保守取向，不会误删）。
- `partitionKey`（CHIPS 分区 cookie）的支持随 Chrome 版本变化，跨版本导入可能丢分区 cookie。
- 某些站点会把登录态与设备指纹 / IP 绑定，这类站点切号后仍可能需要重新验证。

## 许可

本项目基于 [MIT License](../LICENSE) 开源。
