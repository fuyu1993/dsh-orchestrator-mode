# @fuyu1993/dsh-orchestrator-mode 合并优化规划清单（v0.5.1 – v0.6.1）

> 基线版本：`v0.5.0`（commit `d717a3e`）  
> 涵盖模块：`index.js`、`ui.js`、`client.js`、`state.js`、`model-catalogue.js`  
> 前序已完成清单：[OPTIMIZATION.md](./OPTIMIZATION.md)（`v0.2.0` → `v0.3.0`，13 项已全部落地）

本文档为 `v0.5.0` 之后的统一迭代规划，按「止血修复 → 能力与可观测升级 → 性能与结构整理」划分为 `v0.5.1`、`v0.6.0`、`v0.6.1` 三个批次，共 18 项可执行条目，并明确列出暂不做项及原因。

> **实现状态（2026-12-08）**：第一批 `v0.5.1` 的 8 项 P0（#1–#8）随 `0.5.1` 发布；第二批 `v0.6.0` 的 4 项 P1（#9–#12）随 `0.6.0` 发布；第三批 `v0.6.1` 的 6 项 P2/P3（#13–#18）已全部落地、通过 `node --test`，随 `0.6.1` 发布。

---

## 总览与批次排期

| 批次 | 优先级 | 编号 | 主题 | 涉及文件 | 核心收益 |
| --- | --- | --- | --- | --- | --- |
| `v0.5.1` | P0 | 1 | 缓存占比与总输入口径修正（含 `cacheWriteTokens`） | `index.js`, `state.js`, `client.js`, `ui.js` | 修复命中率虚高（DSH `inputTokens` 不含缓存），统一三处口径 |
| `v0.5.1` | P0 | 2 | 复核 follow-up 截图去重（先哈希再入附件） | `index.js` | 多轮 UI 复核不再重复落盘附件、不再为相同截图反复付费 |
| `v0.5.1` | P0 | 3 | 无缓存路由自适应退回单轮审查 | `index.js`, `state.js`, `docs/使用手册.md` | 消除无缓存路由上多轮线程反向变贵，兼顾最小阈值与未上报保护 |
| `v0.5.1` | P0 | 4 | 中文与含空格路径在 Git Diff 预算、增量复核与未跟踪新文件中失效 | `index.js` | 修复非 ASCII / 空格文件被静默跳过及增量基线漏文件 |
| `v0.5.1` | P0 | 5 | 设置弹窗搜索框按 `←`/`→` 方向键误切换 Tab | `client.js` | 修复搜索模型时无法用方向键移动文本光标 |
| `v0.5.1` | P0 | 6 | 审查中断 / 不可用 / 解析失败后隔离脏 `reviewSessionId` | `index.js` | 防止上游持久化会话残留失败轮次前缀 |
| `v0.5.1` | P0 | 7 | 编排面板 `reviewGate` 实时同步与新回合规划者用量隔离 | `index.js`, `ui.js` | 消除面板闸门显示滞后与新回合首步串用上轮 Token |
| `v0.5.1` | P0 | 8 | 早期 `plan`/`stall` 不可用不再导致整轮质量闸门被跳过 | `index.js` | 仅在审查本身不可用时降级放行，防止偶发超时绕过审查 |
| `v0.6.0` | P1 | 9 | 送审证据支持「本轮已 `git commit` 的改动」（含 unborn 首次提交） | `index.js` | 执行器先提交代码时仍能完整送审本轮变更 |
| `v0.6.0` | P1 | 10 | 卡点诊断补齐「编辑 → 跑测失败」循环检测 | `index.js` | 捕获真实改-测死循环，减少廉价执行器无效空转 |
| `v0.6.0` | P1 | 11 | 展示并精简 `requirementChecks`（需求逐项核对） | `index.js`, `ui.js`, `client.js` | 让已消耗的输出 Token 转化为清晰的需求核对视图 |
| `v0.6.0` | P1 | 12 | 编排面板补全多轮审查轨迹与缓存占比/趋势展示 | `ui.js`, `client.js` | 一眼看到多轮修复收敛过程与真实缓存命中趋势 |
| `v0.6.1` | P2 | 13 | `workspaceFingerprint` 消除只读 Shell 双次全量 `git diff HEAD` 并补齐未跟踪文件检测 | `index.js` | 大仓库只读命令提速至毫秒级，同时修补未跟踪文件修改漏检 |
| `v0.6.1` | P2 | 14 | 统一 `freshStore()`、目录并发拉取与 `cachedModelInfo` 并发去重 | `state.js`, `ui.js`, `model-catalogue.js` | 降低轮询读盘、冷开菜单耗时与慢 Provider 阻塞风险 |
| `v0.6.1` | P2 | 15 | 精简 `collectRepositoryEvidence` 的 git 子进程并并行拉取 | `index.js` | 单次 `git diff` 内存算 stat + 并行 `status`，减少大仓库审查耗时 |
| `v0.6.1` | P2 | 16 | 线程上下文预算用真实 usage 增量校准 | `index.js` | 以真实总输入为基线增量估算，避免多模态比例缩放失真与误回退 |
| `v0.6.1` | P3 | 17 | 审查会话状态透出与长线程安全重置 | `index.js`, `ui.js`, `client.js` | 面板可见 `reviewMode`/轮次会话，长线程超限时换新会话压缩 |
| `v0.6.1` | P3 | 18 | 拆分超大单文件为纯函数子模块 | `index.js`, `client.js` | 拆出 `evidence.js`、`review-verdict.js`，降低维护与回归风险 |

