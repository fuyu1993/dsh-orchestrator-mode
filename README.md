# @fuyu1993/dsh-orchestrator-mode · Orchestrator 模式

参考 **Antigravity 的 Orchestrator 设置** 为 DeepSeek Harness（DSH）打造的**双模型协同模式**：以更强、更聪明的 **Orchestrator 模型**搭配更快、更实惠的**执行器模型（Executor）**，在消耗更少 Token 的同时获得高质量输出。

## 两个核心角色

1. **Orchestrator 模型（规划 · 设计决策 · 最终审查）**
   - 负责**规划任务**（`orchestrator_plan`）、**做出设计决策**（`orchestrator_decide`）并**审查最终结果**（`orchestrator_review`），建议选择顶尖模型。
   - **支持在模型菜单的 `Orchestrator` 行中为单次对话单独指定**，也支持在对话前（首页胶囊）或对话中（顶部胶囊、`/orchestrator` 斜杠命令）切换。**每次选择默认只作用于当前这次对话**，不会影响其他对话；勾选「同时设为新对话默认」才会更新之后新开对话的默认值。
   - 只读高阶大脑，不直接执行检索、编辑或终端命令，只接收精简的高信噪比需求摘要、真实 `git diff` 与验证证据，**大幅降低顶尖模型的输入 Token 消耗**。

2. **执行器模型（检索 · 编辑 · 构建 · 测试）**
   - 负责**执行计划**：文件检索、代码编辑、构建与运行测试，建议选择速度更快、成本更低的模型。
   - 保留标准模式（Standard 预设）的全部工具与能力：Orchestrator 预设的插件清单与当前 DSH 的 Standard 预设**逐行对齐**，默认即当前会话的执行模型（可在右下角模型菜单「模型」行切换，或在 Orchestrator 双模型设置面板的「执行器模型」标签页一键指定并同步）。

## 为什么更省 Token 且高质量？

