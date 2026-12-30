# Cookie Swapper Plus

[English](#english) | 中文

Chrome MV3 扩展，用来**按域名保存与切换多账号 Cookie 会话**，
并支持在多个设备之间**端到端加密地同步**这些会话。

本仓库只包含扩展本体（纯静态，无构建、无 npm 依赖）。可选的云同步后端是独立项目
[DeadDrop](https://github.com/wuxs/deaddrop)；不启用同步时完全不需要它。

## 功能特性

- **多账号会话快照**：保存 / 应用 / 退出当前站点的 Cookie、localStorage、sessionStorage
- **页面保活**（默认关闭）。浏览器定时访问本站指定页面，默认访问首页。可手填同源网址或选用当前页面路径，使用浏览器当前账号。是否续期由网站决定。
- **自动保存 Cookie 有效期**（默认关闭）。开启后，保活成功且能确认是原账号时，把网站为同值 Cookie 签发的新有效期保存到该账号快照。
- **云端健康检查**。保存中转服务器地址后，默认每 5 分钟在后台检查一次。设置中可调整间隔、关闭定时或立即检查。
- **数据管理**。从主界面底部查看本机和云端各站点的账号数、Cookie 数，搜索域名或管理已开启的保活任务。查看云端统计不会触发同步。
- **侧边栏 / 标准弹窗**：界面默认在侧边栏展开，可在设置中切换为标准 action popup；一键切换账号
- **通用实现**：不包含针对任何特定网站的特殊代码或接口适配
- **纯邮箱占位账号导入**：粘贴邮箱列表即可批量建条目，登录后自动补齐
- **导出 / 导入**：支持本扩展格式与原版 CookieSwapper 导出格式互通
- **端到端加密云同步**（默认关闭，可选）：用户名 + 密码即密钥，服务端只保存密文
  - 空间 ID = SHA-256(用户名 + 密码)，AES-GCM 密钥 = PBKDF2(用户名 + 密码)，原文不出本机
  - 乐观锁 + 客户端按 `updatedAt` 合并；删除通过带时间戳墓碑同步

## 与原版 CookieSwapper 的关系

本项目受 [CookieSwapper](https://cookieswapper.aminox.dev/) 的产品思路启发，
目标是做一个**独立、可审计的开源实现**：

- 本仓库代码为从零编写，**不包含原版代码**；与原版作者无关联，也不代表原版立场
- 仅实现了对原版**导出文件格式**的读取与导出兼容，方便用户迁移已有数据
- 原版名称与商标归其各自权利人所有；本项目使用 `Cookie Swapper Plus` / `cookieswapper-plus` 作为项目名

## 快速开始

### 只用扩展（本地切号）

1. 打开 `chrome://extensions`，开启「开发者模式」
2. 点「加载已解压的扩展程序」，选 **`extension/`** 目录
3. 点扩展图标打开侧边栏

> 注意选的是 `extension/` 目录。

详细用法见 [`extension/README.md`](extension/README.md)。

### 加后端（跨设备同步）

云同步使用独立的中转服务 [DeadDrop](https://github.com/wuxs/deaddrop)（Go + SQLite，纯 Go 无 CGO），
按该仓库的 README 自行部署后，在扩展的设置页「云同步」区填用户名、密码与服务地址。

**同步是端到端加密的**：用户名与密码在本机派生密钥（SHA-256 得空间 ID、PBKDF2 得
AES-GCM 密钥），**服务端只拿到密文，看不到 cookie、邮箱、账号数、用户名**。
用户名 + 密码共同决定空间和密钥 —— **丢了任一项云端数据都打不开**，请自行备份。

服务端细节见 [DeadDrop 仓库](https://github.com/wuxs/deaddrop)。

## 数据与安全边界（重要）

- **cookie 值等于登录态**：拿到就能直接冒充你登录。所以快照文件、
  同步密码都属于高敏感信息，别外传。
- **云同步的服务端看不到明文**，但它只做「按用户名+密码派生分区」——
  **知道同一用户名与密码的人就能读写同一份数据**，服务端无法区分是谁。
- 后端默认**不暴露端口**、走反向代理；公网部署请务必挂 HTTPS。
- 请只用于你本人拥有或获授权管理的账号，并遵守目标网站的服务条款。
- 完整数据模型与实现细节见 [`extension/README.md`](extension/README.md)。

> 兼容性说明：为兼容已有本地数据与原版导出格式，扩展内部保留
> `cookieswapper` 作为存储/导出标识（如 `APP_ID`、`cws_state`），
> 这不会影响对外项目名 `cookieswapper-plus`。

## 测试

```bash
cd extension && npm test && npm run test:e2e   # 单测 + 端到端（需 playwright）
```

扩展还有一组依赖真实后端的同步测试，需要先启动 [DeadDrop](https://github.com/wuxs/deaddrop)：

```bash
cd extension && SYNC_BASE=http://127.0.0.1:18787 npm run test:sync
```

## 目录说明

| 路径 | 内容 |
|---|---|
| `extension/` | MV3 扩展：`core.js` 纯逻辑（含加解密与合并）、`background.js` service worker、`sidepanel.*` 界面、`tests/` 测试 |
| `SECURITY.md` | 安全模型与漏洞报告方式 |
| `CONTRIBUTING.md` | 贡献指南与本地开发约定 |

## 致谢

本项目的灵感来自以下优秀的项目，特此感谢：

- [CookieSwapper](https://cookieswapper.aminox.dev/)：多账号 Cookie 会话快照与切换的产品思路，以及导出格式兼容设计
- [CookieCloud](https://github.com/easychen/CookieCloud)：端到端加密同步与自建中转服务的思路

本项目为独立实现，不包含上述项目的代码；相关名称与商标归其各自权利人所有。

## 贡献

欢迎提交 issue 和 pull request。开始前请阅读 [`CONTRIBUTING.md`](CONTRIBUTING.md)，
安全问题请按 [`SECURITY.md`](SECURITY.md) 的方式私下报告，不要在公开 issue 中披露敏感细节。

## 许可

本项目基于 [MIT License](LICENSE) 开源。

---

## English

**Cookie Swapper Plus** is a Chrome MV3 extension for saving and switching
per-domain multi-account cookie sessions, with optional end-to-end encrypted sync
across devices via the separate [DeadDrop](https://github.com/wuxs/deaddrop) relay.

- This repository contains only the extension: dependency-free static JavaScript;
  load the `extension/` folder as an unpacked extension.
- Optional scheduled visits to a same-origin page use the current browser session. The site decides whether to renew it.
- Opt in per site to save new expiration dates for unchanged cookies in the matching account snapshot.
- A background health check probes the configured relay every five minutes by default. Adjust the interval, disable the schedule or run a check from Settings.
- Data Management shows local and remote account and cookie counts by site. Viewing remote counts is read-only.
- The optional backend is a separate zero-knowledge relay that only stores opaque
  ciphertext derived client-side from a space name + credential.
- This is an **independent implementation** inspired by [CookieSwapper](https://cookieswapper.aminox.dev/)
  and [CookieCloud](https://github.com/easychen/CookieCloud); it contains no
  original code from those projects and is not affiliated with them. Only
  export-format interoperability with CookieSwapper is provided.
- License: MIT.