---

## 第一批（`v0.5.1`）· P0 高危 Bug 与成本止血

### 1. 缓存占比与总输入口径修正（含 `cacheWriteTokens`）

- **位置**：`state.js`（`recordOrchestratorUsage` L412、`usageLine` L431、`recordTurnPlannerUsage` L486）、`index.js`（`formatCallUsage` L279）、`ui.js`（`turnUsage` L567）、`client.js`（L2108–L2136）
- **现状问题**：
  - 经验证 DSH 真实 usage 语义：`inputTokens` 为**未命中缓存的输入**，与 `cacheReadTokens`（及 `cacheWriteTokens`）不相交（例如 `inputTokens: 512, cacheReadTokens: 16512, outputTokens: 263, totalTokens: 17287`）。
  - 当前 `index.js`、`state.js`、`client.js` 三处均按 `cached / input` 计算百分比，会把 `input=512, cached=16512` 截断成 `100%`、把 `100 / 100` 算成 `100%`（真实为 `50%`），严重失真；同时未记录 `cacheWriteTokens`。
  - 直接只展示 `inputTokens` 在高命中场景下也会显得总输入极低（如 `512 in` 实为 `17k` 总输入）。
- **改造方案**：
  1. 在 `state.js` 新增统一工具函数：
     - `totalInputTokens(usage)` = `input + cacheRead + cacheWrite`
     - `cacheHitRate(usage)` = `totalInput > 0 ? Math.round((cacheRead / totalInput) * 100) : undefined`
  2. `recordOrchestratorUsage` 与 `recordTurnPlannerUsage` 增加 `cacheWrite`（读取 `tokens.cacheWriteTokens`）与 `cacheReported` 标记（区分「未上报」和「上报为 0」）。
  3. `index.js` 的 `formatCallUsage` 保持**英文格式**以维持工具输出一致性及兼容 `ui.js` L585 的回退正则：展示总输入或清晰标注命中占比与写缓存（例如 `17024 in / 263 out (97% cached)`，有写缓存时追加 `, 2.1k cache-write`；`cacheReadTokens === undefined` 时不虚报 `0%`）。
  4. `state.js` 的 `usageLine` 与 `client.js` 面板脚注统一复用 `state.js` 同口径，面板沿用既有双语 `copy` 文案。
