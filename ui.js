/*
 * Orchestrator mode — Host half of the selector & live status API.
 *
 * Endpoints (loopback-only):
 *   GET  /api/orchestrator-mode/state?sessionId=…[&refresh=1][&providers=0]
 *   GET  /api/orchestrator-mode/events?sessionId=…
 *   POST /api/orchestrator-mode/select
 *
 * @module dsh-orchestrator-mode/ui
 */

import {
  getLiveStatus,
  getRuntimeDefaults,
  getTaskUsage,
  loadStore,
  normalizeBoolean,
  resolveEffectiveConfig,
  subscribeLiveStatus,
  writeOrchestratorPreference,
} from './state.js'

export const name = 'orchestrator-mode-api'
export const inject = ['webServer']

const MAX_BODY = 16 * 1024
const CATALOGUE_TTL_MS = 60_000
const MODEL_INFO_TIMEOUT_MS = 2000
const MODEL_INFO_CONCURRENCY = 6

function isLoopback(req) {
  const address = req.socket?.remoteAddress ?? ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function sameOrigin(req) {
  if (String(req.headers['sec-fetch-site'] ?? '').toLowerCase() === 'cross-site') return false
  const origin = req.headers.origin
  if (typeof origin !== 'string' || origin.length === 0 || origin === 'null') return true
  let scheme
  let host
  try {
    const parsed = new URL(origin)
    scheme = parsed.protocol
    host = parsed.hostname.replace(/^\[|\]$/g, '')
  } catch {
    return false
  }
  if (scheme !== 'http:' && scheme !== 'https:') {
    const requestHost = String(req.headers.host ?? '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '')
    return requestHost === '127.0.0.1' || requestHost === 'localhost' || requestHost === '::1'
  }
  return host === '127.0.0.1' || host === 'localhost' || host === '::1'
}

function json(res, status, value) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(value))
}

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) throw new Error('body too large')
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new Error('invalid JSON body')
  }
}

function rootSessionIdOf(ctx, session) {
  if (session === undefined) return undefined
  let header = session.header
  if (header === undefined) return undefined
  const seen = new Set([header.id])
  const sessions = ctx.get('sessions')
  while (header.parentSession !== undefined && !seen.has(header.parentSession)) {
    const parent = sessions?.get(header.parentSession)
    if (parent === undefined) return header.parentSession
    seen.add(parent.header.id)
    header = parent.header
  }
  return header.id
}

/**
 * Inspect session events to determine the active preset, whether the conversation
 * has started (`isBlank`), and the session's live native Executor model (`model/selection`).
 */
function inspectSession(session) {
  if (session === undefined) return { preset: undefined, isBlank: true, sessionModel: undefined }
  let preset = session.header?.agentPreset
  let isBlank = true
  let sessionModel
  try {
    const events = session.snapshotEvents()
    for (const event of events) {
      if (event.type === 'agent-preset/selected') {
        const value = event.data?.agentPreset
        if (typeof value === 'string' && value.length > 0) preset = value
      } else if (event.type === 'model/selection') {
        const value = event.data
        if (value !== null && typeof value === 'object' && typeof value.model === 'string') {
          sessionModel = {
            ...(typeof value.provider === 'string' ? { provider: value.provider } : {}),
            model: value.model,
            ...(typeof value.reasoningEffort === 'string' && value.reasoningEffort.length > 0
              ? { reasoningEffort: value.reasoningEffort }
              : {}),
          }
        }
      } else if (event.type === 'user/message' || event.type === 'turn/start' || event.type === 'assistant/message') {
        isBlank = false
      }
    }
  } catch {
    // Fall back to header only.
  }
  return { preset, isBlank, sessionModel }
}

