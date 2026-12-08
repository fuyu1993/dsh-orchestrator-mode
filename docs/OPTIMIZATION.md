# @fuyu1993/dsh-orchestrator-mode 优化建议清单

> 基线版本：`v0.2.0`（commit `463b48d`）  
> 涵盖模块：`index.js`、`ui.js`、`client.js`、`state.js`

本文档按优先级梳理当前版本中发现的边界问题、编排面板体验缺口、性能开销与协议进阶方向，每一项均附对应代码定位、改造方案与验收标准，可直接作为后续 `v0.2.1` / `v0.3.0` 的迭代清单。

> **实现状态（2026-12-08）**：第一批 **P0 #1–#5 + P1 #6–#7** 随 `0.2.1` 发布；第二批 **P1 #8 + P2 #9–#11** 随 `0.2.2` 发布；第三批 **P3 #12–#13** 已完成并通过 `node --test`，随 `0.3.0` 发布。全部 13 项均已落地。
>
> 下一轮规划清单（`v0.5.0` 基线，覆盖 `v0.5.1`–`v0.6.1`）见 **[ROADMAP-v0.6.md](ROADMAP-v0.6.md)**。

---

## 总览优先级

| 优先级 | 编号 | 主题 | 涉及文件 | 预期收益 |
| --- | --- | --- | --- | --- |
| P0 | 1 | 未跟踪新文件与 unborn `HEAD` 暂存改动送审补全 | `index.js` | 新建文件/新仓库可真正被审查代码内容 |
| P0 | 2 | `orchestrator_review` 的 `screenshots` 真实附带图片块 | `index.js` | 视觉模型可实际查看渲染截图而非路径文本 |
| P0 | 3 | 长会话下编排面板模式（`preset`）兜底 | `ui.js` | 避免超过 480 事件后误显示为「标准模式」 |
| P0 | 4 | 跨轮 `reviewRoundsInTurn` 重置时机修正 | `index.js` | 修复跨轮轮次编号与 `maxReviewRounds` 误判 |
| P0 | 5 | 卡点诊断工具名兼容与多条连续错误上下文 | `index.js` | `autoStallIntervention` 精准定位根因 |
| P1 | 6 | 编排面板补全 `decisions` / `review.findings` / `reviewGate` | `ui.js`, `client.js` | 失败原因、设计决策与闸门状态一眼可见 |
| P1 | 7 | 面板接入现有 SSE 事件即时唤醒 | `client.js` | 消除空闲态切运行态最高 8s 延迟 |
| P1 | 8 | 面板交互增强（席位直切、步骤筛选/展开、长段计划展开） | `client.js` | 提升长回合排查与模型切换效率 |
| P2 | 9 | `/api/orchestrator-mode/state` 避免每次全量扫事件日志 | `ui.js` | 降低长会话轮询 CPU 与 GC 开销 |
| P2 | 10 | `orchestrator_models` 补齐并发限流与单模型超时 | `index.js` | 防止慢 Provider 拖死工具调用 |
| P2 | 11 | 缓存 `contextWindow` 与按轮结构化统计规划者用量 | `index.js`, `state.js`, `ui.js` | 减少重复元信息 RPC；统计覆盖 `stall` 与缓存/思考 Token |
| P3 | 12 | 按 `focus` / 本轮改动文件优先排布 Diff 预算 | `index.js` | 减少无关未提交改动挤占审查窗口 |
| P3 | 13 | `orchestrator_review` 非法 JSON / 截断时内部修复重试 | `index.js` | 减少因格式波动浪费执行器整轮重试 |

---

## P0 · 正确性与隐蔽边界问题

### 1. ✅ 未跟踪新文件与 unborn `HEAD` 暂存改动送审补全

- **位置**：`index.js`（`collectRepositoryEvidence`，约 L668–L710）
- **现状问题**：
  - `git diff HEAD` 仅覆盖已跟踪文件，执行器新建的未跟踪文件（`?? path`）只出现在 `Changed files` 列表里，Orchestrator 无法审查新文件代码正文。
  - 仓库尚未有首次提交（unborn `HEAD`）时，仅跑 `git diff` 漏掉了 `git diff --cached`（而同文件的 `workspaceFingerprint` 在 L620–L626 已经做了兼容）。
