# @fuyu1993/dsh-orchestrator-mode 优化与功能规划清单（v0.6.4 – v0.7.1）

> 基线版本：`v0.6.3`（commit `38e1d51`）  
> 整理日期：2026-12-11  
> 涵盖模块：`index.js`、`ui.js`、`client.js`、`state.js`、`evidence.js`、`review-verdict.js`、`model-catalogue.js`、`cordis.patch.yml`  
> 前序已完成清单：[OPTIMIZATION.md](./OPTIMIZATION.md)（`v0.2.0` → `v0.3.0`，13 项已落地）、[ROADMAP-v0.6.md](./ROADMAP-v0.6.md)（`v0.5.1` → `v0.6.1`，18 项已落地）

本文档为 `v0.6.3` 之后的迭代规划清单，按「边界 Bug 止血 → 性能与交互打磨 → 核心能力增强 → 调度与易用性进阶」划分为四个批次：`v0.6.4`、`v0.6.6`、`v0.7.0`、`v0.7.1`（均已发布），共 20 项可执行条目。

> **实现状态**：`v0.6.4`、`v0.6.6`、`v0.7.0`、`v0.7.1` 均已发布（`20 / 20` 已完成）。后续规划见 [ROADMAP-v0.8.md](./ROADMAP-v0.8.md)。
>
> **版本序列**：批次版本号保持连续，不再跳号。`v0.6.5` 当初被「适配 DSH 0.3.0-rc.1」的兼容发布占用（不在本清单 20 项内），曾把原计划的批次整体后移一位；`v0.6.6` 落地后，剩余两个批次恢复从 `v0.7.0` 开始连续编号。已发布版本的说明（`docs/release/v0.6.5.md` 等）保留当时表述，不回改。
>
> | 版本 | 批次 | 状态 | 条目 |
> | --- | --- | --- | --- |
> | `v0.6.4` | 第一批 · P0/P1 边界 Bug 与正确性修复 | 已发布 | 1–9 |
> | `v0.6.5` | 兼容发布（DSH `0.3.0-rc.1`，不属于本清单） | 已发布 | — |
> | `v0.6.6` | 第二批 · P2 性能、状态一致性与交互/文案打磨 | 已发布 | 10–13 |
> | `v0.7.0` | 第三批 · P1 核心功能增强 | 已发布 | 14–17 |
> | `v0.7.1` | 第四批 · P2/P3 调度与易用性进阶 | 已发布 | 18–20 |

---

## 总览与批次排期

