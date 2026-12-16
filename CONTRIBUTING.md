# 贡献指南

感谢愿意改进 Cookie Swapper Plus！提交前请先确认下面几点。

## 本地环境

- Chrome / Chromium（用于手动加载扩展与 E2E 测试）
- Node.js >= 18（扩展单元测试使用内置 `node:test`，**无需 npm install**）

## 目录与开发方式

| 目录 | 说明 |
|---|---|
| `extension/` | 纯静态 MV3 扩展，无构建步骤；改完在 `chrome://extensions` 点刷新 |

扩展的业务逻辑尽量放在 `extension/core.js`（UMD 包装，可同时被 service worker
和 Node 单测加载），浏览器 API 调用集中在 `extension/background.js`。
新增纯逻辑时请同步补 `extension/tests/core.test.js`。

## 运行测试

```bash
cd extension && npm test
```

E2E 测试需要 Playwright 与 Chromium，可用环境变量指定：

```bash
cd extension
PLAYWRIGHT_PATH=/path/to/playwright CHROME_PATH=/path/to/chrome npm run test:e2e
```

同步 E2E 需要先启动 [DeadDrop](https://github.com/wuxs/deaddrop) 后端（默认地址 `127.0.0.1:18787`）：

```bash
cd extension && SYNC_BASE=http://127.0.0.1:18787 npm run test:sync
```

## 提交约定

- 一次提交聚焦一件事，提交信息尽量使用 `feat:` / `fix:` / `docs:` 等前缀。
- 不要提交真实账号 cookie、`*.har`、`*.db`、`.env*` 或任何凭据。
- 涉及安全模型的改动请在 PR 描述里说明威胁与边界变化。
- 涉及 UI 的改动请附截图或录屏说明。
- 提交即表示你同意以 MIT License 授权你的贡献。

## 报告问题

- 普通 bug / 功能建议：使用 GitHub issue，并附复现步骤与最小样例
- 安全漏洞：请按 [SECURITY.md](SECURITY.md) 私下报告，不要公开披露