- **验收标准**：
  - `inputTokens=100, cacheReadTokens=100, outputTokens=20` → 总输入 `200`，缓存占比 `50%`（不是 `100%`）。
  - `inputTokens=100, cacheReadTokens=100, cacheWriteTokens=200` → 分母 `400`，缓存占比 `25%`，同时记录并展示 `cacheWrite=200`。
  - `cacheReadTokens` 缺失（`undefined`）时不显示 `0% cached`；`ui.js` 文本回退正则解析仍通过。

---

### 2. 复核 follow-up 截图去重（先哈希再入附件）

- **位置**：`index.js`（`collectScreenshotImages` L968–L1018、`orchestrator_review.execute` L1853–L1955）
- **现状问题**：
  - 首轮审查已将 `screenshots.images` 放进线程首条 user 消息；第 2 轮起 `followUpMsg`（L1954）仍全量重新调用 `collectScreenshotImages` 并把相同图片再次附入消息。
  - 既导致每轮重复 `attachments.admitPromptContent` 落盘，又让同一批图片按 `N × 轮数` 重复计费。
- **改造方案**：
  1. 将截图读取与校验拆成两步：先在内存读取合法图片并计算 `sha256(bytes)`，生成 `Map<normalizedPath, { sha256, mediaType, buffer, name }>`。
  2. 多轮线程 `state.reviewThread` 维护已发送截图集合 `sentScreenshots`（`Map<path, sha256>`）。
  3. 仅对「未发过或 `sha256` 已变化」的截图调用 `attachments.admitPromptContent` 并附入 `followUpMsg`；未变化截图不附 image block，在文本中加一行说明（`Screenshots unchanged since earlier round: …`）。
  4. 单轮回退（无线程）或 `reviewThread` 重置时，仍全量附带所有截图。
- **验收标准**：
  - 同一批截图连续 3 轮复核：第 2、3 轮 `admitPromptContent` 不被调用，消息中无 image block 且包含「截图未变化」提示。
  - 第 2 轮替换其中 1 张截图：仅新图触发 `admitPromptContent` 并附入消息；超预算回退单轮时仍全量附带。

---

### 3. 无缓存路由自适应退回单轮审查

- **位置**：`index.js`（配置解析 L522、`orchestrator_review.execute` L1858–L1976）、`state.js`、`docs/使用手册.md`
- **现状问题**：
  - `v0.5.0` 的多轮审查线程仅在超上下文预算时回退单轮。对不提供前缀缓存且不复用会话的路由（如 Antigravity 辅助调用），多轮线程 `[u1, a1, u2, a2, u3]` 会让每轮输入线性膨胀，反向比 `v0.4.0` 单轮增量更贵。
- **改造方案**：
  1. 新增配置项 `reviewThread: 'auto' | 'always' | 'off'`（默认 `'auto'`；同时兼容现有 `incrementalReview: false` 强制关闭线程）。
  2. `'auto'` 模式下，仅当同时满足以下条件才判定当前路由在本任务中无前缀缓存：
     - 本轮为线程 follow-up（`messagesToSend.length >= 3`）；
     - 上游**明确上报** `typeof res.usage?.cacheReadTokens === 'number' && res.usage.cacheReadTokens === 0`（区分 `undefined` 未上报，避免误杀依赖 `replayState` 的有状态路由）；
     - 且上轮实际总输入（或估算输入）≥ `1500` tokens（避免首轮小 diff 未达 1024-token 缓存门槛被误判）。
  3. 判定无缓存后，标记 `state.threadCacheIneffective = true`：后续复核回退为单轮增量提示（`buildFullReviewMessage` + 增量证据 + `lastFindings`），递增 `state.reviewEpoch` 换新 `sessionId`；模型切换或新回合开始时清除该标记。
  4. 将当前模式写入共享编排记录 `reviewMode`（`'threaded' | 'single_auto_no_cache' | 'single_budget' | 'single_config'`），便于面板展示。
- **验收标准**：
  - `reviewThread: 'auto'` + 首轮 ≥1500 tokens + 第 2 轮上报 `cacheReadTokens: 0` → 第 3 轮切回单轮（`messages.length === 1`）并换新 `sessionId`。
  - 第 2 轮 `cacheReadTokens === undefined` 或首轮 <1500 tokens → 不误杀，保持多轮。
  - 第 2 轮 `cacheReadTokens > 0` → 持续多轮；`'off'` 始终单轮；`'always'` 仅超预算回退。