| 批次 | 优先级 | 状态 | 编号 | 主题 | 涉及文件 | 核心收益 |
| --- | --- | --- | --- | --- | --- | --- |
| `v0.6.4` | P0 | `[x]` | 1 | 补齐默认继承会话在全局默认变更时的冻结缺口 | `state.js`, `index.js`, `ui.js` | 彻底消除 v0.6.3 残留的跨会话串台 |
| `v0.6.4` | P0 | `[x]` | 2 | Git 路径统一按仓库根目录（`--show-toplevel`）解析 | `index.js`, `evidence.js` | 修复 Monorepo / 子目录 `cwd` 下未跟踪文件丢失与指纹失效 |
| `v0.6.4` | P0 | `[x]` | 3 | 修复 `reviewGate === 'clean'` 误显示为「待审查」并拆分 `exhausted` 状态 | `index.js`, `client.js` | 消除规划后未编辑及达上限放行时的误导徽标 |
| `v0.6.4` | P0 | `[x]` | 4 | 未知/只读扩展工具改为指纹前后比对 | `index.js` | 避免 `skill` / `present` / 只读 MCP 工具在纯问答回合误锁闸门 |
| `v0.6.4` | P1 | `[x]` | 5 | 异步审查期间并发编辑保护（`mutationSeq`） | `index.js` | 防止审查进行中被新写入覆盖导致过期 `pass` 放行 |
| `v0.6.4` | P1 | `[x]` | 6 | 加固 `parseReviewVerdict` 的代码块截取与 `missing` 需求闸门 | `review-verdict.js` | 减少无谓的 JSON 修复调用，堵住 `missing` 需求被误放行漏洞 |
| `v0.6.4` | P1 | `[x]` | 7 | 修复 `unborn` 仓库同文件同时暂存与修改时的 `chunks` 覆盖 | `index.js` | 保证首个提交前多轮增量复核基线准确 |
| `v0.6.4` | P1 | `[x]` | 8 | 收口单轮重置证据补盲与 JSON 修复后的用量/`replayState` 一致性 | `index.js`, `evidence.js`, `docs/DETAIL.md` | 避免新审查会话盲审历史问题文件，修正修复轮统计与会话前缀 |
| `v0.6.4` | P1 | `[x]` | 9 | 截图路径校验改用 `realpathSync` 防符号链接越界 | `index.js` | 防止工作区内 symlink 指向外部图片绕过目录边界 |
| `v0.6.6` | P2 | `[x]` | 10 | 偏好缓存与模型目录拉取收口（含 `orchestrator_select` 同步执行器） | `state.js`, `index.js`, `ui.js`, `model-catalogue.js` | 消除漏调 `adoptStore`、同毫秒戳碰撞与串行拉取阻塞 |
| `v0.6.6` | P2 | `[x]` | 11 | 消除 `/orchestration` 冗余扫描并补全重启回放精度 | `ui.js` | 复用增量 `inspectSession`，恢复多轮历史与缓存占比回放 |
| `v0.6.6` | P2 | `[x]` | 12 | 优化大变更下的 Diff 预算切片与省略提示 | `evidence.js` | 防止单个大 `urgent` 文件饿死其余改动，避免 stat 静默截断 |
| `v0.6.6` | P2 | `[x]` | 13 | 修复编排面板/Dock 状态滞留与文案文档漂移 | `client.js`, `README.md` | 补齐轮次复位、横幅自动消失、焦点循环与过期文案更新 |
| `v0.7.0` | P1 | `[x]` | 14 | 运行时实测验证证据交叉核验（`[runtime-observed checks]`） | `index.js` | 审查者直接看到真实命令退出码与是否 `stale`，防止漏报/虚报 |
| `v0.7.0` | P1 | `[x]` | 15 | 按角色拆分推理强度与轻量卡点模型 | `state.js`, `index.js`, `ui.js`, `client.js`, `cordis.patch.yml` | `decide` / `stall` 降延迟省 Token，`plan` / `review` 保持深度 |
| `v0.7.0` | P1 | `[x]` | 16 | 编排面板轻量控制与卡点介入历史入栏 | `state.js`, `index.js`, `ui.js`, `client.js` | 支持点停调用、重置审查会话、单次放行、查看自动纠偏轨迹 |
| `v0.7.0` | P1 | `[x]` | 17 | 仓库级审查规则与按需代码上下文参数 | `index.js`, `evidence.js` | 自动注入项目红线，支持 `fullDiff` 与只读 `contextFiles` 切片 |
| `v0.7.1` | P2 | `[x]` | 18 | 主/备 Orchestrator 模型自动降级（Fallback） | `state.js`, `index.js`, `ui.js`, `client.js` | 限流或超时时自动切备用模型，而非直接跳过规划/放行审查 |
| `v0.7.1` | P2 | `[x]` | 19 | 双模型搭配预设（Profiles） | `state.js`, `ui.js`, `client.js` | 一键切换常用 `Orchestrator + Executor + 推理强度` 组合 |
| `v0.7.1` | P3 | `[x]` | 20 | 高级参数 UI 化、缓存趋势与回合复盘导出 | `state.js`, `index.js`, `ui.js`, `client.js` | 免改 YAML 热调参数，支持 PR 摘要导出与 finding 快捷回填 |

---

## 第一批（`v0.6.4`）· P0/P1 边界 Bug 与正确性修复

### 1. [x] 补齐默认继承会话在全局默认变更时的冻结缺口

- **位置**：`state.js`（`pinSessionsToCurrentGlobal` L171–L194）、`index.js`（`runOrchestrator`）、`ui.js`（`POST /api/orchestrator-mode/select` L1399–L1409）
- **现状问题**：
  - `pinSessionsToCurrentGlobal()` 仅遍历 `store.sessions` 中**已存在条目**的会话；但当前只有调用过设置接口或 `orchestrator_select` 的会话才会被写入 `store.sessions`。
  - 若老对话 A 全程继承全局默认（从未点开改过设置），新对话 B 切模型并勾选「同时设为新对话默认」后，A 不在 `store.sessions` 中，回到 A 仍会被静默改写为 B 的新默认。
- **改造方案**：
  1. 在会话首次实际执行 Orchestrator 调用（或非空白会话首次进入 `Orchestrator` 模式）时，把其当前解析出的生效 `selection` / `executorSelection` 惰性写入 `store.sessions[rootId]`（带 `pinnedAt`）。
  2. 在 `ui.js` 提升全局默认前，从 `ctx.get('sessions')` 收集当前内存中活跃且非空白的会话 ID 一并传给 `pinSessionsToCurrentGlobal()` 进行冻结。
- **验收标准**：
  - 对话 A 全程未单独设置模型（纯继承全局默认 `opus`）；对话 B 切换为 `flash` 并勾选 `alsoSetDefault: true`；再次读取对话 A，仍解析为 `opus`，而新建对话 C 解析为 `flash`。

### 2. [x] Git 路径统一按仓库根目录（`--show-toplevel`）解析