- **优化方案**：
  1. 当 `head === undefined` 时，合并 `git diff` 与 `git diff --cached` 的内容及 `--stat`。
  2. 解析 `git status --porcelain -uall` 中的 `??` 文件，跳过 `UNTRACKED_NOISE_RE`、二进制文件（如前 4KB 含 NUL 字节或常见二进制后缀）与超大文件，在剩余 `charBudget` 内以 `--- /dev/null` / `+++ b/<path>` 或代码摘录块附入送审上下文。
- **验收标准**：
  - 单元测试覆盖：unborn `HEAD` + `git add` 后 `collectRepositoryEvidence` 能包含暂存代码；常规仓库新建未跟踪 `.js`/`.md` 文件时送审内容包含新文件代码片段；二进制/lockfile/噪音目录仍被过滤。

---

### 2. ✅ `orchestrator_review` 的 `screenshots` 真实附带图片块

- **位置**：`index.js`（`orchestrator_review.execute`，约 L1281–L1297）
- **现状问题**：
  - 工具参数 `screenshots` 仅以路径列表文本形式写入 prompt，`images` 仍然只传入用户消息里的 `digest.images`。
  - Orchestrator 模型无工具权限，无法读取本地截图，导致 UI/HTML/SVG 任务的视觉审查流于形式。
- **优化方案**：
  1. 在 `orchestrator_review` 中对 `args.screenshots` 做路径解析与安全校验（限制在 `cwd` 或允许的临时/产物目录内，拒绝目录穿越与非图片后缀）。
  2. 对合法图片（`.png` / `.jpg` / `.jpeg` / `.webp` / `.gif`）校验单张体积上限（如 5MB）与总张数上限（结合 `MAX_FORWARDED_IMAGES`），按 DSH 图像 attachment 结构拼入 `images` 传给 `runOrchestrator`。
  3. 仅当目标模型支持 `image` 模态时附加（`runOrchestrator` 已有 `acceptsImages` 门控），不支持时在文本里保留路径并标注原因。
- **验收标准**：
  - 传入有效本地 PNG 路径且目标模型支持图像时，`prepared.stream` 收到的 `content` 包含对应 image block；传入不存在或非图片路径时安全降级不抛异常。

---

### 3. ✅ 长会话下编排面板模式（`preset`）兜底

- **位置**：`ui.js`（`/api/orchestrator-mode/orchestration`，约 L778–L799）
- **现状问题**：
  - 路由只扫描尾部 480 条事件获取 `agent-preset/selected` 与 `model/selection`。L798 仅对 `sessionModel` 回退了 `fullSessionInspection(rootSession)`，未对 `preset` 兜底。
  - 若会话创建时默认 `standard`，随后切到 `orchestrator`，当事件数超过 480 条后，面板顶部标签会错误退化为「标准模式」。
- **优化方案**：
  - 若尾部事件中未出现 `agent-preset/selected` 且 `rootSession.header?.agentPreset !== 'orchestrator'`，从 `fullSessionInspection(rootSession)?.preset`（或合并进 `fullSessionFacts`）兜底读取，确保长会话下 `active` 与顶部模式标签一致。
- **验收标准**：
  - 构造超过 `ORCH_EVENT_TAIL`（>480 条）事件且仅在头部包含 `agent-preset/selected: orchestrator` 的会话，`GET /api/orchestrator-mode/orchestration` 返回 `active: true`。

---

### 4. ✅ 跨轮 `reviewRoundsInTurn` 重置时机修正

- **位置**：`index.js`（`orchestrator_review`，L1288 / L1369；`agent/turn-stopping`，L1882–L1885）
- **现状问题**：
  - `reviewRoundsInTurn` 在 `orchestrator_review` 内累加，但只在 `agent/turn-stopping` 钩子内检测到 `turn !== state.lastReviewTurn` 时才清零。
  - 下一轮任务中，执行器在结束回合前主动调用 `orchestrator_review` 时，会沿用上一轮的 `reviewRoundsInTurn`，导致显示为 `round 2/3`，并可能在单次失败后被错误当作连续失败多轮。
- **优化方案**：
  - 抽取统一函数 `syncTurnState(state, currentTurn)`，从当前会话/事件中获取当前轮次号（或在 `turn/start` / `agent/pre-step` 轮次变化时同步），在 `orchestrator_review` 入口与 `agent/turn-stopping` 两处均调用，确保新回合首轮审查稳定从 `round 1` 开始计数。