---

### 4. 中文与含空格路径在 Git Diff 预算、增量复核与未跟踪新文件中失效

- **位置**：`index.js`（`runGit` L782、`unquoteGitPath` L856–L885、`readUntrackedEvidence` L905–L951、`prioritizeDiff` L1048–L1050、`diffChunkPath` L1075–L1079）
- **现状问题**：
  - Git 默认 `core.quotePath=true` 将非 ASCII 路径转为八进制 UTF-8 字节序列，`unquoteGitPath` 用 `String.fromCharCode` 逐字节拼接会变成 Latin-1 乱码，`statSync` 失败导致新建的中文路径文件在 `readUntrackedEvidence` 中被静默丢弃。
  - 带双引号的 `diff --git "a/..." "b/..."` 头不匹配 `/^diff --git a\/.+ b\/(.+)$/`，导致含中文或空格的文件在 `prioritizeDiff` 失去优先级、在 `collectRepositoryEvidence` 从 `chunks` 漏掉，破坏增量复核。
- **改造方案**：
  1. 在 `runGit` 执行 `status` / `diff` 时统一前置 `-c core.quotepath=false`。
  2. 重写 `unquoteGitPath`：将普通字符与八进制转义收集为字节数组后调用 `Buffer.from(bytes).toString('utf8')`。
  3. 增强 `diffChunkPath`（并由 `prioritizeDiff` 复用），兼容带双引号 header、含空格路径，并支持回退解析 chunk 内的 `+++ b/...` 行。
- **验收标准**：
  - 单元测试覆盖新建/修改中文路径（如 `docs/使用手册.md`）及含空格路径（如 `src/my module.js`），未跟踪内容读取、三档 diff 优先级与增量复核全部准确命中。

---

### 5. 设置弹窗搜索框按 `←`/`→` 方向键误切换 Tab

- **位置**：`client.js`（`OrchestratorDialogHost` L1025–L1036）
- **现状问题**：
  - 弹窗打开时自动聚焦搜索框，但 `window` 全局 `keydown` 监听无条件拦截 `ArrowLeft`/`ArrowRight` 并调用 `preventDefault()` 切 Tab，用户在搜索框输入后无法用方向键移动光标。
- **改造方案**：
  - 仅当 `event.target?.getAttribute?.('role') === 'tab'`（或排除 `INPUT` / `TEXTAREA` / `isContentEditable`）时才响应左右键切换角色 Tab，切换后把焦点移到目标 Tab 按钮。
- **验收标准**：
  - 焦点在搜索框内按左右键正常移动光标、不切 Tab；焦点在 Tab 按钮上按左右键正常切换。

---

### 6. 审查中断 / 不可用 / 解析失败后隔离脏 `reviewSessionId`

- **位置**：`index.js`（`orchestrator_review.execute` L1972–L2064）
- **现状问题**：
  - `orchestrator_review` 若在发起流式调用后遇到 `res.interrupted`、`res.unavailable` 或 `!parsed.ok`（JSON 解析与修复均失败），`state.reviewThread` 未推进但 `state.reviewEpoch` 未递增，下一轮仍向同一个 `reviewSessionId` 发送请求，可能污染按 `sessionId` 持久化历史的上游会话。
- **改造方案**：
  - 上述三种失败/中断分支递增 `state.reviewEpoch`（若此时处于未推进的线程则同时清空 `state.reviewThread`），确保重试拿到干净的新 `sessionId`。
- **验收标准**：
  - 单元测试覆盖：首轮审查非法 JSON 且修复失败后，第 2 轮 `orchestrator_review` 的 `sessionId` 与第 1 轮不同。

---

### 7. 编排面板 `reviewGate` 实时同步与新回合规划者用量隔离