- **位置**：`index.js`（`noteTouchedFiles` L329–L352、`priorityPathsFor` L505–L524、`workspaceFingerprint` L739–L759、`collectRepositoryEvidence` L870–L876 / L944）、`evidence.js`（`mixFileFingerprint` L242–L258、`readUntrackedEvidence` L266–L312）
- **现状问题**：
  - `git status --porcelain -uall` 始终输出**相对仓库根目录**的路径，而非进程 `cwd` 的相对路径。
  - 在 Monorepo 子目录（如 `/repo/packages/web`）启动会话时，`join(cwd, path)` 会拼出重复路径导致 `ENOENT`：所有未跟踪新文件在审查时被静默丢弃，已有脏文件/未跟踪文件改写也会因统一哈希为 `:missing` 而漏检。
  - 同时 `noteTouchedFiles`（L338）和 `priorityPathsFor`（L516）使用 `!rel.startsWith('..')`，会误排除合法的 `..foo` 同名目录前缀。
- **改造方案**：
  1. 新增按 `cwd` 缓存的 `resolveGitRoot(cwd, signal)`（执行 `git rev-parse --show-toplevel`），与 `status` / `HEAD` 并行调用。
  2. 将 `repoRoot ?? cwd` 传入 `mixFileFingerprint`、`readUntrackedEvidence`，以及 `noteTouchedFiles` / `priorityPathsFor` 的路径归一化基准。
  3. 越界判断统一改为 ``rel !== '..' && !rel.startsWith(`..${sep}`)``。
- **验收标准**：
  - 单元测试在 Git 仓库的子目录中运行：新建未跟踪文件可完整进入送审证据；改写已存在未跟踪文件可触发 `workspaceFingerprint` 变化；`..foo.js` 等合法文件名不被误判为越界。

### 3. [x] 修复 `reviewGate === 'clean'` 误显示为「待审查」并拆分 `exhausted` 状态

- **位置**：`index.js`（`orchestrator_plan` L1378、`agent/turn-stopping` L2577–L2584）、`client.js`（`gateLabel` L1790–L1794、Header 徽标 L2112–L2118）
- **现状问题**：
  - `gateLabel()` 未处理 `'clean'`，默认回退返回 `copy.gateNeedsReview`（「待审查」）。
  - 刚调用 `orchestrator_plan` 尚未改任何文件时（初始 `reviewGate: 'clean'`），以及连续失败达 `maxReviewRounds` 自动解锁重置为 `'clean'` 时，面板顶部都会错误显示「待审查」。
- **改造方案**：
  1. `client.js` 仅在 `reviewGate` 为 `'needs_review' | 'failed' | 'passed' | 'exhausted'` 时渲染闸门徽标；`'clean'` 直接隐藏。
  2. `index.js` 在达到 `maxReviewRounds` 停止自动拦截时将 `state.reviewGate` 置为 `'exhausted'`（新回合开始或再次编辑文件时复位），前端展示为「达上限放行」（英文 `Limit reached`）。
- **验收标准**：
  - `reviewGate: 'clean'` 时面板不渲染闸门 chip；连续失败达 `maxReviewRounds` 后面板显示「达上限放行」而非「待审查」。

### 4. [x] 未知/只读扩展工具改为指纹前后比对

- **位置**：`index.js`（`READ_TOOLS` L91、`NON_WORK_TOOLS` L102–L115、`tools/execute` L2434–L2481）
- **现状问题**：
  - `READ_TOOLS` 仅包含 7 个基础工具；其余未列工具（如 `skill`、`present`、`office_read`、`schedule_*` 或只读 MCP 工具）会落到 L2480 无条件调用 `markWorkspaceDirty()`，导致纯问答回合也被质量闸门拦截。
- **改造方案**：
  1. 将明确只读的宿主内置工具补充进 `READ_TOOLS` / `NON_WORK_TOOLS`。
  2. 对不在 `FILE_MUTATING_TOOLS` 且不在 `READ_TOOLS` 的其余工具（含 `subagent`、`workflow` 与第三方 MCP 工具），当 `!state.dirty && cwd !== undefined` 时复用与 `SHELL_TOOLS` 相同的前后 `workspaceFingerprint` 对比；仅在指纹变化（或采样失败）时置脏。
- **验收标准**：
  - 执行器仅调用只读扩展工具或未改文件的 `subagent` 时，`reviewGate` 保持 `'clean'`；子代理实际修改工作区文件时正确转为 `'needs_review'`。

### 5. [x] 异步审查期间并发编辑保护（`mutationSeq`）

- **位置**：`index.js`（`stateOf`、`orchestrator_review.execute` L1670 / L1995–L2001、`tools/execute` L2454–L2461）
- **现状问题**：
  - `orchestrator_review` 耗时较长期间若有并行工具或子代理写入了文件，审查返回后仍无条件写入 `state.dirty = false` 与 `state.reviewGate = 'passed'`，放行未经审查的新改动。