- **高频检索与试错留在廉价模型**：`grep`、`glob`、`read`、`edit`、`bash` 构建与单测循环全部由更快、更实惠的执行器模型完成，Orchestrator 不为每一步工具调用重复付费。
- **实测输出由运行时交叉核验**：执行器提交的 `verification` 文本下方会附上运行时真实观测到的 `[runtime-observed shell checks]`：命令、退出状态、耗时与输出尾部，并标记 `fresh` / `stale`（该检查之后工作区又被改动）。漏贴、复用旧结果会被直接暴露给审查者。
- **摘要优先而非整段对话重放**：`orchestrator_plan` / `orchestrator_decide` / `orchestrator_review` 仅发送全部用户原始要求、相关文件摘要、真实 `git diff`（自动过滤 lockfile 与构建产物）以及实测输出，避免把数万 token 的原始读取日志灌给顶尖模型。
- **结构化质量闸门（`orchestrator_review`）**：审查返回结构化 JSON（`pass` / `pass_with_notes` / `fail` + `blocker` / `major` / `minor` / `nit`）。存在任何 `blocker` 或 `major` 时，运行时自动锁住收尾闸门并要求执行器修复后复审（默认最多 3 轮防死循环）。若审查回复不是合法 JSON，会先做一次只重发草稿与 Schema 的轻量修复，仍失败才锁闸门。
- **送审证据完整**：除 `git diff` 外，还会读取**未跟踪新文件**的源码内容；仓库尚未有首个提交（unborn `HEAD`）时同样包含暂存区改动，避免「只看到文件名、看不到新文件代码」。执行器在送审前先 `git commit` 也不影响审查：运行时按回合起点 `HEAD` 对比，并附上本回合的提交摘要。
- **卡点检测覆盖改-测死循环**：除连续工具失败外，`edit` 成功但 Shell 命令连续失败也会触发自动介入，避免「改一下、跑一次、又失败」反复空转。
- **需求核对可见**：审查返回的 `requirementChecks` 会以「需求核对 N/M」的形式出现在工具结果与编排面板，`partial` / `missing` 项单独列出，不再只消耗输出 Token。
- **Diff 预算按本轮优先**：`focus` 指定的文件与本轮真正编辑过的文件始终排在送审 diff 最前面，普通改动其次，lockfile 与构建产物最后，工作区里无关的旧改动不会挤掉本轮变更。
- **复核只发增量**：同一任务第 2 轮起的 `orchestrator_review` 只发送自上次审查以来变化的文件 diff，未变化的文件按名列出（“已审查、字节未变”），避免每轮重复灌入整份 diff；无变化时直接说明“与上轮完全一致”。可用 `incrementalReview: false` 关掉。
- **复核延续同一审查会话**：同一任务的多次审查共用一个审查会话（稳定的 `sessionId` + 回传 `replayState`），上一轮结论以 assistant 消息保留在对话里，模型路由可复用前缀、也便于做前缀缓存；模型或需求变化时自动重置会话并发送完整 diff。
- **共用系统提示前缀**：规划、决策、审查使用同一段系统提示前缀，按用途追加各自的角色段，减少不同调用间的提示差异。
- **用量里直接显示缓存**：`orchestrator_plan` / `decide` / `review` 的工具结果会显示本次调用 `N in / M out (P% cached)`。
- **按需补上下文**：`orchestrator_review` 新增 `fullDiff: true`（本轮强制发送完整 diff）与 `contextFiles: ["path", "path:2-40"]`（只读、带行号的摘录，独立 8000 字预算，仓库外/二进制/忽略目录会被拒绝并注明），让没有文件系统工具的审查者也能核对跨文件约定。
- **送审前脱敏**：`redactSecrets` 默认开启，`.env*`、私钥、凭据文件等敏感路径在 diff、未跟踪文件和 `contextFiles` 三条路径上统一拒读并标注 `(sensitive path, withheld)`；常见 API Key、Token、私钥块和引号内的密钥赋值会替换成 `«redacted:<kind>»`，证据头部与工具结果会注明「已脱敏 N 处」。`sensitivePaths` 可追加 glob；设为 `redactSecrets: false` 可回到 0.7.1 行为。
- **Finding 跨轮追踪与证据锚定**：每条 finding 带稳定 `id`，复核时可标为 `new` / `persisting` / `resolved`（面板显示「新增」「未解决 ×N」「已解决」「已撤回」）。`file` 不在本轮证据或 `line` 超出文件行数的 finding 记为 `anchored: false`；连续两轮未锚定的 `major` 自动降为 `minor` 并注明原因，`blocker` 只提示不降级。
- **执行器申诉通道**：`orchestrator_review` 可选 `disputes: [{ findingId, reason, evidence? }]`（最多 5 条）；审查者逐条裁决 `withdrawn`（撤回，不再锁闸门）或 `upheld`（维持，面板标红并计入后续指标）。同一 finding 只能申诉一次，参数在调用模型前严格校验。
- **按风险分级的审查策略（`reviewPolicy`）**：仅文档或微小改动默认走低推理强度（`trivial: 'skip'` 可直接跳过且不消耗调用）；命中 migrations / auth / workflows / `*.sql` / `Dockerfile` 等高危路径时强制高推理强度、完整 diff，并把 `diffMaxChars` 预算提高 50%。工具结果、面板与历史记录都会标注 `trivial · light` / `standard` / `high-risk`；有未解决 finding 时不会因跳过策略而放行。
- **非 Git 工作区内容级证据**：回合开始时在内存里做轻量基线快照（最多 400 个文件、单文件 64 KB、总量 4 MB，敏感路径只留元数据不读内容），送审时用零依赖的 Myers 行级 diff 生成 unified diff；超限或缺少基线时退回文件清单并建议 `git init`，审查不中断。
- **计划步骤结构化与偏离核对**：`orchestrator_plan` 的编号步骤解析为 `planSteps`，审查提示追加 `[plan vs. checklist]`（计划步骤、最新 todo、本轮编辑文件），审查 JSON 可返回 `planChecks: [{ step, status: done|skipped|deviated, note }]`；面板计划区逐步显示 `✓` / `⤼ 偏离` / `– 跳过`，旧格式计划仍照常显示。
- **费用换算与节省对比**：配置 `pricing: { "provider/model": { input, output, cacheRead?, cacheWrite?, currency } }`（每百万 Token；宿主模型元数据带价格时优先）后，面板席位、本任务与本轮估算金额可见，并给出「若全程使用 Orchestrator」的反事实成本与节省比例；未配置单价时只显示 Token 并提示「未配置单价」。
- **单任务预算闸**：`maxTokensPerTask` / `maxCostPerTask` 默认不设，达到 80% 在 Dock 与工具结果中预警；达到 100% 按 `budgetAction` 处理：`downgrade`（默认，后续调用切到 `stallSelection` / `fallbackSelection`）、`ask`（暂停并请用户确认）或 `stop`（停止调用并把闸门按 `exhausted` 放行）。预算按回合计数，新回合自动复位。
- **本地统计（可选）**：`metrics: true`（默认关闭，只写本地不上传）时，每个回合结束向 `$DSH_HOME/orchestrator-mode/metrics.jsonl` 追加一行脱敏摘要（模型、审查轮次、结论、Token、成本、申诉统计），文件超过 5 MB 滚动保留最近记录；面板「统计」视图按预设 / 搭配聚合最近 30 天，支持清空。
- **复盘导出增强**：除「本轮摘要」外新增「PR 描述」（变更概述、需求核对、审查结论、剩余 minor）与「提交尾注」（`Reviewed-by: Orchestrator <provider/model>`）模板；可将 PR 描述保存到仓库 `.dsh/reviews/<YYYYMMDD-HHmm>-<sessionId 前 8 位>.md`，写入接口沿用 loopback + 同源 JSON 校验且路径固定在仓库内。
- **子代理改动归因**：在 `subagent` / `workflow` 调用前后采集文件内容签名，按文件记录 `subagentId` 与任务摘要；送审证据追加 `[change attribution]`（文件 → 执行器或子代理），面板展示子代理归因，优先级同样覆盖子代理改动；只读子代理不会弄脏闸门。
- **可选双审查者**：`secondaryReviewer: { provider, model, reasoningEffort?, when: 'high-risk' | 'always' }`；高危（默认）或总是触发时两位审查者并行、各自使用独立 `sessionId`，不共享 `replayState`。blocker/major 取并集并标注 `source`，结论取更严格一方，同文件相反结论列为「审查分歧」；副审费用计入预算，预算不足时跳过并注明。
- **自适应规划（`planPolicy`）**：`'auto'`（默认）按用户消息长度、需求点数量、跨模块引用与上一轮 Q&A 信号，在系统提示中动态加入「建议先规划」或「可直接执行，无需 plan」；`'always'` 强制规划，`'manual'` 完全不干预。规划后未发生编辑的回合计入本地指标 `planWithoutEdit`。
- **按路径生效的审查规则**：兼容单文件 `.dsh/orchestrator-review.md`，并新增 `.dsh/review-rules/*.md`：frontmatter 的 `paths:` glob 与 `priority:` 决定规则是否注入；只注入与本轮改动文件有交集的规则（无 `paths` 为全局），按优先级稳定排序并共享 4000 字预算，工具结果显示生效规则文件名。
- **审查完成本地钩子（`onReviewComplete`）**：仅可在 `cordis.patch.yml` 或本地偏好文件中配置 `{ command: string[], timeoutSeconds? }`，不经 UI 写入；成功解析审查后以 `execFile`（无 Shell）在仓库根执行，stdin 为脱敏结论 JSON。超时（默认 10s）或失败只追加一行工具结果警告，不影响闸门。
- **偏好文件版本化与恢复**：`orchestrator-mode.json` 带 `schemaVersion`，旧版（v0.6.x / v0.7.x）读取时按有序迁移表升级并原子写回；损坏文件会逐字节备份为 `orchestrator-mode.json.corrupt-<ts>` 后以默认设置继续运行，设置弹窗提示一次。
- **可访问性与键盘操作**：席位、审查轨迹、finding 与控制按钮补充 ARIA 名称/角色与键盘操作，闸门状态通过 `aria-live="polite"` 播报；编排面板快捷键可在宿主 **Keyboard shortcuts** 设置中重绑定——Desktop 默认 `Alt+O`，Web 按宿主键位规则默认 `Mod+Alt+Shift+O`（macOS ⌘⌥⇧O / Windows Ctrl+Alt+Shift+O），冲突时不注册。
- **English user guide**：新增 [USER_GUIDE.en.md](docs/USER_GUIDE.en.md)，与中文手册逐章对应并纳入文档一致性检查。
- **截图真的能「看」**：`orchestrator_review` 的 `screenshots` 会把工作区内的 PNG / JPEG / WebP / GIF 经 DSH 附件服务转为**真实图片附件**交给 Orchestrator；模型不支持图像或宿主缺少附件服务时自动退化为路径说明，绝不阻断审查。
- **连续报错自动介入**：同一任务连续 2 次工具失败时，`agent/pre-step` 会触发 Orchestrator 轻量诊断（无异常输出 `NO_CONCERNS` 静默放行，有偏航则给出具体排查指令）。
- **只读命令不误判脏状态**：Shell 工具通过 Git 仓库指纹（`status` + `HEAD` + 脏文件内容，不再跑全量 `git diff`）比对前后变更，`ls` / `git status` / 跑单测不会误触发交付审查；已存在的未跟踪文件被改写也能识别。