- **位置**：`index.js`（`tools/execute` L2538–L2560、`agent/turn-stopping` L2649）、`ui.js`（`/api/orchestrator-mode/orchestration` L982–L988）
- **现状问题**：
  1. 执行器修改文件将 `state.reviewGate` 置为 `'needs_review'`、以及连续失败达 `maxReviewRounds` 自动解锁置为 `'clean'` 时，均未写入 `patchSessionOrchestration`，面板一直显示过期闸门状态，直到下次 Orchestrator 工具调用。
  2. `record.turnMarker` 仅在 `runOrchestrator` 更新。进入新一轮对话、在尚未调用任何工具或 Orchestrator 前，`ui.js` 仍用旧的 `record.turnMarker` 去读 `getTurnPlannerUsage`，导致上一轮规划者用量串入当前新回合。
- **改造方案**：
  1. `tools/execute` 与 `agent/turn-stopping` 修改 `state.reviewGate` 时立即调用 `patchSessionOrchestration(rootId, { reviewGate: state.reviewGate })`。
  2. `ui.js` 在读取 `structuredPlanner` 前，直接计算当前会话的真实用户消息数（可复用 `inspectSession` 增量维护的 `userMessageCount` 字段，O(1) 开销），仅当 `record?.turnMarker === currentUserMessageCount` 时才取该桶用量，否则本轮规划者用量为 0（不回退到上轮桶）。
- **验收标准**：
  - 审查通过后执行器再改文件，`/orchestration` 立刻返回 `reviewGate: 'needs_review'`。
  - 第 1 轮调用过规划者后，进入第 2 轮尚未调用任何工具时，`/orchestration` 返回的本轮规划者 `calls: 0`、Token 为 `0`（不串用第 1 轮）。

---

### 8. 早期 `plan`/`stall` 不可用不再导致整轮质量闸门被跳过

- **位置**：`index.js`（`stateOf` L574、`runOrchestrator` L1302/L1311/L1403、`tools/execute` L2538、`agent/turn-stopping` L2639）
- **现状问题**：
  - `state.lastUnavailable` 不区分调用类型，前期一次 `orchestrator_plan` 或 `stall` 临时超时会导致整轮收尾时 `agent/turn-stopping` 静默跳过 `orchestrator_review`。
- **改造方案**：
  - 拆出 `state.reviewUnavailable`（仅在 `kind === 'review'` 不可用时置 `true`，在 `tools/execute` 发生新文件改动或进入新回合时复位为 `false`），`agent/turn-stopping` 仅检查 `state.reviewUnavailable`。
- **验收标准**：
  - `orchestrator_plan` 返回 `unavailable` 后，执行器改文件并尝试收尾时，质量闸门仍正常触发提醒/拦截；仅当 `orchestrator_review` 本身不可用时放行。

---

## 第二批（`v0.6.0`）· P1 审查能力与面板可观测升级

### 9. 送审证据支持「本轮已 `git commit` 的改动」（含 unborn 首次提交）

- **位置**：`index.js`（`stateOf` L560、`syncReviewTurn` L384、`tools/execute` L2538–L2556、`collectRepositoryEvidence` L1081–L1159）
- **现状问题**：
  - `collectRepositoryEvidence` 只取 `git diff HEAD` 与工作区未提交改动。执行器在送审前执行 `git commit` 后工作区变干净，送审证据为空。
- **改造方案**：
  1. 回合首次进入 `tools/execute`（或首次变更前）捕获 `state.turnBaseHead`（`{ captured: true, sha: head?.trim() }`，以区分「未捕获」与「unborn `HEAD`」）。
  2. `collectRepositoryEvidence` 对比当前 `HEAD` 与 `turnBaseHead`：
     - `HEAD` 未变：保持 `git diff HEAD`；
     - `turnBaseHead.sha` 有值且 `HEAD !== turnBaseHead.sha`：使用 `git diff <turnBaseHead.sha>` 并附加 `git log --oneline <turnBaseHead.sha>..HEAD`；
     - `turnBaseHead.sha === undefined`（回合开始为 unborn）而当前已有 `HEAD`：使用 `git diff 4b825dc642cb6eb9a060e54bf8d69288fbee4904`（Git 空树对象）覆盖首次提交与工作区改动，并附加 `git log --oneline`。
  3. `syncReviewTurn` 切回合时清空 `state.turnBaseHead`。