- **改造方案**：
  1. 在 `state` 上新增单调递增计数器 `mutationSeq`，每次 `markWorkspaceDirty()` 自增 `1`。
  2. `orchestrator_review` 在采集证据前记录 `startedSeq = state.mutationSeq`。
  3. 审查返回时若 `state.mutationSeq !== startedSeq`，保留 `state.dirty = true` 与 `state.reviewGate = 'needs_review'`，不更新 `state.reviewEvidence`，并在返回 `note` 中提示「审查期间工作区有新改动，需补充复审」。
- **验收标准**：
  - 模拟审查流挂起期间触发一次 `edit`；原审查返回 `pass` 后，`state.dirty` 仍为 `true`、`state.reviewGate` 保持 `'needs_review'`，且工具输出附带提示。

### 6. [x] 加固 `parseReviewVerdict` 的代码块截取与 `missing` 需求闸门

- **位置**：`review-verdict.js`（`parseReviewVerdict` L71–L155）
- **现状问题**：
  - L77 使用非贪婪正则匹配 Markdown 代码块；当 `problem` / `fix` 字段内包含三反引号代码片段时，会在内部提前闭合导致 `JSON.parse` 失败，白白触发一次 `repairReviewJson`。
  - L127–L146 仅对 `blocker` / `major` 强制判 `fail`；若模型在 `requirementChecks` 中将某条显式需求标为 `missing`，却误返回 `pass` / `pass_with_notes`，当前会被放行。
- **改造方案**：
  1. fenced 块截取 `JSON.parse` 失败时，先回退尝试最外层 `indexOf('{')` 到 `lastIndexOf('}')` 再报错。
  2. 当 `requirementChecks` 存在 `status === 'missing'` 时，强制将 `verdict` 置为 `'fail'`；若此时没有 `blocker`/`major` finding，基于缺失需求自动插入一条 `major` finding。
- **验收标准**：
  - `problem` 内含 ```` ```js ... ``` ```` 的合法审查 JSON 可一次解析成功。
  - `verdict: "pass_with_notes"` 但含 `requirementChecks[].status === "missing"` 时，解析结果为 `verdict: "fail"` 且带具体 finding。

### 7. [x] 修复 `unborn` 仓库同文件同时暂存与修改时的 `chunks` 覆盖

- **位置**：`index.js`（`collectRepositoryEvidence` L925–L937、L983–L986）
- **现状问题**：
  - 仓库尚无首个提交（unborn `HEAD`）时，`body` 直接拼接 `git diff` 与 `git diff --cached`。若同一文件先 `git add` 后又修改，会出现两个同路径 `diff --git` chunk，`chunks.set(path, chunk)` 会覆盖前者，导致下一轮 `diffEvidenceSince` 基线失真。
- **改造方案**：
  - 构建 `chunks` Map 时，如该 `path` 已存在条目则按 `\n` 拼接而非直接覆盖（或为 unborn 场景的 working/staged 使用合并后的值），确保两段改动任意变化都能被增量复核捕获。
- **验收标准**：
  - unborn 仓库中对同一文件先暂存再编辑：首轮审查后仅修改暂存区（或仅修改工作区），第 2 轮增量复核能识别出变化并发送对应 diff。

### 8. [x] 收口单轮重置证据补盲与 JSON 修复后的用量/`replayState` 一致性

- **位置**：`index.js`（`repairReviewJson` L1202–L1229、`orchestrator_review.execute` L1674–L1678 / L1748–L1754 / L1812–L1825 / L1895–L1901 / L1960–L1993 / L2033–L2034）、`evidence.js`（`diffEvidenceSince` L321–L380）、`docs/DETAIL.md`（L17）
- **现状问题**：
  1. 触发 `single_budget`、`single_long_thread` 或 `single_auto_no_cache` 换新 `sessionId` 发起单轮审查时，仍直接复用 L1674 预先算好的增量 `evidenceText`（也与 `docs/DETAIL.md` L17 所写「resets to a single-turn prompt with the full diff」不符）；若未解决的 finding 引用了本轮未改动文件，新审查会话看不到其代码。
  2. `repairReviewJson` 成功恢复后：单次工具结果的 `usage:` 行仅统计了原始损坏响应，漏掉了修复调用的 Token；同时 `reviewThread` 将重新 `JSON.stringify` 的文本与原始未修复回复的 `res.replayState` 绑定在同一条 assistant 消息里，可能导致有状态路由错位或缓存失效。
