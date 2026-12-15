/*
 * Orchestrator mode — browser half.
 *
 * Mirrors Antigravity's Orchestrator setting inside DSH with cohesive UI across
 * every entry point (before and during conversations):
 *
 *   1. `conversation.hero.options` — pill beside mode selector on blank home screen.
 *   2. `conversation.input.model.options` — native-styled "Orchestrator" row inside
 *      the composer's bottom-right model menu so users can assign an Orchestrator
 *      model for a single conversation (or set the default).
 *   3. `conversation.session.header.actions` — live pill in the session header.
 *   4. `/orchestrator` slash command via `commandUi`.
 *   5. `conversation.composer.dock` — live streaming progress & review status dock.
 *   6. `tool.call.toolview` — custom collapsible cards for `orchestrator_plan`,
 *      `orchestrator_decide`, and `orchestrator_review` (with PASS/FAIL badges).
 *   7. Right-Sidebar `编排` page — planner/executor seats, plan, checklist and
 *      step flow, registered through `sidebarRightTabs` (mirrors dsh-agy-link).
 */
window.__ModuleLoader__.load({
  id: '@fuyu1993/dsh-orchestrator-mode',
  factory(require) {
    const React = require('react')
    const ReactDOM = require('react-dom')
    const h = React.createElement
    const { useEffect, useMemo, useRef, useState } = React

    /** Right-Sidebar page identity, mirroring dsh-agy-link's orchestration tab. */
    const ORCH_TAB_ID = '@fuyu1993/dsh-orchestrator-mode/orchestration'
    const ORCH_TAB_KIND = 'orchestrator-mode/orchestration'
    const ORCH_TAB_RETRY_MS = 200
    const ORCH_TAB_MAX_RETRIES = 150
    const ORCH_POLL_LIVE_MS = 2_000
    // How long a finished review banner stays in the composer dock, and which
    // live statuses count as a finished banner.
    const DOCK_BANNER_MS = 15_000
    const TERMINAL_DOCK_STATUSES = new Set(['review_pass', 'review_fail', 'no_concerns', 'unavailable'])
    const ORCH_ROLE_KEYS = ['plan', 'decide', 'stall', 'review']
    // Client-side mirrors of the host's bounds, so a half-typed number is never
    // posted (the route would answer 400 and snap the field back mid-keystroke).
    const ADVANCED_INPUT_BOUNDS = {
      maxReviewRounds: [1, 10],
      maxCallsPerTask: [1, 200],
      diffMaxChars: [2000, 200000],
      timeoutSeconds: [10, 3600],
    }
    // Elements the dialog's Tab loop may land on. `tabindex="-1"` stays out so
    // the container itself never traps focus.
    const FOCUSABLE_SELECTOR = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    const ORCH_POLL_IDLE_MS = 8_000
    const ORCH_POLL_ERROR_MS = 15_000

    /** Read a Cordis service without letting an absent registry throw during load. */
    function serviceOf(target, name) {
      try {
        return target?.get?.(name)
      } catch {
        return undefined
      }
    }

    /** Browser timers when present (the vm tests stub window.setTimeout). */
    function setClientTimeout(callback, delay) {
      try {
        if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') return window.setTimeout(callback, delay)
      } catch {}
      return setTimeout(callback, delay)
    }

    function clearClientTimeout(handle) {
      try {
        if (typeof window !== 'undefined' && typeof window.clearTimeout === 'function') {
          window.clearTimeout(handle)
          return
        }
      } catch {}
      clearTimeout(handle)
    }

    function formatTokenCount(value) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '—'
      if (value < 1000) return String(Math.round(value))
      if (value < 1_000_000) return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)}k`
      return `${(value / 1_000_000).toFixed(1)}M`
    }

    function formatStepDuration(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return ''
      if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`
      const seconds = ms / 1000
      if (seconds < 60) return `${(Math.round(seconds * 10) / 10).toFixed(seconds < 10 ? 1 : 0)}s`
      const minutes = Math.floor(seconds / 60)
      return `${minutes}m ${String(Math.round(seconds % 60)).padStart(2, '0')}s`
    }

    function stepStateGlyph(state) {
      if (state === 'ACTIVE') return '◐'
      if (state === 'ERROR') return '✕'
      if (state === 'CANCELED') return '–'
      return '•'
    }

    function todoStateGlyph(state) {
      if (state === 'completed') return '✓'
      if (state === 'in_progress') return '▶'
      return '○'
    }

    const zh = typeof navigator !== 'undefined' && /^zh/i.test(navigator.language ?? '')
    const copy = zh
      ? {
          pickOrch: '选择 Orchestrator 模型',
          pickExec: '选择执行器模型',
          seat: 'Orchestrator',
          execSeat: '执行器',
          noneShort: '无',
          noneRow: '无（暂不使用 Orchestrator）',
          noneDesc: '不调用 Orchestrator，仅保留当前执行器与标准模式能力',
          title: 'Orchestrator 双模型设置',
          subtitle: '更强、更聪明的 Orchestrator 负责规划、设计决策与最终审查；更快、更实惠的执行器负责检索、编辑、构建与测试，用更少 Token 获得高质量输出。',
          tabOrch: 'Orchestrator 模型',
          tabOrchHint: '规划任务 · 设计决策 · 审查最终结果（建议顶尖模型）',
          tabExec: '执行器模型',
          tabExecHint: '检索 · 编辑 · 构建与测试（建议更快、更低成本模型）',
          execFollowNote: '执行器即当前对话的主运行模型，也可直接在右下角模型菜单的「模型」行中切换。此处修改默认只作用于当前对话；勾选「同时设为新对话默认」后，才会更新新对话的默认值。',
          execCurrentActive: '当前对话执行器',
          execResetRow: '跟随对话当前模型（不预设覆盖）',
          execResetDesc: '新建 Orchestrator 对话时沿用 DSH 默认模型，不自动切换',
          scopeDuring: '仅当前对话 · 不会影响其他对话',
          alsoDefault: '同时设为新对话默认',
          requireReviewLabel: '最终审查闸门',
          requireReviewHint: '修改文件后必须通过 orchestrator_review 才能结束回合',
          autoStallLabel: '连续报错自动介入',
          autoStallHint: '连续 2 次工具失败，或连续 3 次 Shell 命令失败（修改-测试循环）时由 Orchestrator 诊断卡点',
          searchPlaceholder: '搜索模型或提供方…',
          loading: '正在读取模型目录…',
          empty: '没有可用的模型路由。',
          noMatch: '没有匹配的模型。',
          error: '操作失败',
          refresh: '刷新模型',
          close: '关闭',
          effortLabel: '推理强度',
          visionBadge: '视觉',
          largeCtxBadge: '大窗口·高用量',
          sameModelHint: '当前 Orchestrator 与执行器使用相同模型；建议为 Orchestrator 选更强的顶尖模型，执行器选更快更实惠的模型。',
          spendLabel: '本任务 Orchestrator 用量',
          spendCalls: '次调用',
          spendInput: '输入',
          spendOutput: '输出',
          spendCached: '缓存',
          spendCacheWrite: '写缓存',
          spendElapsed: '耗时',
          thinkingLabel: '思考',
          cmdLabel: 'Orchestrator',
          cmdDesc: '为当前对话或默认配置指定 Orchestrator / 执行器模型',
          cmdAdvanced: '打开 Orchestrator & 执行器完整设置…',
          cmdAdvancedDetail: '同时配置 Orchestrator、执行器模型、推理强度与质量闸门',
          phasePlan: 'Orchestrator 规划任务中',
          phaseDecide: 'Orchestrator 设计决策中',
          phaseStall: 'Orchestrator 诊断卡点中',
          phaseReview: 'Orchestrator 最终审查中',
          waitedPrefix: '已等待',
          progressSuffix: '字',
          interruptHint: seconds => {
            const value = typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : 300
            const label = value % 60 === 0 ? `${value / 60} 分钟` : `${value} 秒`
            return `单次最长 ${label}，发送消息或点击停止可打断`
          },
          roleEffortsSection: '按阶段微调推理强度',
          roleEffortsHint: '默认全部继承主 Orchestrator 的推理强度；只在需要时覆盖单个阶段。',
          inheritEffort: '继承主模型',
          roleLabels: { plan: '规划 plan', decide: '决策 decide', stall: '卡点诊断 stall', review: '审查 review' },
          stopCall: '停止调用',
          resetReview: '重置审查会话',
          bypassGate: '本次放行',
          openPanel: '打开编排面板',
          openPanelDesc: '查看席位、计划、审查轨迹与用量，并提供停止调用 / 重置审查 / 本次放行',
          stallBadge: '卡点',
          fallbackBadge: '备用模型',
          profileNone: '选择已保存搭配…',
          profileApply: '应用',
          profileSave: '存为预设',
          profileDelete: '删除',
          profileNamePlaceholder: '预设名称',
          profilesHint: '预设只作用于当前对话，不会影响其他既有对话。',
          profilesGroup: '已保存搭配',
          advancedSection: '高级设置',
          advancedHint: '覆盖当前对话的审查节奏与预算，保存后立即生效。',
          advancedLabels: {
            maxReviewRounds: '最多审查轮次',
            maxCallsPerTask: '最多调用次数',
            diffMaxChars: 'Diff 字符预算',
            timeoutSeconds: '单次超时（秒）',
            reviewThread: '复核会话模式',
            incrementalReview: '只发增量 diff',
          },
          advancedThreadOptions: { auto: 'auto（默认）', always: 'always', off: 'off' },
          cacheTrendLabel: '缓存',
          cacheTrendSame: '较上轮持平',
          copySummary: '复制本轮摘要',
          copied: '已复制',
          copyFinding: '复制问题',
          noConcerns: 'Orchestrator 卡点检查：方向正常',
          reviewPassDock: 'Orchestrator 最终审查通过',
          reviewFailDock: 'Orchestrator 审查发现需修复问题',
          unavailableHint: 'Orchestrator 暂不可用',
          planToolTitle: 'Orchestrator 规划',
          decideToolTitle: 'Orchestrator 决策',
          reviewToolTitle: 'Orchestrator 审查',
          toolExpandedInput: '请求内容',
          toolExpandedOutput: 'Orchestrator 输出',
          verdictPass: 'PASS',
          verdictPassNotes: 'PASS WITH NOTES',
          verdictFail: 'FAIL',
          orchOpen: '编排',
          orchOpenTitle: '打开编排面板：规划者/执行者席位、计划、检查清单与步骤流',
          orchTab: '编排',
          orchLoading: '正在读取编排状态…',
          orchEmpty: '本轮还没有编排数据。',
          orchEmptyHint: '用 Orchestrator 模型发起一轮对话后，这里会显示规划者/执行者席位、计划、检查清单与步骤流。',
          orchUnavailable: '读取编排状态失败：当前宿主没有提供编排数据接口。这通常是插件已更新但 DSH 仍运行旧版本，请重启 DSH 后重试。',
          orchRetry: '重试',
          orchNoSession: '没有会话上下文。',
          orchInactiveMode: '编排面板仅在 Orchestrator 模式下可用。',
          seatPlanner: '规划者',
          seatExecutor: '执行者',
          seatUnset: '未选择',
          seatDisabled: '未启用',
          seatActive: '运行中',
          seatCalls: '次调用',
          tokenIn: '输入',
          tokenOut: '输出',
          seatsSection: '席位',
          planSection: '计划',
          planEmpty: '还没有计划。执行器调用 orchestrator_plan 后会显示在这里。',
          planExpand: (count) => `展开完整计划（${count} 行）`,
          planCollapse: '收起计划',
          checklistSection: '检查清单',
          checklistEmpty: '尚未创建检查清单（todo_write）。',
          stepsSection: '步骤流',
          stepsEmpty: '本轮还没有工具步骤。',
          stepsAll: '全部',
          stepsPlanner: '规划者步骤',
          stepsFailed: '失败步骤',
          stepsFilterEmpty: '没有符合条件的步骤。',
          openSettings: '点击打开 Orchestrator / 执行器设置',
          stepActive: '进行中',
          stepError: '失败',
          stepCanceled: '已取消',
          usageSection: '本轮用量',
          usageTask: '本任务 Orchestrator',
          reviewSection: '审查',
          reviewFindings: '问题',
          reviewNoFindings: '没有遗留问题。',
          reviewTrail: '审查轨迹',
          requirementsCheck: '需求核对',
          cacheUnreported: '缓存未上报',
          reviewModeThreaded: '多轮复核',
          reviewModeNoCache: '单轮 · 无缓存',
          reviewModeBudget: '单轮 · 超预算',
          reviewModeLongThread: '单轮 · 线程重建',
          reviewModeSingle: '单轮复核',
          decisionsSection: '设计决策',
          gateNeedsReview: '待审查',
          gateFailed: '闸门锁定',
          gatePassed: '已通过',
          gateLimitReached: '达上限放行',
          reviewPassShort: '审查通过',
          reviewNotesShort: '通过·有备注',
          reviewFailShort: '审查未通过',
          reviewUnavailableShort: '审查不可用',
          modeStandard: '标准模式',
          modeOrchestrator: 'Orchestrator 模式',
          turnPrefix: '第',
          turnSuffix: '轮',
          runningCount: (count) => `${count} 运行中`,
          idle: '空闲',
          openPanel: '打开编排面板',
        }
      : {
          pickOrch: 'Choose Orchestrator',
          pickExec: 'Choose Executor',
          seat: 'Orchestrator',
          execSeat: 'Executor',
          noneShort: 'None',
          noneRow: 'None (disable Orchestrator)',
          noneDesc: 'Keep Standard capabilities without calling an Orchestrator model',
          title: 'Orchestrator dual-model settings',
          subtitle: 'Pair a stronger Orchestrator model (planning, design decisions, final review) with a faster, lower-cost Executor model (search, edit, build, test) for high quality with fewer tokens.',
          tabOrch: 'Orchestrator model',
          tabOrchHint: 'Task planning · design decisions · final review (top-tier model recommended)',
          tabExec: 'Executor model',
          tabExecHint: 'Search · edit · build & test (faster, lower-cost model recommended)',
          execFollowNote: 'The Executor runs the active conversation loop and can also be switched from the native Model row in the model menu. Picking here affects this chat only; tick "Also set as default for new chats" to change the default new chats start from.',
          execCurrentActive: 'Active session Executor',
          execResetRow: 'Follow DSH default model (no auto-switch)',
          execResetDesc: 'Keep the default DSH model when opening new Orchestrator chats',
          scopeDuring: 'This chat only · other chats keep their own model',
          alsoDefault: 'Also set as default for new chats',
          requireReviewLabel: 'Final review gate',
          requireReviewHint: 'Require passing orchestrator_review before completing edited turns',
          autoStallLabel: 'Auto stall intervention',
          autoStallHint: 'Intervene after 2 consecutive tool failures, or 3 consecutive failing shell commands (edit-test loop)',
          searchPlaceholder: 'Search models or providers…',
          loading: 'Loading model directory…',
          empty: 'No model routes are available.',
          noMatch: 'No matching models.',
          error: 'Action failed',
          refresh: 'Refresh',
          close: 'Close',
          effortLabel: 'Effort',
          visionBadge: 'Vision',
          largeCtxBadge: 'Large ctx·higher cost',
          sameModelHint: 'Orchestrator and Executor use the same model. Pairing a stronger Orchestrator with a faster, cheaper Executor yields better quality per token.',
          spendLabel: 'Orchestrator spend (this task)',
          spendCalls: 'calls',
          spendInput: 'in',
          spendOutput: 'out',
          spendCached: 'cached',
          spendCacheWrite: 'cache-write',
          spendElapsed: 'took',
          thinkingLabel: 'thinking',
          cmdLabel: 'Orchestrator',
          cmdDesc: 'Set Orchestrator / Executor models for this chat or globally',
          cmdAdvanced: 'Open Orchestrator & Executor settings…',
          cmdAdvancedDetail: 'Configure Orchestrator, Executor, reasoning effort, and quality gate',
          phasePlan: 'Orchestrator planning',
          phaseDecide: 'Orchestrator deciding',
          phaseStall: 'Orchestrator checking stall',
          phaseReview: 'Orchestrator reviewing',
          waitedPrefix: 'waiting',
          progressSuffix: ' chars',
          interruptHint: seconds => {
            const value = typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : 300
            const label = value % 60 === 0 ? `${value / 60} min` : `${value} s`
            return `up to ${label}; send a message or stop to interrupt`
          },
          roleEffortsSection: 'Per-stage reasoning effort',
          roleEffortsHint: 'Every stage inherits the main Orchestrator effort by default; override only the stages you need.',
          inheritEffort: 'Inherit',
          roleLabels: { plan: 'Plan', decide: 'Decide', stall: 'Stall check', review: 'Review' },
          stopCall: 'Stop call',
          resetReview: 'Reset review session',
          bypassGate: 'Allow once',
          openPanel: 'Open orchestration panel',
          openPanelDesc: 'Seats, plan, review trail and spend, plus stop / reset review / allow once',
          stallBadge: 'Stall',
          fallbackBadge: 'Fallback',
          profileNone: 'Pick a saved pairing…',
          profileApply: 'Apply',
          profileSave: 'Save pairing',
          profileDelete: 'Delete',
          profileNamePlaceholder: 'Pairing name',
          profilesHint: 'A pairing applies to this chat only.',
          profilesGroup: 'Saved pairings',
          advancedSection: 'Advanced settings',
          advancedHint: 'Overrides review cadence and budgets for this chat; saved changes apply immediately.',
          advancedLabels: {
            maxReviewRounds: 'Max review rounds',
            maxCallsPerTask: 'Max calls per task',
            diffMaxChars: 'Diff char budget',
            timeoutSeconds: 'Call timeout (s)',
            reviewThread: 'Review thread mode',
            incrementalReview: 'Incremental diff only',
          },
          advancedThreadOptions: { auto: 'auto (default)', always: 'always', off: 'off' },
          cacheTrendLabel: 'cache',
          cacheTrendSame: 'same as previous',
          copySummary: 'Copy round summary',
          copied: 'Copied',
          copyFinding: 'Copy finding',
          noConcerns: 'Orchestrator stall check: on track',
          reviewPassDock: 'Orchestrator final review passed',
          reviewFailDock: 'Orchestrator review requested fixes',
          unavailableHint: 'Orchestrator unavailable',
          planToolTitle: 'Orchestrator plan',
          decideToolTitle: 'Orchestrator decision',
          reviewToolTitle: 'Orchestrator review',
          toolExpandedInput: 'Request',
          toolExpandedOutput: 'Orchestrator output',
          verdictPass: 'PASS',
          verdictPassNotes: 'PASS WITH NOTES',
          verdictFail: 'FAIL',
          orchOpen: 'Orchestration',
          orchOpenTitle: 'Open the orchestration panel: planner/executor seats, plan, checklist and step flow',
          orchTab: 'Orchestration',
          orchLoading: 'Loading orchestration…',
          orchEmpty: 'No orchestration data this turn yet.',
          orchEmptyHint: 'Start a turn with an Orchestrator model and this page shows the planner/executor seats, plan, checklist and step flow.',
          orchUnavailable: 'Could not read orchestration state: this host does not serve the orchestration route. This usually means the plugin was updated while DSH is still running an older host build; restart DSH and retry.',
          orchRetry: 'Retry',
          orchNoSession: 'No session context.',
          orchInactiveMode: 'The orchestration panel is only available in Orchestrator mode.',
          seatPlanner: 'Planner',
          seatExecutor: 'Executor',
          seatUnset: 'Not set',
          seatDisabled: 'Disabled',
          seatActive: 'Active',
          seatCalls: 'calls',
          tokenIn: 'in',
          tokenOut: 'out',
          seatsSection: 'Seats',
          planSection: 'Plan',
          planEmpty: 'No plan yet. It appears here after the Executor calls orchestrator_plan.',
          planExpand: (count) => `Expand full plan (${count} lines)`,
          planCollapse: 'Collapse plan',
          checklistSection: 'Checklist',
          checklistEmpty: 'No checklist yet (todo_write).',
          stepsSection: 'Step flow',
          stepsEmpty: 'No tool steps this turn yet.',
          stepsAll: 'All',
          stepsPlanner: 'Planner steps',
          stepsFailed: 'Failed steps',
          stepsFilterEmpty: 'No steps match this filter.',
          openSettings: 'Open the Orchestrator / Executor settings',
          stepActive: 'running',
          stepError: 'error',
          stepCanceled: 'canceled',
          usageSection: 'This turn',
          usageTask: 'Task Orchestrator',
          reviewSection: 'Review',
          reviewFindings: 'Findings',
          reviewNoFindings: 'No outstanding findings.',
          reviewTrail: 'Review trail',
          requirementsCheck: 'Requirements',
          cacheUnreported: 'cache not reported',
          reviewModeThreaded: 'Threaded',
          reviewModeNoCache: 'Single · no cache',
          reviewModeBudget: 'Single · budget',
          reviewModeLongThread: 'Single · rebuilt thread',
          reviewModeSingle: 'Single',
          decisionsSection: 'Design decisions',
          gateNeedsReview: 'Needs review',
          gateFailed: 'Gate locked',
          gatePassed: 'Passed',
          gateLimitReached: 'Limit reached',
          reviewPassShort: 'Review passed',
          reviewNotesShort: 'Passed with notes',
          reviewFailShort: 'Review failed',
          reviewUnavailableShort: 'Review unavailable',
          modeStandard: 'Standard mode',
          modeOrchestrator: 'Orchestrator mode',
          turnPrefix: 'Turn',
          turnSuffix: '',
          runningCount: (count) => `${count} running`,
          idle: 'idle',
          openPanel: 'Open orchestration panel',
        }

    const css = `
      .dsh-orch-pill{display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 10px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.28));background:var(--dsw-alias-bg-overlay,transparent);color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:12px;line-height:1;cursor:pointer;white-space:nowrap;max-width:290px;transition:background-color .12s,border-color .12s}
      .dsh-orch-pill:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}
      .dsh-orch-pill:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#2ea8fb);outline-offset:2px}
      .dsh-orch-pill[data-empty=true]{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2ea8fb) 45%,var(--dsw-alias-border-l2,rgba(127,127,127,.28)));color:var(--dsw-alias-state-business-primary,#2ea8fb)}
      .dsh-orch-pill[data-running=true]{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2ea8fb) 55%,transparent)}
      .dsh-orch-pill-name{overflow:hidden;text-overflow:ellipsis}
      .dsh-orch-pill-tag{font-size:10px;padding:1px 6px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2ea8fb) 13%,transparent);color:var(--dsw-alias-state-business-primary,#2ea8fb);flex:none}
      .dsh-orch-dot{width:6px;height:6px;border-radius:999px;background:var(--dsw-alias-state-business-primary,#2ea8fb);flex:none;animation:dsh-orch-pulse 1.2s ease-in-out infinite}
      @keyframes dsh-orch-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.35;transform:scale(.82)}}

      .dsh-orch-menu-cell{box-sizing:border-box;border-radius:var(--dsw-radius-md,8px);width:auto;min-width:100%;height:34px;color:var(--dsw-alias-label-primary,inherit);cursor:pointer;text-align:left;background:0 0;border:none;outline:none;align-items:center;gap:6px;padding:0 8px;font:inherit;font-size:13px;line-height:20px;display:flex}
      .dsh-orch-menu-cell:hover,.dsh-orch-menu-cell:focus-visible{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}
      .dsh-orch-menu-cell:disabled{opacity:.5;cursor:default}
      .dsh-orch-menu-label{white-space:nowrap;flex:none}
      .dsh-orch-menu-val{text-overflow:ellipsis;white-space:nowrap;text-align:right;min-width:0;color:var(--dsw-alias-label-tertiary,#888);flex:auto;overflow:hidden;font-size:12px}
      .dsh-orch-menu-chev{width:12px;height:12px;color:var(--dsw-alias-menu-icon,var(--dsw-alias-label-tertiary,#888));flex:none}

      .dsh-orch-dock{display:flex;align-items:center;gap:8px;padding:6px 12px;margin-bottom:6px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.22));background:var(--dsw-alias-bg-module-platform,rgba(127,127,127,.06));font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#666)}
      .dsh-orch-dock[data-state=fail]{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d33) 45%,transparent);color:var(--dsw-alias-state-error-primary,#d33)}
      .dsh-orch-dock[data-state=pass]{border-color:color-mix(in srgb,#16a34a 45%,transparent);color:#15803d}
      .dsh-orch-dock-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .dsh-orch-dock-close{border:0;background:transparent;color:inherit;cursor:pointer;font-size:14px;padding:0 4px;border-radius:6px;opacity:.75}
      .dsh-orch-dock-close:hover{opacity:1;background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}

      .dsh-orch-overlay{position:fixed;inset:0;z-index:9999;display:grid;place-items:center;background:rgba(0,0,0,.38);padding:16px}
      .dsh-orch-dialog{width:min(560px,calc(100vw - 32px));max-height:min(84vh,720px);display:flex;flex-direction:column;overflow:hidden;border-radius:16px;background:var(--dsw-alias-bg-module-platform,#fff);color:var(--dsw-alias-label-primary,#111);box-shadow:0 24px 64px rgba(0,0,0,.32);border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.22))}
      .dsh-orch-head{display:flex;align-items:flex-start;gap:12px;padding:18px 20px 12px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.12))}
      .dsh-orch-head h2{margin:0;font-size:16px;font-weight:600;line-height:22px}
      .dsh-orch-head p{margin:4px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#666)}
      .dsh-orch-close{margin-left:auto;border:0;background:transparent;color:var(--dsw-alias-label-secondary,#666);font-size:18px;line-height:24px;cursor:pointer;border-radius:8px;padding:0 6px}
      .dsh-orch-close:hover,.dsh-orch-close:focus-visible{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));outline:none}

      .dsh-orch-tabs{display:grid;grid-template-columns:1fr 1fr;gap:8px;padding:10px 20px 0}
      .dsh-orch-tab{border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.22));background:transparent;color:inherit;border-radius:10px;padding:8px 10px;text-align:left;cursor:pointer;display:flex;flex-direction:column;gap:2px;transition:border-color .12s,background-color .12s}
      .dsh-orch-tab[aria-selected=true]{border-color:var(--dsw-alias-state-business-primary,#2ea8fb);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2ea8fb) 8%,transparent)}
      .dsh-orch-tab-title{font-size:12px;font-weight:600;display:flex;align-items:center;justify-content:space-between;gap:6px}
      .dsh-orch-tab-val{font-size:11px;font-weight:500;color:var(--dsw-alias-state-business-primary,#2ea8fb);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:130px}
      .dsh-orch-tab-sub{font-size:11px;color:var(--dsw-alias-label-tertiary,#888);line-height:15px}

      .dsh-orch-controls{padding:10px 20px;display:flex;flex-direction:column;gap:8px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.12));background:var(--dsw-alias-bg-base,transparent)}
      .dsh-orch-scope{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;font-size:12px;color:var(--dsw-alias-label-secondary,#666)}
      .dsh-orch-checklabel{display:inline-flex;align-items:center;gap:6px;cursor:pointer;color:var(--dsw-alias-label-primary,inherit);user-select:none;font-size:12px}
      .dsh-orch-toggles{display:flex;align-items:center;gap:14px;flex-wrap:wrap}
      .dsh-orch-roles{display:flex;flex-direction:column;gap:6px;margin-top:8px}
      .dsh-orch-roles-toggle{align-self:flex-start;background:none;border:none;padding:0;cursor:pointer;font:inherit;font-size:12px;color:var(--dsw-alias-label-secondary,#666)}
      .dsh-orch-roles-toggle:hover{color:var(--dsw-alias-label-primary,#222)}
      .dsh-orch-roles-body{display:flex;flex-direction:column;gap:6px;padding:8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.14));background:var(--dsw-alias-bg-module-platform,rgba(127,127,127,.04))}
      .dsh-orch-role-row{display:flex;align-items:center;justify-content:space-between;gap:10px;font-size:12px}
      .dsh-orch-role-select{font:inherit;font-size:12px;padding:2px 6px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.2));background:var(--dsw-alias-bg-module-platform,#fff);color:inherit}
      .dsh-orch-sec-actions{display:flex;align-items:center;gap:6px;margin-left:auto}
      .dsh-orch-mini{font:inherit;font-size:11px;padding:2px 7px;border-radius:6px;cursor:pointer;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.24));background:transparent;color:var(--dsw-alias-label-secondary,#555)}
      .dsh-orch-mini:hover{color:var(--dsw-alias-label-primary,#222);border-color:var(--dsw-alias-border-l2,rgba(127,127,127,.4))}
      .dsh-orch-profiles{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 0;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.14))}
      .dsh-orch-copy{font:inherit;font-size:11px;padding:2px 7px;border-radius:6px;cursor:pointer;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.24));background:transparent;color:var(--dsw-alias-label-secondary,#555)}
      .dsh-orch-copy:hover{color:var(--dsw-alias-label-primary,#222)}
      .dsh-orch-profile-select{font:inherit;font-size:12px;padding:2px 6px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.2));background:var(--dsw-alias-bg-module-platform,#fff);color:inherit;max-width:180px}
      .dsh-orch-profile-name{font:inherit;font-size:12px;padding:2px 6px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.2));background:transparent;color:inherit;width:130px}
      .dsh-orch-hint{font-size:11px;color:var(--dsw-alias-label-tertiary,#888);line-height:16px}
      .dsh-orch-warn{font-size:11px;line-height:16px;color:var(--dsw-alias-state-warning-primary,#b45309)}
      .dsh-orch-spend{font-size:11px;color:var(--dsw-alias-label-tertiary,#888);line-height:16px}

      .dsh-orch-search-wrap{padding:10px 20px 6px}
      .dsh-orch-search{width:100%;box-sizing:border-box;border-radius:9px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25));background:var(--dsw-alias-bg-base,transparent);color:inherit;padding:7px 10px;font:inherit;font-size:13px;outline:none}
      .dsh-orch-search:focus{border-color:var(--dsw-alias-state-business-primary,#2ea8fb)}

      .dsh-orch-list{flex:1;overflow:auto;padding:4px 0 8px}
      .dsh-orch-status{padding:10px 20px;font-size:12px;color:var(--dsw-alias-label-secondary,#666)}
      .dsh-orch-error{padding:6px 20px;font-size:12px;color:var(--dsw-alias-state-error-primary,#d33)}
      .dsh-orch-group{padding:4px 0 6px}
      .dsh-orch-group h3{margin:0;padding:6px 20px 4px;font-size:11px;font-weight:600;letter-spacing:.02em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary,#888)}
      .dsh-orch-row{display:flex;align-items:center;gap:10px;width:100%;border:0;background:transparent;color:inherit;text-align:left;padding:8px 20px;font:inherit;font-size:13px;line-height:18px;cursor:pointer}
      .dsh-orch-row:hover,.dsh-orch-row:focus-visible{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1));outline:none}
      .dsh-orch-row[aria-current=true]{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2ea8fb) 7%,transparent)}
      .dsh-orch-row-main{display:flex;flex-direction:column;min-width:0;flex:1}
      .dsh-orch-row-top{display:flex;align-items:center;gap:6px;min-width:0}
      .dsh-orch-row-name{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .dsh-orch-row[aria-current=true] .dsh-orch-row-name{font-weight:600}
      .dsh-orch-badge{font-size:10px;padding:1px 5px;border-radius:5px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25));color:var(--dsw-alias-label-secondary,#666);flex:none}
      .dsh-orch-badge[data-warn=true]{border-color:color-mix(in srgb,#d97706 45%,transparent);color:#b45309}
      .dsh-orch-badge[data-verdict=pass]{border-color:color-mix(in srgb,#16a34a 50%,transparent);color:#15803d;font-weight:600}
      .dsh-orch-badge[data-verdict=fail]{border-color:color-mix(in srgb,#dc2626 50%,transparent);color:#dc2626;font-weight:600}
      .dsh-orch-id{font-size:11px;color:var(--dsw-alias-label-tertiary,#888);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .dsh-orch-check{margin-left:auto;color:var(--dsw-alias-state-business-primary,#2ea8fb);font-size:13px;font-weight:700;flex:none}
      .dsh-orch-efforts{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:4px 20px 8px 20px}
      .dsh-orch-efforts-lbl{font-size:11px;color:var(--dsw-alias-label-tertiary,#888)}
      .dsh-orch-effort-btn{border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25));background:transparent;color:inherit;border-radius:999px;padding:2px 9px;font:inherit;font-size:11px;cursor:pointer}
      .dsh-orch-effort-btn[aria-pressed=true]{border-color:var(--dsw-alias-state-business-primary,#2ea8fb);color:var(--dsw-alias-state-business-primary,#2ea8fb);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2ea8fb) 12%,transparent);font-weight:600}

      .dsh-orch-tool{margin:2px 0;border-radius:10px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.18));background:var(--dsw-alias-bg-module-platform,transparent);font-size:12px;line-height:18px}
      .dsh-orch-tool-head{display:flex;align-items:center;gap:8px;width:100%;border:0;background:transparent;color:inherit;text-align:left;padding:7px 11px;font:inherit;cursor:pointer;border-radius:10px}
      .dsh-orch-tool-head:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.08))}
      .dsh-orch-tool-title{font-weight:600;color:var(--dsw-alias-label-primary,inherit);flex:none}
      .dsh-orch-tool-meta{color:var(--dsw-alias-label-secondary,#666);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:0}
      .dsh-orch-tool-body{padding:8px 12px 10px;border-top:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.12));display:flex;flex-direction:column;gap:8px}
      .dsh-orch-tool-sec{font-size:11px;font-weight:600;color:var(--dsw-alias-label-tertiary,#888);margin-bottom:2px}
      .dsh-orch-tool-pre{margin:0;white-space:pre-wrap;word-break:break-word;font-size:12px;line-height:19px;color:var(--dsw-alias-label-primary,inherit)}

      .dsh-orch-foot{display:flex;align-items:center;justify-content:flex-end;gap:8px;padding:10px 20px 14px;border-top:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.12))}
      .dsh-orch-btn{border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3));background:transparent;color:inherit;border-radius:9px;padding:6px 12px;font:inherit;font-size:12px;cursor:pointer}
      .dsh-orch-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1))}

      .dsh-orch-pill-compact{height:24px;padding:0 8px;font-size:11px;gap:5px}
      .dsh-orch-open-glyph{color:var(--dsw-alias-state-business-primary,#2ea8fb);font-size:11px;line-height:1;flex:none}
.dsh-orch-tab-chip{display:inline-flex;align-items:center;gap:5px;font-size:12px;line-height:1;white-space:nowrap}

      .dsh-orch-panel{display:flex;flex-direction:column;height:100%;overflow-y:auto;color:var(--dsw-alias-label-primary,inherit);font-size:12px;line-height:1.5}
      .dsh-orch-panel-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:9px 12px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.14));background:var(--dsw-alias-bg-base,var(--dsw-alias-bg-module-platform,transparent));position:sticky;top:0;z-index:2}
      .dsh-orch-panel-title{font-weight:600;font-size:13px}
      .dsh-orch-panel-meta{margin-left:auto;display:flex;align-items:center;gap:8px;color:var(--dsw-alias-label-tertiary,#888);font-size:11px;white-space:nowrap}
      .dsh-orch-live-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-tertiary,#888);flex:none}
      .dsh-orch-live-dot[data-live=true]{background:#10b981;box-shadow:0 0 0 3px color-mix(in srgb,#10b981 18%,transparent)}
      .dsh-orch-chip{display:inline-flex;align-items:center;height:16px;padding:0 6px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25));color:var(--dsw-alias-label-secondary,#666);font-size:10px;font-weight:600;line-height:16px;white-space:nowrap}
      .dsh-orch-chip[data-tone=planner]{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2ea8fb) 55%,transparent);color:var(--dsw-alias-state-business-primary,#2ea8fb)}
      .dsh-orch-chip[data-tone=pass]{border-color:color-mix(in srgb,#16a34a 55%,transparent);color:#15803d}
      .dsh-orch-chip[data-tone=fail]{border-color:color-mix(in srgb,#dc2626 55%,transparent);color:#dc2626}
      .dsh-orch-chip[data-tone=muted]{opacity:.8}

      .dsh-orch-sec{display:flex;flex-direction:column;gap:6px;padding:10px 12px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.12))}
      .dsh-orch-sec-head{display:flex;align-items:center;gap:8px;color:var(--dsw-alias-label-tertiary,#888);font-size:11px;letter-spacing:.06em;text-transform:uppercase}
      .dsh-orch-sec-head b{font-weight:600}
      .dsh-orch-sec-count{margin-left:auto;color:var(--dsw-alias-label-tertiary,#888);font-size:10px;letter-spacing:0;text-transform:none}

      .dsh-orch-seat{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:6px 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.16));background:var(--dsw-alias-bg-module-platform,rgba(127,127,127,.05));border-left:3px solid var(--dsw-alias-label-tertiary,#888)}
      .dsh-orch-seat[data-role=planner]{border-left-color:var(--dsw-alias-state-business-primary,#2ea8fb)}
      .dsh-orch-seat[data-role=executor]{border-left-color:#10b981}
      .dsh-orch-seat[data-active=true]{box-shadow:0 0 0 1px color-mix(in srgb,var(--dsw-alias-state-business-primary,#2ea8fb) 35%,transparent)}
      .dsh-orch-seat[data-clickable=true]{cursor:pointer}
      .dsh-orch-seat[data-clickable=true]:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1))}
      .dsh-orch-seat[data-clickable=true]:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#2ea8fb);outline-offset:2px}
      .dsh-orch-seat-chip{display:inline-flex;align-items:center;height:16px;padding:0 6px;border-radius:8px;color:#fff;font-size:10px;font-weight:700;line-height:16px;white-space:nowrap;flex:none}
      .dsh-orch-seat-chip[data-role=planner]{background:var(--dsw-alias-state-business-primary,#2ea8fb)}
      .dsh-orch-seat-chip[data-role=executor]{background:#10b981}
      .dsh-orch-seat-model{min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;font-size:12px;color:var(--dsw-alias-label-primary,inherit)}
      .dsh-orch-seat-effort{display:inline-flex;align-items:center;height:15px;padding:0 5px;border-radius:7px;background:color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 14%,transparent);color:var(--dsw-alias-label-secondary,#666);font-size:10px;line-height:15px;flex:none}
      .dsh-orch-seat-meta{margin-left:auto;display:flex;align-items:center;gap:8px;color:var(--dsw-alias-label-tertiary,#888);font-size:11px;white-space:nowrap}
      .dsh-orch-seat-live{color:#10b981;font-size:10px;font-weight:700;white-space:nowrap}

      .dsh-orch-plan{margin:0;padding:6px 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.16));background:var(--dsw-alias-bg-module-platform,rgba(127,127,127,.05));word-break:break-word;font-size:12px;line-height:1.55;max-height:92px;overflow:hidden}
      .dsh-orch-plan[data-open=true]{max-height:440px;overflow:auto}
      .dsh-orch-md-h{font-weight:600;font-size:12px;margin:4px 0 1px}
      .dsh-orch-md-h[data-level="1"]{font-size:13px}
      .dsh-orch-md-p{margin:1px 0}
      .dsh-orch-md-li{display:flex;gap:5px;align-items:baseline;margin:1px 0}
      .dsh-orch-md-marker{flex:none;min-width:12px;color:var(--dsw-alias-label-tertiary,#888);font-size:11px;text-align:right}
      .dsh-orch-md-li-text{min-width:0}
      .dsh-orch-md-code{padding:0 3px;border-radius:3px;background:color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 14%,transparent);font-family:ui-monospace,monospace;font-size:11px}
      .dsh-orch-md-pre{margin:3px 0;padding:4px 6px;border-radius:6px;background:color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 9%,transparent);font-family:ui-monospace,monospace;font-size:11px;line-height:1.45;white-space:pre-wrap;overflow:auto;max-height:160px}
      .dsh-orch-plan-link{align-self:flex-start;border:0;background:transparent;color:var(--dsw-alias-state-business-primary,#2ea8fb);font:inherit;font-size:11px;cursor:pointer;padding:0}
      .dsh-orch-plan-link:hover{text-decoration:underline}

      .dsh-orch-review-summary{margin:0;color:var(--dsw-alias-label-secondary,#666);font-size:12px;line-height:1.55;word-break:break-word}
      .dsh-orch-review-trail{display:flex;flex-wrap:wrap;gap:4px;align-items:center;margin:2px 0 4px}
      .dsh-orch-review-round{display:inline-flex;align-items:center;gap:4px;height:18px;padding:0 6px;border-radius:9px;font-size:10px;line-height:18px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3));color:var(--dsw-alias-label-secondary,#666);background:transparent;cursor:pointer;font-family:inherit}
      .dsh-orch-review-round[data-selected=true]{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2ea8fb) 14%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2ea8fb) 55%,transparent);color:var(--dsw-alias-state-business-primary,#2ea8fb)}
      .dsh-orch-review-round[data-tone=fail]{border-color:color-mix(in srgb,#dc2626 45%,transparent);color:#dc2626}
      .dsh-orch-review-round[data-tone=pass]{border-color:color-mix(in srgb,#16a34a 45%,transparent);color:#15803d}
      .dsh-orch-req-head{font-size:11px;color:var(--dsw-alias-label-secondary,#666);margin:2px 0 3px}
      .dsh-orch-req{display:flex;gap:6px;align-items:baseline;font-size:12px;line-height:1.5}
      .dsh-orch-req-sev{flex:none;display:inline-flex;align-items:center;height:16px;padding:0 5px;border-radius:7px;font-size:10px;font-weight:700;line-height:16px;text-transform:uppercase;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3));color:var(--dsw-alias-label-secondary,#666)}
      .dsh-orch-req-sev[data-sev=missing]{border-color:color-mix(in srgb,#dc2626 55%,transparent);color:#dc2626}
      .dsh-orch-req-sev[data-sev=partial]{border-color:color-mix(in srgb,#d97706 55%,transparent);color:#b45309}
      .dsh-orch-req-text{min-width:0;word-break:break-word}
      .dsh-orch-req-evidence{color:var(--dsw-alias-label-tertiary,#888)}
      .dsh-orch-finding{display:flex;gap:6px;align-items:baseline;font-size:12px;line-height:1.5}
      .dsh-orch-finding-sev{flex:none;display:inline-flex;align-items:center;height:16px;padding:0 5px;border-radius:7px;font-size:10px;font-weight:700;line-height:16px;text-transform:uppercase;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3));color:var(--dsw-alias-label-secondary,#666)}
      .dsh-orch-finding-sev[data-sev=blocker],.dsh-orch-finding-sev[data-sev=major]{border-color:color-mix(in srgb,#dc2626 55%,transparent);color:#dc2626}
      .dsh-orch-finding-sev[data-sev=minor]{border-color:color-mix(in srgb,#d97706 55%,transparent);color:#b45309}
      .dsh-orch-finding-text{min-width:0;word-break:break-word}
      .dsh-orch-finding-loc{color:var(--dsw-alias-label-tertiary,#888);font-family:ui-monospace,monospace;font-size:11px}
      .dsh-orch-decision{display:flex;flex-direction:column;gap:1px;padding:5px 7px;border-radius:7px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.14));background:var(--dsw-alias-bg-module-platform,rgba(127,127,127,.04))}
      .dsh-orch-decision-q{font-size:11px;font-weight:600;color:var(--dsw-alias-label-secondary,#666);word-break:break-word}
      .dsh-orch-decision-text{font-size:12px;line-height:1.5;word-break:break-word}

      .dsh-orch-todo{display:flex;gap:6px;align-items:baseline;font-size:12px}
      .dsh-orch-todo-glyph{width:12px;flex:0 0 12px;font-weight:700;text-align:center}
      .dsh-orch-todo[data-state=completed]{color:var(--dsw-alias-label-tertiary,#888)}
      .dsh-orch-todo[data-state=completed] .dsh-orch-todo-text{text-decoration:line-through}
      .dsh-orch-todo[data-state=in_progress] .dsh-orch-todo-glyph{color:var(--dsw-alias-state-business-primary,#2ea8fb)}
      .dsh-orch-todo[data-state=completed] .dsh-orch-todo-glyph{color:#10b981}
      .dsh-orch-todo-text{min-width:0;word-break:break-word}

      .dsh-orch-step{display:flex;flex-wrap:wrap;gap:6px;align-items:baseline;padding:3px 0;border-bottom:1px dashed var(--dsw-alias-border-l1,rgba(127,127,127,.12));min-width:0}
      .dsh-orch-step:last-child{border-bottom:0}
      .dsh-orch-step[data-state=CANCELED]{opacity:.55}
      .dsh-orch-step-dot{width:8px;flex:0 0 8px;text-align:center;font-weight:700}
      .dsh-orch-step[data-seat=planner] .dsh-orch-step-dot{color:var(--dsw-alias-state-business-primary,#2ea8fb)}
      .dsh-orch-step[data-seat=executor] .dsh-orch-step-dot{color:#10b981}
      .dsh-orch-step-tool{font-family:ui-monospace,monospace;font-size:11px;white-space:nowrap;color:var(--dsw-alias-label-primary,inherit);flex:none;max-width:46%;overflow:hidden;text-overflow:ellipsis}
      .dsh-orch-step[data-state=ERROR] .dsh-orch-step-tool{color:#dc2626}
      .dsh-orch-step[data-clickable=true]{cursor:pointer}
      .dsh-orch-step[data-clickable=true]:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.08))}
      .dsh-orch-step-detail{flex-basis:100%;margin:2px 0 2px 14px;color:var(--dsw-alias-label-secondary,#666);font-size:11px;line-height:1.5;white-space:pre-wrap;word-break:break-word}
      .dsh-orch-filters{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
      .dsh-orch-filter{border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.28));background:transparent;color:inherit;border-radius:999px;padding:1px 8px;font:inherit;font-size:11px;cursor:pointer}
      .dsh-orch-filter[aria-pressed=true]{border-color:var(--dsw-alias-state-business-primary,#2ea8fb);color:var(--dsw-alias-state-business-primary,#2ea8fb)}
      .dsh-orch-step-brief{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary,#666);font-size:11px}
      .dsh-orch-step-dur{flex:none;white-space:nowrap;color:var(--dsw-alias-label-tertiary,#888);font-size:11px}
      .dsh-orch-step-dur[data-live=true]{color:var(--dsw-alias-state-business-primary,#2ea8fb)}

      .dsh-orch-panel-status{padding:16px 12px;color:var(--dsw-alias-label-secondary,#666);font-size:12px;line-height:1.65}
      .dsh-orch-panel-foot{display:flex;flex-direction:column;gap:2px;padding:10px 12px 14px;color:var(--dsw-alias-label-tertiary,#888);font-size:11px;line-height:1.6}
      .dsh-orch-panel-foot b{font-weight:600;color:var(--dsw-alias-label-secondary,#666)}
    `

    function OrchestratorGlyph(props) {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: 15,
        height: 15,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        ...props,
      },
      h('circle', { cx: 8, cy: 3.5, r: 2 }),
      h('circle', { cx: 3.75, cy: 12.25, r: 1.75 }),
      h('circle', { cx: 12.25, cy: 12.25, r: 1.75 }),
      h('path', { d: 'M6.8 5.2L4.6 10.6M9.2 5.2L11.4 10.6M5.5 12.25h5' }))
    }

    function ChevronRight(props) {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: 12,
        height: 12,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.7,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        ...props,
      }, h('path', { d: 'M6 3.5L10.5 8L6 12.5' }))
    }

    function formatContext(ctxWin) {
      if (typeof ctxWin !== 'number' || !Number.isFinite(ctxWin) || ctxWin <= 0) return undefined
      if (ctxWin >= 1_000_000) return `${Math.round(ctxWin / 100_000) / 10}M`
      return `${Math.round(ctxWin / 1000)}K`
    }

    function totalInputOfLedger(usage) {
      if (usage === undefined || usage === null) return 0
      const input = typeof usage.input === 'number' && Number.isFinite(usage.input) && usage.input > 0 ? usage.input : 0
      const cached = typeof usage.cached === 'number' && Number.isFinite(usage.cached) && usage.cached > 0 ? usage.cached : 0
      const cacheWrite = typeof usage.cacheWrite === 'number' && Number.isFinite(usage.cacheWrite) && usage.cacheWrite > 0 ? usage.cacheWrite : 0
      return input + cached + cacheWrite
    }

    function cacheHitRateOf(usage, totalInput, cachedTokens) {
      if (typeof usage?.cacheHitRate === 'number' && Number.isFinite(usage.cacheHitRate)) {
        return Math.min(100, Math.max(0, Math.round(usage.cacheHitRate)))
      }
      if (!(totalInput > 0)) return undefined
      if (usage?.cacheReported === false) return undefined
      if (usage?.cacheReported === true || (typeof cachedTokens === 'number' && cachedTokens > 0)) {
        const safeCached = typeof cachedTokens === 'number' && Number.isFinite(cachedTokens) && cachedTokens > 0 ? cachedTokens : 0
        return Math.min(100, Math.round((safeCached / totalInput) * 100))
      }
      return undefined
    }

    function formatSpend(usage) {
      if (usage === undefined || typeof usage.calls !== 'number' || usage.calls === 0) return undefined
      const scaled = (value) => {
        if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '0'
        return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(Math.round(value))
      }
      const totalIn = totalInputOfLedger(usage)
      const hit = cacheHitRateOf(usage, totalIn, usage.cached)
      const cached = hit !== undefined ? ` (${hit}% ${copy.spendCached})` : ''
      const cacheWrite = typeof usage.cacheWrite === 'number' && usage.cacheWrite > 0
        ? ` · ${scaled(usage.cacheWrite)} ${copy.spendCacheWrite}`
        : ''
      const elapsed = typeof usage.durationMs === 'number' && usage.durationMs > 0
        ? ` · ${copy.spendElapsed} ${(usage.durationMs / 1000).toFixed(1)}s`
        : ''
      return `${usage.calls} ${copy.spendCalls} · ${copy.spendInput} ${scaled(totalIn)}${cached}${cacheWrite} · ${copy.spendOutput} ${scaled(usage.output)}${elapsed}`
    }

    async function fetchState(sessionId, refresh = false, withProviders = true) {
      const params = new URLSearchParams()
      if (typeof sessionId === 'string' && sessionId.length > 0) params.set('sessionId', sessionId)
      if (refresh) params.set('refresh', '1')
      if (!withProviders) params.set('providers', '0')
      const qs = params.toString()
      const response = await fetch(`/api/orchestrator-mode/state${qs ? `?${qs}` : ''}`, {
        cache: 'no-store',
        credentials: 'same-origin',
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return response.json()
    }

    async function postSelect(payload) {
      const response = await fetch('/api/orchestrator-mode/select', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`)
      return data
    }

    /** Best-effort sync of DSH's native session Executor model via SessionBinding or Remote RPC. */
    async function trySyncSessionModel(ctx, sessionId, selection) {
      if (typeof sessionId !== 'string' || sessionId.length === 0 || !selection?.provider || !selection?.model) {
        return false
      }
      const payload = {
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
      }
      try {
        const binding = ctx.get?.('sessions')?.binding?.(sessionId)
        if (typeof binding?.selectModel === 'function') {
          await binding.selectModel(payload)
          return true
        }
      } catch {}
      try {
        const remote = ctx.get?.('remote')
        if (typeof remote?.$call === 'function') {
          await remote.$call('session.selectModel', { sessionId, ...payload })
          return true
        }
      } catch {}
      return false
    }

    function resolveModelLabel(providers, sel) {
      if (sel === null) return copy.noneShort
      if (sel === undefined) return undefined
      for (const p of providers ?? []) {
        if (p.provider !== sel.provider) continue
        for (const m of p.models ?? []) {
          if (m.model === sel.model) return m.name ?? sel.model
        }
      }
      return sel.model
    }

    function createStore(ctx) {
      const bySession = new Map()
      const inflight = new Map()
      const listeners = new Set()
      const autoSyncedBlank = new Set()
      let dialogSessionId
      let dialogOpen = false
      let dialogTab = 'orchestrator'
      let dialogReturnFocus = null
      let styleInjected = false
      let dismissedAt = 0
      let sidebarReady = false
      const dialogHosts = []

      // A browser tab that stays open all day visits many conversations; the
      // panel only ever polls one or two, so the rest is pure leak. Both caches
      // are bounded with Map/Set insertion order as LRU order.
      const SESSION_CACHE_LIMIT = 200

      function rememberSession(key, value) {
        bySession.delete(key)
        bySession.set(key, value)
        if (bySession.size > SESSION_CACHE_LIMIT) {
          const oldest = bySession.keys().next().value
          if (oldest !== undefined && oldest !== key) bySession.delete(oldest)
        }
      }

      function markAutoSyncedBlank(sessionId) {
        autoSyncedBlank.delete(sessionId)
        autoSyncedBlank.add(sessionId)
        if (autoSyncedBlank.size > SESSION_CACHE_LIMIT) {
          const oldest = autoSyncedBlank.values().next().value
          if (oldest !== undefined && oldest !== sessionId) autoSyncedBlank.delete(oldest)
        }
      }

      function emit() {
        for (const fn of listeners) {
          try { fn() } catch {}
        }
      }

      function ensureStyle() {
        if (styleInjected || typeof document === 'undefined') return
        styleInjected = true
        const tag = document.createElement('style')
        tag.setAttribute('data-dsh-orchestrator-mode', '')
        tag.textContent = css
        document.head.appendChild(tag)
        return () => {
          tag.remove()
          styleInjected = false
        }
      }

      function markSidebarReady(value) {
        const next = value === true
        if (next === sidebarReady) return
        sidebarReady = next
        emit()
      }

      function openOrchestration(sessionId) {
        const sidebar = serviceOf(ctx, 'sidebarRight')
        if (sidebar === undefined) return false
        try {
          if (typeof sidebar.openTab === 'function') {
            sidebar.openTab(ORCH_TAB_KIND)
            return true
          }
        } catch {
          // Fall back to the explicitly-session-scoped opener below.
        }
        try {
          if (typeof sidebar.openTabIn === 'function' && typeof sessionId === 'string' && sessionId.length > 0) {
            sidebar.openTabIn(sessionId, ORCH_TAB_KIND)
            return true
          }
        } catch {}
        return false
      }

      function sessionSummary(sessionId) {
        if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
        try {
          return ctx.get?.('sessions')?.list?.getSnapshot?.()?.byId?.[sessionId]
        } catch {
          return undefined
        }
      }

      function isSubagentSession(sessionId) {
        if (typeof sessionId !== 'string' || sessionId.length === 0) return false
        try {
          const sessions = ctx.get?.('sessions')
          if (typeof sessions?.subagentAddress === 'function' && sessions.subagentAddress(sessionId) !== undefined) {
            return true
          }
        } catch {}
        return false
      }

      function sessionStatus(sessionId) {
        const key = sessionId ?? '__global__'
        const fetched = bySession.get(key)
        const summary = sessionSummary(sessionId)
        const subagent = isSubagentSession(sessionId) || fetched?.isSubagent === true
        const reactivePreset = summary?.projectionValues?.agentPreset
        const active = !subagent && (
          typeof reactivePreset === 'string'
            ? reactivePreset === 'orchestrator'
            : (fetched?.active ?? false)
        )
        const isBlank = typeof summary?.blank === 'boolean'
          ? summary.blank
          : (fetched?.isBlank ?? true)
        return {
          ...(fetched ?? {}),
          active,
          isBlank,
          isSubagent: subagent,
          // Whether `active` reflects a real preset rather than "not fetched yet".
          presetKnown: typeof reactivePreset === 'string',
          ready: fetched !== undefined,
        }
      }

      const eventSources = new Map()
      const pollers = new Map()

      function pollInterval(entry) {
        if (eventSources.has(entry.key)) return 15_000
        return entry.fast > 0 ? 2_000 : 12_000
      }

      function schedulePoll(entry) {
        if (typeof window === 'undefined') return
        const interval = pollInterval(entry)
        if (entry.timer !== undefined && entry.interval === interval) return
        if (entry.timer !== undefined) window.clearInterval(entry.timer)
        entry.interval = interval
        entry.timer = window.setInterval(() => {
          if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
            void load(entry.sessionId, false, false).catch(() => {})
          }
        }, interval)
      }

      function retainPoll(sessionId, fast) {
        const key = sessionId ?? '__global__'
        let entry = pollers.get(key)
        if (entry === undefined) {
          entry = { key, sessionId, refs: 0, fast: 0, timer: undefined, interval: undefined }
          pollers.set(key, entry)
        }
        entry.refs += 1
        if (fast) entry.fast += 1
        schedulePoll(entry)
        return () => {
          entry.refs -= 1
          if (fast) entry.fast -= 1
          if (entry.refs <= 0) {
            if (entry.timer !== undefined && typeof window !== 'undefined') {
              window.clearInterval(entry.timer)
            }
            pollers.delete(key)
          } else {
            schedulePoll(entry)
          }
        }
      }

      function retainEvents(sessionId) {
        if (typeof EventSource === 'undefined' || typeof sessionId !== 'string' || sessionId.length === 0) {
          return () => {}
        }
        let entry = eventSources.get(sessionId)
        if (entry === undefined) {
          const es = new EventSource(`/api/orchestrator-mode/events?sessionId=${encodeURIComponent(sessionId)}`)
          entry = { refs: 0, es }
          es.addEventListener('live', (event) => {
            try {
              const payload = JSON.parse(event.data)
              const prev = bySession.get(sessionId) ?? {}
              rememberSession(sessionId, {
                ...prev,
                live: payload.live === null ? undefined : payload.live,
              })
              emit()
            } catch {}
          })
          eventSources.set(sessionId, entry)
        }
        entry.refs += 1
        const p = pollers.get(sessionId)
        if (p !== undefined) schedulePoll(p)
        return () => {
          entry.refs -= 1
          if (entry.refs <= 0) {
            try { entry.es.close() } catch {}
            eventSources.delete(sessionId)
            const pe = pollers.get(sessionId)
            if (pe !== undefined) schedulePoll(pe)
          }
        }
      }

      async function load(sessionId, refresh = false, withProviders = true) {
        const key = sessionId ?? '__global__'
        if (!refresh && inflight.has(key)) return inflight.get(key)
        const needProviders = withProviders || bySession.get(key)?.providers === undefined
        const promise = fetchState(sessionId, refresh, needProviders)
          .then((next) => {
            const prev = bySession.get(key)
            const merged = next.providers === undefined && prev?.providers !== undefined
              ? { ...next, providers: prev.providers }
              : next
            rememberSession(key, merged)
            emit()

            // When entering a blank Orchestrator session with a saved Executor default,
            // sync DSH's native session model once if not yet applied.
            if (
              typeof sessionId === 'string'
              && sessionId.length > 0
              && merged.active
              && merged.isBlank !== false
              && merged.executorSelection
              && !autoSyncedBlank.has(sessionId)
            ) {
              markAutoSyncedBlank(sessionId)
              const sm = merged.sessionModel
              const ex = merged.executorSelection
              if (!sm || sm.provider !== ex.provider || sm.model !== ex.model || sm.reasoningEffort !== ex.reasoningEffort) {
                void trySyncSessionModel(ctx, sessionId, ex)
              }
            }
            return merged
          })
          .finally(() => {
            if (inflight.get(key) === promise) inflight.delete(key)
          })
        inflight.set(key, promise)
        return promise
      }

      async function runAction(sessionId, action) {
        const response = await fetch('/api/orchestrator-mode/action', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId, action }),
        })
        const data = await response.json().catch(() => ({}))
        if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`)
        emit()
        await load(sessionId, false, false).catch(() => {})
        return data
      }

      async function postProfiles(payload) {
        const response = await fetch('/api/orchestrator-mode/profiles', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        })
        const data = await response.json().catch(() => ({}))
        if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`)
        return data
      }

      async function saveProfile(sessionId, name) {
        const data = await postProfiles({ action: 'save', name, ...(sessionId ? { sessionId } : {}) })
        emit()
        // Force the refresh: the poll may already be in flight with the old list.
        await load(sessionId, true, false).catch(() => {})
        return data
      }

      async function applyProfile(sessionId, id) {
        const data = await postProfiles({ action: 'apply', id, ...(sessionId ? { sessionId } : {}) })
        if (sessionId && data.executorSelection) {
          // Keep DSH's native session model in step with the paired Executor.
          await trySyncSessionModel(ctx, sessionId, data.executorSelection).catch(() => {})
        }
        emit()
        await load(sessionId, true, true).catch(() => {})
        return data
      }

      async function deleteProfile(sessionId, id) {
        const data = await postProfiles({ action: 'delete', id })
        emit()
        await load(sessionId, true, false).catch(() => {})
        return data
      }

      async function update(sessionId, payload) {
        const res = await postSelect({ ...payload, ...(sessionId ? { sessionId } : {}) })
        const key = sessionId ?? '__global__'
        const prev = bySession.get(key)
        if (prev !== undefined) {
          rememberSession(key, {
            ...prev,
            selection: res.selection,
            selectionScope: res.selectionScope,
            globalSelection: res.globalSelection,
            executorSelection: res.executorSelection,
            executorScope: res.executorScope,
            globalExecutorSelection: res.globalExecutorSelection,
            requireReview: res.requireReview,
            autoStallIntervention: res.autoStallIntervention,
            ...(res.roleEfforts === undefined ? {} : { roleEfforts: res.roleEfforts }),
          })
        }
        if (payload.role === 'executor' && payload.provider && payload.model && sessionId) {
          await trySyncSessionModel(ctx, sessionId, {
            provider: payload.provider,
            model: payload.model,
            reasoningEffort: payload.reasoningEffort,
          })
        }
        emit()
        await load(sessionId, false, false).catch(() => {})
        return res
      }

      function openDialog(sessionId, triggerEl = null, initialTab = 'orchestrator') {
        dialogSessionId = sessionId
        dialogTab = initialTab === 'executor' ? 'executor' : 'orchestrator'
        dialogOpen = true
        dialogReturnFocus = triggerEl
        void load(sessionId, false, true).catch(() => {})
        emit()
      }

      function closeDialog() {
        dialogOpen = false
        const target = dialogReturnFocus
        dialogReturnFocus = null
        emit()
        if (target && typeof target.focus === 'function') {
          try { target.focus() } catch {}
        }
      }

      function dismissDock(updatedAt) {
        dismissedAt = updatedAt ?? Date.now()
        emit()
      }

      return {
        subscribe(fn) {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
        registerDialogHost(id) {
          if (!dialogHosts.includes(id)) dialogHosts.push(id)
          return () => {
            const idx = dialogHosts.indexOf(id)
            if (idx >= 0) dialogHosts.splice(idx, 1)
          }
        },
        isPrimaryDialogHost(id) {
          return dialogHosts[0] === id
        },
        sessionStatus,
        retainEvents,
        retainPoll,
        load,
        update,
        runAction,
        saveProfile,
        applyProfile,
        deleteProfile,
        openDialog,
        closeDialog,
        getDialog: () => ({ open: dialogOpen, sessionId: dialogSessionId, initialTab: dialogTab }),
        getDismissedAt: () => dismissedAt,
        dismissDock,
        ensureStyle,
        emit,
        sidebarReady: () => sidebarReady,
        markSidebarReady,
        openOrchestration,
      }
    }

    function useOrchestratorSession(store, ctx, sessionId) {
      const [, setTick] = useState(0)
      useEffect(() => store.subscribe(() => setTick(n => n + 1)), [store])

      useEffect(() => {
        let stopSessions
        try {
          const sessions = ctx.get?.('sessions')
          if (sessions?.list?.subscribe) {
            let lastKey = ''
            stopSessions = sessions.list.subscribe(() => {
              const s = sessionId ? sessions.list.getSnapshot()?.byId?.[sessionId] : undefined
              const nextKey = `${s?.projectionValues?.agentPreset ?? ''}|${s?.blank ?? ''}`
              if (nextKey !== lastKey) {
                lastKey = nextKey
                store.emit()
                void store.load(sessionId, false, false).catch(() => {})
              }
            })
          }
        } catch {}
        return () => { stopSessions?.() }
      }, [ctx, store, sessionId])

      useEffect(() => {
        void store.load(sessionId, false, true).catch(() => {})
      }, [store, sessionId])

      const state = store.sessionStatus(sessionId)
      const isRunning = state?.live?.status === 'running'

      useEffect(() => {
        if (!state.active) return
        return store.retainEvents(sessionId)
      }, [store, sessionId, state.active])

      useEffect(() => {
        if (!state.active) return
        return store.retainPoll(sessionId, isRunning)
      }, [store, sessionId, state.active, isRunning])

      return state
    }

    function OrchestratorDialogHost({ store, ctx, hostId }) {
      const [, setTick] = useState(0)
      useEffect(() => store.subscribe(() => setTick(n => n + 1)), [store])
      useEffect(() => store.registerDialogHost(hostId), [store, hostId])
      const { open, sessionId, initialTab } = store.getDialog()
      const state = useOrchestratorSession(store, ctx, sessionId)

      const [roleTab, setRoleTab] = useState('orchestrator')
      // Arrow-key switching needs the live tab value; the dialog's key handler
      // is registered once per open, so it reads a ref instead of a stale closure.
      const roleTabRef = useRef('orchestrator')
      roleTabRef.current = roleTab
      const [query, setQuery] = useState('')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(undefined)
      const [alsoDefault, setAlsoDefault] = useState(false)
      const [roleEffortsOpen, setRoleEffortsOpen] = useState(false)
      const [advancedOpen, setAdvancedOpen] = useState(false)
      const [selectedProfile, setSelectedProfile] = useState('')
      const [profileName, setProfileName] = useState('')
      const [profileError, setProfileError] = useState(undefined)
      const [advancedDraft, setAdvancedDraft] = useState({})
      // Mirrors `advancedDraft` synchronously: blur/Enter can fire before React
      // has re-rendered the field, and the commit must see the typed value.
      const advancedDraftRef = useRef({})
      const searchRef = useRef(null)
      const orchTabRef = useRef(null)
      const execTabRef = useRef(null)
      const dialogRef = useRef(null)

      const isPrimary = store.isPrimaryDialogHost(hostId)
      const activeOpen = open && isPrimary

      useEffect(() => {
        if (!activeOpen) return
        setRoleTab(initialTab ?? 'orchestrator')
        setError(undefined)
        setQuery('')
        setAlsoDefault(false)
        setRoleEffortsOpen(false)
        setAdvancedOpen(false)
        advancedDraftRef.current = {}
        setAdvancedDraft({})
        setSelectedProfile('')
        setProfileName('')
        setProfileError(undefined)
        void store.load(sessionId, false, true).catch((cause) => {
          setError(cause instanceof Error ? cause.message : String(cause))
        })
        const timer = window.setTimeout(() => {
          searchRef.current?.focus()
        }, 0)
        const onKey = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            store.closeDialog()
            return
          }
          // Arrow-key tab switching only applies when a tab button itself has focus,
          // so Left/Right continues to move the text cursor inside inputs.
          if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            const target = event.target
            const tag = typeof target?.tagName === 'string' ? target.tagName.toUpperCase() : ''
            if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable === true) {
              return
            }
            if (target?.getAttribute?.('role') !== 'tab') return
            event.preventDefault()
            const nextTab = roleTabRef.current === 'orchestrator' ? 'executor' : 'orchestrator'
            setRoleTab(nextTab)
            const nextEl = nextTab === 'orchestrator' ? orchTabRef.current : execTabRef.current
            nextEl?.focus?.()
            return
          }
          // Keep Tab inside the modal: the overlay is not a native <dialog>, so
          // without this the focus ring walks into the page behind it.
          if (event.key === 'Tab') {
            const container = dialogRef.current
            if (container === null || typeof container?.querySelectorAll !== 'function') return
            const focusable = [...container.querySelectorAll(FOCUSABLE_SELECTOR)]
              .filter(element => element !== null && element.disabled !== true && typeof element.focus === 'function')
            if (focusable.length === 0) return
            const first = focusable[0]
            const last = focusable[focusable.length - 1]
            const active = typeof document === 'undefined' ? undefined : document.activeElement
            const current = active ?? event.target
            const inside = focusable.includes(current)
            if (event.shiftKey === true) {
              if (!inside || current === first) {
                event.preventDefault()
                last.focus()
              }
              return
            }
            if (!inside || current === last) {
              event.preventDefault()
              first.focus()
            }
          }
        }
        window.addEventListener('keydown', onKey)
        return () => {
          window.clearTimeout(timer)
          window.removeEventListener('keydown', onKey)
        }
      }, [activeOpen, initialTab, sessionId, store])

      // A blank conversation is still *one* conversation: its pick must not
      // rewrite the global default, or switching models in a fresh chat would
      // retroactively change the model every other chat is using. Promoting to
      // the global default stays an explicit opt-in via the checkbox.
      const scope = 'session'
      const orchSelection = state.selection
      const execSelection = state.executorSelection ?? state.sessionModel
      const activeCurrent = roleTab === 'executor' ? execSelection : orchSelection
      const providers = state.providers ?? []

      const orchName = resolveModelLabel(providers, orchSelection) ?? copy.noneShort
      const execName = resolveModelLabel(providers, execSelection) ?? copy.execCurrentActive

      const sameModel = orchSelection && execSelection
        && orchSelection.provider === execSelection.provider
        && orchSelection.model === execSelection.model

      const normalizedQuery = query.trim().toLowerCase()
      const filteredProviders = useMemo(() => {
        if (!normalizedQuery) return providers
        return providers.map((p) => {
          const pName = (p.name ?? p.provider ?? '').toLowerCase()
          const pMatch = pName.includes(normalizedQuery) || p.provider.toLowerCase().includes(normalizedQuery)
          const models = (p.models ?? []).filter((m) =>
            pMatch
            || (m.name ?? '').toLowerCase().includes(normalizedQuery)
            || (m.model ?? '').toLowerCase().includes(normalizedQuery),
          )
          return { ...p, models }
        }).filter(p => p.models.length > 0 || p.error !== undefined)
      }, [providers, normalizedQuery])

      if (!activeOpen) return null

      const applyPatch = async (patch) => {
        setBusy(true)
        setError(undefined)
        try {
          await store.update(sessionId, {
            ...patch,
            scope,
            ...(scope === 'session' && alsoDefault ? { alsoSetDefault: true } : {}),
          })
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
        } finally {
          setBusy(false)
        }
      }

      const pickModel = async (providerId, modelObj, effort) => {
        const chosenEffort = effort
          ?? (activeCurrent && activeCurrent.provider === providerId && activeCurrent.model === modelObj.model
            ? activeCurrent.reasoningEffort
            : modelObj.defaultEffort)
        await applyPatch({
          role: roleTab,
          provider: providerId,
          model: modelObj.model,
          ...(chosenEffort ? { reasoningEffort: chosenEffort } : {}),
        })
      }

      const pickClear = async () => {
        await applyPatch({ role: roleTab, clear: true })
        if (roleTab === 'orchestrator') store.closeDialog()
      }

      // Stage-level efforts are offered against the Orchestrator model's own
      // effort list; a model without efforts simply shows the inherit option.
      const orchEffortIds = (() => {
        const sel = orchSelection
        if (sel === null || sel === undefined) return []
        for (const provider of state.providers ?? []) {
          if (provider.provider !== sel.provider) continue
          const hit = (provider.models ?? []).find(model => model.model === sel.model)
          if (hit !== undefined) return Array.isArray(hit.efforts) ? hit.efforts : []
        }
        return []
      })()
      const currentRoleEfforts = state.roleEfforts !== null && typeof state.roleEfforts === 'object'
        ? state.roleEfforts
        : {}
      const applyRoleEffort = async (role, value) => {
        const next = { ...currentRoleEfforts }
        if (value === '') delete next[role]
        else next[role] = value
        await applyPatch({ roleEfforts: next })
      }

      const profiles = Array.isArray(state.profiles) ? state.profiles : []
      const runProfileAction = async (action) => {
        try {
          await action()
          setProfileError(undefined)
        } catch (cause) {
          setProfileError(cause instanceof Error ? cause.message : String(cause))
        }
      }
      const saveCurrentProfile = () => runProfileAction(async () => {
        const name = profileName.trim()
        if (name.length === 0) {
          setProfileError(copy.profileNamePlaceholder)
          return
        }
        await store.saveProfile(sessionId, name)
        setProfileName('')
      })
      const applySelectedProfile = () => runProfileAction(async () => {
        if (selectedProfile.length === 0) return
        await store.applyProfile(sessionId, selectedProfile)
      })
      const deleteSelectedProfile = () => runProfileAction(async () => {
        if (selectedProfile.length === 0) return
        await store.deleteProfile(sessionId, selectedProfile)
        setSelectedProfile('')
      })

      // Advanced overrides merge over the effective values; an emptied field
      // clears its override and falls back to the preset/session value.
      const advancedValues = state.advanced !== null && typeof state.advanced === 'object' ? state.advanced : {}
      const applyAdvanced = async (key, value) => {
        const next = { ...advancedValues }
        if (value === '' || value === undefined || (typeof value === 'number' && !Number.isFinite(value))) delete next[key]
        else next[key] = value
        await applyPatch({ advanced: next })
      }

      // Numeric overrides are edited as a local draft and committed on blur/Enter:
      // posting every keystroke made multi-digit values impossible to type.
      const advancedInputValue = (key) => {
        if (advancedDraft[key] !== undefined) return advancedDraft[key]
        return typeof advancedValues[key] === 'number' ? advancedValues[key] : ''
      }
      const commitAdvancedNumber = async (key) => {
        const raw = advancedDraftRef.current[key]
        if (raw === undefined) return
        const nextDraft = { ...advancedDraftRef.current }
        delete nextDraft[key]
        advancedDraftRef.current = nextDraft
        setAdvancedDraft(nextDraft)
        const value = Number(raw)
        const bounds = ADVANCED_INPUT_BOUNDS[key]
        if (raw === '' || !Number.isFinite(value) || !Number.isInteger(value)
          || value < bounds[0] || value > bounds[1]) {
          return
        }
        await applyAdvanced(key, value)
      }

      const spendLine = formatSpend(state.usage)

      return ReactDOM.createPortal(
        h('div', {
          className: 'dsh-orch-overlay',
          role: 'presentation',
          onMouseDown: (e) => {
            if (e.target === e.currentTarget) store.closeDialog()
          },
        }, h('div', {
          className: 'dsh-orch-dialog',
          role: 'dialog',
          ref: dialogRef,
          'aria-modal': 'true',
          'aria-label': copy.title,
          tabIndex: -1,
        }, [
          h('div', { className: 'dsh-orch-head', key: 'head' }, [
            h('div', { key: 'copy' }, [
              h('h2', { key: 't' }, copy.title),
              h('p', { key: 'd' }, copy.subtitle),
            ]),
            h('button', {
              key: 'x',
              type: 'button',
              className: 'dsh-orch-close',
              'aria-label': copy.close,
              onClick: () => store.closeDialog(),
            }, '×'),
          ]),
          // v0.7.1 #19: saved pairings apply to this chat only.
          h('div', { className: 'dsh-orch-profiles', key: 'profiles' }, [
            h('select', {
              key: 'pick',
              className: 'dsh-orch-profile-select',
              value: selectedProfile,
              disabled: busy,
              onChange: (e) => setSelectedProfile(e.target.value),
            }, [
              h('option', { key: '', value: '' }, copy.profileNone),
              ...profiles.map(profile => h('option', { key: profile.id, value: profile.id }, profile.name)),
            ]),
            h('button', {
              key: 'apply',
              type: 'button',
              className: 'dsh-orch-mini',
              disabled: busy || selectedProfile.length === 0,
              onClick: () => void applySelectedProfile(),
            }, copy.profileApply),
            h('input', {
              key: 'name',
              type: 'text',
              className: 'dsh-orch-profile-name',
              placeholder: copy.profileNamePlaceholder,
              value: profileName,
              maxLength: 60,
              disabled: busy,
              onChange: (e) => setProfileName(e.target.value),
            }),
            h('button', {
              key: 'save',
              type: 'button',
              className: 'dsh-orch-mini',
              disabled: busy,
              onClick: () => void saveCurrentProfile(),
            }, copy.profileSave),
            selectedProfile.length > 0
              ? h('button', {
                  key: 'del',
                  type: 'button',
                  className: 'dsh-orch-mini',
                  disabled: busy,
                  onClick: () => void deleteSelectedProfile(),
                }, copy.profileDelete)
              : null,
            profileError === undefined
              ? null
              : h('span', { key: 'err', className: 'dsh-orch-hint' }, profileError),
            h('span', { key: 'hint', className: 'dsh-orch-hint' }, copy.profilesHint),
          ]),
          h('div', { className: 'dsh-orch-tabs', role: 'tablist', key: 'tabs' }, [
            h('button', {
              key: 'orch',
              ref: orchTabRef,
              type: 'button',
              role: 'tab',
              className: 'dsh-orch-tab',
              'aria-selected': roleTab === 'orchestrator',
              onClick: () => setRoleTab('orchestrator'),
            }, [
              h('div', { className: 'dsh-orch-tab-title', key: 't' }, [
                h('span', { key: 'n' }, `1 · ${copy.tabOrch}`),
                h('span', { className: 'dsh-orch-tab-val', key: 'v' }, orchName),
              ]),
              h('div', { className: 'dsh-orch-tab-sub', key: 's' }, copy.tabOrchHint),
            ]),
            h('button', {
              key: 'exec',
              ref: execTabRef,
              type: 'button',
              role: 'tab',
              className: 'dsh-orch-tab',
              'aria-selected': roleTab === 'executor',
              onClick: () => setRoleTab('executor'),
            }, [
              h('div', { className: 'dsh-orch-tab-title', key: 't' }, [
                h('span', { key: 'n' }, `2 · ${copy.tabExec}`),
                h('span', { className: 'dsh-orch-tab-val', key: 'v' }, execName),
              ]),
              h('div', { className: 'dsh-orch-tab-sub', key: 's' }, copy.tabExecHint),
            ]),
          ]),
          h('div', { className: 'dsh-orch-controls', key: 'controls' }, [
            h('div', { className: 'dsh-orch-scope', key: 'scope' }, [
              h('span', { key: 'lbl' }, copy.scopeDuring),
              h('label', { className: 'dsh-orch-checklabel', key: 'def' }, [
                h('input', {
                  key: 'cb',
                  type: 'checkbox',
                  checked: alsoDefault,
                  onChange: (e) => setAlsoDefault(e.target.checked),
                }),
                h('span', { key: 'txt' }, copy.alsoDefault),
              ]),
            ]),
            h('div', { className: 'dsh-orch-toggles', key: 'toggles' }, [
              h('label', { className: 'dsh-orch-checklabel', key: 'rev', title: copy.requireReviewHint }, [
                h('input', {
                  key: 'cb',
                  type: 'checkbox',
                  checked: state.requireReview !== false,
                  disabled: busy,
                  onChange: (e) => void applyPatch({ requireReview: e.target.checked }),
                }),
                h('span', { key: 'txt' }, copy.requireReviewLabel),
              ]),
              h('label', { className: 'dsh-orch-checklabel', key: 'stall', title: copy.autoStallHint }, [
                h('input', {
                  key: 'cb',
                  type: 'checkbox',
                  checked: state.autoStallIntervention !== false,
                  disabled: busy,
                  onChange: (e) => void applyPatch({ autoStallIntervention: e.target.checked }),
                }),
                h('span', { key: 'txt' }, copy.autoStallLabel),
              ]),
            ]),
            roleTab === 'orchestrator'
              ? h('div', { className: 'dsh-orch-roles', key: 'roles' }, [
                  h('button', {
                    key: 'toggle',
                    type: 'button',
                    className: 'dsh-orch-roles-toggle',
                    'aria-expanded': roleEffortsOpen,
                    onClick: () => setRoleEffortsOpen(!roleEffortsOpen),
                  }, `${roleEffortsOpen ? '▾' : '▸'} ${copy.roleEffortsSection}`),
                  roleEffortsOpen
                    ? h('div', { className: 'dsh-orch-roles-body', key: 'body' }, [
                        h('div', { className: 'dsh-orch-hint', key: 'hint' }, copy.roleEffortsHint),
                        ...ORCH_ROLE_KEYS.map(role => h('label', { className: 'dsh-orch-role-row', key: role }, [
                          h('span', { key: 'n' }, copy.roleLabels[role]),
                          h('select', {
                            key: 'sel',
                            className: 'dsh-orch-role-select',
                            disabled: busy || orchEffortIds.length === 0,
                            value: typeof currentRoleEfforts[role] === 'string' ? currentRoleEfforts[role] : '',
                            onChange: (e) => void applyRoleEffort(role, e.target.value),
                          }, [
                            h('option', { key: '', value: '' }, copy.inheritEffort),
                            ...orchEffortIds.map(id => h('option', { key: id, value: id }, id)),
                          ]),
                        ])),
                      ])
                    : null,
                ])
              : null,
            h('div', { className: 'dsh-orch-roles', key: 'advanced' }, [
              h('button', {
                key: 'toggle',
                type: 'button',
                className: 'dsh-orch-roles-toggle',
                'aria-expanded': advancedOpen,
                onClick: () => setAdvancedOpen(!advancedOpen),
              }, `${advancedOpen ? '▾' : '▸'} ${copy.advancedSection}`),
              advancedOpen
                ? h('div', { className: 'dsh-orch-roles-body', key: 'body' }, [
                    h('div', { className: 'dsh-orch-hint', key: 'hint' }, copy.advancedHint),
                    ...Object.keys(ADVANCED_INPUT_BOUNDS).map(key => (
                      h('label', { className: 'dsh-orch-role-row', key }, [
                        h('span', { key: 'n' }, copy.advancedLabels[key]),
                        h('input', {
                          key: 'i',
                          type: 'number',
                          className: 'dsh-orch-profile-name',
                          disabled: busy,
                          min: ADVANCED_INPUT_BOUNDS[key][0],
                          max: ADVANCED_INPUT_BOUNDS[key][1],
                          step: 1,
                          value: advancedInputValue(key),
                          onChange: (e) => {
                            advancedDraftRef.current = { ...advancedDraftRef.current, [key]: e.target.value }
                            setAdvancedDraft(advancedDraftRef.current)
                          },
                          onBlur: () => void commitAdvancedNumber(key),
                          onKeyDown: (event) => {
                            if (event?.key === 'Enter') {
                              event.preventDefault?.()
                              void commitAdvancedNumber(key)
                            }
                          },
                        }),
                      ])
                    )),
                    h('label', { className: 'dsh-orch-role-row', key: 'reviewThread' }, [
                      h('span', { key: 'n' }, copy.advancedLabels.reviewThread),
                      h('select', {
                        key: 's',
                        className: 'dsh-orch-role-select',
                        disabled: busy,
                        value: typeof advancedValues.reviewThread === 'string' ? advancedValues.reviewThread : 'auto',
                        onChange: (e) => void applyAdvanced('reviewThread', e.target.value),
                      }, Object.entries(copy.advancedThreadOptions).map(([value, label]) => (
                        h('option', { key: value, value }, label)
                      ))),
                    ]),
                    h('label', { className: 'dsh-orch-checklabel', key: 'incremental' }, [
                      h('input', {
                        key: 'cb',
                        type: 'checkbox',
                        disabled: busy,
                        checked: advancedValues.incrementalReview !== false,
                        onChange: (e) => void applyAdvanced('incrementalReview', e.target.checked),
                      }),
                      h('span', { key: 'txt' }, copy.advancedLabels.incrementalReview),
                    ]),
                  ])
                : null,
            ]),
            roleTab === 'executor' ? h('div', { className: 'dsh-orch-hint', key: 'execnote' }, copy.execFollowNote) : null,
            sameModel ? h('div', { className: 'dsh-orch-warn', key: 'same' }, copy.sameModelHint) : null,
            spendLine ? h('div', { className: 'dsh-orch-spend', key: 'spend' }, `${copy.spendLabel}: ${spendLine}`) : null,
          ]),
          h('div', { className: 'dsh-orch-search-wrap', key: 'search' },
            h('input', {
              ref: searchRef,
              type: 'search',
              className: 'dsh-orch-search',
              placeholder: copy.searchPlaceholder,
              value: query,
              onChange: (e) => setQuery(e.target.value),
            }),
          ),
          error === undefined ? null : h('div', { className: 'dsh-orch-error', key: 'err' }, `${copy.error}: ${error}`),
          h('div', { className: 'dsh-orch-list', key: 'list' }, [
            h('button', {
              key: '__clear__',
              type: 'button',
              className: 'dsh-orch-row',
              'aria-current': roleTab === 'orchestrator' ? orchSelection === null : state.executorSelection === null,
              disabled: busy,
              onClick: () => void pickClear(),
            }, [
              h('div', { className: 'dsh-orch-row-main', key: 'm' }, [
                h('span', { className: 'dsh-orch-row-name', key: 'n' },
                  roleTab === 'executor' ? copy.execResetRow : copy.noneRow),
                h('span', { className: 'dsh-orch-id', key: 'd' },
                  roleTab === 'executor' ? copy.execResetDesc : copy.noneDesc),
              ]),
              (roleTab === 'orchestrator' ? orchSelection === null : state.executorSelection === null)
                ? h('span', { className: 'dsh-orch-check', key: 'c' }, '✓')
                : null,
            ]),
            !state.ready
              ? h('div', { className: 'dsh-orch-status', key: 'loading' }, copy.loading)
              : providers.length === 0
                ? h('div', { className: 'dsh-orch-status', key: 'empty' }, copy.empty)
                : filteredProviders.length === 0
                  ? h('div', { className: 'dsh-orch-status', key: 'nomatch' }, copy.noMatch)
                  : filteredProviders.map(provider =>
                    h('div', { className: 'dsh-orch-group', key: provider.provider }, [
                      h('h3', { key: 'h' }, provider.name ?? provider.provider),
                      provider.error === undefined ? null : h('div', { className: 'dsh-orch-status', key: 'pe' }, provider.error),
                      ...(provider.models ?? []).map((model) => {
                        const selected = activeCurrent !== null && activeCurrent !== undefined
                          && activeCurrent.provider === provider.provider && activeCurrent.model === model.model
                        const ctxLabel = formatContext(model.contextWindow)
                        const efforts = model.efforts ?? []
                        return h(React.Fragment, { key: `${roleTab}:${provider.provider}/${model.model}` }, [
                          h('button', {
                            key: 'row',
                            type: 'button',
                            className: 'dsh-orch-row',
                            'aria-current': selected,
                            disabled: busy,
                            onClick: () => void pickModel(provider.provider, model),
                          }, [
                            h('div', { className: 'dsh-orch-row-main', key: 'm' }, [
                              h('div', { className: 'dsh-orch-row-top', key: 'top' }, [
                                h('span', { className: 'dsh-orch-row-name', key: 'n' }, model.name ?? model.model),
                                ctxLabel ? h('span', { className: 'dsh-orch-badge', key: 'ctx' }, ctxLabel) : null,
                                roleTab === 'orchestrator' && typeof model.contextWindow === 'number' && model.contextWindow >= 500_000
                                  ? h('span', { className: 'dsh-orch-badge', 'data-warn': true, key: 'lctx' }, copy.largeCtxBadge)
                                  : null,
                                model.supportsImages ? h('span', { className: 'dsh-orch-badge', key: 'vis' }, copy.visionBadge) : null,
                              ]),
                              h('span', { className: 'dsh-orch-id', key: 'id' }, `${provider.provider} / ${model.model}`),
                            ]),
                            selected ? h('span', { className: 'dsh-orch-check', key: 'c' }, '✓') : null,
                          ]),
                          selected && efforts.length > 0
                            ? h('div', { className: 'dsh-orch-efforts', key: 'eff' }, [
                                h('span', { className: 'dsh-orch-efforts-lbl', key: 'el' }, `${copy.effortLabel}:`),
                                ...efforts.map((eff) => {
                                  const activeEff = (activeCurrent?.reasoningEffort ?? model.defaultEffort) === eff
                                  return h('button', {
                                    key: eff,
                                    type: 'button',
                                    className: 'dsh-orch-effort-btn',
                                    'aria-pressed': activeEff,
                                    disabled: busy,
                                    onClick: () => void pickModel(provider.provider, model, eff),
                                  }, eff)
                                }),
                              ])
                            : null,
                        ])
                      }),
                    ]),
                  ),
          ]),
          h('div', { className: 'dsh-orch-foot', key: 'foot' }, [
            store.sidebarReady() && state.active
              ? h('button', {
                  key: 'panel',
                  type: 'button',
                  className: 'dsh-orch-btn',
                  style: { marginRight: 'auto' },
                  onClick: () => {
                    store.openOrchestration(sessionId)
                    store.closeDialog()
                  },
                }, copy.openPanel)
              : null,
            h('button', {
              key: 'refresh',
              type: 'button',
              className: 'dsh-orch-btn',
              disabled: busy,
              onClick: () => void store.load(sessionId, true, true).catch(e => setError(e instanceof Error ? e.message : String(e))),
            }, copy.refresh),
            h('button', {
              key: 'done',
              type: 'button',
              className: 'dsh-orch-btn',
              onClick: () => store.closeDialog(),
            }, copy.close),
          ]),
        ])),
        document.body,
      )
    }

    function runningLabelForKind(kind) {
      if (kind === 'plan') return copy.phasePlan
      if (kind === 'decide') return copy.phaseDecide
      if (kind === 'stall') return copy.phaseStall
      return copy.phaseReview
    }

    function OrchestratorPill({ store, ctx, sessionId, placement }) {
      const state = useOrchestratorSession(store, ctx, sessionId)
      const btnRef = useRef(null)
      const [now, setNow] = useState(() => Date.now())

      const live = state?.live
      const running = live?.status === 'running'
      useEffect(() => {
        if (!running) return
        const id = window.setInterval(() => setNow(Date.now()), 1000)
        return () => window.clearInterval(id)
      }, [running])

      if (!state.active) return null
      if (placement === 'hero' && !state.isBlank) return null
      if (placement === 'header' && state.isBlank) return null

      const orchLabel = resolveModelLabel(state.providers, state.selection)
      const execLabel = resolveModelLabel(state.providers, state.executorSelection ?? state.sessionModel)
      const effort = state.selection?.reasoningEffort
      const elapsedSec = running && typeof live.startedAt === 'number'
        ? Math.max(0, Math.floor((now - live.startedAt) / 1000))
        : 0

      let textLabel
      if (running) {
        const prefix = runningLabelForKind(live.kind)
        textLabel = elapsedSec >= 2 ? `${prefix} · ${elapsedSec}s` : prefix
      } else if (orchLabel === undefined) {
        textLabel = copy.pickOrch
      } else {
        textLabel = `${copy.seat} · ${orchLabel}${effort ? ` (${effort})` : ''}`
      }

      return h('button', {
        ref: btnRef,
        type: 'button',
        className: 'dsh-orch-pill',
        'data-empty': orchLabel === undefined && !running,
        'data-running': running,
        title: copy.title,
        onClick: () => store.openDialog(sessionId, btnRef.current, 'orchestrator'),
      },
      running ? h('span', { className: 'dsh-orch-dot', 'aria-hidden': true }) : h(OrchestratorGlyph),
      h('span', { className: 'dsh-orch-pill-name' }, textLabel),
      !running && execLabel && placement === 'hero'
        ? h('span', { className: 'dsh-orch-pill-tag' }, `${copy.execSeat}: ${execLabel}`)
        : null)
    }

    /** Native-styled "Orchestrator" row inside the composer's bottom-right model menu. */
    function OrchestratorModelMenuOption({ store, ctx, sessionId, locked, dismiss }) {
      const state = useOrchestratorSession(store, ctx, sessionId)
      if (!state.active) return null

      const modelName = resolveModelLabel(state.providers, state.selection)
      const effort = state.selection?.reasoningEffort
      const valueText = modelName === undefined
        ? copy.pickOrch
        : effort
          ? `${modelName} · ${effort}`
          : modelName

      return h('button', {
        type: 'button',
        role: 'menuitem',
        className: 'dsh-orch-menu-cell',
        disabled: locked === true,
        onClick: () => {
          dismiss?.()
          store.openDialog(sessionId, null, 'orchestrator')
        },
      }, [
        h('span', { className: 'dsh-orch-menu-label', key: 'l' }, copy.seat),
        h('span', { className: 'dsh-orch-menu-val', key: 'v' }, valueText),
        h(ChevronRight, { className: 'dsh-orch-menu-chev', key: 'c' }),
      ])
    }

    function OrchestratorLiveDock({ store, ctx, sessionId }) {
      const state = useOrchestratorSession(store, ctx, sessionId)
      const [now, setNow] = useState(() => Date.now())
      const live = state?.live
      const running = live?.status === 'running'

      useEffect(() => {
        if (!running) return
        const id = window.setInterval(() => setNow(Date.now()), 1000)
        return () => window.clearInterval(id)
      }, [running])

      // A finished review banner is time-based, so it needs a timer of its own:
      // the old code only re-rendered on incoming events, and a quiet terminal
      // state left the banner on screen until something unrelated happened.
      const terminal = state.active && live !== undefined
        && typeof live.status === 'string'
        && TERMINAL_DOCK_STATUSES.has(live.status)
        && typeof live.updatedAt === 'number'
      const bannerVisible = terminal
        && live.updatedAt > store.getDismissedAt()
        && Date.now() - live.updatedAt < DOCK_BANNER_MS

      // Depend on the banner's identity rather than on elapsed time: a clock
      // reading in the deps would tear down and re-register the timer on every
      // unrelated store notification.
      useEffect(() => {
        if (!bannerVisible) return
        const remaining = Math.max(0, DOCK_BANNER_MS - Math.max(0, Date.now() - live.updatedAt))
        const id = window.setTimeout(() => setNow(Date.now()), remaining + 50)
        return () => window.clearTimeout(id)
      }, [bannerVisible, live?.updatedAt, live?.status])

      if (!state.active || live === undefined) return null

      if (running) {
        const secs = typeof live.startedAt === 'number' ? Math.max(0, Math.floor((now - live.startedAt) / 1000)) : 0
        const head = runningLabelForKind(live.kind)
        let line = `${head} (${live.model})`
        if (typeof live.chars === 'number' && live.chars > 0) line += ` · ${live.chars}${copy.progressSuffix}`
        if (secs >= 15) line += ` · ${copy.waitedPrefix} ${secs}s`
        if (secs >= 35) line += ` · ${copy.interruptHint(state?.timeoutSeconds)}`
        return h('div', { className: 'dsh-orch-dock', role: 'status' }, [
          h('span', { className: 'dsh-orch-dot', key: 'd', 'aria-hidden': true }),
          h('span', { className: 'dsh-orch-dock-text', key: 't' }, line),
          // Interrupt only this Orchestrator call instead of sending a message,
          // which would interrupt the whole conversation.
          typeof store.runAction === 'function'
            ? h('button', {
                key: 'stop',
                type: 'button',
                className: 'dsh-orch-dock-close',
                title: copy.stopCall,
                'aria-label': copy.stopCall,
                onClick: () => {
                  void store.runAction(sessionId, 'interrupt').catch(() => {})
                },
              }, '■')
            : null,
        ])
      }

      if (bannerVisible) {
        const textLine = live.status === 'review_pass'
          ? `${copy.reviewPassDock}${live.summary ? ` · ${live.summary}` : ''}`
          : live.status === 'review_fail'
            ? `${copy.reviewFailDock}${live.summary ? ` · ${live.summary}` : ''}`
            : live.status === 'unavailable'
              ? `${copy.unavailableHint}${live.summary ? ` · ${live.summary}` : ''}`
              : copy.noConcerns
        const dataState = live.status === 'review_pass' ? 'pass' : (live.status === 'review_fail' || live.status === 'unavailable') ? 'fail' : 'info'
        return h('div', { className: 'dsh-orch-dock', 'data-state': dataState, role: 'status' }, [
          h(OrchestratorGlyph, { key: 'g' }),
          h('span', { className: 'dsh-orch-dock-text', key: 't' }, textLine),
          h('button', {
            key: 'x',
            type: 'button',
            className: 'dsh-orch-dock-close',
            'aria-label': copy.close,
            onClick: () => store.dismissDock(live.updatedAt),
          }, '×'),
        ])
      }

      return null
    }

    function parseToolResultText(block) {
      if (!block || !Array.isArray(block.content)) return ''
      return block.content
        .map(part => (part?.type === 'text' ? String(part.text ?? '') : ''))
        .filter(Boolean)
        .join('\n')
    }

    function OrchestratorToolView({ store, ctx, sessionId, block, useDisclosure, kind }) {
      const state = useOrchestratorSession(store, ctx, sessionId)
      const disclosure = typeof useDisclosure === 'function' ? useDisclosure() : { expanded: false, toggle: () => {} }
      const startedAtRef = useRef(Date.now())
      const [now, setNow] = useState(() => Date.now())

      const done = block !== undefined && block !== null && 'kind' in block
      const running = !done
      useEffect(() => {
        if (!running) return
        const id = window.setInterval(() => setNow(Date.now()), 1000)
        return () => window.clearInterval(id)
      }, [running])

      const title = kind === 'plan'
        ? copy.planToolTitle
        : kind === 'decide'
          ? copy.decideToolTitle
          : copy.reviewToolTitle

      const requestHint = !done
        ? (typeof block?.args?.text === 'function'
            ? (block.args.text('question') ?? block.args.text('summary') ?? block.args.text('verification') ?? '')
            : '')
        : (() => {
            try {
              const parsed = JSON.parse(block?.call?.argsRaw ?? '{}')
              return parsed.question ?? parsed.summary ?? parsed.verification ?? ''
            } catch {
              return ''
            }
          })()

      const modelName = resolveModelLabel(state.providers, state.selection) ?? state?.selection?.model ?? ''
      if (running) {
        const startedAt = state?.live?.status === 'running' && typeof state.live.startedAt === 'number'
          ? state.live.startedAt
          : startedAtRef.current
        const secs = Math.max(0, Math.floor((now - startedAt) / 1000))
        const parts = [modelName, requestHint].filter(Boolean)
        if (secs >= 15) parts.push(`${copy.waitedPrefix} ${secs}s`)
        if (secs >= 35) parts.push(copy.interruptHint(state?.timeoutSeconds))
        return h('div', { className: 'dsh-orch-tool' },
          h('div', { className: 'dsh-orch-tool-head' }, [
            h('span', { className: 'dsh-orch-dot', key: 'd', 'aria-hidden': true }),
            h('span', { className: 'dsh-orch-tool-title', key: 't' }, title),
            h('span', { className: 'dsh-orch-tool-meta', key: 'm' }, parts.join(' · ')),
          ]),
        )
      }

      const rawOut = parseToolResultText(block)
      const lines = rawOut.split('\n')
      const firstLine = lines[0] ?? ''
      const bodyText = lines.slice(1).join('\n').trim() || rawOut.trim()

      let verdictBadge = null
      if (kind === 'review') {
        if (firstLine.includes('[PASS_WITH_NOTES]')) {
          verdictBadge = h('span', { className: 'dsh-orch-badge', 'data-verdict': 'pass', key: 'vb' }, copy.verdictPassNotes)
        } else if (firstLine.includes('[PASS]')) {
          verdictBadge = h('span', { className: 'dsh-orch-badge', 'data-verdict': 'pass', key: 'vb' }, copy.verdictPass)
        } else if (firstLine.includes('[FAIL]')) {
          verdictBadge = h('span', { className: 'dsh-orch-badge', 'data-verdict': 'fail', key: 'vb' }, copy.verdictFail)
        }
      }

      return h('div', { className: 'dsh-orch-tool' }, [
        h('button', {
          key: 'head',
          type: 'button',
          className: 'dsh-orch-tool-head',
          'aria-expanded': disclosure.expanded === true,
          onClick: () => disclosure.toggle?.(),
        }, [
          h(OrchestratorGlyph, { key: 'g' }),
          h('span', { className: 'dsh-orch-tool-title', key: 't' }, title),
          verdictBadge,
          h('span', { className: 'dsh-orch-tool-meta', key: 'm' },
            [firstLine || modelName, requestHint].filter(Boolean).join(' · ')),
          h(ChevronRight, {
            key: 'c',
            style: { transform: disclosure.expanded ? 'rotate(90deg)' : 'none', transition: 'transform .12s', flex: 'none' },
          }),
        ]),
        disclosure.expanded
          ? h('div', { className: 'dsh-orch-tool-body', key: 'body' }, [
              requestHint
                ? h('div', { key: 'q' }, [
                    h('div', { className: 'dsh-orch-tool-sec', key: 'ql' }, copy.toolExpandedInput),
                    h('pre', { className: 'dsh-orch-tool-pre', key: 'qt' }, requestHint),
                  ])
                : null,
              bodyText
                ? h('div', { key: 'a' }, [
                    h('div', { className: 'dsh-orch-tool-sec', key: 'al' }, copy.toolExpandedOutput),
                    h('pre', { className: 'dsh-orch-tool-pre', key: 'at' }, bodyText),
                  ])
                : null,
            ])
          : null,
      ])
    }

    // -------------------------------------------------------------------------
    // Right-Sidebar orchestration page: seats, plan, checklist and step flow
    // -------------------------------------------------------------------------

    /** Live-status fingerprint: only a real change should force a panel refresh. */
    function liveSignature(state) {
      const live = state?.live
      if (live === undefined || live === null) return 'none'
      return `${live.status ?? ''}|${live.kind ?? ''}|${live.updatedAt ?? 0}|${live.verdict ?? ''}`
    }

    function useOrchestrationSnapshot(sessionId, visible, store) {
      const [data, setData] = useState({
        loaded: false,
        forSession: undefined,
        snapshot: undefined,
        unavailable: false,
      })
      const [refreshToken, setRefreshToken] = useState(0)

      useEffect(() => {
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          setData({ loaded: true, forSession: undefined, snapshot: null, unavailable: false })
          return () => {}
        }
        if (visible === false) return () => {}
        let cancelled = false
        let timer
        let lastLive = false
        setData(previous => previous.forSession === sessionId && previous.loaded
          ? { ...previous, unavailable: false }
          : { loaded: false, forSession: sessionId, snapshot: undefined, unavailable: false })

        function schedule(delay) {
          if (cancelled) return
          if (timer !== undefined) clearClientTimeout(timer)
          timer = setClientTimeout(() => { void load() }, delay)
        }

        async function load() {
          try {
            const response = await fetch(`/api/orchestrator-mode/orchestration?sessionId=${encodeURIComponent(sessionId)}`, {
              cache: 'no-store',
              credentials: 'same-origin',
            })
            if (cancelled) return
            if (response.status === 404) {
              let detail
              try { detail = await response.json() } catch {}
              if (cancelled) return
              if (detail?.error === 'session not found') {
                setData({ loaded: true, forSession: sessionId, snapshot: null, unavailable: false })
                schedule(ORCH_POLL_IDLE_MS)
                return
              }
              setData({ loaded: true, forSession: sessionId, snapshot: null, unavailable: true })
              return
            }
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            const snapshot = await response.json()
            if (cancelled) return
            lastLive = snapshot?.live?.status === 'running' || snapshot?.turnOpen === true
            setData({ loaded: true, forSession: sessionId, snapshot, unavailable: false })
            schedule(lastLive ? ORCH_POLL_LIVE_MS : ORCH_POLL_IDLE_MS)
          } catch {
            if (cancelled) return
            setData({ loaded: true, forSession: sessionId, snapshot: null, unavailable: true })
            schedule(ORCH_POLL_ERROR_MS)
          }
        }

        const onVisibility = () => {
          if (typeof document !== 'undefined' && document.visibilityState === 'visible') schedule(0)
        }
        void load()
        if (typeof document !== 'undefined') document.addEventListener?.('visibilitychange', onVisibility)
        return () => {
          cancelled = true
          if (timer !== undefined) clearClientTimeout(timer)
          if (typeof document !== 'undefined') document.removeEventListener?.('visibilitychange', onVisibility)
        }
      }, [sessionId, refreshToken, visible])

      // The store keeps an SSE channel open per session. Wake the panel as soon
      // as the Orchestrator starts (or finishes) instead of waiting for the next
      // idle poll, which can be up to 8s away.
      useEffect(() => {
        if (store === undefined || typeof store.subscribe !== 'function' || visible === false) return () => {}
        if (typeof sessionId !== 'string' || sessionId.length === 0) return () => {}
        let last = liveSignature(store.sessionStatus(sessionId))
        let timer
        const unsubscribe = store.subscribe(() => {
          const next = liveSignature(store.sessionStatus(sessionId))
          if (next === last) return
          last = next
          if (timer !== undefined) clearClientTimeout(timer)
          timer = setClientTimeout(() => {
            timer = undefined
            setRefreshToken(token => token + 1)
          }, 120)
        })
        return () => {
          unsubscribe()
          if (timer !== undefined) clearClientTimeout(timer)
        }
      }, [store, sessionId, visible])

      return {
        ...data,
        current: data.forSession === sessionId,
        retry: () => setRefreshToken(token => token + 1),
      }
    }

    function reviewTone(verdict) {
      if (verdict === 'pass' || verdict === 'pass_with_notes') return 'pass'
      if (verdict === 'fail') return 'fail'
      return 'muted'
    }

    function reviewLabel(verdict) {
      if (verdict === 'pass') return copy.reviewPassShort
      if (verdict === 'pass_with_notes') return copy.reviewNotesShort
      if (verdict === 'fail') return copy.reviewFailShort
      return copy.reviewUnavailableShort
    }

    function reviewModeLabel(mode) {
      if (mode === 'threaded') return copy.reviewModeThreaded
      if (mode === 'single_auto_no_cache') return copy.reviewModeNoCache
      if (mode === 'single_budget') return copy.reviewModeBudget
      if (mode === 'single_long_thread') return copy.reviewModeLongThread
      return copy.reviewModeSingle
    }

    /** "缓存 82%（较上轮 +40）" for the review trail tooltip. */
    function cacheTrendText(current, previous) {
      if (typeof current !== 'number' || !Number.isFinite(current)) return undefined
      const value = Math.min(100, Math.max(0, Math.round(current)))
      if (typeof previous !== 'number' || !Number.isFinite(previous)) {
        return `${copy.cacheTrendLabel} ${value}%`
      }
      const delta = value - Math.min(100, Math.max(0, Math.round(previous)))
      const trend = delta === 0 ? copy.cacheTrendSame : `${delta > 0 ? '+' : ''}${delta}`
      return `${copy.cacheTrendLabel} ${value}% (${trend})`
    }

    /** Best-effort clipboard write; returns whether the text was handed over. */
    function copyTextToClipboard(text) {
      try {
        const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard
        if (clipboard !== undefined && typeof clipboard.writeText === 'function') {
          void clipboard.writeText(text)
          return true
        }
      } catch {}
      return false
    }

    /** Markdown export of this round: plan, decisions, verdict, usage. */
    function buildRoundSummary(snapshot) {
      const lines = ['## Orchestrator round summary']
      const plan = snapshot?.plan
      lines.push('', '### Plan', typeof plan?.text === 'string' && plan.text.length > 0 ? plan.text : '(none)')
      const decisions = Array.isArray(snapshot?.decisions) ? snapshot.decisions : []
      lines.push('', '### Decisions')
      if (decisions.length === 0) lines.push('(none)')
      for (const decision of decisions) {
        const label = decision?.kind === 'stall' ? 'Stall check' : 'Decision'
        const step = typeof decision?.step === 'number' ? ` #${decision.step}` : ''
        if (typeof decision?.question === 'string' && decision.question.length > 0) {
          lines.push(`- [${label}${step}] ${decision.question} -> ${decision.text ?? ''}`)
        } else if (typeof decision?.text === 'string' && decision.text.length > 0) {
          lines.push(`- [${label}${step}] ${decision.text}`)
        }
      }
      const review = snapshot?.review
      lines.push('', '### Review')
      if (review === undefined) {
        lines.push('(no review yet)')
      } else {
        lines.push(`Verdict: ${String(review.verdict ?? 'unknown').toUpperCase()}`)
        if (typeof review.summary === 'string' && review.summary.length > 0) lines.push(review.summary)
        if (review.requirements !== undefined) {
          lines.push(`Requirements: ${review.requirements.satisfied ?? 0}/${review.requirements.total ?? 0}`)
        }
        const findings = Array.isArray(review.findings) ? review.findings : []
        if (findings.length > 0) {
          lines.push('', 'Findings:')
          for (const finding of findings) {
            const location = typeof finding?.file === 'string'
              ? ` ${finding.file}${typeof finding.line === 'number' ? `:${finding.line}` : ''}`
              : ''
            lines.push(`- [${finding?.severity ?? 'major'}]${location} ${finding?.problem ?? ''}${finding?.fix ? ` -> Fix: ${finding.fix}` : ''}`)
          }
        }
      }
      const usage = snapshot?.usage
      if (usage !== undefined) {
        const formatSeat = (seat) => seat === undefined
          ? undefined
          : `${seat.calls ?? 0} calls · ${seat.inputTokens ?? 0} in / ${seat.outputTokens ?? 0} out${typeof seat.cacheHitRate === 'number' ? ` · ${seat.cacheHitRate}% cache` : ''}`
        lines.push('', '### Usage')
        const planner = formatSeat(usage.planner)
        const executor = formatSeat(usage.executor)
        if (planner !== undefined) lines.push(`- Planner: ${planner}`)
        if (executor !== undefined) lines.push(`- Executor: ${executor}`)
      }
      return lines.join('\n')
    }

    function gateTone(gate) {
      if (gate === 'failed') return 'fail'
      if (gate === 'passed') return 'pass'
      return 'muted'
    }

    function gateLabel(gate) {
      if (gate === 'failed') return copy.gateFailed
      if (gate === 'passed') return copy.gatePassed
      if (gate === 'exhausted') return copy.gateLimitReached
      return copy.gateNeedsReview
    }

    function SeatRow({ seat, onOpen }) {
      const role = seat.role === 'planner' ? 'planner' : 'executor'
      const modelLabel = seat.disabled === true
        ? copy.seatDisabled
        : (seat.name ?? seat.model ?? copy.seatUnset)
      const hasTokens = typeof seat.inputTokens === 'number' || typeof seat.outputTokens === 'number'
      const cacheShare = typeof seat.cacheHitRate === 'number'
        ? `${seat.cacheHitRate}% ${copy.spendCached}`
        : (typeof seat.calls === 'number' && seat.calls > 0 && seat.cacheReported === false ? copy.cacheUnreported : undefined)
      const clickable = typeof onOpen === 'function'
      return h('div', {
        className: 'dsh-orch-seat',
        'data-role': role,
        'data-active': seat.active === true,
        'data-clickable': clickable,
        ...(clickable
          ? {
              role: 'button',
              tabIndex: 0,
              title: copy.openSettings,
              onClick: () => onOpen(role === 'planner' ? 'orchestrator' : 'executor'),
              onKeyDown: (event) => {
                if (event?.key === 'Enter' || event?.key === ' ') {
                  event.preventDefault?.()
                  onOpen(role === 'planner' ? 'orchestrator' : 'executor')
                }
              },
            }
          : {}),
      }, [
        h('span', { className: 'dsh-orch-seat-chip', 'data-role': role, key: 'chip' },
          role === 'planner' ? copy.seatPlanner : copy.seatExecutor),
        h('span', {
          className: 'dsh-orch-seat-model',
          key: 'model',
          ...(typeof seat.model === 'string' ? { title: seat.model } : {}),
        }, modelLabel),
        typeof seat.reasoningEffort === 'string' && seat.reasoningEffort.length > 0
          ? h('span', { className: 'dsh-orch-seat-effort', key: 'eff' }, seat.reasoningEffort)
          : null,
        seat.active === true
          ? h('span', { className: 'dsh-orch-seat-live', key: 'live' }, copy.seatActive)
          : null,
        h('span', { className: 'dsh-orch-seat-meta', key: 'meta' }, [
          typeof seat.calls === 'number'
            ? h('span', { key: 'calls' }, `${seat.calls} ${copy.seatCalls}`)
            : null,
          hasTokens
            ? h('span', {
                key: 'tokens',
                title: `${copy.tokenIn} / ${copy.tokenOut}`,
              }, `↑${formatTokenCount(seat.inputTokens)} ↓${formatTokenCount(seat.outputTokens)}`)
            : null,
          cacheShare === undefined
            ? null
            : h('span', { key: 'cache', title: copy.spendCached }, cacheShare),
        ]),
      ])
    }

    /** Minimal inline markdown: bold, italic and code, the three the plan uses most. */
    function renderInlineMarkdown(text, keyPrefix) {
      const nodes = []
      const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)/g
      let cursor = 0
      let match
      let index = 0
      while ((match = pattern.exec(text)) !== null) {
        if (match.index > cursor) nodes.push(text.slice(cursor, match.index))
        const token = match[0]
        const key = `${keyPrefix}:i${index}`
        index += 1
        if (token.startsWith('**') && token.endsWith('**')) {
          nodes.push(h('strong', { key }, token.slice(2, -2)))
        } else if (token.startsWith('`') && token.endsWith('`')) {
          nodes.push(h('code', { className: 'dsh-orch-md-code', key }, token.slice(1, -1)))
        } else {
          nodes.push(h('em', { key }, token.slice(1, -1)))
        }
        cursor = match.index + token.length
      }
      if (cursor < text.length) nodes.push(text.slice(cursor))
      return nodes
    }

    /** A compact renderer for the Orchestrator's Markdown plan (no external dependency). */
    function renderPlanMarkdown(text) {
      const lines = String(text).split(/\r?\n/)
      const blocks = []
      let fence = null
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index]
        if (fence !== null) {
          if (/^\s*```/.test(line)) {
            blocks.push(h('pre', { className: 'dsh-orch-md-pre', key: `code:${blocks.length}` }, fence.join('\n')))
            fence = null
          } else {
            fence.push(line)
          }
          continue
        }
        if (/^\s*```/.test(line)) {
          fence = []
          continue
        }
        if (line.trim().length === 0) continue
        const heading = /^(#{1,6})\s+(.*)$/.exec(line)
        if (heading !== null) {
          blocks.push(h('div', {
            className: 'dsh-orch-md-h',
            key: `h:${blocks.length}`,
            'data-level': heading[1].length,
          }, renderInlineMarkdown(heading[2], `h:${blocks.length}`)))
          continue
        }
        const bullet = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line)
        if (bullet !== null) {
          blocks.push(h('div', {
            className: 'dsh-orch-md-li',
            key: `li:${blocks.length}`,
            style: { paddingLeft: `${Math.min(3, Math.floor(bullet[1].length / 2)) * 12}px` },
          }, [
            h('span', { className: 'dsh-orch-md-marker', key: 'm' },
              /^\d/.test(bullet[2]) ? bullet[2] : '•'),
            h('span', { className: 'dsh-orch-md-li-text', key: 't' },
              renderInlineMarkdown(bullet[3], `li:${blocks.length}`)),
          ]))
          continue
        }
        blocks.push(h('div', {
          className: 'dsh-orch-md-p',
          key: `p:${blocks.length}`,
        }, renderInlineMarkdown(line, `p:${blocks.length}`)))
      }
      if (fence !== null && fence.length > 0) {
        blocks.push(h('pre', { className: 'dsh-orch-md-pre', key: `code:${blocks.length}` }, fence.join('\n')))
      }
      return blocks.length > 0 ? blocks : [String(text)]
    }

    function PlanBlock({ text }) {
      const [open, setOpen] = useState(false)
      const lines = String(text).split(/\r?\n/)
      // A two-paragraph plan can still overflow the clamped preview; offer the
      // toggle for long text as well as for many lines.
      const expandable = lines.length > 3 || String(text).length > 220
      return h(React.Fragment, null,
        h('div', { className: 'dsh-orch-plan', 'data-open': open }, renderPlanMarkdown(text)),
        expandable
          ? h('button', {
              type: 'button',
              className: 'dsh-orch-plan-link',
              onClick: () => setOpen(value => !value),
            }, open ? copy.planCollapse : copy.planExpand(lines.length))
          : null)
    }

    function TodoRow({ todo }) {
      const state = todo.status === 'completed'
        ? 'completed'
        : todo.status === 'in_progress'
          ? 'in_progress'
          : 'pending'
      return h('div', { className: 'dsh-orch-todo', 'data-state': state }, [
        h('span', { className: 'dsh-orch-todo-glyph', key: 'g' }, todoStateGlyph(state)),
        h('span', { className: 'dsh-orch-todo-text', key: 't' }, todo.content),
      ])
    }

    function StepRow({ step, now }) {
      const [open, setOpen] = useState(false)
      const state = step.state === 'ACTIVE' || step.state === 'ERROR' || step.state === 'CANCELED'
        ? step.state
        : 'DONE'
      const endedAt = typeof step.endedAt === 'number'
        ? step.endedAt
        : state === 'ACTIVE'
          ? now
          : undefined
      const duration = typeof step.startedAt === 'number' && typeof endedAt === 'number'
        ? formatStepDuration(Math.max(0, endedAt - step.startedAt))
        : ''
      const detail = typeof step.detail === 'string' && step.detail.length > 0 ? step.detail : undefined
      return h('div', {
        className: 'dsh-orch-step',
        'data-seat': step.seat === 'planner' ? 'planner' : 'executor',
        'data-state': state,
        'data-clickable': detail !== undefined,
        ...(detail === undefined
          ? {}
          : {
              role: 'button',
              tabIndex: 0,
              'aria-expanded': open,
              onClick: () => setOpen(value => !value),
              onKeyDown: (event) => {
                if (event?.key === 'Enter' || event?.key === ' ') {
                  event.preventDefault?.()
                  setOpen(value => !value)
                }
              },
            }),
      }, [
        h('span', {
          className: 'dsh-orch-step-dot',
          key: 'dot',
          title: state === 'ACTIVE' ? copy.stepActive : state === 'ERROR' ? copy.stepError : state === 'CANCELED' ? copy.stepCanceled : '',
        }, stepStateGlyph(state)),
        h('span', { className: 'dsh-orch-step-tool', key: 'tool', title: step.tool }, step.tool),
        h('span', { className: 'dsh-orch-step-brief', key: 'brief', title: step.brief ?? '' }, step.brief ?? ''),
        duration.length > 0
          ? h('span', {
              className: 'dsh-orch-step-dur',
              key: 'dur',
              'data-live': state === 'ACTIVE',
            }, duration)
          : null,
        open && detail !== undefined
          ? h('div', { className: 'dsh-orch-step-detail', key: 'detail' }, detail)
          : null,
      ])
    }

    /** Compact glyph for one round of the review trail. */
    function reviewTrailGlyph(entry) {
      const findings = Array.isArray(entry?.findings) ? entry.findings.length : 0
      if (entry?.verdict === 'fail') return findings > 0 ? `✗${findings}` : '✗'
      if (entry?.verdict === 'pass_with_notes') return '✓·'
      if (entry?.verdict === 'pass') return '✓'
      return '?'
    }

    function FindingRow({ finding }) {
      const severity = typeof finding?.severity === 'string' && finding.severity.length > 0
        ? finding.severity
        : 'major'
      const location = typeof finding?.file === 'string' && finding.file.length > 0
        ? `${finding.file}${typeof finding.line === 'number' ? `:${finding.line}` : ''}`
        : undefined
      return h('div', { className: 'dsh-orch-finding' }, [
        h('span', { className: 'dsh-orch-finding-sev', 'data-sev': severity, key: 'sev' }, severity),
        h('span', { className: 'dsh-orch-finding-text', key: 'text' }, [
          location === undefined
            ? null
            : h('span', { className: 'dsh-orch-finding-loc', key: 'loc' }, `${location} `),
          h('span', { key: 'p' }, typeof finding?.problem === 'string' ? finding.problem : ''),
        ]),
        // v0.7.1 #20: copy one finding straight into the next edit request.
        h('button', {
          key: 'copy',
          type: 'button',
          className: 'dsh-orch-copy',
          title: copy.copyFinding,
          'aria-label': copy.copyFinding,
          onClick: () => copyTextToClipboard(
            `- [${severity}]${location === undefined ? '' : ` ${location}`} ${finding?.problem ?? ''}${finding?.fix ? ` -> Fix: ${finding.fix}` : ''}`,
          ),
        }, copy.copyFinding),
      ])
    }

    function DecisionRow({ decision }) {
      const stallLabel = decision?.kind === 'stall'
        ? `${copy.stallBadge}${typeof decision.step === 'number' ? ` · #${decision.step}` : ''}`
        : undefined
      return h('div', { className: 'dsh-orch-decision' }, [
        stallLabel === undefined
          ? null
          : h('div', { className: 'dsh-orch-decision-q', key: 'stall' }, stallLabel),
        typeof decision?.question === 'string' && decision.question.length > 0
          ? h('div', { className: 'dsh-orch-decision-q', key: 'q' }, decision.question)
          : null,
        typeof decision?.text === 'string' && decision.text.length > 0
          ? h('div', { className: 'dsh-orch-decision-text', key: 't' }, decision.text)
          : null,
      ])
    }

    function OrchestrationPanelView({ snapshot, now, onOpenSettings, reviewIndex, onAction }) {
      const seats = Array.isArray(snapshot?.seats)
        ? snapshot.seats.filter(seat => seat !== null && typeof seat === 'object')
        : []
      const steps = Array.isArray(snapshot?.steps) ? snapshot.steps : []
      const todos = Array.isArray(snapshot?.todos) ? snapshot.todos : []
      const plan = snapshot?.plan
      const review = snapshot?.review ?? undefined
      const reviewHistory = Array.isArray(snapshot?.reviewHistory)
        ? snapshot.reviewHistory.filter(item => item !== null && typeof item === 'object')
        : (review === undefined ? [] : [review])
      // A pick is a *pin* on the trail the reader was looking at. Recording the
      // trail's identity with it means a newly arrived round retires the pin on
      // its own: no effect, no double render, and the view still follows the
      // latest round unless the reader deliberately stepped back.
      const trailKey = `${reviewHistory.length}|${reviewHistory
        .map(entry => `${typeof entry?.round === 'number' ? entry.round : ''}@${typeof entry?.at === 'number' ? entry.at : ''}`)
        .join('|')}`
      const [pinned, setPinned] = useState(undefined)
      const pinnedRound = pinned !== undefined && pinned.trailKey === trailKey ? pinned.index : undefined
      const trailSelection = typeof reviewIndex === 'number'
        ? reviewIndex
        : (typeof pinnedRound === 'number' ? pinnedRound : reviewHistory.length - 1)
      const activeReview = reviewHistory[trailSelection] ?? review
      const [stepFilter, setStepFilter] = useState('all')
      const reviewGate = typeof snapshot?.reviewGate === 'string' && snapshot.reviewGate.length > 0
        ? snapshot.reviewGate
        : undefined
      // 'clean' means nothing has changed since the last review (or nothing has
      // been edited yet); it is not a pending gate and must not render a chip.
      const gateVisible = reviewGate === 'needs_review'
        || reviewGate === 'failed'
        || reviewGate === 'passed'
        || reviewGate === 'exhausted'
      const reviewFindings = Array.isArray(activeReview?.findings) ? activeReview.findings : []
      const reviewRequirements = activeReview?.requirements
      const reviewIssues = Array.isArray(reviewRequirements?.issues) ? reviewRequirements.issues : []
      const decisions = Array.isArray(snapshot?.decisions)
        ? snapshot.decisions.filter(item => item !== null && typeof item === 'object')
        : []
      const live = snapshot?.live?.status === 'running'
      const runningSteps = steps.filter(step => step.state === 'ACTIVE').length
      const doneTodos = todos.filter(todo => todo.status === 'completed').length

      const [copied, setCopied] = useState(false)
      const copyRoundSummary = () => {
        if (!copyTextToClipboard(buildRoundSummary(snapshot))) return
        setCopied(true)
        if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
          window.setTimeout(() => setCopied(false), 1500)
        }
      }
      const header = h('div', { className: 'dsh-orch-panel-head', key: 'head' }, [
        h('span', {
          className: 'dsh-orch-live-dot',
          key: 'live',
          'data-live': live,
          'aria-hidden': true,
        }),
        h('span', { className: 'dsh-orch-panel-title', key: 'title' }, copy.orchTab),
        h('span', {
          className: 'dsh-orch-chip',
          key: 'mode',
          'data-tone': snapshot?.active === true ? 'planner' : 'muted',
        }, snapshot?.active === true ? copy.modeOrchestrator : copy.modeStandard),
        typeof snapshot?.turn === 'number'
          ? h('span', { className: 'dsh-orch-chip', key: 'turn', 'data-tone': 'muted' },
              `${copy.turnPrefix} ${snapshot.turn} ${copy.turnSuffix}`.trim())
          : null,
        review === undefined
          ? null
          : h('span', {
              className: 'dsh-orch-chip',
              key: 'review',
              'data-tone': reviewTone(review.verdict),
              ...(typeof review.summary === 'string' && review.summary.length > 0 ? { title: review.summary } : {}),
            }, reviewLabel(review.verdict)),
        !gateVisible
          ? null
          : h('span', {
              className: 'dsh-orch-chip',
              key: 'gate',
              'data-tone': gateTone(reviewGate),
            }, gateLabel(reviewGate)),
        typeof snapshot?.reviewMode === 'string'
          ? h('span', {
              className: 'dsh-orch-chip',
              key: 'rmode',
              'data-tone': 'muted',
            }, reviewModeLabel(snapshot.reviewMode))
          : null,
        h('button', {
          className: 'dsh-orch-copy',
          key: 'summary',
          type: 'button',
          title: copy.copySummary,
          onClick: copyRoundSummary,
        }, copied ? copy.copied : copy.copySummary),
        h('span', { className: 'dsh-orch-panel-meta', key: 'meta' },
          runningSteps > 0 ? copy.runningCount(runningSteps) : copy.idle),
      ])

      const seatsSection = h('section', { className: 'dsh-orch-sec', key: 'seats' }, [
        h('div', { className: 'dsh-orch-sec-head', key: 'head' }, [
          h('b', { key: 'b' }, copy.seatsSection),
          h('span', { className: 'dsh-orch-sec-count', key: 'c' }, String(seats.length)),
        ]),
        ...seats.map(seat => h(SeatRow, { key: seat.role, seat, onOpen: onOpenSettings })),
      ])

      const planSection = h('section', { className: 'dsh-orch-sec', key: 'plan' }, [
        h('div', { className: 'dsh-orch-sec-head', key: 'head' }, [h('b', { key: 'b' }, copy.planSection)]),
        plan?.text
          ? h(PlanBlock, { text: plan.text })
          : h('div', { className: 'dsh-orch-panel-status', key: 'empty', style: { padding: 0 } }, copy.planEmpty),
      ])

      const reviewTrail = reviewHistory.length > 1
        ? h('div', { className: 'dsh-orch-review-trail', key: 'trail' }, [
            h('span', { key: 'label' }, copy.reviewTrail),
            ...reviewHistory.map((entry, index) => h('button', {
              key: `r${index}`,
              type: 'button',
              className: 'dsh-orch-review-round',
              'data-tone': reviewTone(entry.verdict),
              'data-selected': index === trailSelection,
              ...(() => {
                const trend = cacheTrendText(entry.cacheHitRate, reviewHistory[index - 1]?.cacheHitRate)
                const title = [typeof entry.summary === 'string' ? entry.summary : undefined, trend]
                  .filter(part => typeof part === 'string' && part.length > 0)
                  .join('\n')
                return title.length === 0 ? {} : { title }
              })(),
              onClick: () => setPinned({ trailKey, index }),
            }, `${typeof entry.round === 'number' ? `R${entry.round}` : `R${index + 1}`} ${reviewTrailGlyph(entry)}`)),
          ])
        : null

      // 'needs_review' and 'failed' are the two states a bypass can release;
      // 'passed' has nothing to release and 'exhausted' was already released.
      const gateLocked = reviewGate === 'needs_review' || reviewGate === 'failed'
      const reviewSection = reviewHistory.length === 0 && !gateLocked
        ? null
        : h('section', { className: 'dsh-orch-sec', key: 'review' }, [
            h('div', { className: 'dsh-orch-sec-head', key: 'head' }, [
              h('b', { key: 'b' }, copy.reviewSection),
              reviewFindings.length > 0
                ? h('span', { className: 'dsh-orch-sec-count', key: 'c' },
                    `${copy.reviewFindings} ${reviewFindings.length}`)
                : null,
              activeReview?.fallback === undefined
                ? null
                : h('span', {
                    className: 'dsh-orch-sec-count',
                    key: 'fb',
                    title: typeof activeReview.fallback.reason === 'string' ? activeReview.fallback.reason : undefined,
                  }, `${copy.fallbackBadge} · ${activeReview.fallback.model ?? activeReview.fallback.provider ?? ''}`),
              typeof onAction === 'function'
                ? h('span', { className: 'dsh-orch-sec-actions', key: 'actions' }, [
                    reviewHistory.length > 0
                      ? h('button', {
                          key: 'reset',
                          type: 'button',
                          className: 'dsh-orch-mini',
                          onClick: () => onAction('reset_review'),
                        }, copy.resetReview)
                      : null,
                    gateLocked
                      ? h('button', {
                          key: 'bypass',
                          type: 'button',
                          className: 'dsh-orch-mini',
                          onClick: () => onAction('bypass_gate'),
                        }, copy.bypassGate)
                      : null,
                  ])
                : null,
            ]),
            reviewTrail,
            typeof activeReview?.summary === 'string' && activeReview.summary.length > 0
              ? h('p', { className: 'dsh-orch-review-summary', key: 'summary' }, activeReview.summary)
              : null,
            reviewRequirements === undefined
              ? null
              : h('div', { className: 'dsh-orch-req-head', key: 'req' },
                  `${copy.requirementsCheck} ${reviewRequirements.satisfied ?? 0}/${reviewRequirements.total ?? 0}`),
            ...(reviewIssues.length > 0
              ? reviewIssues.slice(0, 6).map((item, index) => h('div', { className: 'dsh-orch-req', key: `req${index}` }, [
                  h('span', { className: 'dsh-orch-req-sev', 'data-sev': item.status, key: 'sev' }, item.status),
                  h('span', { className: 'dsh-orch-req-text', key: 'text' }, [
                    h('span', { key: 'r' }, item.requirement ?? ''),
                    typeof item.evidence === 'string' && item.evidence.length > 0
                      ? h('span', { className: 'dsh-orch-req-evidence', key: 'ev' }, ` — ${item.evidence}`)
                      : null,
                  ]),
                ]))
              : []),
            ...(reviewFindings.length > 0
              ? reviewFindings.slice(0, 6).map((finding, index) => h(FindingRow, { key: `f${index}`, finding }))
              : [h('div', { className: 'dsh-orch-panel-status', key: 'none', style: { padding: 0 } },
                  copy.reviewNoFindings)]),
          ])

      const decisionsSection = decisions.length === 0
        ? null
        : h('section', { className: 'dsh-orch-sec', key: 'decisions' }, [
            h('div', { className: 'dsh-orch-sec-head', key: 'head' }, [
              h('b', { key: 'b' }, copy.decisionsSection),
              h('span', { className: 'dsh-orch-sec-count', key: 'c' }, String(decisions.length)),
            ]),
            ...decisions.map((decision, index) => h(DecisionRow, { key: `d${index}`, decision })),
          ])

      const checklistSection = h('section', { className: 'dsh-orch-sec', key: 'todos' }, [
        h('div', { className: 'dsh-orch-sec-head', key: 'head' }, [
          h('b', { key: 'b' }, copy.checklistSection),
          todos.length > 0
            ? h('span', { className: 'dsh-orch-sec-count', key: 'c' }, `${doneTodos}/${todos.length}`)
            : null,
        ]),
        todos.length > 0
          ? todos.map((todo, index) => h(TodoRow, { key: `${index}:${todo.content}`, todo }))
          : h('div', { className: 'dsh-orch-panel-status', key: 'empty', style: { padding: 0 } }, copy.checklistEmpty),
      ])

      const visibleSteps = stepFilter === 'planner'
        ? steps.filter(step => step.seat === 'planner')
        : stepFilter === 'failed'
          ? steps.filter(step => step.state === 'ERROR' || step.state === 'CANCELED')
          : steps
      const stepFilters = steps.length > 6 || steps.some(step => step.state === 'ERROR')
        ? h('div', { className: 'dsh-orch-filters', key: 'filters' }, [
            [['all', copy.stepsAll], ['planner', copy.stepsPlanner], ['failed', copy.stepsFailed]]
              .map(([id, label]) => h('button', {
                key: id,
                type: 'button',
                className: 'dsh-orch-filter',
                'aria-pressed': stepFilter === id,
                onClick: () => setStepFilter(id),
              }, label)),
          ])
        : null
      const stepsSection = h('section', { className: 'dsh-orch-sec', key: 'steps' }, [
        h('div', { className: 'dsh-orch-sec-head', key: 'head' }, [
          h('b', { key: 'b' }, copy.stepsSection),
          h('span', { className: 'dsh-orch-sec-count', key: 'c' }, String(visibleSteps.length)),
        ]),
        stepFilters,
        steps.length === 0
          ? h('div', { className: 'dsh-orch-panel-status', key: 'empty', style: { padding: 0 } }, copy.stepsEmpty)
          : visibleSteps.length === 0
            ? h('div', { className: 'dsh-orch-panel-status', key: 'filtered', style: { padding: 0 } }, copy.stepsFilterEmpty)
            : visibleSteps.map(step => h(StepRow, { key: step.id, step, now })),
      ])

      const usageBits = []
      const plannerUsage = snapshot?.usage?.planner
      if (plannerUsage !== undefined && plannerUsage !== null && (plannerUsage.calls > 0 || plannerUsage.inputTokens > 0 || plannerUsage.outputTokens > 0)) {
        const hitRate = cacheHitRateOf(plannerUsage, plannerUsage.inputTokens, plannerUsage.cachedTokens)
        const cachedShare = hitRate !== undefined
          ? ` (${hitRate}% ${copy.spendCached})`
          : (plannerUsage.calls > 0 && plannerUsage.cacheReported === false ? ` · ${copy.cacheUnreported}` : '')
        const cacheWriteNote = typeof plannerUsage.cacheWriteTokens === 'number' && plannerUsage.cacheWriteTokens > 0
          ? ` · ${formatTokenCount(plannerUsage.cacheWriteTokens)} ${copy.spendCacheWrite}`
          : ''
        const thinking = typeof plannerUsage.thinkingTokens === 'number' && plannerUsage.thinkingTokens > 0
          ? ` · ${formatTokenCount(plannerUsage.thinkingTokens)} ${copy.thinkingLabel}`
          : ''
        const elapsed = typeof plannerUsage.durationMs === 'number' && plannerUsage.durationMs > 0
          ? ` · ${formatStepDuration(plannerUsage.durationMs)}`
          : ''
        usageBits.push(`${copy.seatPlanner} ↑${formatTokenCount(plannerUsage.inputTokens)}${cachedShare}${cacheWriteNote} ↓${formatTokenCount(plannerUsage.outputTokens)}${thinking}${elapsed}`)
      }
      const executorUsage = snapshot?.usage?.executor
      if (executorUsage !== undefined && executorUsage !== null && (executorUsage.calls > 0 || executorUsage.inputTokens > 0 || executorUsage.outputTokens > 0)) {
        const executorHit = cacheHitRateOf(executorUsage, executorUsage.inputTokens, executorUsage.cachedTokens)
        const executorCached = executorHit !== undefined
          ? ` (${executorHit}% ${copy.spendCached})`
          : (executorUsage.calls > 0 ? ` · ${copy.cacheUnreported}` : '')
        const executorCacheWrite = typeof executorUsage.cacheWriteTokens === 'number' && executorUsage.cacheWriteTokens > 0
          ? ` · ${formatTokenCount(executorUsage.cacheWriteTokens)} ${copy.spendCacheWrite}`
          : ''
        usageBits.push(`${copy.seatExecutor} ↑${formatTokenCount(executorUsage.inputTokens)}${executorCached}${executorCacheWrite} ↓${formatTokenCount(executorUsage.outputTokens)}`)
      }
      const taskUsage = snapshot?.taskUsage
      let taskLine
      if (taskUsage !== undefined && taskUsage !== null && typeof taskUsage.calls === 'number' && taskUsage.calls > 0) {
        const taskTotalIn = totalInputOfLedger(taskUsage)
        const taskHit = cacheHitRateOf(taskUsage, taskTotalIn, taskUsage.cached)
        const taskCached = taskHit !== undefined
          ? ` (${taskHit}% ${copy.spendCached})`
          : (taskUsage.cacheReported === false ? ` · ${copy.cacheUnreported}` : '')
        const taskCacheWrite = typeof taskUsage.cacheWrite === 'number' && taskUsage.cacheWrite > 0
          ? ` · ${formatTokenCount(taskUsage.cacheWrite)} ${copy.spendCacheWrite}`
          : ''
        taskLine = `${copy.usageTask}: ${taskUsage.calls} ${copy.seatCalls} · ↑${formatTokenCount(taskTotalIn)}${taskCached}${taskCacheWrite} ↓${formatTokenCount(taskUsage.output)}`
      }
      const footer = usageBits.length > 0 || taskLine !== undefined
        ? h('div', { className: 'dsh-orch-panel-foot', key: 'foot' }, [
            usageBits.length > 0
              ? h('div', { key: 'turn' }, `${copy.usageSection}: ${usageBits.join(' · ')}`)
              : null,
            taskLine === undefined ? null : h('div', { key: 'task' }, taskLine),
          ])
        : null

      return h('div', { className: 'dsh-orch-panel' },
        header, seatsSection, planSection, reviewSection, decisionsSection, checklistSection, stepsSection, footer)
    }

    function OrchestrationPage({ store, ctx, sessionId, visible, tab }) {
      // The panel is an Orchestrator-mode surface. A session whose preset is
      // known to be something else never polls, and a tab left behind by a mode
      // switch closes itself instead of showing stale orchestration data.
      const status = store.sessionStatus(sessionId)
      const knownInactive = typeof sessionId === 'string' && sessionId.length > 0
        && status.presetKnown === true && status.active === false
      const data = useOrchestrationSnapshot(sessionId, knownInactive ? false : visible, store)
      const snapshot = data.current ? data.snapshot : undefined
      const snapshotInactive = data.loaded === true && data.current === true
        && snapshot !== null && snapshot !== undefined && snapshot.active === false
      const inactive = knownInactive || snapshotInactive
      const live = snapshot?.live?.status === 'running'
      const turnOpen = snapshot?.turnOpen === true
      const activeSteps = Array.isArray(snapshot?.steps) && snapshot.steps.some(step => step.state === 'ACTIVE')
      const [now, setNow] = useState(() => Date.now())
      const closedRef = useRef(false)

      useEffect(() => {
        if (!live && !turnOpen && !activeSteps) return () => {}
        if (typeof setInterval !== 'function') return () => {}
        const timer = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [live, turnOpen, activeSteps])

      // Keep the per-session SSE channel open while this page is visible, so
      // the snapshot hook above receives live Orchestrator updates.
      useEffect(() => {
        if (inactive) return () => {}
        if (store === undefined || typeof store.retainEvents !== 'function') return () => {}
        if (typeof sessionId !== 'string' || sessionId.length === 0 || visible === false) return () => {}
        return store.retainEvents(sessionId)
      }, [store, sessionId, visible, inactive])

      useEffect(() => {
        if (!inactive || closedRef.current) return () => {}
        closedRef.current = true
        const close = tab?.actions?.close
        if (typeof close === 'function') close()
        return () => {}
      }, [inactive, tab])

      if (inactive) {
        return h('div', { className: 'dsh-orch-panel-status' }, copy.orchInactiveMode)
      }
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        return h('div', { className: 'dsh-orch-panel-status' }, copy.orchNoSession)
      }
      if (!data.loaded || !data.current) {
        return h('div', { className: 'dsh-orch-panel-status' }, copy.orchLoading)
      }
      if (data.unavailable) {
        return h('div', { className: 'dsh-orch-panel-status' }, [
          h('div', { key: 'msg' }, copy.orchUnavailable),
          h('div', { key: 'retry', style: { marginTop: '10px' } },
            h('button', { type: 'button', className: 'dsh-orch-btn', onClick: data.retry }, copy.orchRetry)),
        ])
      }
      if (snapshot === null || snapshot === undefined) {
        return h('div', { className: 'dsh-orch-panel-status' }, [
          h('div', { key: 'title' }, copy.orchEmpty),
          h('div', { key: 'hint', style: { marginTop: '4px' } }, copy.orchEmptyHint),
        ])
      }
      // Clicking a seat opens the dual-model settings on that role's tab.
      const openSettings = (tab) => store.openDialog(sessionId, null, tab)
      const runPanelAction = (action) => {
        void store.runAction(sessionId, action)
          .then(() => data.retry?.())
          .catch(() => {})
      }
      // `key: sessionId` remounts the view when the panel switches conversations,
      // so a round pinned in one chat is never reused in the next.
      return h(OrchestrationPanelView, {
        key: sessionId,
        snapshot,
        now,
        onOpenSettings: openSettings,
        onAction: runPanelAction,
      })
    }

    function OrchestrationTabTitle() {
      return h('span', { className: 'dsh-orch-tab-chip' },
        h('span', { className: 'dsh-orch-open-glyph' }, '◈'),
        h('span', null, copy.orchTab))
    }

    function OrchestratorEntryButton({ store, ctx, sessionId }) {
      const state = useOrchestratorSession(store, ctx, sessionId)
      if (!state.active || !store.sidebarReady()) return null
      return h('button', {
        type: 'button',
        className: 'dsh-orch-pill dsh-orch-pill-compact',
        title: copy.orchOpenTitle,
        onClick: () => store.openOrchestration(sessionId),
      }, [
        h('span', { className: 'dsh-orch-open-glyph', key: 'g', 'aria-hidden': true }, '◈'),
        h('span', { key: 't' }, copy.orchOpen),
      ])
    }

    /**
     * Register the orchestration page in the right Sidebar.
     *
     * The Sidebar's services may not exist yet when this plugin's client half
     * loads (and may not exist at all in a host without ui-sidebar-right), so
     * registration retries briefly and degrades to a plain no-op: every other
     * entry point keeps working without the panel.
     */
    function installOrchestrationTab(ctx, store) {
      if (typeof setTimeout !== 'function' && (typeof window === 'undefined' || typeof window.setTimeout !== 'function')) return () => {}
      let disposed = false
      let timer
      let retries = 0
      let teardown = []

      function install() {
        if (disposed) return
        const tabs = serviceOf(ctx, 'sidebarRightTabs')
        if (tabs === undefined || typeof tabs.register !== 'function') {
          if (retries >= ORCH_TAB_MAX_RETRIES) return
          retries += 1
          timer = setClientTimeout(install, ORCH_TAB_RETRY_MS)
          return
        }
        try {
          teardown = []
          teardown.push(tabs.register({
            id: ORCH_TAB_ID,
            kind: ORCH_TAB_KIND,
            title: () => copy.orchTab,
            // No guide entry: the right-Sidebar guide is global (not per
            // session), so listing the panel there advertised it in every mode.
            // Orchestrator-only entries (`◈ 编排`, the settings button and the
            // `/orchestrator` command) open it instead.
          }))
          const Body = props => h(OrchestrationPage, {
            store,
            ctx,
            sessionId: props.sessionId,
            visible: props.tab?.visible !== false,
            tab: props.tab,
          })
          // A deterministic snapshot render for tests and debugging without a
          // live host. `options.onOpenSettings` makes the seats actionable.
          Body.preview = (snapshot, options) => h(OrchestrationPanelView, {
            snapshot,
            now: Date.now(),
            onOpenSettings: options?.onOpenSettings,
            reviewIndex: options?.reviewIndex,
            onAction: options?.onAction,
          })
          const offBody = ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
            name: 'sidebar.right.pane.tab',
            key: ORCH_TAB_ID,
            inject: sessionId => ({ sessionId }),
          }, Body))
          if (typeof offBody === 'function') teardown.push(offBody)
          const offTitle = ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
            name: 'sidebar.right.pane.tab.title',
            key: ORCH_TAB_ID,
          }, OrchestrationTabTitle))
          if (typeof offTitle === 'function') teardown.push(offTitle)
          store.markSidebarReady(true)
        } catch {
          for (const dispose of teardown) {
            try { dispose() } catch {}
          }
          teardown = []
        }
      }

      install()
      return () => {
        disposed = true
        if (timer !== undefined) clearClientTimeout(timer)
        timer = undefined
        for (const dispose of teardown) {
          try { dispose() } catch {}
        }
        teardown = []
        store.markSidebarReady(false)
      }
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const store = createStore(ctx)
        ctx.effect(() => store.ensureStyle(), 'orchestrator-mode: styles')
        ctx.effect(() => installOrchestrationTab(ctx, store), 'orchestrator-mode: orchestration tab')

        try {
          const remote = ctx.get?.('remote')
          if (remote?.$on) {
            ctx.effect(() => remote.$on('agent-preset/selected', (sessionId) => {
              void store.load(sessionId, false, false).catch(() => {})
            }), 'orchestrator-mode: preset listener')
          }
        } catch {}

        // 1) Home / blank session pill beside the mode selector.
        ctx.slots.inject('conversation.hero.options', () => ctx.slots.register({
          name: 'conversation.hero.options',
          id: 'orchestrator-hero-seat',
          order: 10,
          inject: sessionId => ({ sessionId }),
        }, props => h(React.Fragment, null,
          h(OrchestratorPill, { store, ctx, sessionId: props.sessionId, placement: 'hero' }),
          h(OrchestratorDialogHost, { store, ctx, hostId: `hero:${props.sessionId ?? ''}` }),
        )))

        // 2) Native-styled "Orchestrator" row inside the composer's bottom-right model menu.
        ctx.slots.inject('conversation.input.model.options', () => ctx.slots.register({
          name: 'conversation.input.model.options',
          id: 'orchestrator-model-option',
          order: 20,
          inject: sessionId => ({ sessionId }),
        }, props => h(OrchestratorModelMenuOption, {
          store,
          ctx,
          sessionId: props.sessionId,
          locked: props.locked,
          dismiss: props.dismiss,
        })))

        // 3) Header pill during active conversations.
        ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
          name: 'conversation.session.header.actions',
          id: 'orchestrator-header-seat',
          order: -20,
          inject: sessionId => ({ sessionId }),
        }, props => h(React.Fragment, null,
          h(OrchestratorPill, { store, ctx, sessionId: props.sessionId, placement: 'header' }),
          h(OrchestratorEntryButton, { store, ctx, sessionId: props.sessionId }),
          h(OrchestratorDialogHost, { store, ctx, hostId: `header:${props.sessionId ?? ''}` }),
        )))

        // 4) Live progress dock above composer.
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'orchestrator-live-dock',
          order: 30,
          inject: sessionId => ({ sessionId }),
        }, props => h(React.Fragment, null,
          h(OrchestratorLiveDock, { store, ctx, sessionId: props.sessionId }),
          h(OrchestratorDialogHost, { store, ctx, hostId: `dock:${props.sessionId ?? ''}` }),
        )))

        // 5) Custom transcript rows for orchestrator_plan / orchestrator_decide / orchestrator_review.
        for (const [toolName, kind] of [
          ['orchestrator_plan', 'plan'],
          ['orchestrator_decide', 'decide'],
          ['orchestrator_review', 'review'],
        ]) {
          ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
            name: 'tool.call.toolview',
            key: toolName,
            inject: sessionId => ({ sessionId }),
          }, props => h(OrchestratorToolView, {
            store,
            ctx,
            sessionId: props.sessionId,
            block: props.block,
            useDisclosure: props.useDisclosure,
            kind,
          })))
        }

        // 6) /orchestrator slash command.
        ctx.inject(['commandUi'], (scope) => {
          const commandUi = scope.get('commandUi')
          if (commandUi === undefined) return
          scope.effect(() => commandUi.register({
            name: 'orchestrator',
            label: () => copy.cmdLabel,
            description: () => copy.cmdDesc,
            icon: OrchestratorGlyph,
            available: (session) => {
              const sid = session?.sessionId
              return store.sessionStatus(sid).active === true
            },
            ui: {
              kind: 'popupSelect',
              searchMode: 'fuzzy-label',
              searchLabels: () => ({
                placeholder: copy.searchPlaceholder,
                empty: copy.empty,
                noResults: copy.noMatch,
              }),
              options: async (session) => {
                const sid = session?.sessionId
                const st = await store.load(sid, false, true)
                const cur = st.selection
                const rows = [
                  {
                    id: '__open_panel__',
                    label: copy.openPanel,
                    detail: copy.openPanelDesc,
                  },
                  {
                    id: '__open_dialog__',
                    label: copy.cmdAdvanced,
                    detail: copy.cmdAdvancedDetail,
                  },
                  {
                    id: '__none__',
                    label: copy.noneRow,
                    detail: copy.noneDesc,
                    ...(cur === null ? { active: true } : {}),
                  },
                ]
                // v0.7.1 #19: saved pairings are one search away.
                for (const profile of Array.isArray(st.profiles) ? st.profiles : []) {
                  if (profile === null || typeof profile !== 'object') continue
                  if (typeof profile.id !== 'string' || typeof profile.name !== 'string') continue
                  rows.push({
                    id: `profile:${profile.id}`,
                    label: `${copy.profileApply} · ${profile.name}`,
                    group: { name: 'profiles', label: copy.profilesGroup },
                  })
                }
                for (const p of st.providers ?? []) {
                  if (p.error !== undefined) continue
                  const gLabel = p.name ?? p.provider
                  for (const m of p.models ?? []) {
                    const active = cur !== null && cur !== undefined
                      && cur.provider === p.provider && cur.model === m.model
                    rows.push({
                      id: `${p.provider}/${m.model}`,
                      label: m.name ?? m.model,
                      group: { name: p.provider, label: gLabel },
                      ...(active ? { active: true } : {}),
                    })
                  }
                }
                return rows
              },
              onSelect: async (option, session) => {
                const sid = session?.sessionId
                if (option.id.startsWith('profile:')) {
                  await store.applyProfile(sid, option.id.slice('profile:'.length))
                  return
                }
                if (option.id === '__open_panel__') {
                  store.openOrchestration(sid)
                  return
                }
                if (option.id === '__open_dialog__') {
                  store.openDialog(sid, null, 'orchestrator')
                  return
                }
                const st = store.sessionStatus(sid)
                // Same rule as the settings dialog: a pick belongs to the
                // conversation it was made in, never to the global default.
                const scopeKind = 'session'
                if (option.id === '__none__') {
                  await store.update(sid, { role: 'orchestrator', clear: true, scope: scopeKind })
                  return
                }
                const slash = option.id.indexOf('/')
                if (slash <= 0) return
                const provider = option.id.slice(0, slash)
                const model = option.id.slice(slash + 1)
                let defaultEffort
                for (const p of st.providers ?? []) {
                  if (p.provider !== provider) continue
                  const hit = (p.models ?? []).find(m => m.model === model)
                  if (hit?.defaultEffort) defaultEffort = hit.defaultEffort
                }
                await store.update(sid, {
                  role: 'orchestrator',
                  provider,
                  model,
                  ...(defaultEffort ? { reasoningEffort: defaultEffort } : {}),
                  scope: scopeKind,
                })
              },
            },
          }), 'orchestrator-mode: /orchestrator command')
        })
      },
    }
  },
})