- **验收标准**：
  - 单元测试覆盖常规仓库提交 commit 后送审、以及 unborn 仓库首次 `git commit` 后送审，均能完整送出代码 diff 与提交摘要。

---

### 10. 卡点诊断补齐「编辑 → 跑测失败」循环检测

- **位置**：`index.js`（`stateOf` L577、`tools/execute` L2528–L2532、`agent/pre-step` L2576–L2595）
- **现状问题**：
  - 每次成功的 `edit` / `read` 都会把 `state.errorStreak` 归零，导致执行器陷入 `edit`（成功）→ `bash npm test`（失败）反复空转时永远不会触发 `autoStallIntervention`。
- **改造方案**：
  - 新增独立的 `state.shellFailStreak`：仅在 `SHELL_TOOLS` 执行成功时清零，失败时 `+1`；`edit`/`read` 成功不重置它。
  - 当 `state.errorStreak >= 2` 或 `state.shellFailStreak >= 3` 时触发 `autoStallIntervention`，触发后两者同时清零。
- **验收标准**：
  - 单元测试覆盖 `edit` 成功与 `bash` 失败交替 3 次时触发自动介入；中间任意一次 `bash` 成功即重置计数。

---

### 11. 展示并精简 `requirementChecks`（需求逐项核对）

- **位置**：`index.js`（`ORCHESTRATOR_REVIEW_PROMPT` L164–L166、`orchestrator_review.output.render` L1815–L1832、`appendSessionOrchestrationEntry` L2104）、`ui.js`、`client.js`
- **现状问题**：
  - 模型每次审查都输出 `requirementChecks`（占输出 Token），但工具渲染与编排面板均未展示。
- **改造方案**：
  1. 在 Prompt 中要求 `satisfied` 项的 `evidence` 控制在一句话以内，降低输出冗余。
  2. 在 `orchestrator_review` 渲染结果与共享编排记录中保存精简 `requirementChecks` 概览（满足数/总数 + 非 `satisfied` 项列表），在编排面板审查区块展示（如 `需求核对 4/5`，高亮列出 `partial` / `missing`）。
- **验收标准**：
  - 含 `partial` / `missing` 项的审查结果在工具输出与编排面板中均清晰可见。

---

### 12. 编排面板补全多轮审查轨迹与缓存占比/趋势展示

- **位置**：`ui.js`（`turnUsage` L567–L614、`buildSeats` L659–L702、`reviewForSession` L711–L728）、`client.js`（`SeatRow` L1719–L1771、`OrchestrationPanelView` L2036–L2136）
- **现状问题**：
  - 面板审查区块只返回并展示最后一轮审查，看不到 `R1 FAIL → R2 PASS` 的修复收敛轨迹。
  - 规划者席位、底部 `taskUsage` 累计行、以及执行者用量（`assistant/message` 的 `cacheReadTokens`）都未展示基于 #1 新口径的缓存占比；无上报时容易与 `0%` 混淆。
- **改造方案**：
  1. `/orchestration` 返回最近 5 轮 `reviewHistory`（`round` / `verdict` / `summary` / `findings` / `cacheHitRate`），面板审查区顶部显示紧凑轮次轨迹（如 `R1 ✗(3) · R2 ✓`），默认高亮最新一轮，点击可切看历史轮次摘要与 findings。
  2. `turnUsage` 为执行者补充累加 `cacheReadTokens` / `cacheWriteTokens` / `reasoningTokens`；席位行、本轮用量与 `taskUsage` 统一使用 #1 的新口径展示总输入与缓存命中率，上游未上报时显示「未上报」而非 `0%`。
- **验收标准**：
  - 多轮审查记录在面板可见并可切换；缓存占比与工具结果口径完全一致；未上报缓存时不显示 `0%`。

---

