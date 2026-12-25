/*
 * Orchestrator mode — Host half of the selector & live status API.
 *
 * Endpoints (loopback-only):
 *   GET  /api/orchestrator-mode/state?sessionId=…[&refresh=1][&providers=0]
 *   GET  /api/orchestrator-mode/events?sessionId=…
 *   GET  /api/orchestrator-mode/orchestration?sessionId=…
 *   POST /api/orchestrator-mode/select
 *
 * @module dsh-orchestrator-mode/ui
 */

import {
  ADVANCED_BOUNDS,
  DEFAULT_TIMEOUT_SECONDS,
  MAX_PROFILES,
  ORCH_ROLE_IDS,
  cacheHitRate,
  freshStore,
  getLiveStatus,
  getOrchestratorControls,
  getStoreRecoveryNotice,
  clearStoreRecoveryNotice,
  getRuntimeDefaults,
  getSessionOrchestration,
  getTaskUsage,
  getTurnPlannerUsage,
  normalizeAdvanced,
  normalizeBoolean,
  normalizeRoleEfforts,
  normalizeSelection,
  readProfiles,
  resolveEffectiveConfig,
  writeProfiles,
  subscribeLiveStatus,
  writeOrchestratorPreference,
} from './state.js'
import { cachedModelInfo, describeAllProviders } from './model-catalogue.js'
import {
  activeOrchestratorSessionIds,
  buildSteps,
  decisionsForSession,
  fullSessionFacts,
  inspectSession,
  isLoopback,
  json,
  latestTurnWindow,
  planForSession,
  readSessionEvents,
  reviewForSession,
  reviewGateForSession,
  reviewHistoryForSession,
  rootSessionIdOf,
  sameOrigin,
  seedModelNames,
  todosForSession,
  turnUsage,
  buildSeats,
  readJson,
} from './ui-inspect.js'
import { normalizeReviewPolicy } from './review-policy.js'
import { computeCost, formatCost, normalizeUsageTokens, resolvePrice, summarizeCosts } from './pricing.js'
import { evaluateBudget, formatBudgetPercent, normalizeBudgetAction } from './budget.js'
import { aggregateMetrics, clearMetrics, readMetrics } from './metrics.js'
import { exportContentError, normalizeExportTemplate, writeReviewExport } from './review-export.js'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export const name = 'orchestrator-mode-api'
export const inject = ['webServer']

const CATALOGUE_TTL_MS = 60_000
const ORCH_PROVIDER_CONCURRENCY = 3
const SELECT_INFO_TIMEOUT_MS = 2_000