- **改造方案**：
  1. 为 `diffEvidenceSince` 增加可选 `forceIncludePaths` 集合；单轮模式下自动把 `args.focus` 与 `state.lastFindings` 中未解决条目涉及的 `file` 强制附带完整 diff（即使字节未变），并同步更新 `docs/DETAIL.md` 描述。
  2. `repairReviewJson` 一并返回 `res.usage`，合并展示在工具输出（或明确标注 `+ repair`）。
  3. 当 `recoveredFrom !== undefined` 时，不把重写后的 JSON 拼回带旧 `replayState` 的 `reviewThread`，而是递增 `state.reviewEpoch` 并清空线程，让下轮复核从干净会话开始。
- **验收标准**：
  - 单轮降级复核时，上一轮 `major` finding 指向的文件即便本轮字节未改仍会包含在证据中。
  - 触发 JSON 修复成功后，工具输出用量包含修复开销，且下轮审查更换 `sessionId`。

### 9. [x] 截图路径校验改用 `realpathSync` 防符号链接越界

- **位置**：`index.js`（`resolveInsideDirectory` L774–L780）
- **现状问题**：
  - `resolveInsideDirectory` 仅使用词法 `path.resolve()`，工作区内指向工作区外部图片文件的 symlink 可以通过校验。
- **改造方案**：
  - 对 `cwd` 和目标路径分别调用 `realpathSync()`（解析失败返回 `undefined`），再验证 `realFull === realBase || realFull.startsWith(realBase + sep)`。
- **验收标准**：
  - 工作区内创建指向临时目录外部 PNG 的符号链接并传入 `screenshots` 时，被拒绝并降级为 `(outside the working directory)` 文本说明。

---

## 第二批（`v0.6.6`）· P2 性能、状态一致性与交互/文案打磨

### 10. [x] 偏好缓存与模型目录拉取收口（含 `orchestrator_select` 同步执行器）

- **位置**：`state.js`（`preferenceStamp` L36–L42、`writeOrchestratorPreference` L257–L317）、`index.js`（`loadCatalogue` L563–L598、`runOrchestrator` L1189、`orchestrator_select` L2232 / L2252–L2265）、`ui.js`（`/select` L1399–L1409）、`model-catalogue.js`（L107–L114 及文件权限）
- **改造方案**：
  1. 在 `writeOrchestratorPreference()` 完成 `saveStore()` 后直接内部调用 `adoptStore(store)`，避免 `ui.js` 等调用方遗漏；`preferenceStamp()` 改为 `${st.mtimeMs}:${st.size}:${st.ino}`。
  2. `index.js` 的 `loadCatalogue()` 改为并发拉取 Provider + `inflight` 去重，并与 `ui.js` 一同复用 `model-catalogue.js` 已导出的 `describeProviderModels`。
  3. `orchestrator_select` 改用 `cachedModelInfo`（带超时保护）替代裸 `describeRoute`；当 `role === 'executor'` 时尝试同步当前对话的活动模型（若宿主服务支持）；清理 `runOrchestrator` 未被消费的 `res.contextWindow`（或回写 `infoCache`）。
  4. 将 `model-catalogue.js` 文件权限由 `0600` 统一修正为 `0644`。
- **验收标准**：
  - 通过 `POST /api/orchestrator-mode/select` 写入后立即读 `freshStore()` 不重读盘且命中新值；`orchestrator_select` 遇到挂起的 `resolveModelInfo` 在超时内返回；`ls -l model-catalogue.js` 为 `-rw-r--r--`。
- **落地备注（`0.6.6`）**：预设运行时侧没有 DSH 提供的「切换当前对话模型」服务契约（前端同步走浏览器 SDK，见 `client.js` 的 `trySyncSessionModel`），因此在 `orchestrator_select` 中猜测私有方法或直接注入 `model/selection` 事件风险过高——执行器角色只保存偏好，工具结果与发布说明提示「非前端环境请在模型菜单切换当前对话模型」。`res.contextWindow` 直接删除（`prepared.context` 只含上下文窗口，回写共享 `infoCache` 会让模型选择器在 60s 内丢失推理强度与视觉标记）。

### 11. [x] 消除 `/orchestration` 冗余扫描并补全重启回放精度

- **位置**：`ui.js`（`fullSessionFacts` L541–L570、`buildSteps` L655、`turnUsage` L668–L751、`fullSessionInspection` L756–L772、`reviewHistoryForSession` L892–L914、`/orchestration` L1153–L1200）
- **改造方案**：
  1. `/orchestration` 路由直接复用已按 `seq` 增量维护的 `inspectSession(rootSession)` 获取 `preset`、`sessionModel`、`userMessageCount`，移除重复的尾部循环及仅按 60s TTL 缓存的 `fullSessionInspection`。
  2. `fullSessionFacts` 同步缓存 `reviewHistory`（最多 5 轮），避免审查记录滑出尾部 480 条事件后历史轨迹坍缩为 1 轮。
  3. `turnUsage` 重启回退正则补齐 `(\d+)% cached` 与 `cache-write` 解析；并把本地免费工具 `orchestrator_models` / `orchestrator_select` 排除在 `planner.calls` 计数之外（`buildSteps` 可按需区分或保持明确标注）。