## 第三批（`v0.6.1`）· P2 性能优化与 P3 工程整理

### 13. `workspaceFingerprint` 消除只读 Shell 双次全量 `git diff HEAD` 并补齐未跟踪文件检测

- **位置**：`index.js`（`workspaceFingerprint` L824–L853、`tools/execute` L2523–L2555）
- **现状问题**：
  - `state.dirty === false` 时每次只读 `bash` 前后都会执行两遍全量 `git --no-pager diff HEAD`（最大 8MB），大仓库开销高。
  - 修改已存在的未跟踪文件（`??`）时，`git status --porcelain` 输出不变且 `git diff HEAD` 不包含它，会被漏判为「无改动」。
- **改造方案**：
  - 改为 `git rev-parse --verify HEAD` + `git -c core.quotepath=false status --porcelain -uall` + `.git/index` 的 `mtimeMs` + 对 `status` 列出的脏文件与未跟踪文件（排除噪音目录、受数量上限保护）计算指纹：≤64KB 的小文件直接哈希内容（防止秒级 FS 等长覆写碰撞），大文件哈希 `size:mtimeMs`。
- **验收标准**：
  - Shell 修改已存在的未跟踪文件时指纹变化并正确置脏；只读命令保持不脏；不再触发全量 `git diff HEAD`。

---

### 14. 统一 `freshStore()`、目录并发拉取与 `cachedModelInfo` 并发去重

- **位置**：`state.js`、`ui.js`（L639–L657、L838–L874、L893、L972、L1145）、`model-catalogue.js`（L55–L70）
- **现状问题**：
  - `ui.js` 每次 2s 轮询都同步 `loadStore()` 读盘解析 JSON，未复用 `index.js` 基于 `mtimeMs` 的缓存。
  - `ui.js` 的 `readCatalogue` 串行遍历 `llm.listProviders()`，冷开弹窗耗时长；`modelDisplayName` 重复缓存 `listModels`。
  - `cachedModelInfo` 缺少 single-flight 并发去重；`POST /api/orchestrator-mode/select` 直接 `llm.resolveModelInfo` 无超时且绕过缓存。
- **改造方案**：
  1. 将 `freshStore()` 下沉到 `state.js`，由 `index.js` 与 `ui.js` 共用。
  2. `ui.js` 的 `readCatalogue` 改为并发拉取 Provider（`mapWithConcurrency(..., 3)`），`modelDisplayName` 优先复用目录缓存。
  3. `model-catalogue.js` 为 `cachedModelInfo` 增加 `inflight` Map 去重；`/select` 路由复用 `cachedModelInfo`（带 2s 超时兜底）。
- **验收标准**：
  - 配置文件未变更时连续轮询不重复 `readFileSync`；并发查询同一 `(provider, model)` 仅发起 1 次底层 `resolveModelInfo`。

---

### 15. 精简 `collectRepositoryEvidence` 的 git 子进程并并行拉取

- **位置**：`index.js`（`collectRepositoryEvidence` L1081–L1159）
- **现状问题**：
  - 单次审查串行执行 `status` → `rev-parse` → `diff` → `diff --stat`（unborn 再多两次），重复扫描工作区。
- **改造方案**：
  - 将 `status`、`rev-parse` 与 `diff` 通过 `Promise.all` 尽量并行；不再单独跑 `git diff --stat`，直接从已拉取的 `diff` 文本在内存按 chunk 统计每个文件的 `+N / -M` 生成紧凑 stat 摘要。
- **验收标准**：
  - 证据文本包含等效的文件变更统计，单次审查不再额外起 `diff --stat` 子进程，既有证据单测全部通过。

---

### 16. 线程上下文预算用真实 usage 增量校准

- **位置**：`index.js`（`estimateMessagesTokens` L258、`orchestrator_review.execute` L1955–L1966）
- **现状问题**：
  - 线程预算完全依赖按字符数 ÷ 3.8 + 图片 × 1024 粗估，对代码密集型 diff 或高分辨率截图容易偏保守（过早回退单轮）或偏乐观。
