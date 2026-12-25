# 贡献与发布 / Contributing & releasing

## 本地开发

```bash
git clone https://github.com/fuyu1993/dsh-orchestrator-mode.git
cd dsh-orchestrator-mode
npm test          # 运行时、UI、客户端、场景回放、文档一致性与跨平台回归测试
```

插件没有运行时依赖，测试只用 Node 内置模块，不需要 `npm install`。
修改 `client/*.js` 源码后先运行 `npm run build:client` 重新生成 `client.js`；`npm test` 会校验产物与源码一致。
装到本机 profile 调试：

```bash
dsh plugin --profile desktop add /绝对路径/dsh-orchestrator-mode
```

## 发布规则

**一个版本必须四处指向同一个提交：`main` 上的提交、tag、npm 版本、GitHub Release。**

顺序固定为：

1. 把改动提交并推到 `main`；
2. 打 `v<version>` tag 并推送（触发 `.github/workflows/publish.yml`）；
3. 等 CI 把该版本发到 npm；
4. 建 GitHub Release（标题用 tag 名或双语标题）。

`scripts/release.sh` 把这四步串起来，任一步失败即停，不会留下「推了但没发」的半成品：

```bash
scripts/release.sh --notes docs/release/v0.2.0.md          # 正式发布
scripts/release.sh --notes docs/release/v0.2.0.md --title "v0.2.0 · Orchestrator 模式" 
scripts/release.sh --notes docs/release/v0.2.0.md --dry-run  # 只检查，不发布
```

前置条件：工作区干净、在 `main` 上、`gh` 已登录；npm 由 CI 用 OIDC 发布，本地不需要 npm token。

### npm 发布走 Trusted Publishing（OIDC）

`.github/workflows/publish.yml` 在推送 `v*` tag 时运行，用 OIDC 换取一次性发布令牌，
不需要 OTP，也不保存长期 token，并自动生成 provenance。

一次性配置（npmjs.com）：**Packages → @fuyu1993/dsh-orchestrator-mode → Settings → Trusted publishing → GitHub Actions**，
填写 user `fuyu1993`、repository `dsh-orchestrator-mode`、workflow `publish.yml`。

**首次发布的例外**：npm 只有在包已存在时才提供 Trusted Publisher 设置页，所以 `0.1.0`
是在本机用已有 token 手动 `npm publish` 的；从 `0.1.1` 起全部由 CI 发布。工作流在版本
已存在于 registry 时会绿色跳过而不是报错，因此重跑 tag 或补发 Release 都不会红。

## 提交信息

沿用仓库既有风格：`feat:` / `fix:` / `docs:` / `chore:` + 一句中文或英文摘要，正文说明
「为什么」而不只是「改了什么」。

## 版本号

语义化版本：新增工具、预设字段或 UI 入口 → minor；修复行为或提示 → patch；破坏既有配置
键或预设清单 → major。