- **验收标准**：
  - 切换会话模式后 `/orchestration` 立即反映新 `preset`（不受 60s 缓存滞后）；重启后回放 `orchestrator_review` 文本时仍正确显示缓存占比，且调用 `orchestrator_models` 不增加规划者 LLM 调用数。

### 12. [x] 优化大变更下的 Diff 预算切片与省略提示

- **位置**：`evidence.js`（`prioritizeDiff` L151–L184、`formatDiffStat` L190–L213、`readUntrackedEvidence` L291）
- **改造方案**：
  1. `prioritizeDiff` 在已有至少 1 个 chunk、遇到下一个超剩余空间的 `urgent` 文件时，若剩余预算 ≥ 阈值（如 800 字符），截断收入其头部切片而非整块丢弃（仍记入 `omittedPaths` 以免下轮误判为已完整审查）。
  2. `formatDiffStat` 超过 200 行后继续累加 `added` / `removed` / `files`，并在 `text` 尾部追加 `…(+N more file(s))`。
  3. `readUntrackedEvidence` 跳过超过 `UNTRACKED_FILE_MAX_BYTES * 4`（96KB）的新文件时，单独列出原因标注（`too large`），避免与配额截断混淆。
- **验收标准**：
  - 两个大 `urgent` 文件合计略超预算时，审查 diff 同时包含第二个文件的前部切片且其路径仍在 `omittedPaths` 中；205 个文件的 diff 统计总数准确显示 `205 file(s)`。

### 13. [x] 修复编排面板/Dock 状态滞留与文案文档漂移

- **位置**：`client.js`（L108/L238、L117/L247、L147/L277、L691–L694、L1067–L1106、L1509–L1532、L2068–L2072、L2368）、`README.md`（L60–L69）
- **改造方案**：
  1. `OrchestrationPage` 渲染 `OrchestrationPanelView` 时传入 `key: sessionId`；当 `reviewHistory.length` 增长时自动将 `selectedRound` 复位为 `undefined`（跟随最新轮）。
  2. `OrchestratorLiveDock` 在展示终态横幅（15s 自动隐藏）时挂 `setTimeout` 触发到期重渲染，避免无新事件时横幅常驻。
  3. `OrchestratorDialogHost` 的 `useEffect` 依赖补入 `sessionId`，并增加弹窗内 `Tab` / `Shift+Tab` 焦点循环；为 `bySession` 与 `autoSyncedBlank` 增加容量上限（如 200）。
  4. 同步过期文案与文档：
     - `execFollowNote` 改为说明「默认仅作用于当前对话，勾选『同时设为新对话默认』后同步更新默认值」；
     - `autoStallHint` 补全「或连续 3 次 Shell 命令失败（改-测循环）」；
     - `interruptHint` 改为读取后端下发的 `timeoutSeconds`（缺省回退 300s）；
     - `README.md` 配置表补齐 `outputMaxChars`（默认 `14000`）与 `reviewThread`（默认 `'auto'`）。
- **验收标准**：
  - 面板切到 `R1` 后，`R2` 到达自动跳回 `R2`；切换会话不沿用旧轮次索引；终态 Dock 横幅在 15s 后无需任何外部事件自动收起；中英文文案与 `README.md` 同运行时行为完全一致。

---

## 第三批（`v0.7.0`）· P1 核心功能增强

### 14. [x] 运行时实测验证证据交叉核验（`[runtime-observed checks]`）

- **位置**：`index.js`（`stateOf`、`tools/execute`、`orchestrator_review.execute` L1689）
- **背景动机**：
  - 当前 `orchestrator_review` 的 `verification` 字段完全由 Executor 手工填写，存在漏贴真实错误输出、或修改代码后未重跑校验却复用旧结果的风险。
- **改造方案**：
  1. 在 `state` 上维护 `recentChecks` 环形队列（最多保留最近 6 条 `SHELL_TOOLS` 执行记录：`command`、`ok`/`isError`、`durationMs`、`tail` 摘要、`mutationSeq`）。
  2. 每次 `markWorkspaceDirty()` 递增 `mutationSeq` 后，较早的检查自动计算为 `stale: true`（在最近一次改动前运行）。
  3. `orchestrator_review` 组装证据时，在 Executor 的 `verification` 下方附加只读区块 `[runtime-observed shell checks]`，标明每条命令的退出状态、耗时、`fresh`/`stale` 与精简尾部输出。
  4. 新回合 `syncReviewTurn()` 时清空 `recentChecks`。
- **验收标准**：
  - 先跑测试通过再改文件且未重跑，`orchestrator_review` 发送给 Orchestrator 的消息中包含该命令并标记为 `stale`；改完后重跑通过则标记为 `fresh`。