## 配置入口（对话前 & 对话过程中）

- **模型菜单的 `Orchestrator` 行**：点开输入栏右下角模型选择器，在「模型」「推理强度」下方即有 `Orchestrator` 行，可随时为**单次对话单独指定** Orchestrator 模型与推理强度（也可勾选「同时设为新对话默认」）。
- **新任务首页胶囊**：切到「Orchestrator 模式」后，模式选择器旁显示 `Orchestrator · <模型>` 胶囊，可预先配置这个新对话要用的 Orchestrator 与执行器搭配。
- **会话顶部标题栏胶囊**：对话过程中实时显示 Orchestrator 状态与计时，点击即可切换当前对话的 Orchestrator / 执行器模型或开关质量闸门。
- **`/orchestrator` 斜杠命令**：在输入框直接搜索切换 Orchestrator 模型或打开双模型完整设置。
- **工具兜底（TUI/无浏览器前端）**：`orchestrator_models` 与 `orchestrator_select`。

## 编排面板（右侧边栏）

参考 `dsh-agy-link` 的编排页，会话顶部胶囊旁新增 **`◈ 编排`** 入口（设置面板底部也有「打开编排面板」）。该面板**仅属于 Orchestrator 模式**：其他模式不显示入口，也不会出现在右侧边栏的通用 guide 里；会话切到其他模式时，已打开的面板会自动关闭。点击后在右侧边栏打开本会话的编排页，实时展示本轮：

