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