### 15. [x] 按角色拆分推理强度与轻量卡点模型

- **位置**：`state.js`、`index.js`（`plan` / `decide` / `stall` / `review` 调用入口）、`ui.js`、`client.js`、`cordis.patch.yml`
- **背景动机**：
  - `plan` / `review` 适合高推理深度，而 `decide` 与自动触发的 `stall` 诊断更偏高频轻量；统一绑定同一推理强度会让卡点介入等待偏久且消耗额外思考 Token。
- **改造方案**：
  1. 在配置与 `orchestrator-mode.json` 中新增可选 `roleEfforts: { plan?, decide?, stall?, review? }`，以及可选 `stallSelection`（仅覆盖 `autoStallIntervention` 使用的轻量模型，未设时继承主 Orchestrator）。
  2. 新增统一解析函数 `selectionForKind(effective, kind)`，保持零配置下 100% 向后兼容。
  3. 仅当角色路由变更时按既有 `routeKeyOf()` 触发审查线程重置，互不影响。
  4. 在设置弹窗的 Orchestrator 标签页提供折叠的「按阶段微调推理强度」区域。
- **验收标准**：
  - 配置 `roleEfforts: { review: 'high', stall: 'low' }` 后，两次调用实际传入 `prepareCall` 的 `reasoningEffort` 分别匹配，且未配置项回退到主选择。

### 16. [x] 编排面板轻量控制与卡点介入历史入栏

- **位置**：`state.js`、`index.js`（`interruptActiveCalls` L493–L499、`agent/pre-step` L2543–L2555、`orchestrator_review`）、`ui.js`、`client.js`（Dock、编排面板、`/orchestrator` 命令 L2579–L2611）
- **背景动机**：
  - 当前编排面板纯只读：想单独停掉卡住的 Orchestrator 调用必须发消息打断整条对话；想跳过误报闸门或重置审查会话只能临时开关 `requireReview`；自动卡点介入给出的诊断也无法在面板回看。
- **改造方案**：
  1. 在 `state.js` 新增基于 `Symbol.for` 的控制钩子注册表（按 `rootId` 挂载 `interrupt()`、`resetReviewSession()`、`bypassGateOnce()`）。
  2. 在 `ui.js` 新增受 `isLoopback` + `sameOrigin` + JSON 校验保护的 `POST /api/orchestrator-mode/action`（`action: 'interrupt' | 'reset_review' | 'bypass_gate'`）。
  3. 在 `index.js` `agent/pre-step` 产出非 `NO_CONCERNS` 介入建议时，写入共享编排记录（复用于 `decisions` 并标记 `kind: 'stall'` 与 `step`，或独立区块）。
  4. 在前端补齐对应入口：运行中 Dock/面板显示「停止调用」按钮；审查区提供「重置审查会话」与闸门锁定时「本次放行」按钮；`/orchestrator` 斜杠命令列表顶部补充「打开编排面板」选项（与 `client.js` L2423 注释对齐）。
- **验收标准**：
  - 三个控制动作在非法来源 / 非 loopback 请求下返回 `403`；正常触发可中断活跃调用、递增 `reviewEpoch`、或单次放行当前锁定的闸门。
  - 触发自动卡点介入后，编排面板可见对应建议及触发步数；`/orchestrator` 可直接唤起编排面板。

### 17. [x] 仓库级审查规则与按需代码上下文参数

- **位置**：`index.js`（`orchestrator_review` 参数与执行路径）、`evidence.js`
- **背景动机**：
  - Orchestrator 没有文件系统工具，遇到只给 3 行上下文的 diff 容易对跨文件约定误判；同时各仓库常见的审查红线目前每次都要在用户输入里重复交代。
- **改造方案**：
  1. 读取仓库根目录下的约定文件 `.dsh/orchestrator-review.md`（受字符上限如 4000 字保护，可用配置项 `reviewRulesFile` 覆盖或设 `false` 关闭），作为独立段附入 `orchestrator_review` 的静态前缀区（置于 `user requirements` 之后、动态 diff 之前以利缓存）。
  2. 为 `orchestrator_review` 增加两个可选参数：
     - `fullDiff?: boolean`：本轮强制发送完整 diff 而非增量 diff；
     - `contextFiles?: string[]`：支持 `path` 或 `path:start-end` 形式，经 `realpathSync` 校验在仓库内、跳过二进制与噪音目录后，在独立预算（如 8000 字）内以只读摘录块附送。
- **验收标准**：
  - 存在 `.dsh/orchestrator-review.md` 时送审内容包含对应规则；`fullDiff: true` 跳过增量裁剪；`contextFiles` 支持行号切片且拒绝仓库外路径与二进制文件。

---

## 第四批（`v0.7.1`）· P2/P3 调度与易用性进阶

### 18. [x] 主/备 Orchestrator 模型自动降级（Fallback）