- **验收标准**：
  - 回归测试覆盖多轮对话：第 1 轮经历 2 次审查通过后，第 2 轮修改文件并调用 `orchestrator_review`，返回 `round: 1` 且完整享有 `maxReviewRounds` 次重试配额。

---

### 5. ✅ 卡点诊断工具名兼容与多条连续错误上下文

- **位置**：`index.js`（`extractConversationDigest`，约 L505–L557；`agent/pre-step`，约 L1823–L1836）
- **现状问题**：
  - L538 使用 `toolCallNames.get(message.source?.callId) ?? 'tool'`，在 DSH 消息结构中工具结果通常带 `message.toolCallId`，容易退化为 `[tool error]`。
  - `recentToolError` 只保留最后 1 条错误，而 `autoStallIntervention` 是连续 2 次失败触发，Orchestrator 看不到前一次报错，容易误判是否在重复踩同一个坑。
- **优化方案**：
  - 查找工具名改为 `toolCallNames.get(message.toolCallId ?? message.source?.callId) ?? 'tool'`。
  - 收集最近 2–3 条工具错误（每条独立限长，总长受预算控制），一并送入 `autoStallIntervention`。
- **验收标准**：
  - 单元测试验证带 `toolCallId` 的连续两次工具错误消息能被提取出正确工具名并完整保留两条错误摘要。

---

## P1 · 编排面板（v0.2.0）信息完整度与交互体验

### 6. ✅ 编排面板补全 `decisions`、`review.findings` 与 `reviewGate`

- **位置**：`ui.js`（L583–L598、L822–L835）、`client.js`（`OrchestrationPanelView`，约 L1796–L1898）
- **现状问题**：
  - `index.js` 已经将 `decisions`（`question` / `text` / `provider` / `model`）、`reviews[].findings` 与 `reviewGate` 写入共享记录（`state.js`），但 `/api/orchestrator-mode/orchestration` 丢弃了这些字段。
  - 审查不通过时，面板只在顶部放一个 `审查未通过` 小 chip（需鼠标悬停看 `title`），用户无法直观看到具体 blocker/major 清单，也看不到本轮做过哪些设计决策及质量闸门是否锁死。
- **优化方案**：
  1. `ui.js` 在 `/orchestration` 返回体中补充：
     - `reviewGate`（`clean` / `needs_review` / `failed` / `passed`）
     - `review.findings`（含 `severity` / `file` / `line` / `problem`）
     - `decisions`（最近若干条 `orchestrator_decide` 记录，并支持宿主重启后从 `orchestrator_decide` 事件回放）
  2. `client.js` 编排面板增加：
     - 顶部闸门状态徽章（如 `待审查` / `闸门锁定`）。
     - 审查卡片/区块：当 `review` 存在且为 `fail` 或 `pass_with_notes` 时直接展示摘要与问题列表。
     - 可折叠的「设计决策」区块（无决策时隐藏，保持面板紧凑）。
- **验收标准**：
  - 审查失败场景下，面板无需 hover 即可清晰看到失败摘要与 findings；调用 `orchestrator_decide` 后，面板展示对应决策记录且重启后可由事件回放。

---

### 7. ✅ 编排面板接入现有 SSE 事件即时唤醒

- **位置**：`client.js`（`useOrchestrationSnapshot`，约 L1526–L1596）
- **现状问题**：
  - 面板完全依赖定时器轮询（运行中 2s、空闲 8s）。当会话从空闲态发起新一轮任务时，面板最多可能滞后 8s 才发现状态变化并切回 2s 轮询。
- **优化方案**：
  - 在 `OrchestrationPage` / `useOrchestrationSnapshot` 中复用 `store.retainEvents(sessionId)`（或订阅 `store` 的 `live` / `sessions.list` 变化），当收到 `live` 更新（`running` / `done` / `review_pass` / `review_fail`）或当前会话活动状态变化时，立即防抖（如 150ms）触发一次快照刷新并重置轮询计时器。
- **验收标准**：
  - 会话从空闲开始调用 Orchestrator 时，面板在 <500ms 内刷新出运行态，且页面不可见或标签页关闭时不产生多余请求。

---

### 8. ✅ 面板交互细节增强

