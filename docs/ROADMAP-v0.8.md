# @fuyu1993/dsh-orchestrator-mode 迭代拓展建议与排期（v0.7.2 – v1.0.0）

> 基线版本：`v0.7.1`（commit `f31d957`）  
> 更新日期：2026-12-25  
> 涵盖模块：`index.js`、`client.js`、`ui.js`、`state.js`、`evidence.js`、`review-verdict.js`、`model-catalogue.js`、`cordis.patch.yml`、`.github/workflows/*`、`docs/*`  
> 前序已完成清单：[OPTIMIZATION.md](./OPTIMIZATION.md)（13 项）、[ROADMAP-v0.6.md](./ROADMAP-v0.6.md)（18 项）、[ROADMAP-v0.7.md](./ROADMAP-v0.7.md)（20 项）

`v0.7.1` 之后，「规划 · 决策 · 审查」主链路、质量闸门、增量复核、缓存、主备降级与搭配预设都已落地。DSH 已升级到 **0.4.\***（当前安装 `0.4.0-alpha.1`）；`v0.7.2` 已完成 DSH 0.4.* 兼容适配（C1–C4 已发布），`v0.8.0` 已完成安全加固与工程地基（1–5 已发布），`v0.8.1` 已完成审查质量增强（6–10 已发布），`v0.9.0` 已完成成本可视与预算控制（11–14 已发布），`v0.9.1` 已完成协同与扩展能力（15–19 已发布），`v1.0.0` 已完成稳定化与正式版（20–22 已完成，待发布）。

1. **安全与工程地基**：送审证据目前没有敏感信息防护；CI 只跑 Ubuntu；`client.js`（约 167 KB）和 `index.js`（约 142 KB）两个单文件过大；用户文档已经和发布版本脱节。
2. **审查质量**：finding 没有跨轮追踪，也不校验是否指向真实代码；执行器遇到误报只能靠人工点「本次放行」；非 Git 目录只送文件清单，看不到内容。
3. **成本可见与可控**：插件主打「省 Token」，但面板只显示 Token 数，没有金额，也没有和「全程用顶尖模型」做对比，更没有按任务设预算。
4. **协同与扩展**：子代理（subagent）的改动没有归因；高风险改动只有一位审查者；仓库审查规则不能按路径生效。

共 **22 项**功能条目，分五个批次，前面加一个 DSH 0.4.* 兼容批次（`v0.7.2`，C1–C4，不计入 22 项）。排期只表达版本先后与依赖关系，不设开发窗口、工期或人力估算；上一批验收通过后再进入下一批。

---

## 排期总览

| 顺序 | 版本 | 批次主题 | 条目 | 状态 |
| --- | --- | --- | --- | --- |
| 1 | `v0.7.2` | 兼容批次 · 适配 DSH 0.4.* | C1–C4 | `[x]` 已发布 |
| 2 | `v0.8.0` | 第一批 · P0 安全加固与工程地基 | 1–5 | `[x]` 已发布 |
| 3 | `v0.8.1` | 第二批 · P1 审查质量增强 | 6–10 | `[x]` 已发布 |
| 4 | `v0.9.0` | 第三批 · P1/P2 成本可视与预算控制 | 11–14 | `[x]` 已发布 |
| 5 | `v0.9.1` | 第四批 · P2 协同与扩展能力 | 15–19 | `[x]` 已发布 |
| 6 | `v1.0.0` | 第五批 · 稳定化与正式版 | 20–22 | `[x]` 已完成（待发布） |

```mermaid
flowchart LR
  A["v0.7.2 适配 DSH 0.4.*<br/>兼容批次"] --> B["v0.8.0 安全与地基<br/>P0"]
  B --> C["v0.8.1 审查质量<br/>P1"]
  C --> D["v0.9.0 成本与预算<br/>P1/P2"]
  D --> E["v0.9.1 协同与扩展<br/>P2"]
  E --> F["v1.0.0 稳定化与正式版"]
```

> [!NOTE]
> **排期约定**
> - 每批发布前统一跑 `npm test`、`npm run compat:check` 并补发布说明（`docs/release/vX.Y.Z.md`）。
> - 版本号按上表顺序连续推进：`v0.7.2` → `v0.8.0` → `v0.8.1` → `v0.9.0` → `v0.9.1` → `v1.0.0`。如果中途再插入 DSH 兼容发布（参照 `v0.6.5`），后续批次顺延一个版本号，条目编号不变。
> - 标注「需宿主能力」的条目，在实施时如果 DSH 还没有提供对应接口，就降级为「仅做插件内可实现部分」，剩余部分移到下一批，不阻塞当批发布。

---

## 总览清单