export function apply(ctx) {
  const webServer = ctx.get('webServer')
  if (webServer === undefined) return

  let catalogue
  let catalogueAt = 0
  let cataloguePromise

  async function resolveModelInfoWithin(llm, providerId, modelId) {
    const controller = new AbortController()
    let timer
    try {
      return await Promise.race([
        llm.resolveModelInfo(providerId, modelId, controller.signal),
        new Promise((resolve) => {
          timer = setTimeout(() => {
            controller.abort()
            resolve(undefined)
          }, MODEL_INFO_TIMEOUT_MS)
          timer.unref?.()
        }),
      ])
    } catch {
      return undefined
    } finally {
      clearTimeout(timer)
    }
  }

  async function enrichModels(llm, providerId, models) {
    const out = new Array(models.length)
    let cursor = 0
    async function worker() {
      while (cursor < models.length) {
        const index = cursor
        cursor += 1
        const model = models[index]
        const info = await resolveModelInfoWithin(llm, providerId, model.id)
        const efforts = (info?.reasoning?.efforts ?? []).map(effort => effort.id)
        const defaultEffort = info?.reasoning?.defaultEffort
        const contextWindow = info?.context?.contextWindow
        const modalities = info?.inputModalities ?? model.inputModalities
        const supportsImages = Array.isArray(modalities) && modalities.includes('image')
        out[index] = {
          model: model.id,
          name: model.name ?? model.id,
          ...(model.description === undefined ? {} : { description: model.description }),
          ...(efforts.length === 0 ? {} : { efforts }),
          ...(defaultEffort === undefined ? {} : { defaultEffort }),
          ...(contextWindow === undefined ? {} : { contextWindow }),
          ...(supportsImages ? { supportsImages: true } : {}),
        }
      }
    }
    const workers = Array.from({ length: Math.min(MODEL_INFO_CONCURRENCY, models.length) }, () => worker())
    await Promise.all(workers)
    return out
  }

  async function readCatalogue(forceRefresh = false) {
    if (!forceRefresh && catalogue !== undefined && Date.now() - catalogueAt < CATALOGUE_TTL_MS) {
      return catalogue
    }
    if (!forceRefresh && cataloguePromise !== undefined) return cataloguePromise
    const build = (async () => {
      const providers = []
      const llm = ctx.get('llm')
      if (llm !== undefined) {
        for (const provider of llm.listProviders()) {
          try {
            const models = await llm.listModels(provider.id)
            const enriched = await enrichModels(llm, provider.id, models)
            providers.push({
              provider: provider.id,
              name: provider.name ?? provider.id,
              models: enriched,
            })
          } catch (error) {
            providers.push({
              provider: provider.id,
              name: provider.name ?? provider.id,
              models: [],
              error: error instanceof Error ? error.message : String(error),
            })
          }
        }
      }
      catalogue = providers
      catalogueAt = Date.now()
      return providers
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
      const { preset, isBlank, sessionModel } = inspectSession(session)
      const active = preset === 'orchestrator' && !isSubagent

      const store = loadStore()
      const effective = resolveEffectiveConfig(store, isBlank ? undefined : rootId, getRuntimeDefaults())
      const live = getLiveStatus(rootId)
      const usage = getTaskUsage(rootId)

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
        ...(live === undefined ? {} : { live }),
        ...(usage === undefined ? {} : { usage }),
        ...(withProviders ? { providers: await readCatalogue(refresh) } : {}),
      })
    },
  }), 'orchestrator-mode: state route')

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

      const sessionIdParam = typeof body.sessionId === 'string' && body.sessionId.length > 0
        ? body.sessionId
        : undefined
      const session = sessionIdParam === undefined ? undefined : ctx.get('sessions')?.get(sessionIdParam)
      const rootId = rootSessionIdOf(ctx, session) ?? sessionIdParam
      const { isBlank } = inspectSession(session)

      const requestedScope = body.scope === 'session' || body.scope === 'global'
        ? body.scope
        : (isBlank || rootId === undefined ? 'global' : 'session')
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
          info = await llm.resolveModelInfo(candidate.provider, candidate.model)
        } catch (error) {
          return json(res, 400, { error: error instanceof Error ? error.message : String(error) })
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
      } else if (requireReview === undefined && autoStallIntervention === undefined) {
        return json(res, 400, { error: 'nothing to update' })
      }

      let store
      try {
        store = writeOrchestratorPreference({
          scope: requestedScope,
          sessionId: rootId,
          alsoSetDefault,
          selection,
          hasSelection,
          executorSelection,
          hasExecutorSelection,
          requireReview,
          autoStallIntervention,
        })
      } catch (error) {
        return json(res, 500, { error: `could not save orchestrator choice: ${error instanceof Error ? error.message : String(error)}` })
      }

      const effective = resolveEffectiveConfig(store, isBlank ? undefined : rootId, getRuntimeDefaults())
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
      })
    },
  }), 'orchestrator-mode: select route')
}