- **位置**：`client.js`（`SeatRow` L1618、`PlanBlock` L1736、`StepRow` L1762、`OrchestrationPanelView` L1796）
- **优化方案**：
  1. **席位行支持点击直达设置**：点击规划者 / 执行者席位行（或右侧小切换图标），直接调用 `store.openDialog(sessionId, triggerEl, role === 'planner' ? 'orchestrator' : 'executor')`。
  2. **步骤流筛选与展开**：步骤超过一定数量或存在错误时，提供轻量过滤标签（`全部` / `规划者` / `失败`），并允许点击单个步骤展开查看完整 `brief` / 失败摘要（由 `ui.js` 为 `ERROR` 步骤额外附带截断后的报错文本）。
  3. **长段落计划展开判断修复**：`PlanBlock` 当前用 `lines.length > 3` 判断是否显示「展开完整计划」；若计划只有 2–3 段长文本，会被 `max-height: 92px` 截断且无展开入口。改为 `lines.length > 3 || text.length > 220`（或通过 ref 检测 `scrollHeight > clientHeight`）。
  4. **顺手修复小瑕疵**：`client.js` L403 CSS 缩进对齐；设置弹窗增加 `role="tablist"` 左右方向键切换与基础焦点约束。

---

## P2 · 性能与后端稳定性

### 9. ✅ `/api/orchestrator-mode/state` 避免每次轮询全量扫描事件日志

- **位置**：`ui.js`（`inspectSession` L100–L130、`/state` L732、`/select` L911）
- **现状问题**：
  - 每次 `/api/orchestrator-mode/state` 请求（默认每 12–15s 轮询一次）都直接调用 `session.snapshotEvents()` 全量复制并从头遍历所有历史事件。长会话（数千事件）会产生不必要的 CPU 与内存抖动。
- **优化方案**：
  - 改造 `inspectSession` 使用 `session.seq` + `eventAt`：建立以 `(sessionId, seq)` 为键的增量缓存，若 `seq` 未变直接复用；若 `seq` 增长，仅从 `lastSeq` 增量扫描新增事件即可更新 `preset`、`isBlank`、`sessionModel`。
- **验收标准**：
  - 连续两次调用 `/state` 且会话 `seq` 未变时，不重复扫描事件；新增 1 条事件时只读取新增区间。

---

### 10. ✅ `orchestrator_models` 工具补齐并发限流与单模型超时

- **位置**：`index.js`（`orchestrator_models.execute`，约 L1698–L1738）
- **现状问题**：
  - 循环内串行 `await ctx.get('llm').resolveModelInfo(...)` 且无单模型超时控制，而 `ui.js`（L629–L678）已实现了 `MODEL_INFO_CONCURRENCY = 6` + `2000ms` 超时。
  - 若某个 Provider 下有 20+ 模型或元信息接口响应慢，工具调用会被显著拖慢甚至超时。
- **优化方案**：
  - 将带并发池与单模型超时的目录 enrich 逻辑抽为共享工具函数（放入 `state.js` 或新模块），同时复用于 `ui.js` 的 `readCatalogue` 与 `index.js` 的 `orchestrator_models` / `loadCatalogue`，消除双份缓存不一致问题。
- **验收标准**：
  - 模拟慢速 Provider（单模型 5s 挂起）时，`orchestrator_models` 在约定超时内返回且其他 Provider 模型列表不受阻塞。

---

### 11. ✅ 缓存 `contextWindow` 与按轮结构化统计规划者用量

- **位置**：`index.js`（`resolveContextBudget` L868–L875、`runOrchestrator` L840）、`state.js`、`ui.js`（`turnUsage` L451–L486）
- **现状问题**：
  1. 每次调用 `orchestrator_plan` / `decide` / `review` / `stall` 前都会单独跑一次 `describeRoute` 获取 `contextWindow`，紧接着 `runOrchestrator` 又会调 `prepareCall`（本身已返回 `context.contextWindow`）。
  2. `ui.js` 的 `turnUsage` 通过正则解析 `tool/result` 文本（`/usage:\s*(\d+)\s+in\s*\/\s*(\d+)\s*out/i`）统计本轮规划者用量：
     - 遗漏了非工具调用的**自动卡点介入（`stall`）**消耗；
     - 丢失了 `cached`（缓存命中）和 `thinking`（推理）Token；
     - 规划者面板与底部 `taskUsage` 容易出现口径不一致。