- **改造方案**：
  - 在 `state.reviewThread` 上记录上一轮真实 prompt token 基线 `lastPromptTokens = inputTokens + cacheReadTokens + cacheWriteTokens`；下轮校验时采用 `lastPromptTokens + estimateMessagesTokens('', [lastAssistantMsg, followUpMsg])` 增量估算（无真实 usage 时退回全量粗估），避免多模态统一比例缩放导致的扭曲。
- **验收标准**：
  - 有真实 usage 上报时，预算判定基于实测基线加本轮增量；无上报时行为与现有估算一致。

---

### 17. 审查会话状态透出与长线程安全重置

- **位置**：`index.js`、`ui.js`、`client.js`
- **现状问题**：
  - 面板看不到当前处于「多轮线程」还是「单轮（无缓存回退/超预算回退）」，极端长任务（如手动调高 `maxReviewRounds` 跑 6+ 轮）也缺少超轮次上限后的安全压缩重建。
- **改造方案**：
  1. 面板审查区角落以轻量标签显示 `reviewMode`（如「多轮复核」/「单轮 · 无缓存」）。
  2. 若线程轮次超过安全上限（如 6 轮），**递增 `reviewEpoch` 换新 `sessionId`** 后用「需求 + 历史轮次一行摘要 + 最新增量证据」重建干净线程（绝不原地篡改旧 `sessionId` 的历史消息）。
  3. （按需）如需手动「重置审查会话」按钮，需新增带 `isLoopback` + `sameOrigin` + JSON 校验的写端点并通过 `state.js` 通知 `index.js`。
- **验收标准**：
  - 面板正确反映 `reviewMode`；超 6 轮重建线程时必然更换 `sessionId` 且不破坏上游会话去重。

---

### 18. 拆分超大单文件为纯函数子模块

- **位置**：`index.js`（~2680 行）、`client.js`（~2490 行）
- **改造方案**：
  - 保持插件对外导出与运行时接口不变，按稳定职责渐进拆出无副作用纯函数模块：
    - `evidence.js`：Git 路径解码、diff 预算三档排布、未跟踪文件读取、内存 stat 计算、增量 diff 对比、工作区指纹；
    - `review-verdict.js`：`parseReviewVerdict`、Prompt 模板与 JSON 修复构建。
- **验收标准**：
  - `node test/orchestrator.test.mjs`、`test/ui.test.mjs`、`test/client.test.mjs` 全部通过，且拆分模块具备独立单测覆盖。

---

## 明确暂不做 / 延后项（及原因）

| 候选项 | 决策 | 原因 |
| --- | --- | --- |
| 把 `plan` / `decide` 与 `review` 合并为单回合共享会话 | **暂不做** | 会削弱「审建分离」（引入确认偏误）、前面 Markdown 对话历史可能影响 `review` 严格输出纯 JSON，且在无缓存路由上会导致首轮审查输入膨胀。 |
| 给 JSON 修复请求拼接 `ORCHESTRATOR_SYSTEM_PREFIX` | **不做** | 该前缀仅约 150 tokens，远低于主流 1024+ token 缓存门槛，既打不中缓存又白耗输入 Token，还可能干扰纯 JSON 转换。 |
| 在不更换 `reviewSessionId` 的前提下原地压缩线程历史 | **禁止** | 改写中间轮次必然破坏前缀缓存，且会让依赖 `replayState` 做历史去重的上游会话发生状态错位；压缩必须配合递增 `reviewEpoch` 换新 `sessionId`。 |
| 将 diff 增量基线落盘做跨重启持久化 | **不做** | 重启后工作区与会话状态容易漂移，一致性维护成本高，而重启后首轮做一次完整审查本身更安全。 |

---

## 验证基准

每批落地均需满足：
- 全部既有测试通过：`node test/orchestrator.test.mjs`、`node test/ui.test.mjs`、`node test/client.test.mjs`；
- 每项变更附对应回归单测；
- 保持默认配置下的向后兼容，不引入对特定 Host/Provider 的硬耦合。