| 编号 | 批次 | 优先级 | 主题 | 涉及文件 | 需宿主能力 | 核心收益 |
| --- | --- | --- | --- | --- | --- | --- |
| C1 | `v0.7.2` | P0 | Standard 预设清单对齐 DSH 0.4.*（补 `progress-updates`，删 `workflow-ptc` / `tool-workflow`） | `cordis.patch.yml`, `test/standard-plugins.json` | 否 | 恢复 Orchestrator 预设可组合 |
| C2 | `v0.7.2` | P0 | `engines.dsh` 与宿主接口校准 | `package.json`, `index.js`, `client.js`, `ui.js`, `state.js`, `evidence.js`, `cordis.patch.yml` | 否 | 声明覆盖 0.4.*，宿主接口对齐 0.4.* |
| C3 | `v0.7.2` | P1 | 兼容自检增强与 CI 常驻 | `scripts/check-dsh-compat.mjs`, `.github/workflows/compat.yml` | 否 | 清单与接口漂移在发布前暴露 |
| C4 | `v0.7.2` | P1 | 0.4.* 兼容发布说明与版本声明 | `docs/release/v0.7.2.md`, `README.md`, `docs/使用手册.md` | 否 | 用户知道 0.4.* 对应哪个插件版本 |
| 1 | `v0.8.0` | P0 | 送审证据敏感信息防护（敏感文件拒读 + 内容脱敏） | `evidence.js`, `index.js` | 否 | 防止 `.env`、私钥、Token 被发送给第三方模型 |
| 2 | `v0.8.0` | P0 | 跨平台 CI 矩阵与 Windows 路径回归 | `.github/workflows/ci.yml`, `test/*` | 否 | 补上 `tool-pwsh`、`\` 路径、CRLF 下从未验证过的缺口 |
| 3 | `v0.8.0` | P1 | 场景级回放测试夹具（假 `llm.prepareCall`） | `test/*` | 否 | 能对整轮「规划 → 编辑 → 审查失败 → 修复 → 通过」状态机做回归 |
| 4 | `v0.8.0` | P1 | 文档漂移收口与文档一致性检查 | `README.md`, `docs/使用手册.md`, `docs/DETAIL.md`, `test/*` | 否 | 手册版本表、配置表与运行时一致，并有测试兜底 |
| 5 | `v0.8.0` | P2 | 超大单文件继续拆分 | `client.js`, `index.js`, `package.json` | 视客户端加载器而定 | 降低后续 17 项的改动冲突与评审成本 |
| 6 | `v0.8.1` | P1 | Finding 跨轮追踪与证据锚定 | `review-verdict.js`, `index.js`, `client.js` | 否 | 区分新增 / 未解决 / 已解决，标出没有对应代码的 finding |
| 7 | `v0.8.1` | P1 | 执行器申诉通道（`disputes`） | `index.js`, `review-verdict.js`, `client.js` | 否 | 误报由审查者裁决，减少人工「本次放行」 |
| 8 | `v0.8.1` | P1 | 按风险分级的审查策略（`reviewPolicy`） | `index.js`, `state.js`, `ui.js`, `client.js` | 否 | 小改动省 Token，高危路径强制深审 |
| 9 | `v0.8.1` | P1 | 非 Git 工作区内容级证据 | `index.js`, `evidence.js` | 否 | 非 Git 目录也能审到真实改动内容 |
| 10 | `v0.8.1` | P2 | 计划步骤结构化与计划偏离核对（`planChecks`） | `index.js`, `review-verdict.js`, `client.js` | 否 | 审查时能发现跳步、偏离计划或计划外改动 |
| 11 | `v0.9.0` | P1 | 费用换算与「节省了多少」对比 | `state.js`, `ui.js`, `client.js`, `model-catalogue.js` | 可选（价格元数据） | 把「省 Token」量化成金额和节省比例 |
| 12 | `v0.9.0` | P1 | 单任务 Token / 成本预算闸 | `index.js`, `state.js`, `client.js` | 否 | 防止长任务失控烧钱，超额时自动降级或请用户确认 |
| 13 | `v0.9.0` | P2 | 本地历史指标与搭配效果统计（可选开启） | `state.js`, `ui.js`, `client.js` | 否 | 用数据比较哪套 Orchestrator + 执行器搭配最划算 |
| 14 | `v0.9.0` | P3 | 复盘导出增强（落盘 / PR 描述 / 提交尾注） | `client.js`, `ui.js` | 否 | 审查结论可以直接放进 PR 与提交历史 |
| 15 | `v0.9.1` | P2 | 子代理改动归因与编排面板可见 | `index.js`, `ui.js`, `client.js` | **是**（子代理生命周期事件） | 并行子代理的改动能追溯，审查有据 |
| 16 | `v0.9.1` | P2 | 可选双审查者交叉审查 | `index.js`, `state.js`, `client.js` | 否 | 高危改动由两家模型交叉把关，减少单模型盲区 |
| 17 | `v0.9.1` | P2 | 自适应规划触发（`planPolicy`） | `index.js`, `cordis.patch.yml` | 否 | 问答与小改动不再调用 `plan`，省掉不必要的顶尖模型调用 |
| 18 | `v0.9.1` | P2 | 按路径生效的仓库审查规则 | `index.js`, `evidence.js` | 否 | 规则只在相关目录生效，4000 字预算不被无关规则占满 |
| 19 | `v0.9.1` | P3 | 审查完成本地钩子（`onReviewComplete`） | `index.js`, `state.js` | 否 | 可对接 `git notes`、通知、PR 评论等，插件不内置网络 |
| 20 | `v1.0.0` | P1 | 偏好文件版本化、迁移与损坏恢复 | `state.js` | 否 | 正式版之后升级不丢配置，坏文件能恢复 |
| 21 | `v1.0.0` | P1 | DSH `0.4.*` 正式版复核与兼容快照收口 | `package.json`, `scripts/check-dsh-compat.mjs`, `test/standard-plugins.json`, `docs/release/*` | **是**（DSH `0.4.*` 正式版） | 正式版发布前再确认一次声明范围与快照 |
| 22 | `v1.0.0` | P2 | 可访问性、快捷键与英文使用手册 | `client.js`, `docs/*` | 否 | 支持键盘与读屏用户，也方便海外用户上手 |

---

## 兼容批次（`v0.7.2`）· 适配 DSH 0.4.*

以当前安装的 `0.4.0-alpha.1` 为基线，把插件升级到 **DSH 0.4.\***：对齐 Standard 预设清单、更新 `engines.dsh` 与宿主接口，并让兼容自检持续运行。`npm run compat:check` 目前报：缺 `progress-updates`、多出 `workflow-ptc` / `tool-workflow`、`engines.dsh: ^0.3.0-rc.1` 未覆盖 0.4.*。本批次只做兼容，不改变 Orchestrator 的功能范围。

### C1. [x] Standard 预设清单对齐 DSH 0.4.*

- **位置**：`cordis.patch.yml`（orchestrator 预设的 `progress-updates` 与 `delegation` 组）、`test/standard-plugins.json`
- **现状问题**：
  - `npm run compat:check` 对 `0.4.0-alpha.1` 报 `missing row progress-updates (Standard uses @deepseek-ai/dsh-progress-updates)`。
  - `workflow-ptc`（`@deepseek-ai/dsh-workflow-ptc`）与 `tool-workflow`（`@deepseek-ai/dsh-tool-workflow`）已不在 Standard 中，这两个包在 0.4.0-alpha.1 的安装里也不存在，但 Orchestrator 预设仍在引用它们。
  - Orchestrator 预设整体重述 Standard 的插件清单；少一行或多一行都会影响组合预设，而 bundle 本身仍会显示为可加载。
- **改造方案**：
  1. 对照 `0.4.0-alpha.1` 的 `standard.patch.yml`：补上 `progress-updates`（`@deepseek-ai/dsh-progress-updates`）；删除 `delegation` 组里的 `workflow-ptc` 与 `tool-workflow` 两行。
  2. 逐项对照 `delegation`、`planning`、`compaction` 等分组及其配置键（如 `tool-fs.applyPatch`、子代理的 `provider` / `toolName`），只保留 0.4.* 仍接受的写法；不确定的配置以宿主 0.4.0-alpha.1 的 schema 为准。
  3. 重新生成 `test/standard-plugins.json`，使它由安装里的 Standard 清单产生，而不是手工维护。
- **验收标准**：`node scripts/check-dsh-compat.mjs` 输出 `compat: OK — DSH 0.4.0-alpha.1 · 29 Standard rows` 且退出码为 0；`npm test` 通过。

### C2. [x] `engines.dsh` 与宿主接口校准

- **位置**：`package.json`（`engines.dsh`）、`index.js`、`client.js`、`ui.js`、`state.js`、`evidence.js`、`cordis.patch.yml`
- **现状问题**：
  - `engines.dsh` 仍是 `^0.3.0-rc.1`，`compat:check` 报 `does not cover the running 0.4.0-alpha.1`，插件会被宿主拒绝加载。
  - 插件依赖的宿主接口（预设组合、工具参数与返回、`llm.prepareCall`、会话与闸门事件、客户端 slot）从 0.3 到 0.4 可能改名或改形；只对齐清单不足以确认能跑通。
- **改造方案**：
  1. 把 `engines.dsh` 改为 `^0.4.0-alpha.1`，明确只覆盖 `0.4.*`（0.3.* 不再声明支持）。
  2. 逐项核对插件使用的宿主接口与类型定义，按 0.4.* 修正不兼容处。
  3. 在隔离的临时 profile（不碰日常配置）中安装并跑通完整链路：Orchestrator 预设加载 → 规划 → 编辑 → 审查 → 通过；同时确认客户端加载器对多文件 ESM 的支持情况，为第 5 项定案。
- **验收标准**：0.4.0-alpha.1 的隔离 profile 中预设可加载、上述链路跑通；`engines.dsh` 覆盖 0.4.*；`npm test` 通过。

### C3. [x] DSH 0.4.* 兼容自检增强与 CI 常驻

- **位置**：`scripts/check-dsh-compat.mjs`、新增 `.github/workflows/compat.yml`
- **现状问题**：
  - 现行 `compat:check` 只比对清单行、包是否存在、`applyPatch` 与 `engines.dsh` 的 major/minor；分组结构、配置键与客户端入口等漂移要靠人工发现。
  - CI 只对照静态快照，DSH 发布新版后要等用户反馈才知道预设失效。
- **改造方案**：
  1. 扩展检查项：分组 id 与结构、工具名、关键配置键、客户端入口 `dsh.client` 字段，以及 `engines.dsh` 对 0.4.* 各版本的覆盖范围。
  2. 新增每周工作流：在 CI 中安装最新 `@deepseek-ai/dsh-sdk-preset` 并运行 `compat:check`，失败时将工作流标红并输出差异；失败不阻塞既有发布，但触发兼容修复。
- **验收标准**：在 CI 中人为改动 Standard 清单或 `engines.dsh` 范围时，定时任务失败并输出差异。

### C4. [x] DSH 0.4.* 兼容发布说明与版本声明

- **位置**：新增 `docs/release/v0.7.2.md`、`README.md`、`docs/使用手册.md`
- **现状问题**：
  - 安装说明与文档仍按 0.3.* 撰写，用户升级 DSH 到 0.4.* 后不知道哪个插件版本与之匹配。
- **改造方案**：
  1. 发布说明列出 Standard 清单的增删、`engines.dsh` 变更、最低 DSH 版本与升级步骤，并附 `compat:check` 输出。
  2. README 与使用手册的版本表增加 0.4.* 兼容声明，并注明 0.3.* 需留在 `v0.7.1`。
  3. 兼容矩阵列入每批发布前的检查项。
- **验收标准**：README、使用手册、发布说明三处声明的 `engines.dsh` 与 `package.json` 一致。

---

## 第一批（`v0.8.0`）· P0 安全加固与工程地基

### 1. [x] 送审证据敏感信息防护（敏感文件拒读 + 内容脱敏）

- **位置**：`evidence.js`（`readContextExcerpts`、`readUntrackedEvidence`、`prioritizeDiff`、`UNTRACKED_NOISE_RE`）、`index.js`（`collectRepositoryEvidence`、`orchestrator_review` 证据组装）
- **现状问题**：
  - `readContextExcerpts` 只拦截二进制文件和噪音目录，不检查 `.gitignore`。执行器传入 `contextFiles: [".env"]`、`id_rsa`、`*.pem` 时，这些文件会被原样读出并发给 Orchestrator 模型。
  - 本轮 diff 或未跟踪新文件里硬编码的 API Key、Token（如 `sk-…`、`AKIA…`、`ghp_…`、`-----BEGIN … PRIVATE KEY-----`）也会原样送审。
- **改造方案**：
  1. 新增 `SENSITIVE_PATH_RE`（`.env*`、`*.pem`、`*.key`、`id_rsa*`、`*.p12`、`.npmrc`、`.netrc`、`credentials*` 等）。在 `contextFiles`、未跟踪文件和 diff chunk 三条路径上统一拒读，并标注 `(sensitive path, withheld)`。`contextFiles` 额外通过 `git check-ignore` 拒绝被 Git 忽略的文件。
  2. 新增纯函数 `redactSecrets(text)`：按常见密钥格式和高熵赋值（`(?:secret|token|password|api_key)\s*[:=]\s*['"][^'"]{16,}`）替换为 `«redacted:<kind>»`，并返回命中计数。
  3. 新增配置 `redactSecrets`（默认 `true`）与 `sensitivePaths`（追加 glob）。证据头部注明「已脱敏 N 处」，让审查者知道看到的不是原文，避免把占位符误判为 Bug。
- **验收标准**：
  - `contextFiles: [".env", "src/a.js"]` 只返回 `src/a.js`，并附带 `.env (sensitive path, withheld)`。
  - diff 中包含 `const key = "sk-abcdef…"` 时，送审文本里是 `«redacted:openai-key»`，工具结果显示脱敏计数。
  - 设置 `redactSecrets: false` 后行为与 `v0.7.1` 一致。

### 2. [x] 跨平台 CI 矩阵与 Windows 路径回归

- **位置**：`.github/workflows/ci.yml`、`test/orchestrator.test.mjs`
- **现状问题**：
  - CI 只在 `ubuntu-latest` 上跑 Node 22 / 24。预设会在 `win32` 下切换到 `tool-pwsh`，`evidence.js` 里也有专门处理 `\` 的代码，但这些路径从未在 CI 上验证过。
- **改造方案**：
  1. 改为 `os: [ubuntu-latest, macos-latest, windows-latest] × node: [22, 24]` 矩阵，并为 Windows 设置 `git config core.autocrlf false`，排除换行差异的干扰。
  2. 补充回归用例：Windows 下的 `relative()` 结果归一化、CRLF 文件的指纹稳定性、`pwsh` 作为 Shell 工具名时的前后指纹比对、大小写不敏感文件系统下的 `realpathSync` 越界判断。
- **验收标准**：6 个矩阵任务全部通过；任何一个平台失败时 PR 被挡住。

### 3. [x] 场景级回放测试夹具（假 `llm.prepareCall`）

- **位置**：新增 `test/fixtures/fake-host.mjs`、`test/scenarios.test.mjs`
- **现状问题**：
  - 现有测试以纯函数和单接口为主。闸门状态机（`clean → needs_review → failed → passed / exhausted`）、并发编辑保护（`mutationSeq`）、主备降级等跨事件的行为，只能靠手工在 DSH 里验证。
- **改造方案**：
  1. 实现一个零依赖的最小宿主：模拟 `ctx.tools.register`、`ctx.on(...)`、`llm.prepareCall().stream()`，按脚本依次返回预设的模型回复（含 `usage`、`replayState`、超时和 `unavailable`）。
  2. 用临时 Git 仓库跑完整剧本：规划 → 编辑 → 审查 `fail` → 修复 → 审查 `pass` → `turn-stopping` 放行；另覆盖「主模型超时 → 备用模型接手」和「审查期间并发写入」两个场景。
  3. 第 6–19 项的新功能都要求在这个夹具里附带至少一个场景用例。
- **验收标准**：3 个基础剧本稳定通过（同一机器连续跑 20 次 0 失败），且单次 `npm test` 总耗时增加不超过 10s。

### 4. [x] 文档漂移收口与文档一致性检查

- **位置**：`README.md`（「文档」小节）、`docs/使用手册.md`（§9 配置项、§12 版本变化速览）、`docs/DETAIL.md`
- **现状问题**：
  - 版本表与 README 的文档链接已补齐到 `0.7.2`，但缺少自动一致性检查：配置表的键和默认值靠人工与运行时保持同步，下一次新增配置或版本号时容易再次漂移。
- **改造方案**：
  1. 新增 `test/docs.test.mjs`：解析 `README.md` 与 `使用手册.md` 配置表中的键和默认值，与运行时导出的默认配置逐项比对；检查 `package.json.version` 是否出现在手册版本表里。
  2. 后续文档改动按该测试的报错收口；新版本发布前同步手册版本表与 README 链接。
- **验收标准**：故意删掉 README 配置表中的一行时，`npm test` 失败并指出缺少的键。

### 5. [x] 超大单文件继续拆分

- **位置**：`client.js`（约 167 KB）、`index.js`（约 142 KB）、`package.json`（`files` / `exports`）
- **现状问题**：
  - `ROADMAP-v0.6.md` 第 18 项已经拆出 `state.js`、`evidence.js`、`review-verdict.js`、`model-catalogue.js`，但两个主文件仍然不断变大。后续条目大多会同时修改它们，冲突和审查成本都很高。
- **改造方案**：
  1. **先确认**：DSH 客户端加载器是否支持 `client.js` 通过相对路径 ESM `import` 引入同包子模块。
     - 支持：拆成 `client/panel.js`（编排面板）、`client/settings.js`（设置弹窗与预设）、`client/dock.js`（Dock 与工具卡片）、`client/copy.js`（中英文案）。
     - 不支持：源码按上述方式拆分，再用零依赖的 `scripts/build-client.mjs` 拼接成单文件 `client.js`，CI 校验产物与源码一致。
  2. `index.js` 拆出 `gate.js`（闸门状态机与 `turn-stopping`）、`review-thread.js`（审查会话、`reviewEpoch`、降级重试）、`stall.js`（卡点检测与介入）。主文件只负责注册与连线。
- **验收标准**：拆分前后 `npm test` 与第 3 项的场景剧本全部通过；单个源文件不超过 60 KB；`npm pack --dry-run` 的文件清单包含新模块。

---

## 第二批（`v0.8.1`）· P1 审查质量增强

### 6. [x] Finding 跨轮追踪与证据锚定

- **位置**：`review-verdict.js`（`parseReviewVerdict`）、`index.js`（`state.lastFindings`、`orchestrator_review`）、`client.js`（`FindingRow`、审查轨迹）
- **现状问题**：
  - 每轮审查的 findings 互相独立：执行器和用户只能自己比对「上一轮的问题这轮修好了没有」。
  - 模型偶尔会给出不在本轮证据里的 `file`，或者超出文件行数的 `line`（幻觉 finding），目前这类 finding 照样锁闸门。
- **改造方案**：
  1. 为 finding 生成稳定 ID：`hash(normalize(file) + severity + 规整后的 problem 前 80 字)`。复核时把上轮未解决条目以 `id` 列表附入提示，要求审查者对每条返回 `resolved` / `persisting`。运行时据此标记 `new` / `persisting` / `resolved`。
  2. **证据锚定**：如果 `file` 不在本轮 diff、未跟踪文件和 `contextFiles` 范围内，或 `line` 超出该文件实际行数，就标记 `anchored: false`。连续两轮都没有锚定的 `major` 降为 `minor` 并注明原因；`blocker` 不自动降级，只做提示。
  3. 面板 finding 行显示 `新增` / `未解决 ×2` / `已解决` 徽标；审查轨迹 tooltip 显示每轮已解决数。
- **验收标准**：同一问题连续两轮出现时显示「未解决 ×2」；修复后下一轮列入「已解决」；指向不存在文件的 `major` 在第二轮被降级，工具结果里能看到原因。

### 7. [x] 执行器申诉通道（`disputes`）

- **位置**：`index.js`（`orchestrator_review` 参数 Schema 与执行路径）、`review-verdict.js`、`client.js`
- **现状问题**：
  - 审查误报时，执行器只能硬改代码，或者等用户在面板上点「本次放行」（`bypass_gate`），既浪费轮次，也需要人工介入。
- **改造方案**：
  1. `orchestrator_review` 新增可选参数 `disputes: [{ findingId, reason, evidence? }]`（最多 5 条，每条 `reason` 限 600 字）。
  2. 复核提示新增 `[executor disputes]` 段，要求审查者对每条返回 `upheld`（维持）或 `withdrawn`（撤回）。撤回的 finding 不再参与闸门判定。
  3. 防滥用：同一 `findingId` 只能申诉一次；被维持的申诉在面板上标红，并计入第 13 项的指标。
- **验收标准**：审查者撤回唯一一条 `major` 后，闸门转为 `passed`，不需要人工放行；对同一 finding 第二次申诉会被拒绝并给出提示。

### 8. [x] 按风险分级的审查策略（`reviewPolicy`）

- **位置**：`index.js`（`agent/turn-stopping`、`orchestrator_review`、`selectionForKind`）、`state.js`、`ui.js`（`/select` 校验）、`client.js`（高级设置）
- **现状问题**：
  - 改一行 README 和改认证中间件，走的是同一套审查强度和 diff 预算：前者浪费顶尖模型的调用，后者可能因为预算不足被增量截断。
- **改造方案**：
  1. 新增配置 `reviewPolicy`：
     - `trivial`：本轮只改了 `docsPaths`（默认 `**/*.md`、`docs/**`），或总改动少于 `trivialLines`（默认 `10`）行且不涉及高危路径时，闸门可以由运行时直接放行（`skip`），也可以用 `review` 的低强度完成（`light`，默认）。
     - `riskPaths`：glob 列表（默认含 `**/migrations/**`、`**/auth/**`、`.github/workflows/**`、`**/*.sql`、`Dockerfile`）。命中时强制使用 `review` 的高推理强度和 `fullDiff`，并把 `diffMaxChars` 临时提高 50%。
  2. 工具结果和面板审查条目标注本轮使用的档位（`trivial · light` / `standard` / `high-risk`）。
- **验收标准**：只改 `docs/x.md` 时，默认配置下审查以低强度完成；改 `db/migrations/001.sql` 时，实际传入 `prepareCall` 的推理强度为高档，且送审的是完整 diff。

### 9. [x] 非 Git 工作区内容级证据

- **位置**：`index.js`（`collectRepositoryEvidence` 非 Git 分支、`snapshotNonGitTree`、`workspaceFingerprint`）、`evidence.js`
- **现状问题**：
  - 在非 Git 目录中，送审证据只有 `path:bytes:mtimeMs` 文件清单，审查者看不到任何改动内容，只能凭执行器的摘要做判断。
- **改造方案**：
  1. 回合开始时（`syncReviewTurn`），对工作区内的文本文件做一次轻量基线快照（最多 400 个文件、单文件 64 KB、总量 4 MB，跳过噪音目录和第 1 项的敏感路径），只保存在内存中。
  2. 在 `evidence.js` 新增零依赖的行级 diff（Myers 算法或最长公共子序列简化版），生成与 `git diff` 格式兼容的 unified diff，复用现有的 `prioritizeDiff` 预算和增量复核逻辑。
  3. 超出快照上限时退回现在的文件清单，并提示「建议 `git init` 以获得完整审查」。
- **验收标准**：在非 Git 临时目录中修改一个已有文件并新建一个文件，送审文本包含两者的 unified diff；文件超过上限时退回文件清单，审查不中断。

### 10. [x] 计划步骤结构化与计划偏离核对（`planChecks`）

- **位置**：`index.js`（`orchestrator_plan` 提示与结果解析、`orchestrator_review` 证据组装）、`review-verdict.js`、`client.js`（计划区块）
- **现状问题**：
  - 计划只是一段 Markdown，审查时不会和执行器的 `todo_write` 清单对照，跳步、偏离计划或计划外改动都要靠审查者自己发现。
- **改造方案**：
  1. `orchestrator_plan` 的提示要求编号步骤（`S1.`、`S2.`…），运行时解析出 `planSteps`；解析失败时退回现在的纯文本，不阻断流程。
  2. 送审证据追加 `[plan vs. checklist]` 段：计划步骤、最新 todo 状态、本轮编辑过的文件。审查 JSON 新增可选字段 `planChecks: [{ step, status: done|skipped|deviated, note }]`。
  3. 面板计划区块逐步显示 `✓` / `⤼ 偏离` / `– 跳过`；`deviated` 默认不锁闸门，只在 `requirementChecks` 中有对应 `missing` 时才锁。
- **验收标准**：计划 4 步只完成 3 步时，审查结果与面板都能看到跳过的步骤；旧格式的计划文本照常显示。

---

## 第三批（`v0.9.0`）· P1/P2 成本可视与预算控制

### 11. [x] 费用换算与「节省了多少」对比

- **位置**：`state.js`（偏好结构）、`model-catalogue.js`、`ui.js`（`/orchestration` 汇总）、`client.js`（席位与本任务累计）
- **现状问题**：
  - 面板只显示 Token 与缓存命中率。插件的核心卖点「更省」没有直观的金额，也没有对照基准。
- **改造方案**：
  1. 新增配置 `pricing: { "<provider>/<model>": { input, output, cacheRead?, cacheWrite?, currency } }`（单位：每百万 Token）。如果宿主的模型元数据带价格，优先使用宿主数据。
  2. 席位和本任务累计显示估算金额；新增「若全程使用 Orchestrator 模型」的反事实估算（把执行器的 Token 按 Orchestrator 单价重新计算），显示节省比例。
  3. 价格缺失时只显示 Token 并提示「未配置单价」，不做任何猜测。
- **验收标准**：配置两档价格后，面板金额与手工计算误差 < 1%；未配置时不显示金额，也不报错。

### 12. [x] 单任务 Token / 成本预算闸

- **位置**：`index.js`（`runOrchestrator`、`agent/pre-step`）、`state.js`、`client.js`（Dock 提示）
- **现状问题**：
  - 目前只有 `maxCallsPerTask`（默认 30 次）一个上限。一次大审查可能消耗几十万 Token，按调用次数计数无法约束成本。
- **改造方案**：
  1. 新增 `maxTokensPerTask` 与 `maxCostPerTask`（后者依赖第 11 项的单价），都放进「高级设置」，默认不设。
  2. 用量达到 80% 时，在 Dock 和工具结果里给出预警；达到 100% 时，按 `budgetAction` 处理：`downgrade`（默认，后续调用切到 `stallSelection` / `fallbackSelection`）、`ask`（暂停并请用户确认）或 `stop`（停止 Orchestrator 调用，闸门按 `exhausted` 放行并在结果里说明）。
- **验收标准**：把 `maxTokensPerTask` 设得很低后，第二次调用触发降级，结果中标注「预算降级」；新回合开始时计数复位。

### 13. [x] 本地历史指标与搭配效果统计（可选开启）

- **位置**：`state.js`（新增 `$DSH_HOME/orchestrator-mode/metrics.jsonl` 写入）、`ui.js`（`GET /api/orchestrator-mode/metrics`）、`client.js`（面板「统计」视图）
- **现状问题**：
  - 有了搭配预设之后，用户没有数据判断哪套组合更划算：一次通过率、平均审查轮次、缓存命中率和单任务成本都只在单次对话里可见。
- **改造方案**：
  1. 配置 `metrics: false`（默认关闭，**只写本地，不上传**）。开启后，每次回合结束追加一行脱敏摘要：时间、预设 ID、两端模型、审查轮次、最终结论、各类 Token、估算金额、申诉结果。不记录代码和需求原文。
  2. 统计视图按「预设 / 模型搭配」聚合最近 30 天数据，展示一次通过率、平均轮次、缓存命中率和平均成本，并支持清空。
  3. 文件超过 5 MB 时滚动保留最近一份。
- **验收标准**：开启后跑 3 个任务，统计视图聚合正确；关闭时不产生文件；JSONL 中不含代码片段（由测试断言）。

### 14. [x] 复盘导出增强（落盘 / PR 描述 / 提交尾注）

- **位置**：`client.js`（`copyRoundSummary`）、`ui.js`（新增受保护的导出写入接口）
- **现状问题**：
  - `v0.7.1` 的「复制本轮摘要」只能复制到剪贴板，格式也不是 PR 描述的结构。
- **改造方案**：
  1. 导出模板分为三种：`摘要`（现有）、`PR 描述`（变更概述、需求核对表、审查结论、剩余 minor 项）、`提交尾注`（`Reviewed-by: Orchestrator <provider/model>` 加结论行）。
  2. 可选「保存到仓库」：写入 `.dsh/reviews/<YYYYMMDD-HHmm>-<sessionId 前 8 位>.md`。接口沿用 `isLoopback` + `sameOrigin` + JSON 校验，路径固定在仓库根下的 `.dsh/reviews/`。
- **验收标准**：三种模板都不含内部字段（`replayState`、`reviewEpoch` 等）；保存的文件路径不能被请求参数改到仓库外。

---

## 第四批（`v0.9.1`）· P2 协同与扩展能力

> [!IMPORTANT]
> 本批第 15、16 项风险最高，建议在本批内先做原型。如果原型确认第 15 项缺少宿主接口，就按排期约定拆出插件内可实现的部分，剩余部分移到 `v1.0.0` 之后。

### 15. [x] 子代理改动归因与编排面板可见

- **位置**：`index.js`（`tools/execute` 中的 `subagent` / `workflow` 分支、`subagents.rootOf`）、`ui.js`（`/orchestration` 步骤流）、`client.js`
- **现状问题**：
  - 执行器派生子代理并行修改代码时，运行时只能通过前后指纹知道「有东西变了」，不知道是哪个子代理改了哪些文件。子代理会话里也不显示编排入口，用户无法回看子代理的步骤。
- **改造方案**：
  1. 在 `subagent` / `workflow` 工具执行前后各采一次文件级指纹，把差异文件归到该子代理调用（`subagentId`、任务摘要），写入 touched-file 账本。
  2. 送审证据追加 `[change attribution]` 段（文件 → 来源：执行器 / 子代理 #n）；`focus` 优先级对子代理改动同样生效。
  3. 宿主提供子代理生命周期事件时，面板步骤流展开子代理的工具步骤（折叠显示）；没有时只显示归因结果。
- **验收标准**：两个子代理分别修改 `a.js` 和 `b.js` 时，送审证据和面板能正确显示各自的来源；子代理只读时闸门保持 `clean`。

### 16. [x] 可选双审查者交叉审查

- **位置**：`index.js`（`orchestrator_review`、`runOrchestrator`）、`state.js`（`secondaryReviewer`）、`client.js`
- **现状问题**：
  - 单一审查模型有固定的盲区。对高危改动，用户只能手动换模型再审一遍。
- **改造方案**：
  1. 新增可选 `secondaryReviewer: { provider, model, reasoningEffort?, when: 'high-risk' | 'always' }`，默认只在第 8 项判定为 `high-risk` 时触发。
  2. 两位审查者**并行**调用，各自使用独立的 `sessionId`，不共享 `replayState`。合并规则：所有 `blocker` / `major` 取并集并标注来源；`verdict` 取更严格的一方；两者对同一文件的结论相反时，在结果中单独列出「审查分歧」。
  3. 第二审查者的费用计入第 12 项预算；预算不足时自动跳过，并在结果中注明。
- **验收标准**：在 mock 中让主审 `pass`、副审给出 `major` 时，最终结论为 `fail`，且 finding 标注来源为副审；非高危改动不触发副审。

### 17. [x] 自适应规划触发（`planPolicy`）

- **位置**：`index.js`（系统提示协议段、`agent/pre-step`）、`cordis.patch.yml`（执行器 persona）
- **现状问题**：
  - 使用手册「为什么用了 Orchestrator 反而更贵」一节提到，小任务也会频繁触发 `plan` / `decide`。目前只靠执行器的自觉。
- **改造方案**：
  1. 新增 `planPolicy: 'auto' | 'always' | 'manual'`，默认 `auto`。
  2. `auto` 下运行时根据启发式信号（用户消息长度、是否包含多个需求点、是否提到多个文件或模块、上一轮是否为纯问答）在系统提示里动态加入一句「本轮可直接执行，无需 `orchestrator_plan`」，或「本轮建议先规划」。
  3. 记录「规划后未发生任何编辑」的次数，接入第 13 项的指标，用于后续调整阈值。
- **验收标准**：纯问答回合中执行器不调用 `orchestrator_plan`；一次包含 3 个以上需求点的跨模块请求仍然会先规划；`always` 和 `manual` 分别对应强制规划和完全交给执行器。

### 18. [x] 按路径生效的仓库审查规则

- **位置**：`index.js`（审查规则读取）、`evidence.js`
- **现状问题**：
  - `.dsh/orchestrator-review.md` 只能是一整份文件，Monorepo 中前端、后端、基础设施的红线混在一起，很快就会用完 4000 字预算。
- **改造方案**：
  1. 兼容现有单文件，同时支持 `.dsh/review-rules/*.md`。每个文件通过 frontmatter 声明 `paths:`（glob 列表）和可选的 `priority`。
  2. 每轮只注入 `paths` 与本轮改动文件有交集的规则（没有 `paths` 的视为全局规则），按 `priority` 排序后占用原来的 4000 字预算。规则段的顺序保持稳定，以免破坏前缀缓存。
  3. 工具结果注明本轮生效的规则文件名。
- **验收标准**：只改 `web/` 时不注入 `infra/` 规则；规则命中集合不变时，连续两轮的规则段字节完全相同。

### 19. [x] 审查完成本地钩子（`onReviewComplete`）

- **位置**：`index.js`（`orchestrator_review` 收尾）、`state.js`
- **现状问题**：
  - 团队希望把审查结论写入 `git notes`、发桌面通知，或交给 `gh` 发 PR 评论，但插件刻意不内置网络能力。
- **改造方案**：
  1. 新增 `onReviewComplete: { command: string[], timeoutSeconds?: number }`，**只能在 `cordis.patch.yml` 或本地偏好文件中配置，不开放 UI 写入接口**，防止通过网页注入命令。
  2. 运行时在仓库根目录用 `execFile`（不经过 Shell）执行该命令，并通过 stdin 传入脱敏后的结论 JSON（结论、findings 摘要、模型、用量）。超时（默认 10s）或失败只记录到工具结果，不影响闸门。
- **验收标准**：配置 `["git", "notes", "add", "-F", "-"]` 时能写入 notes；命令不存在或超时时审查结果照常返回，并附带一行警告。

---

## 第五批（`v1.0.0`）· 稳定化与正式版

**退出条件**：第 20–22 项完成；`npm test`、`npm run compat:check` 通过；DSH `0.4.*` 正式版复核（第 21 项）完成。

### 20. [x] 偏好文件版本化、迁移与损坏恢复

- **位置**：`state.js`（`freshStore`、`saveStore`、`writeOrchestratorPreference`）
- **现状问题**：
  - `orchestrator-mode.json` 没有 schema 版本号。字段一直在增加（`roleEfforts`、`fallbackSelection`、`profiles`、`advanced`…），文件被手工改坏时只能整体丢弃。
- **改造方案**：
  1. 新增 `schemaVersion` 字段与有序的迁移函数表，读取时逐级升级并写回。
  2. 写入时先写临时文件再原子 `rename`；解析失败时把原文件备份为 `orchestrator-mode.json.corrupt-<ts>`，再用默认值继续运行，并在设置弹窗提示一次。
- **验收标准**：用 `v0.6.x` 和 `v0.7.x` 的历史样例文件启动后自动迁移，内容不丢失；写入一半时中断不会产生半截 JSON。

### 21. [x] DSH `0.4.*` 正式版复核与兼容快照收口

- **位置**：`package.json`（`engines.dsh`）、`scripts/check-dsh-compat.mjs`、`test/standard-plugins.json`、`docs/release/*`
- **现状问题**：
  - `v0.7.2` 以 `0.4.0-alpha.1` 为基线完成兼容并对齐 Standard 清单；正式版及之后的 0.4.x 仍可能调整包名、清单或接口。
  - 兼容自检已在 C3 进入 CI，但 `v1.0.0` 发布前还需要一次针对正式版的最终确认。
- **改造方案**：
  1. 在 `v1.0.0` 发布前，用当时最新的 DSH `0.4.x` 重跑 `npm test` 与 `npm run compat:check`，刷新 `test/standard-plugins.json`，确认 `engines.dsh` 仍覆盖 0.4.*。
  2. 如果 0.4.* 正式版有新的破坏性变更，沿用 `v0.7.2` 的兼容做法做最小适配；无法在当版内兼容时，单独发布兼容补丁并在本文档登记。
  3. 在 `v1.0.0` 发布说明中写明已验证的 DSH 版本与声明范围。
- **验收标准**：在最新 DSH 0.4.x 上 `compat:check` 输出 OK、全部测试通过；发布说明列出的已验证版本与实际一致。

### 22. [x] 可访问性、快捷键与英文使用手册

- **位置**：`client.js`（面板、Dock、设置弹窗）、新增 `docs/USER_GUIDE.en.md`
- **改造方案**：
  1. 为席位、审查轨迹、finding 行、控制按钮补充 `aria-label` / `role`；闸门状态变化通过 `aria-live="polite"` 播报。
  2. 新增可配置快捷键，用于打开或关闭编排面板（默认 `Alt+O`，与宿主快捷键冲突时不注册）。
  3. 编写英文版使用手册，与中文手册章节一一对应，并纳入第 4 项的文档一致性检查。
- **验收标准**：只用键盘就能完成打开面板、切换审查轮次、复制 finding；读屏软件能读出闸门状态变化；中英文手册的章节数一致。

---

## 依赖与风险

| 风险 | 影响条目 | 应对 |
| --- | --- | --- |
| DSH 客户端加载器不支持多文件 ESM | C2、5 | C2 先确认加载器能力；不支持时采用「源码拆分 + 零依赖拼接产物」方案，CI 校验产物与源码一致 |
| 宿主不提供子代理生命周期事件 | 15 | 只用指纹归因，面板不展开子代理步骤 |
| DSH `0.4.*` 正式版或后续小版本再次改动 Standard 清单 / 接口 | C1、C2、21 | C3 的每周自检持续比对；每次 0.4.x 变更刷新快照，必要时按 `v0.7.2` 的做法做最小适配并单独发布补丁 |
| 脱敏规则误伤正常代码（如测试用的假 Key） | 1 | 证据中注明脱敏处数；提供 `redactSecrets: false` 与路径白名单；规则集附正反样例单测 |
| 双审查者成本翻倍 | 16 | 默认只在高危改动时触发，并受第 12 项预算约束 |
| 协同与扩展条目多，且第 15 项依赖尚未确认的宿主事件 | 15–19 | 第 15、16 项先做原型；确认缺少宿主接口时按排期约定降级，必要时把第 19 项顺延到 `v1.0.0` |

---

## 明确暂不做 / 延后项（及原因）

| 候选项 | 决策 | 原因 |
| --- | --- | --- |
| 给 Orchestrator 开放只读文件系统 / 检索工具 | **暂不做** | 违背「只接收高信噪比证据」的省 Token 核心设计；按需上下文已有 `contextFiles` 覆盖 |
| 内置远程遥测或云端统计 | **不做** | 隐私与合规成本高；第 13 项只写本地，并默认关闭 |
| 插件内直接调用 GitHub / GitLab API 发 PR 评论 | **不做** | 引入网络与凭据管理；由第 19 项的本地钩子交给用户自己的 CLI 完成 |
| 多个 Orchestrator 投票式规划 | **延后** | 规划阶段的分歧难以自动合并，收益不明确；先观察第 16 项交叉审查的效果 |
| 运行时自动选择最便宜的模型路由 | **延后** | 依赖可靠的价格与质量元数据；等第 11、13 项积累数据后再评估 |

---

## 仍沿用的设计红线（承接 `ROADMAP-v0.7.md`）

| 约束 | 规则 | 原因 |
| --- | --- | --- |
| 保持「审建分离」 | 不把 `plan` / `decide` 与 `review` 合并进同一对话线程；第 16 项的双审查者也各自使用独立会话 | 避免确认偏误，也避免前面的 Markdown 历史干扰 `review` 输出纯 JSON |
| 保持 JSON 修复请求极简 | 不给 `ORCHESTRATOR_REVIEW_REPAIR_PROMPT` 拼接 `ORCHESTRATOR_SYSTEM_PREFIX` | 远低于前缀缓存门槛，白耗输入 Token |
| 禁止原地改写审查线程 | 压缩、降级换模型、JSON 修复或申诉裁决需要隔离线程时，必须递增 `reviewEpoch` 换新 `sessionId` | 防止破坏上游前缀缓存和 `replayState` |
| 不跨重启持久化增量 diff 基线 | 第 9 项的非 Git 快照同样只保存在内存中 | 避免重启期间的外部改动导致基线漂移 |
| 不引入运行时第三方依赖 | 第 9 项的 diff 算法、第 1 项的脱敏都用零依赖实现 | 保持安装体积小、供应链风险低 |
| 写入端点统一防护 | 所有新增写接口沿用 `isLoopback` + `sameOrigin` + `application/json` + 字段校验；会执行命令的配置（第 19 项）不开放 UI 写入 | 防止网页跨站触发本地写入或命令执行 |

---

## 验证基准

每批落地都需要满足：
- 全部既有测试通过：`npm test`（含第 3 项新增的场景剧本与第 4 项的文档一致性检查），第 2 项落地后要求三平台矩阵全绿；
- 每项功能至少附一条单元测试和一条场景剧本用例；
- 新增配置项默认值保持向后兼容：不配置任何新键时，行为与 `v0.7.1` 一致（第 1 项脱敏默认开启除外，并在发布说明中单独标注）；
- 发布前更新 `docs/release/vX.Y.Z.md`、`使用手册.md` 版本表，并勾选本文档对应条目的 `[x]`。