- **席位**：规划者（当前 Orchestrator 模型、推理强度、调用与 Token）与执行者（当前会话模型、工具步数、Token）；正在调用 Orchestrator 时规划者席位高亮，点击席位可直接打开对应角色的设置页。
- **计划**：最近一次 `orchestrator_plan` 的完整计划，超过 3 行可展开/收起。
- **检查清单**：执行器 `todo_write` 的最新清单，带 `✓` / `▶` / `○` 状态与完成数。
- **步骤流**：本轮工具调用按时间排列，`orchestrator_*` 步标记为规划者、其余标记为执行者，显示 `进行中` / `失败` / `已取消` / 耗时；步骤较多或出现失败时提供 `全部` / `规划者步骤` / `失败步骤` 过滤，失败的步骤可点开查看报错摘要。
- **审查**：最近一次 `orchestrator_review` 的摘要、`blocker` / `major` 问题清单与「需求核对 N/M」；多轮审查时顶部显示 `R1 ✗ · R2 ✓` 轨迹，悬停可看该轮摘要与缓存占比变化（如 `缓存 82% (+40)`），点击可回看任一轮。顶部徽标同时显示质量闸门状态（待审查 / 闸门锁定 / 已通过 / 达上限放行）；尚无改动或已通过时不再误显示「待审查」。审查区提供 **`重置审查会话`** 与（闸门锁定时）**`本次放行`** 两个轻量控制；被备用模型接手时会显示 `备用模型 · <model>` 标记。面板头部提供 **`复制本轮摘要`**（计划、设计决策、审查结论与用量的 Markdown 导出），每条 finding 旁也有独立复制按钮。
- **设计决策**：本任务 `orchestrator_decide` 的最近几条决策，宿主重启后同样可从会话事件回放；自动卡点介入的建议也以 `卡点 · #步数` 标记进入同一列表，事后可回看。
- **缓存占比**：席位、本轮用量与本任务累计均按「总输入 = 未命中输入 + 读缓存 + 写缓存」展示命中率，上游未上报时显示「缓存未上报」。
- **复核模式**：顶部标签显示当前是多轮复核还是单轮（无缓存 / 超预算 / 线程重建），长线程超过 6 轮会自动换新会话重建，避免破坏上游前缀缓存。

数据由宿主新增的 **`GET /api/orchestrator-mode/orchestration`** 合并：预设运行时的计划/决策/审查记录（`index.js` 写入共享注册表）与会话事件（`todo/write`、`tool/call`、`tool/result`、`assistant/message`、`model/selection`）。面板在打开且可见时轮询（运行中 2s、空闲 8s），同时订阅本会话的 SSE 实时状态：Orchestrator 开始或结束一次调用会**立即**刷新，不必等下一次空闲轮询。宿主重启后可从会话事件回放计划、审查与清单，不依赖内存状态。缺少右侧边栏的宿主会自动隐藏入口，不影响其余功能。