- **优化方案**：
  1. 在 `index.js` 中对 `(provider, model) -> contextWindow` 做 60s TTL 缓存，并在 `runOrchestrator` 拿到 `prepared.context?.contextWindow` 后回写缓存。
  2. 在 `state.js` 的共享编排记录中增加按 `turn` 维度的规划者结构化统计（含 `calls`、`input`、`output`、`cached`、`thinking`、`durationMs`），`ui.js` 优先读取结构化统计、重启后回退到事件日志解析。
- **验收标准**：
  - 连续多次调用同一 Orchestrator 模型时不重复触发 `resolveModelInfo`；触发 `autoStallIntervention` 后，编排面板本轮规划者用量与调用数准确递增。

---

## P3 · 审查质量与 Token 效率进阶

### 12. ✅ 按 `focus` / 本轮编辑文件优先排布 Diff 预算

- **位置**：`index.js`（`prioritizeDiff` L636–L666、`tools/execute` L1752–L1803、`orchestrator_review` L1259）
- **现状问题**：
  - `prioritizeDiff` 目前仅分两档（普通文件 vs lockfile/构建产物）。如果用户工作区在任务前就存在大量无关未提交改动，这些旧改动可能占满 28000 字符的 `diffMaxChars` 预算，把本轮真正修改的文件挤出送审范围。
- **优化方案**：
  - 在 `tools/execute` 追踪文件写入工具（`write` / `edit` / `apply_patch` 等）实际触碰过的路径集合 `state.touchedFiles`，结合 `orchestrator_review` 传入的 `focus` 路径，在 `prioritizeDiff` 中把它们置为最高优先级档位（Tier 1：本轮编辑/focus 文件 → Tier 2：其他普通改动 → Tier 3：lockfile/生成物）。
- **验收标准**：
  - 构造总 diff 超出 `diffMaxChars` 且包含无关大改动文件的仓库，本轮 `edit` 过的文件 diff 始终优先完整保留。

---

### 13. ✅ `orchestrator_review` 非法 JSON / 截断时的轻量修复重试

- **位置**：`index.js`（`orchestrator_review.execute`，约 L1335–L1364）
- **现状问题**：
  - 当 Orchestrator 偶尔未严格输出纯 JSON 或因 `max-tokens` 截断导致 `parseReviewVerdict` 失败时，运行时直接记为 `verdict: 'fail'` 并锁住质量闸门，迫使执行器空耗一整轮上下文重新发起 `orchestrator_review`。
- **优化方案**：
  - 在 `!parsed.ok` 且非 `interrupted` / `unavailable` 时，若尚未超过调用上限，可在工具内部发起 1 次轻量 JSON 格式修复请求（仅把原始输出摘录 + schema 约束发给 Orchestrator，要求仅补全/重排为合法 JSON，不重复发送整份 diff），仍失败再回退为当前逻辑。
- **验收标准**：
  - 模拟首次返回截断/非 JSON 文本、第二次返回合法 JSON 时，`orchestrator_review` 单次调用即可成功产出结构化 verdict，不额外消耗执行器回合。

---

## 推荐落地节奏

1. **第一批（`v0.2.1` 稳定性与面板补完）· 已完成**：P0 #1–#5 + P1 #6–#7  
   解决新建文件送审盲区、长会话模式回退、跨轮计数错位，并把已在内存里的 `decisions` / `findings` / `reviewGate` 和 SSE 实时刷新接入编排面板。
2. **第二批（`v0.2.2` 性能与交互打磨）· 已完成**：P1 #8 + P2 #9–#11  
   消除长会话轮询扫描开销、统一模型目录缓存与并发超时、增强面板交互（席位点击切换、步骤筛选与展开）。
3. **第三批（`v0.3.0` 审查质量进阶）· 已完成**：P3 #12–#13  
   优化大仓库 Diff 预算分配与结构化审查容错率。

---

## 第一批实现对照（2026-12-07）

