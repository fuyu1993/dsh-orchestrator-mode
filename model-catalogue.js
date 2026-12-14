/*
 * Orchestrator mode — shared model discovery helpers.
 *
 * Both halves of the plugin need model metadata: the Host routes (`ui.js`)
 * build the model picker catalogue, and the preset runtime (`index.js`) prints
 * `orchestrator_models`. Resolving metadata is a network round-trip per model,
 * so the logic lives here once: a small TTL cache, a bounded concurrency pool
 * and a per-model timeout keep a slow provider from stalling either side.
 *
 * @module dsh-orchestrator-mode/model-catalogue
 */

export const MODEL_INFO_TIMEOUT_MS = 2_000
export const MODEL_INFO_CONCURRENCY = 6
// Listing providers is usually one cheap round-trip each, but a Host can carry
// a dozen of them. A small pool keeps a cold picker fast without opening every
// provider's connection at once.
export const PROVIDER_CONCURRENCY = 3

const INFO_CACHE_TTL_MS = 60_000
// A failed lookup is cached only briefly: a provider coming back should be
// retried soon, while repeated calls in one turn must not hammer it.
const INFO_CACHE_FAILURE_TTL_MS = 10_000
const INFO_CACHE_LIMIT = 200

/** Last resolved metadata per `provider\0model`, with its own TTL. */
const infoCache = new Map()
// Concurrent callers of the same (provider, model) share one in-flight lookup
// instead of each starting its own round-trip. The map is cleared in `finally`
// so a failed lookup is retried by the next caller.
const inflight = new Map()

/**
 * Resolve one model's metadata, bounded by `timeoutMs`.
 *
 * The abort signal is only used to cancel the Host call; a timeout resolves
 * `undefined` instead of throwing, because callers treat missing metadata as
 * "unknown" rather than a hard failure.
 */
export async function resolveModelInfoWithin(llm, providerId, modelId, timeoutMs = MODEL_INFO_TIMEOUT_MS) {
  if (llm === undefined || typeof llm.resolveModelInfo !== 'function') return undefined
  const controller = new AbortController()
  let timer
  try {
    return await Promise.race([
      llm.resolveModelInfo(providerId, modelId, controller.signal),
      new Promise((resolve) => {
        timer = setTimeout(() => {
          controller.abort()
          resolve(undefined)
        }, timeoutMs)
        timer.unref?.()
      }),
    ])
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

/** Resolve one model's metadata through the shared TTL cache (single-flight). */
export async function cachedModelInfo(llm, providerId, modelId, timeoutMs = MODEL_INFO_TIMEOUT_MS) {
  const key = `${providerId}\u0000${modelId}`
  const hit = infoCache.get(key)
  if (hit !== undefined && Date.now() - hit.at < hit.ttl) return hit.value
  const pending = inflight.get(key)
  if (pending !== undefined) return pending
  const request = (async () => {
    const value = await resolveModelInfoWithin(llm, providerId, modelId, timeoutMs)
    infoCache.set(key, {
      at: Date.now(),
      value,
      ttl: value === undefined ? INFO_CACHE_FAILURE_TTL_MS : INFO_CACHE_TTL_MS,
    })
    if (infoCache.size > INFO_CACHE_LIMIT) {
      const oldest = infoCache.keys().next().value
      if (oldest !== undefined && oldest !== key) infoCache.delete(oldest)
    }
    return value
  })().finally(() => {
    if (inflight.get(key) === request) inflight.delete(key)
  })
  inflight.set(key, request)
  return request
}

/** Run `worker` over `items` with at most `limit` in flight, preserving order. */
export async function mapWithConcurrency(items, limit, worker) {
  const list = Array.isArray(items) ? items : []
  if (list.length === 0) return []
  const requested = Number.isInteger(limit) && limit > 0 ? limit : MODEL_INFO_CONCURRENCY
  const concurrency = Math.min(requested, list.length)
  const out = new Array(list.length)
  let cursor = 0
  async function runner() {
    while (cursor < list.length) {
      const index = cursor
      cursor += 1
      out[index] = await worker(list[index], index)
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => runner()))
  return out
}

/**
 * List one provider's models and resolve each model's metadata concurrently.
 * Throws when `listModels` itself fails; missing metadata stays `undefined`.
 * `options.onListed(models)` fires right after the model list arrives, so a
 * caller can seed its own name cache before the slower metadata pass finishes.
 */
export async function describeProviderModels(llm, providerId, options = {}) {
  const models = await llm.listModels(providerId)
  if (typeof options.onListed === 'function') options.onListed(models)
  const described = await mapWithConcurrency(models, options.concurrency ?? MODEL_INFO_CONCURRENCY, async (model) => ({
    model,
    info: await cachedModelInfo(llm, providerId, model.id, options.timeoutMs),
  }))
  return described
}

/**
 * Describe every registered provider, a few providers at a time.
 *
 * One provider failing (a missing credential, an unreachable endpoint) must not
 * empty the whole catalogue, so each provider resolves to
 * `{ provider, described, error? }` and the source order is preserved — the
 * model pickers render in that order. `options.onModelsListed(providerId, models)`
 * forwards the per-provider list event described above.
 */
export async function describeAllProviders(llm, options = {}) {
  const providers = await llm.listProviders()
  return await mapWithConcurrency(providers, options.providerConcurrency ?? PROVIDER_CONCURRENCY, async (provider) => {
    try {
      const described = await describeProviderModels(llm, provider.id, {
        ...(options.concurrency === undefined ? {} : { concurrency: options.concurrency }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        onListed: models => options.onModelsListed?.(provider.id, models),
      })
      return { provider, described }
    } catch (error) {
      return {
        provider,
        described: [],
        error: error instanceof Error ? error.message : String(error),
      }
    }
  })
}