## 持久化与配置项

配置保存在 `$DSH_HOME/orchestrator-mode.json`（默认 `~/.dsh/orchestrator-mode.json`）。`cordis.patch.yml` 中的 `orchestrator` 行支持：

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `requireReview` | `true` | 工作区有改动时是否在 `turn-stopping` 强制要求通过 `orchestrator_review` |
| `autoStallIntervention` | `true` | 连续 2 次工具失败，或连续 3 次 Shell 命令失败（修改-测试循环）时是否由 Orchestrator 自动诊断介入 |
| `maxReviewRounds` | `3` | 单轮连续审查失败的最多自动拦截次数 |
| `maxCallsPerTask` | `30` | 单任务 Orchestrator 最多调用次数 |
| `maxNudges` | `2` | 忘记调用 `orchestrator_review` 时的最多提醒次数 |
| `timeoutSeconds` | `300` | 单次 Orchestrator 调用超时（秒） |
| `diffMaxChars` | `28000` | 送审 `git diff` 字符预算 |
| `outputMaxChars` | `14000` | 单次规划 / 决策输出截断上限（字符） |
| `roleEfforts` | 未设置 | 按阶段覆盖推理强度，如 `{ plan: high, decide: low, stall: low, review: high }`；未配置项继承主 Orchestrator 的强度 |
| `stallSelection` | 未设置 | 自动卡点诊断专用的轻量模型（`{ provider, model, reasoningEffort? }`），未设时复用主 Orchestrator |
| `reviewRulesFile` | `.dsh/orchestrator-review.md` | 仓库级审查红线文件（相对仓库根，限 4000 字）；设为 `false` 关闭 |
| `fallbackSelection` | 未设置 | 主/备模型：主模型不可用（限流/超时）时自动用备用模型重试一次，并在结果与面板标注降级来源 |
| `advanced` | 未设置 | 运行时参数覆盖：`maxReviewRounds` / `maxCallsPerTask` / `diffMaxChars` / `reviewThread` / `incrementalReview` / `timeoutSeconds` / `maxTokensPerTask` / `maxCostPerTask` / `budgetAction`，保存后立即生效 |
| `reviewThread` | `'auto'` | 复核是否复用同一审查会话：`'auto'`（默认，前缀缓存可达时复用）、`'always'`、`'off'` |
| `incrementalReview` | `true` | 复核时只发送自上次审查以来变化的文件；`false` 则每轮发送完整 diff |
| `redactSecrets` | `true` | 送审前拒读敏感路径并把常见密钥替换为 `«redacted:<kind>»`；设为 `false` 恢复 0.7.1 行为 |
| `sensitivePaths` | 未设置 | 追加的敏感路径 glob 列表（如 `["**/*.vault"]`），与内置规则一起生效 |
| `reviewPolicy` | 未设置 | 按风险分级审查（未设置时使用默认：`trivial: 'light'`、`trivialLines: 10`、`docsPaths: ['**/*.md', 'docs/**']`、`riskPaths: ['**/migrations/**', '**/auth/**', '.github/workflows/**', '**/*.sql', 'Dockerfile']`）；`trivial: 'skip'` 可让仅文档/微小改动直接放行，命中 `riskPaths` 时强制高推理强度、fullDiff 并把 diff 预算提高 50%；设为 `false` 可关闭分级策略（始终按标准强度审查） |
| `pricing` | 未设置 | 模型单价表（每百万 Token），如 `{"openai/gpt-4o":{"input":2.5,"output":10,"cacheRead":1.25,"currency":"USD"}}`；宿主模型元数据带价格时优先，缺失时只显示 Token |
| `metrics` | `false` | 是否开启本地历史指标（只写 `$DSH_HOME/orchestrator-mode/metrics.jsonl`，不上传；5 MB 滚动，面板可清空） |
| `budgetAction` | `downgrade` | 预算达到 100% 时的动作：`downgrade`（切到 stallSelection / fallbackSelection）、`ask`（暂停请用户确认）或 `stop`（停止调用，闸门按 exhausted 放行）；也可在 `advanced.budgetAction` 覆盖 |
| `planPolicy` | `auto` | 自适应规划策略：`auto` 按启发式动态提示（可设 `always` 强制规划 / `manual` 完全不干预） |
| `secondaryReviewer` | 未设置 | 可选双审查者 `{ provider, model, reasoningEffort?, when: 'high-risk' \| 'always' }`；高危（默认）或总是触发，独立会话并行，预算不足自动跳过 |
| `onReviewComplete` | 未设置 | 审查完成本地钩子 `{ command: string[], timeoutSeconds? }`（默认 10s，≤120s）；仅可从 `cordis.patch.yml` 或本地偏好文件配置，不开放 UI 写入；失败/超时只给警告 |