| 编号 | 主要落点 | 行为变化 | 回归测试 |
| --- | --- | --- | --- |
| #1 | `index.js`：`readUntrackedEvidence`、`unquoteGitPath`、`collectRepositoryEvidence` | 未跟踪文本文件（≤12 个、单文件 ≤24KB、跳过二进制与噪音目录）以 `--- /dev/null` 形式进入送审；unborn `HEAD` 合并 `diff --cached` 与暂存 stat | `orchestrator.test.mjs` #14、#15 |
| #2 | `index.js`：`collectScreenshotImages`、`resolveInsideDirectory`、`sniffImageMediaType` | 工作区内 PNG/JPEG/WebP/GIF 经 `ctx.attachments.admitPromptContent()` 转为真实图片附件；越界/超限/非图片降级为文字说明 | `orchestrator.test.mjs` #16 |
| #3 | `ui.js`：编排路由 `presetFromTail` + 全量日志兜底 | 480 条尾部之外发生的模式切换不再让面板退回「标准模式」 | `ui.test.mjs` 1f |
| #4 | `index.js`：`conversationUserMessageCount`、`syncReviewTurn` | 以用户消息数作为轮次标记，新回合从 `round 1` 重新计数并重置 nudges / lastFindings | `orchestrator.test.mjs` #17 |
| #5 | `index.js`：`extractConversationDigest`、`agent/pre-step` | 兼容 `message.toolCallId`，保留最近 3 条连续工具错误并标注工具名 | `orchestrator.test.mjs` #18 |
| #6 | `ui.js`：`normalizeRecordedFindings`、`reviewGateForSession`、`decisionsForSession`、`decisionsFromEvents`；`client.js`：审查/决策区块与闸门徽标 | 面板展示最近审查摘要、blocker/major 清单、闸门状态与设计决策；宿主重启后可由事件回放 | `ui.test.mjs` 1d、1e；`client.test.mjs` 1f |
| #7 | `client.js`：`liveSignature` + `store.subscribe`、`store.retainEvents` | 面板可见时订阅本会话 SSE，Orchestrator 开始/结束时立即刷新（120ms 防抖） | 预览渲染回归 + 代码路径覆盖（事件通道无浏览器桩） |

---

## 第二批实现对照（2026-12-08）

| 编号 | 主要落点 | 行为变化 | 回归测试 |
| --- | --- | --- | --- |
| #8 | `client.js`：`SeatRow`、`StepRow`、`PlanBlock`、步骤过滤、`OrchestrationPanelView`、设置弹窗 | 席位可点击打开对应角色设置；步骤较多或含失败时出现 `全部 / 规划者步骤 / 失败步骤` 过滤；失败步骤可展开报错摘要；单段长计划也有展开入口；弹窗支持 ←/→ 切 Tab | `client.test.mjs` 1g |
| #9 | `ui.js`：`applyInspectionEvent`、`inspectSession`、`inspectionStates` | `/state` 轮询按 `seq` 只扫描新增事件，无变化时不读事件；冷启动仍整段扫描一次 | `ui.test.mjs` 1g |
| #10 | 新增 `model-catalogue.js`；`ui.js` / `index.js` 复用 | 元信息 60s TTL 缓存 + 2s 超时 + 最多 6 并发；`orchestrator_models` 改为并发解析，慢 provider 不再串行阻塞 | `orchestrator.test.mjs` #19 |
| #11 | `state.js`：`recordTurnPlannerUsage` / `getTurnPlannerUsage`；`index.js`：`runOrchestrator` 记录；`ui.js`：路由读取 | 规划者用量按轮结构化记录（含缓存、思考 Token、耗时），覆盖无工具调用的自动卡点介入；`contextWindow` 解析走共享缓存 | `ui.test.mjs` 1h；`orchestrator.test.mjs` #19 |

---

## 第三批实现对照（2026-12-08）

| 编号 | 主要落点 | 行为变化 | 回归测试 |
| --- | --- | --- | --- |
| #12 | `index.js`：`writtenPathsOf`、`noteTouchedFiles`、`priorityPathsFor`、`pathMatchesPriority`、`prioritizeDiff`、`readUntrackedEvidence`、`tools/execute` | 送审 diff 分三档：`focus` + 本轮编辑文件 → 普通改动 → lockfile/构建产物；未跟踪文件同样优先展示；新回合开始时清空本轮编辑台账 | `orchestrator.test.mjs` #20 |
| #13 | `index.js`：`ORCHESTRATOR_REVIEW_REPAIR_PROMPT`、`repairReviewJson`、`orchestrator_review` | 审查回复不是合法 JSON 时，先发一次只含草稿摘录与 Schema 的修复请求；成功则正常返回并在 `note` 披露，失败才按原逻辑锁闸门 | `orchestrator.test.mjs` #21 |