- **位置**：`state.js`、`index.js`（`runOrchestrator` L1060–L1083 / L1170–L1175）、`ui.js`、`client.js`
- **改造方案**：
  1. 支持配置可选 `fallbackSelection`（`provider` / `model` / `reasoningEffort`，支持全局与会话级覆盖）。
  2. 当主模型返回 `unavailable: true` 且**非** `interruptedByUser` 时，自动切换 `fallbackSelection` 重试 1 次（审查场景同步重置为干净 `sessionId` 并发送完整 diff，避免跨模型复用 `replayState`）。
  3. 在 live 状态、工具结果 `note` 与编排面板审查条目中披露实际执行的备用模型及降级原因。
- **验收标准**：
  - 模拟主模型报错/超时且备用模型正常时，规划与审查无感完成并标注降级来源；用户主动打断时不触发降级。

### 19. [x] 双模型搭配预设（Profiles）

- **位置**：`state.js`（`profiles` 数组持久化）、`ui.js`（`/select` 或 `/profiles` 路由）、`client.js`（设置弹窗顶部与 `/orchestrator` 快捷项）
- **改造方案**：
  1. 在 `orchestrator-mode.json` 支持保存命名搭配（`id`、`name`、`orchestrator`、`executor`、`roleEfforts?`、`requireReview?`、`autoStallIntervention?`，上限如 20 套）。
  2. 设置弹窗支持「将当前搭配存为预设」、一键应用（仍遵循默认仅作用于当前对话的会话隔离语义）与删除。
  3. `/orchestrator` 斜杠命令支持直接搜索并应用已保存预设。
- **验收标准**：
  - 一键应用预设后同时更新当前会话的 Orchestrator 与 Executor（并同步 DSH 实时会话模型），不影响其他既有对话。

### 20. [x] 高级参数 UI 化、缓存趋势与回合复盘导出

- **位置**：`state.js`、`index.js`、`ui.js`、`client.js`（设置弹窗、`OrchestrationPanelView`、`FindingRow`）
- **改造方案**：
  1. 在偏好结构中开放常见运行参数覆盖：`maxReviewRounds`、`maxCallsPerTask`、`diffMaxChars`、`reviewThread`（`auto` / `always` / `off`）、`incrementalReview`、`timeoutSeconds`（运行时即时生效，无需修改 `cordis.patch.yml` 重启）。
  2. 设置弹窗新增默认折叠的「高级设置」区块并做前端/后端边界校验。
  3. 编排面板增强：
     - 多轮审查轨迹 tooltip/行内补充每轮缓存命中率变化（如 `R1 0% → R2 89%`）；
     - 头部或底部提供「复制本轮摘要（Markdown）」按钮（导出计划、设计决策、最终审查结论与用量）；
     - 每条 `FindingRow` 旁提供「复制」按钮，方便在达上限放行后直接挑单条问题继续交给执行器修复。
- **验收标准**：
  - 在设置弹窗调整 `maxReviewRounds` 或 `reviewThread` 后，当前会话下一轮审查立即按新参数生效；非法数值被 `/select` 以 `400` 拒绝；复制的 Markdown 摘要结构完整、无内部字段泄漏。

---

## 仍沿用的设计红线（承接 `ROADMAP-v0.6.md`）

| 约束 | 规则 | 原因 |
| --- | --- | --- |
| 保持「审建分离」 | 不将 `plan` / `decide` 与 `review` 合并进同一对话线程 | 避免确认偏误与前期 Markdown 历史干扰 `review` 严格输出纯 JSON |
| 保持 JSON 修复请求极简 | 不给 `ORCHESTRATOR_REVIEW_REPAIR_PROMPT` 拼接 `ORCHESTRATOR_SYSTEM_PREFIX` | 远低于前缀缓存门槛，白耗输入 Token 且可能干扰纯 JSON 转换 |
| 禁止原地改写审查线程 | 压缩、降级换模型或 JSON 修复隔离线程时，必须递增 `reviewEpoch` 换新 `sessionId` | 防止破坏上游前缀缓存及 `replayState` 历史去重状态 |
| 不跨重启持久化增量 diff 基线 | 宿主重启后首轮始终基于真实仓库做完整审查 | 避免重启期间外部改动导致基线漂移 |

---

## 验证基准

每批落地均需满足：
- 全部既有测试通过：`npm test`（`test/orchestrator.test.mjs`、`test/ui.test.mjs`、`test/client.test.mjs`）；
- 每项修复与功能附最小回归单测（`v0.6.4` 的每个 Bug 先复现再修复）；
- 新增写入端点统一通过 `isLoopback` + `sameOrigin` + `application/json` + 字段类型/范围校验；
- 保持默认配置下的向后兼容，不引入运行时第三方依赖或对特定 Provider 的硬耦合。