设置弹窗顶部还提供 **双模型搭配预设**：把当前 Orchestrator + 执行器 + 阶段强度存为命名预设，一键应用到当前对话（只影响这一段对话），或删除预设；`/orchestrator` 命令同样能搜索并应用已保存的搭配。对话框底部折叠的 **高级设置** 可直接调整审查节奏与预算（逐项边界校验，越界由宿主以 `400` 拒绝），保存后下一轮即生效，无需改 YAML 重启。

模型元信息（推理强度、上下文窗口、图像支持）由 `model-catalogue.js` 统一解析：60s TTL 缓存、每模型 2s 超时、最多 6 个并发，模型菜单与 `orchestrator_models` 共用同一份结果。

## 兼容性

- **适配 DSH `0.4.*`**：`package.json` 的 `engines.dsh` 声明为 `^0.4.0-alpha.1`（覆盖 0.4.*）；v1.0.0 发布前复核时 npm 上最新 0.4.x 仍为 `0.4.0-alpha.1`（尚无 0.4.0 正式版），已在该安装上重跑 `npm test` 与 `compat:check`；仍在 DSH `0.3.*` 的安装请留在 `v0.7.1`。
- **Standard 清单对齐**：Orchestrator 预设补齐 0.4 新增的 `progress-updates`，移除已退役的 `workflow-ptc` / `tool-workflow` 与旧 `delegation` 分组。`npm run compat:check` 对照本机安装检查清单、分组路径、配置键、`dsh.client` 声明与 `engines.dsh`；`test/standard-plugins.json` 快照和每周 CI（`.github/workflows/compat.yml`）会在漂移时失败。
- **仅有的两处刻意差异**：预设末尾追加本插件的 `orchestrator` 运行时（只属于 Orchestrator 模式）；`tool-fs` 显式 `applyPatch: false`，执行器不加载 `apply_patch` 以省下工具说明的 Token，编辑统一走 `edit`。
- **Host 侧接口**：工具注册、`systemPrompt.section`、`llm.prepareCall`、`sessions`/`attachments`/`subagents` 服务与 `tools/execute`、`agent/pre-step`、`agent/turn-stopping`、`agent/inbox/inserted` 事件均按 DSH `0.4.0-alpha.1` 的签名验证；`tools/execute` 仍同时读取 `arguments` 与旧字段 `args`。

## 文档

- **[使用手册（中文）](docs/使用手册.md)**：安装、首次配置、界面导览、质量闸门与常见问题，面向日常使用者。
- **[User guide (English)](docs/USER_GUIDE.en.md)**：the English edition mirrors the Chinese manual chapter by chapter.
- [实现细节](docs/DETAIL.md)：模块职责、接口与数据流。
- [优化清单](docs/OPTIMIZATION.md)：第一轮 13 项优化建议的落地方案、验收标准与批次对照（已在 `0.2.1`–`0.3.0` 全部落地）。
- [后续规划清单（v0.5.1 – v0.6.1）](docs/ROADMAP-v0.6.md)：以 `v0.5.0` 为基线，覆盖缓存口径修正、截图去重、无缓存自适应线程、边界 Bug 修复与性能/面板升级。
- [规划清单（v0.6.4 – v0.7.1）](docs/ROADMAP-v0.7.md)：边界修复、性能收口、实测核验、按阶段模型、主备降级与搭配预设（20 项已全部落地）。
- [迭代拓展建议与排期（v0.7.2 – v1.0.0）](docs/ROADMAP-v0.8.md)：先以 `v0.7.2` 适配 DSH 0.4.*，再做安全加固、审查质量、成本可视与预算、协同扩展、正式版稳定化；共 22 项功能条目与 4 项兼容条目，含版本顺序。

## 验证

```bash
npm test                 # 单元与契约测试
npm run compat:check     # 对照本机安装的 DSH 自检预设清单与 engines.dsh
npm run build:client     # 从 client/*.js 重新生成 client.js（改动客户端源码后执行）
npm run check:client     # 校验 client.js 与 client/*.js 源码一致
```

## License

MIT