export function apply(ctx) {
  const webServer = ctx.get('webServer')
  if (webServer === undefined) return

  let catalogue
  let catalogueAt = 0
  let cataloguePromise

  /** Project one described model into the shape the model picker renders. */
  function pickerModel(model, info) {
    const efforts = (info?.reasoning?.efforts ?? []).map(effort => effort.id)
    const defaultEffort = info?.reasoning?.defaultEffort
    const contextWindow = info?.context?.contextWindow
    const modalities = info?.inputModalities ?? model.inputModalities
    const supportsImages = Array.isArray(modalities) && modalities.includes('image')
    return {
      model: model.id,
      name: model.name ?? model.id,
      ...(model.description === undefined ? {} : { description: model.description }),
      ...(efforts.length === 0 ? {} : { efforts }),
      ...(defaultEffort === undefined ? {} : { defaultEffort }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(supportsImages ? { supportsImages: true } : {}),
    }
  }

  function advancedOf(effective) {
    return effective?.advanced !== null && typeof effective?.advanced === 'object' ? effective.advanced : {}
  }

  async function budgetSummary(effective, plannerUsage) {
    const advanced = advancedOf(effective)
    const maxTokens = advanced.maxTokensPerTask
    const maxCost = advanced.maxCostPerTask
    if (maxTokens === undefined && maxCost === undefined) return undefined
    let costUsed
    if (maxCost !== undefined && effective.selection !== undefined && effective.selection !== null) {
      try {
        const info = await cachedModelInfo(ctx.get('llm'), effective.selection.provider, effective.selection.model)
        const price = resolvePrice({
          info,
          pricing: effective.pricing,
          provider: effective.selection.provider,
          model: effective.selection.model,
        })
        costUsed = computeCost(plannerUsage, price)
      } catch {}
    }
    const normalizedUsage = normalizeUsageTokens(plannerUsage)
    const tokensUsed = normalizedUsage === undefined
      ? 0
      : normalizedUsage.input + normalizedUsage.cached + normalizedUsage.cacheWrite + normalizedUsage.output
    const result = evaluateBudget({
      tokensUsed,
      costUsed,
      maxTokens,
      maxCost,
      action: advanced.budgetAction,
    })
    return {
      ...result,
      ...(result.ratio === undefined ? {} : { percent: formatBudgetPercent(result.ratio) }),
    }
  }

  function withFormattedCost(entry) {
    if (entry === undefined || entry === null) return undefined
    const formatted = formatCost(entry.amount, entry.currency)
    return { ...entry, ...(formatted === undefined ? {} : { formatted }) }
  }

  function formatCostSummary(costs) {
    const planner = withFormattedCost(costs.planner)
    const executor = withFormattedCost(costs.executor)
    const task = withFormattedCost(costs.task)
    const turn = costs.turn === undefined
      ? undefined
      : {
          ...costs.turn,
          formattedActual: formatCost(costs.turn.actual, costs.turn.currency),
          formattedCounterfactual: formatCost(costs.turn.counterfactual, costs.turn.currency),
          formattedSaved: formatCost(costs.turn.saved, costs.turn.currency),
        }
    return {
      ...(planner === undefined ? {} : { planner }),
      ...(executor === undefined ? {} : { executor }),
      ...(task === undefined ? {} : { task }),
      ...(turn === undefined ? {} : { turn }),
    }
  }

  function decorateMetricGroups(groups) {
    return (Array.isArray(groups) ? groups : []).map((group) => {
      if (group?.avgCost === null || group?.avgCost === undefined) return group
      return {
        ...group,
        avgCostFormatted: typeof group.currency === 'string'
          ? formatCost(group.avgCost, group.currency)
          : group.avgCost.toFixed(4),
      }
    })
  }

  function repositoryRootOf(cwd) {
    if (typeof cwd !== 'string' || cwd.length === 0) return undefined
    let dir = resolve(cwd)
    for (let depth = 0; depth < 64; depth += 1) {
      if (existsSync(join(dir, '.git'))) return dir
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
    return resolve(cwd)
  }

  async function readCatalogue(forceRefresh = false) {
    if (!forceRefresh && catalogue !== undefined && Date.now() - catalogueAt < CATALOGUE_TTL_MS) {
      return catalogue
    }
    if (!forceRefresh && cataloguePromise !== undefined) return cataloguePromise
    const build = (async () => {
      const llm = ctx.get('llm')
      if (llm === undefined) {
        catalogue = []
        catalogueAt = Date.now()
        return catalogue
      }
      // Cold-opening the picker used to walk every provider serially, so one slow
      // provider delayed all the others. The shared helper lists a few at a time,
      // keeps the source order the picker renders, and resolves each model's
      // metadata through the same bounded pool `orchestrator_models` uses.
      const providers = await describeAllProviders(llm, {
        providerConcurrency: ORCH_PROVIDER_CONCURRENCY,
        onModelsListed: seedModelNames,
      })
      const mapped = providers.map(entry => ({
        provider: entry.provider.id,
        name: entry.provider.name ?? entry.provider.id,
        models: entry.described.map(item => pickerModel(item.model, item.info)),
        ...(entry.error === undefined ? {} : { error: entry.error }),
      }))
      catalogue = mapped
      catalogueAt = Date.now()
      return mapped
    })().finally(() => {
      if (cataloguePromise === build) cataloguePromise = undefined
    })
    cataloguePromise = build
    return build
  }

  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: '/api/orchestrator-mode/state',
    handler: async (req, res) => {
      if (!isLoopback(req)) return json(res, 403, { error: 'forbidden: loopback only' })
      if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })

      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const sessionId = url.searchParams.get('sessionId') ?? undefined
      const refresh = url.searchParams.get('refresh') === '1'
      const withProviders = url.searchParams.get('providers') !== '0'
      const session = sessionId === undefined ? undefined : ctx.get('sessions')?.get(sessionId)
      const isSubagent = session?.header?.parentSession !== undefined
      const rootId = rootSessionIdOf(ctx, session) ?? sessionId
      const { preset, isBlank, sessionModel, userMessageCount } = inspectSession(session)
      const active = preset === 'orchestrator' && !isSubagent

      const store = freshStore()
      // A blank conversation resolves against its own session entry too: it now
      // holds a session-scoped pick instead of the global default, so reading the
      // global value here would show a model the conversation is not using.
      const effective = resolveEffectiveConfig(store, rootId, getRuntimeDefaults())
      const live = getLiveStatus(rootId)
      const usage = getTaskUsage(rootId)
      const budget = session === undefined
        ? undefined
        : await budgetSummary(effective, getTurnPlannerUsage(rootId, userMessageCount))
      const recoveryNotice = getStoreRecoveryNotice()

      return json(res, 200, {
        active,
        isBlank,
        ...(isSubagent ? { isSubagent: true } : {}),
        ...(sessionModel === undefined ? {} : { sessionModel }),
        ...(effective.selection === undefined ? {} : { selection: effective.selection }),
        selectionScope: effective.selectionScope,
        ...(effective.globalSelection === undefined ? {} : { globalSelection: effective.globalSelection }),
        ...(effective.executorSelection === undefined ? {} : { executorSelection: effective.executorSelection }),
        executorScope: effective.executorScope,
        ...(effective.globalExecutorSelection === undefined ? {} : { globalExecutorSelection: effective.globalExecutorSelection }),
        requireReview: effective.requireReview,
        autoStallIntervention: effective.autoStallIntervention,
        ...(effective.roleEfforts !== null && typeof effective.roleEfforts === 'object'
          ? { roleEfforts: effective.roleEfforts }
          : {}),
        ...(effective.stallSelection === null || typeof effective.stallSelection !== 'object'
          ? {}
          : { stallSelection: effective.stallSelection }),
        ...(effective.fallbackSelection === null || typeof effective.fallbackSelection !== 'object'
          ? {}
          : { fallbackSelection: effective.fallbackSelection }),
        ...(effective.advanced === undefined ? {} : { advanced: effective.advanced }),
        planPolicy: effective.planPolicy,
        ...(effective.secondaryReviewer === undefined ? {} : { secondaryReviewer: effective.secondaryReviewer }),
        timeoutSeconds: effective.advanced?.timeoutSeconds
          ?? getRuntimeDefaults()?.timeoutSeconds
          ?? DEFAULT_TIMEOUT_SECONDS,
        profiles: readProfiles().map(profile => ({ id: profile.id, name: profile.name })),
        ...(live === undefined ? {} : { live }),
        ...(usage === undefined ? {} : { usage }),
        ...(budget === undefined ? {} : { budget }),
        ...(recoveryNotice === undefined ? {} : { recoveryNotice }),
        ...(withProviders ? { providers: await readCatalogue(refresh) } : {}),
      })
    },
  }), 'orchestrator-mode: state route')

  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: '/api/orchestrator-mode/orchestration',
    handler: async (req, res) => {
      if (!isLoopback(req)) return json(res, 403, { error: 'forbidden: loopback only' })
      if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })

      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const sessionId = url.searchParams.get('sessionId') ?? undefined
      if (sessionId === undefined) return json(res, 400, { error: 'sessionId is required' })
      const session = ctx.get('sessions')?.get(sessionId)
      if (session === undefined) return json(res, 404, { error: 'session not found' })

      const rootId = rootSessionIdOf(ctx, session) ?? sessionId
      const rootSession = rootId === sessionId
        ? session
        : (ctx.get('sessions')?.get(rootId) ?? session)

      // `inspectSession` already folds the whole log incrementally by `seq`, so
      // the preset switch and the session model are known even when they sit far
      // behind the tail. Replaying the tail here (and falling back to a 60s
      // cold-scan cache) both repeated that work and lagged behind a mode switch
      // until the cache expired.
      const inspection = inspectSession(rootSession)
      const preset = inspection.preset
      const sessionModel = inspection.sessionModel
      const currentUserMessageCount = inspection.userMessageCount
      const events = readSessionEvents(rootSession)
      const active = preset === 'orchestrator' && rootSession.header?.parentSession === undefined

      const store = freshStore()
      const effective = resolveEffectiveConfig(store, rootId, getRuntimeDefaults())
      const record = getSessionOrchestration(rootId)
      const live = getLiveStatus(rootId)
      const taskUsage = getTaskUsage(rootId)

      const window = latestTurnWindow(events)
      // Isolate per-turn planner usage by the current user-message count: when a
      // new user message arrives before any Orchestrator call runs in the new
      // turn, `record.turnMarker` still holds the previous turn's count and must
      // not leak previous-turn tokens into the fresh turn.
      let structuredPlanner
      if (typeof record?.turnMarker === 'number' || typeof record?.turnMarker === 'string') {
        structuredPlanner = record.turnMarker === currentUserMessageCount
          ? getTurnPlannerUsage(rootId, record.turnMarker)
          : undefined
      } else if (currentUserMessageCount === 0) {
        structuredPlanner = getTurnPlannerUsage(rootId, window.turn)
      } else {
        structuredPlanner = getTurnPlannerUsage(rootId, currentUserMessageCount)
          ?? (record === undefined ? getTurnPlannerUsage(rootId, window.turn) : undefined)
      }
      const usage = turnUsage(window.events, structuredPlanner)
      const seats = await buildSeats(ctx, effective, sessionModel, usage, live, window.open)
      const priceForSeat = async (seat) => {
        if (seat === undefined || typeof seat.provider !== 'string' || typeof seat.model !== 'string') return undefined
        try {
          const info = await cachedModelInfo(ctx.get('llm'), seat.provider, seat.model)
          return resolvePrice({ info, pricing: effective.pricing, provider: seat.provider, model: seat.model })
        } catch {
          return undefined
        }
      }
      const plannerPrice = await priceForSeat(seats.find(seat => seat.role === 'planner'))
      const executorPrice = await priceForSeat(seats.find(seat => seat.role === 'executor'))
      const rawCosts = summarizeCosts({
        plannerUsage: usage.planner,
        executorUsage: usage.executor,
        taskUsage,
        plannerPrice,
        executorPrice,
      })
      const costs = formatCostSummary(rawCosts)
      const seatsWithCost = seats.map((seat) => {
        const raw = seat.role === 'planner' ? rawCosts.planner : (seat.role === 'executor' ? rawCosts.executor : undefined)
        const cost = withFormattedCost(raw)
        return cost === undefined ? seat : { ...seat, cost }
      })
      const budget = await budgetSummary(effective, usage.planner)
      const metricsEnabled = effective.metrics === true
      const metricGroups = metricsEnabled ? decorateMetricGroups(aggregateMetrics(readMetrics())) : []

      let facts
      const getFacts = () => {
        if (facts === undefined) facts = fullSessionFacts(rootSession)
        return facts
      }

      const plan = planForSession(record, events, getFacts)
      const review = reviewForSession(record, events, getFacts)
      const reviewHistory = reviewHistoryForSession(record, events, getFacts)
      const reviewGate = reviewGateForSession(record, review)
      const decisions = decisionsForSession(record, events, getFacts)
      const todos = todosForSession(ctx, rootSession, events, getFacts)
      const steps = buildSteps(window.events, window.ended)

      return json(res, 200, {
        sessionId: rootId,
        active,
        ...(typeof window.turn === 'number' ? { turn: window.turn, turnOpen: window.open } : {}),
        ...(live === undefined ? {} : { live }),
        seats: seatsWithCost,
        steps,
        ...(plan === undefined ? {} : { plan }),
        ...(todos === undefined ? {} : { todos }),
        ...(review === undefined ? {} : { review }),
        ...(reviewHistory.length === 0 ? {} : { reviewHistory }),
        ...(reviewGate === undefined ? {} : { reviewGate }),
        ...(typeof record?.reviewMode === 'string' ? { reviewMode: record.reviewMode } : {}),
        ...(decisions.length === 0 ? {} : { decisions }),
        ...(Array.isArray(record?.attributions) && record.attributions.length > 0
          ? { attributions: record.attributions }
          : {}),
        usage,
        ...(taskUsage === undefined ? {} : { taskUsage }),
        ...(Object.keys(costs).length === 0
          ? ((usage.planner.calls > 0 || usage.executor.calls > 0) ? { costs: { missing: true } } : {})
          : { costs }),
        ...(budget === undefined ? {} : { budget }),
        metrics: { enabled: metricsEnabled, groups: metricGroups },
        updatedAt: Date.now(),
      })
    },
  }), 'orchestrator-mode: orchestration route')

  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: '/api/orchestrator-mode/events',
    handler: async (req, res) => {
      if (!isLoopback(req)) return json(res, 403, { error: 'forbidden: loopback only' })
      if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })

      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const sessionId = url.searchParams.get('sessionId') ?? undefined
      const session = sessionId === undefined ? undefined : ctx.get('sessions')?.get(sessionId)
      const rootId = rootSessionIdOf(ctx, session) ?? sessionId

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      })

      const writeEvent = (live) => {
        try {
          res.write(`event: live\ndata: ${JSON.stringify({ live: live ?? null })}\n\n`)
        } catch {
          // Socket closed.
        }
      }

      writeEvent(getLiveStatus(rootId))
      const unsubscribe = subscribeLiveStatus(rootId, writeEvent)
      const heartbeat = setInterval(() => {
        try {
          res.write(': keepalive\n\n')
        } catch {
          // Socket closed.
        }
      }, 25_000)
      heartbeat.unref?.()

      const cleanup = () => {
        clearInterval(heartbeat)
        unsubscribe()
      }
      req.on?.('close', cleanup)
      res.on?.('close', cleanup)
    },
  }), 'orchestrator-mode: events route')

  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: '/api/orchestrator-mode/select',
    handler: async (req, res) => {
      if (!isLoopback(req)) return json(res, 403, { error: 'forbidden: loopback only' })
      if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
      if (!sameOrigin(req)) return json(res, 403, { error: 'forbidden: same-origin JSON writes only' })
      if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
        return json(res, 415, { error: 'content-type must be application/json' })
      }

      let body
      try {
        body = await readJson(req)
      } catch (error) {
        return json(res, 400, { error: error instanceof Error ? error.message : String(error) })
      }
      if (typeof body !== 'object' || body === null) {
        return json(res, 400, { error: 'JSON object body required' })
      }
      if (body.onReviewComplete !== undefined) {
        return json(res, 400, { error: 'onReviewComplete can only be configured in cordis.patch.yml or the local preference file' })
      }
      if (body.acknowledgeRecoveryNotice === true) {
        clearStoreRecoveryNotice()
        return json(res, 200, { ok: true, acknowledged: true })
      }

      const sessionIdParam = typeof body.sessionId === 'string' && body.sessionId.length > 0
        ? body.sessionId
        : undefined
      const session = sessionIdParam === undefined ? undefined : ctx.get('sessions')?.get(sessionIdParam)
      const rootId = rootSessionIdOf(ctx, session) ?? sessionIdParam

      const requestedScope = body.scope === 'session' || body.scope === 'global'
        ? body.scope
        : (rootId === undefined ? 'global' : 'session')
      const alsoSetDefault = body.alsoSetDefault === true

      const targetRole = body.role === 'executor' ? 'executor' : 'orchestrator'
      const requireReview = body.requireReview !== undefined ? normalizeBoolean(body.requireReview) : undefined
      if (body.requireReview !== undefined && requireReview === undefined) {
        return json(res, 400, { error: 'invalid requireReview; expected boolean' })
      }
      const autoStallIntervention = body.autoStallIntervention !== undefined
        ? normalizeBoolean(body.autoStallIntervention)
        : undefined
      if (body.autoStallIntervention !== undefined && autoStallIntervention === undefined) {
        return json(res, 400, { error: 'invalid autoStallIntervention; expected boolean' })
      }
      // Optional backup model for the fallback path.
      let hasFallbackSelection = false
      let fallbackSelection
      if (body.fallbackSelection !== undefined) {
        if (body.fallbackSelection !== null) {
          if (typeof body.fallbackSelection !== 'object' || Array.isArray(body.fallbackSelection)
            || typeof body.fallbackSelection.provider !== 'string' || body.fallbackSelection.provider.length === 0
            || typeof body.fallbackSelection.model !== 'string' || body.fallbackSelection.model.length === 0) {
            return json(res, 400, { error: 'fallbackSelection must be { provider, model } or null' })
          }
        }
        hasFallbackSelection = true
        fallbackSelection = normalizeSelection(body.fallbackSelection)
      }

      // Runtime overrides: every provided number is checked against its bounds.
      let hasAdvanced = false
      let advanced
      if (body.advanced !== undefined) {
        if (body.advanced !== null) {
          if (typeof body.advanced !== 'object' || Array.isArray(body.advanced)) {
            return json(res, 400, { error: 'advanced must be an object or null' })
          }
          for (const [key, value] of Object.entries(body.advanced)) {
            const bounds = ADVANCED_BOUNDS[key]
            if (bounds === undefined && key !== 'reviewThread' && key !== 'incrementalReview'
              && key !== 'reviewPolicy' && key !== 'budgetAction') {
              return json(res, 400, { error: `unknown advanced key ${key}` })
            }
            if (value === null) continue
            if (bounds !== undefined) {
              if (!Number.isFinite(value) || (bounds.decimal !== true && Math.round(value) !== value)
                || value < bounds.min || value > bounds.max) {
                return json(res, 400, {
                  error: `advanced.${key} must be ${bounds.decimal === true ? 'a number' : 'an integer'} between ${bounds.min} and ${bounds.max}`,
                })
              }
              continue
            }
            if (key === 'reviewThread') {
              if (value !== 'auto' && value !== 'always' && value !== 'off') {
                return json(res, 400, { error: 'advanced.reviewThread must be auto, always or off' })
              }
              continue
            }
            if (key === 'incrementalReview') {
              if (typeof value !== 'boolean') {
                return json(res, 400, { error: 'advanced.incrementalReview must be a boolean' })
              }
            }
            if (key === 'reviewPolicy' && value !== false && normalizeReviewPolicy(value) === undefined) {
              return json(res, 400, {
                error: 'advanced.reviewPolicy must be false or an object with valid trivial/docsPaths/trivialLines/riskPaths fields',
              })
            }
            if (key === 'budgetAction' && normalizeBudgetAction(value) === undefined) {
              return json(res, 400, { error: 'advanced.budgetAction must be downgrade, ask or stop' })
            }
          }
        }
        hasAdvanced = true
        advanced = normalizeAdvanced(body.advanced)
      }

      // Per-role reasoning efforts: an object of known roles, or null to clear.
      let hasRoleEfforts = false
      let roleEfforts
      if (body.roleEfforts !== undefined) {
        if (body.roleEfforts !== null) {
          if (typeof body.roleEfforts !== 'object' || Array.isArray(body.roleEfforts)) {
            return json(res, 400, { error: 'roleEfforts must be an object or null' })
          }
          for (const [key, value] of Object.entries(body.roleEfforts)) {
            if (!ORCH_ROLE_IDS.includes(key)) {
              return json(res, 400, { error: `unknown role ${key}; expected one of ${ORCH_ROLE_IDS.join(', ')}` })
            }
            if (value !== null && (typeof value !== 'string' || value.length === 0)) {
              return json(res, 400, { error: `roleEfforts.${key} must be a non-empty string or null` })
            }
          }
        }
        roleEfforts = normalizeRoleEfforts(body.roleEfforts)
        hasRoleEfforts = true
      }

      const clear = body.clear === true || body.provider === null
      let hasSelection = false
      let selection
      let hasExecutorSelection = false
      let executorSelection
      let info

      if (clear) {
        if (targetRole === 'executor') {
          hasExecutorSelection = true
          executorSelection = null
        } else {
          hasSelection = true
          selection = null
        }
      } else if (body.provider !== undefined || body.model !== undefined) {
        if (typeof body.provider !== 'string' || typeof body.model !== 'string'
          || body.provider.length === 0 || body.model.length === 0) {
          return json(res, 400, { error: 'provider and model must be non-empty strings' })
        }
        const llm = ctx.get('llm')
        if (llm === undefined) return json(res, 503, { error: 'llm service is unavailable' })

        const candidate = {
          provider: body.provider,
          model: body.model,
          ...(typeof body.reasoningEffort === 'string' && body.reasoningEffort.length > 0
            ? { reasoningEffort: body.reasoningEffort }
            : {}),
        }
        try {
          // The picker already resolved this metadata; reuse the shared cache with
          // a short timeout instead of forcing an unbounded second round-trip.
          info = await cachedModelInfo(llm, candidate.provider, candidate.model, SELECT_INFO_TIMEOUT_MS)
        } catch (error) {
          return json(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
        if (info === undefined) {
          return json(res, 400, { error: `could not resolve model ${candidate.provider} / ${candidate.model}` })
        }
        if (candidate.reasoningEffort !== undefined) {
          const allowed = (info.reasoning?.efforts ?? []).map(effort => effort.id)
          if (allowed.length > 0 && !allowed.includes(candidate.reasoningEffort)) {
            return json(res, 400, { error: `unknown reasoning effort; available: ${allowed.join(', ')}` })
          }
        }
        if (targetRole === 'executor') {
          hasExecutorSelection = true
          executorSelection = candidate
        } else {
          hasSelection = true
          selection = candidate
        }
      } else if (requireReview === undefined && autoStallIntervention === undefined
        && !hasRoleEfforts && !hasFallbackSelection && !hasAdvanced) {
        return json(res, 400, { error: 'nothing to update' })
      }

      let store
      try {
        const movingDefault = alsoSetDefault || requestedScope === 'global'
        store = writeOrchestratorPreference({
          scope: requestedScope,
          sessionId: rootId,
          alsoSetDefault,
          activeSessionIds: movingDefault ? activeOrchestratorSessionIds(ctx) : undefined,
          selection,
          hasSelection,
          executorSelection,
          hasExecutorSelection,
          ...(hasRoleEfforts ? { hasRoleEfforts: true, roleEfforts } : {}),
          ...(hasFallbackSelection ? { hasFallbackSelection: true, fallbackSelection } : {}),
          ...(hasAdvanced ? { hasAdvanced: true, advanced } : {}),
          requireReview,
          autoStallIntervention,
        })
      } catch (error) {
        return json(res, 500, { error: `could not save orchestrator choice: ${error instanceof Error ? error.message : String(error)}` })
      }

      const effective = resolveEffectiveConfig(store, rootId, getRuntimeDefaults())
      return json(res, 200, {
        ...(effective.selection === undefined ? {} : {
          selection: effective.selection === null
            ? null
            : {
                ...effective.selection,
                ...(targetRole === 'orchestrator' && info?.context !== undefined
                  ? { contextWindow: info.context.contextWindow }
                  : {}),
              },
        }),
        selectionScope: effective.selectionScope,
        ...(effective.globalSelection === undefined ? {} : { globalSelection: effective.globalSelection }),
        ...(effective.executorSelection === undefined ? {} : {
          executorSelection: effective.executorSelection === null
            ? null
            : {
                ...effective.executorSelection,
                ...(targetRole === 'executor' && info?.context !== undefined
                  ? { contextWindow: info.context.contextWindow }
                  : {}),
              },
        }),
        executorScope: effective.executorScope,
        ...(effective.globalExecutorSelection === undefined ? {} : { globalExecutorSelection: effective.globalExecutorSelection }),
        requireReview: effective.requireReview,
        autoStallIntervention: effective.autoStallIntervention,
        ...(effective.roleEfforts !== null && typeof effective.roleEfforts === 'object'
          ? { roleEfforts: effective.roleEfforts }
          : {}),
      })
    },
  }), 'orchestrator-mode: select route')

  // Lightweight panel controls. The panel is read-only by design elsewhere, so
  // every action goes through the same origin/loopback/JSON gate as /select and
  // only works when the runtime published live hooks for that conversation.
  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: '/api/orchestrator-mode/action',
    handler: async (req, res) => {
      if (!isLoopback(req)) return json(res, 403, { error: 'forbidden: loopback only' })
      if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
      if (!sameOrigin(req)) return json(res, 403, { error: 'forbidden: same-origin JSON writes only' })
      if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
        return json(res, 415, { error: 'content-type must be application/json' })
      }

      let body
      try {
        body = await readJson(req)
      } catch (error) {
        return json(res, 400, { error: error instanceof Error ? error.message : String(error) })
      }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return json(res, 400, { error: 'body must be an object' })
      }
      const action = body.action
      if (action !== 'interrupt' && action !== 'reset_review' && action !== 'bypass_gate') {
        return json(res, 400, { error: 'action must be interrupt, reset_review or bypass_gate' })
      }
      if (typeof body.sessionId !== 'string' || body.sessionId.length === 0) {
        return json(res, 400, { error: 'sessionId is required' })
      }
      const session = ctx.get('sessions')?.get(body.sessionId)
      if (session === undefined) return json(res, 404, { error: 'session not found' })
      const rootId = rootSessionIdOf(ctx, session) ?? body.sessionId
      const controls = getOrchestratorControls(rootId)
      if (controls === undefined) {
        return json(res, 409, { error: 'this conversation has no live Orchestrator state yet' })
      }
      try {
        if (action === 'interrupt') {
          return json(res, 200, { ok: true, action, changed: controls.interrupt?.() === true })
        }
        if (action === 'reset_review') {
          const epoch = controls.resetReviewSession?.()
          return json(res, 200, {
            ok: true,
            action,
            ...(typeof epoch === 'number' ? { epoch } : {}),
          })
        }
        return json(res, 200, { ok: true, action, changed: controls.bypassGateOnce?.() === true })
      } catch (error) {
        return json(res, 500, { error: `action failed: ${error instanceof Error ? error.message : String(error)}` })
      }
    },
  }), 'orchestrator-mode: action route')

  // Saved model pairings. Reading is loopback-only like the other routes; every
  // write goes through the same origin/JSON gate as /select.
  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: '/api/orchestrator-mode/profiles',
    handler: async (req, res) => {
      if (!isLoopback(req)) return json(res, 403, { error: 'forbidden: loopback only' })
      if (req.method === 'GET') return json(res, 200, { profiles: readProfiles() })
      if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
      if (!sameOrigin(req)) return json(res, 403, { error: 'forbidden: same-origin JSON writes only' })
      if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
        return json(res, 415, { error: 'content-type must be application/json' })
      }

      let body
      try {
        body = await readJson(req)
      } catch (error) {
        return json(res, 400, { error: error instanceof Error ? error.message : String(error) })
      }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return json(res, 400, { error: 'body must be an object' })
      }
      const action = body.action
      if (action !== 'save' && action !== 'apply' && action !== 'delete') {
        return json(res, 400, { error: 'action must be save, apply or delete' })
      }
      const sessionId = typeof body.sessionId === 'string' && body.sessionId.length > 0
        ? body.sessionId
        : undefined
      const session = sessionId === undefined ? undefined : ctx.get('sessions')?.get(sessionId)
      const rootId = rootSessionIdOf(ctx, session) ?? sessionId
      const profiles = readProfiles()

      if (action === 'save') {
        if (profiles.length >= MAX_PROFILES) {
          return json(res, 400, { error: `at most ${MAX_PROFILES} saved pairings are supported; delete one first` })
        }
        const name = typeof body.name === 'string' ? body.name.trim() : ''
        if (name.length === 0 || name.length > 60) {
          return json(res, 400, { error: 'name must be a non-empty string of at most 60 characters' })
        }
        const effective = resolveEffectiveConfig(freshStore(), rootId, getRuntimeDefaults())
        const orchestrator = effective.selection === null ? null : effective.selection
        const executor = effective.executorSelection === null ? null : effective.executorSelection
        if (orchestrator === undefined && executor === undefined) {
          return json(res, 400, { error: 'nothing to save: pick an Orchestrator or Executor model first' })
        }
        const profile = {
          id: `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
          name,
          ...(orchestrator === undefined ? {} : { orchestrator }),
          ...(executor === undefined ? {} : { executor }),
          ...(effective.roleEfforts === null || effective.roleEfforts === undefined
            ? {}
            : { roleEfforts: effective.roleEfforts }),
          requireReview: effective.requireReview,
          autoStallIntervention: effective.autoStallIntervention,
          createdAt: Date.now(),
        }
        const saved = writeProfiles([...profiles, profile])
        return json(res, 200, { ok: true, action, profiles: saved })
      }

      const id = typeof body.id === 'string' ? body.id : ''
      const target = profiles.find(profile => profile.id === id)
      if (target === undefined) return json(res, 404, { error: `unknown profile ${id}` })

      if (action === 'delete') {
        const remaining = writeProfiles(profiles.filter(profile => profile.id !== id))
        return json(res, 200, { ok: true, action, profiles: remaining })
      }

      // apply: session-scoped only, so other conversations keep their models.
      if (rootId === undefined) return json(res, 400, { error: 'sessionId is required to apply a profile' })
      let store
      try {
        store = writeOrchestratorPreference({
          scope: 'session',
          sessionId: rootId,
          ...(target.orchestrator === undefined
            ? {}
            : { hasSelection: true, selection: target.orchestrator }),
          ...(target.executor === undefined
            ? {}
            : { hasExecutorSelection: true, executorSelection: target.executor }),
          // Send the key even when the pairing has none: switching pairings must
          // clear stage efforts the conversation carried from a previous one.
          hasRoleEfforts: true,
          roleEfforts: target.roleEfforts ?? null,
          ...(target.requireReview === undefined ? {} : { requireReview: target.requireReview }),
          ...(target.autoStallIntervention === undefined
            ? {}
            : { autoStallIntervention: target.autoStallIntervention }),
        })
      } catch (error) {
        return json(res, 500, { error: `could not apply profile: ${error instanceof Error ? error.message : String(error)}` })
      }
      const effective = resolveEffectiveConfig(store, rootId, getRuntimeDefaults())
      return json(res, 200, {
        ok: true,
        action,
        profiles,
        ...(effective.selection === undefined ? {} : { selection: effective.selection }),
        selectionScope: effective.selectionScope,
        ...(effective.executorSelection === undefined ? {} : { executorSelection: effective.executorSelection }),
        executorScope: effective.executorScope,
        ...(effective.roleEfforts === null || effective.roleEfforts === undefined
          ? {}
          : { roleEfforts: effective.roleEfforts }),
        requireReview: effective.requireReview,
        autoStallIntervention: effective.autoStallIntervention,
      })
    },
  }), 'orchestrator-mode: profiles route')

  // Local, opt-in history metrics. The file is written only by the runtime when
  // `metrics: true`; this route exposes the 30-day aggregate and a clear action.
  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: '/api/orchestrator-mode/metrics',
    handler: async (req, res) => {
      if (!isLoopback(req)) return json(res, 403, { error: 'forbidden: loopback only' })
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const sessionId = url.searchParams.get('sessionId') ?? undefined
      const session = sessionId === undefined ? undefined : ctx.get('sessions')?.get(sessionId)
      const rootId = rootSessionIdOf(ctx, session) ?? sessionId
      const effective = resolveEffectiveConfig(freshStore(), rootId, getRuntimeDefaults())
      if (req.method === 'GET') {
        if (effective.metrics !== true) {
          return json(res, 200, { enabled: false, groups: [], total: 0, windowDays: 30 })
        }
        const rows = readMetrics()
        return json(res, 200, {
          enabled: true,
          groups: decorateMetricGroups(aggregateMetrics(rows)),
          total: rows.length,
          windowDays: 30,
        })
      }
      if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
      if (!sameOrigin(req)) return json(res, 403, { error: 'forbidden: same-origin JSON writes only' })
      if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
        return json(res, 415, { error: 'content-type must be application/json' })
      }
      let body
      try {
        body = await readJson(req)
      } catch (error) {
        return json(res, 400, { error: error instanceof Error ? error.message : String(error) })
      }
      if (body === null || typeof body !== 'object' || Array.isArray(body) || body.action !== 'clear') {
        return json(res, 400, { error: 'action must be clear' })
      }
      clearMetrics()
      return json(res, 200, {
        ok: true,
        action: 'clear',
        enabled: effective.metrics === true,
        groups: [],
        total: 0,
        windowDays: 30,
      })
    },
  }), 'orchestrator-mode: metrics route')

  // Save a client-rendered review export under the session repository's
  // `.dsh/reviews/` directory. The root is derived from the session header, never
  // from the request body, so a caller cannot point the write outside the repo.
  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: '/api/orchestrator-mode/export',
    handler: async (req, res) => {
      if (!isLoopback(req)) return json(res, 403, { error: 'forbidden: loopback only' })
      if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
      if (!sameOrigin(req)) return json(res, 403, { error: 'forbidden: same-origin JSON writes only' })
      if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
        return json(res, 415, { error: 'content-type must be application/json' })
      }
      let body
      try {
        body = await readJson(req, 512 * 1024)
      } catch (error) {
        return json(res, 400, { error: error instanceof Error ? error.message : String(error) })
      }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return json(res, 400, { error: 'body must be an object' })
      }
      const sessionId = typeof body.sessionId === 'string' && body.sessionId.length > 0 ? body.sessionId : undefined
      if (sessionId === undefined) return json(res, 400, { error: 'sessionId is required' })
      const session = ctx.get('sessions')?.get(sessionId)
      if (session === undefined) return json(res, 404, { error: 'session not found' })
      const template = normalizeExportTemplate(body.template ?? 'summary')
      if (template === undefined) return json(res, 400, { error: 'template must be summary, pr or trailer' })
      const contentError = exportContentError(body.content)
      if (contentError !== undefined) return json(res, 400, { error: contentError })
      const cwd = session.header?.cwd
      const root = repositoryRootOf(cwd)
      if (root === undefined) return json(res, 400, { error: 'session has no workspace directory' })
      const rootId = rootSessionIdOf(ctx, session) ?? sessionId
      try {
        const saved = writeReviewExport({ root, sessionId: rootId, content: body.content, now: Date.now() })
        return json(res, 200, {
          ok: true,
          template,
          relativePath: saved.relativePath,
          path: saved.path,
          bytes: saved.bytes,
        })
      } catch (error) {
        return json(res, 400, { error: error instanceof Error ? error.message : String(error) })
      }
    },
  }), 'orchestrator-mode: export route')
}
