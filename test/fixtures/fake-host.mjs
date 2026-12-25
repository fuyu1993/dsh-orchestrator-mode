/*
 * A small zero-dependency Host for replaying Orchestrator state machines.
 *
 * It mounts the real plugin runtime (`apply`), records every Orchestrator call
 * and lets a scenario queue scripted model replies. Unlike the large inline
 * mock in `test/orchestrator.test.mjs`, this fixture focuses on the event flow:
 * tools/execute → agent/turn-stopping, review rounds and fallback retries.
 */
import { apply } from '../../index.js'

export const DEFAULT_USAGE = { inputTokens: 200, outputTokens: 60, cacheReadTokens: 100 }

export function textOfMessages(messages) {
  const parts = []
  for (const message of Array.isArray(messages) ? messages : []) {
    for (const block of Array.isArray(message?.content) ? message.content : []) {
      if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  return parts.join('\n')
}

/**
 * @param {object} options
 * @param {string} options.cwd
 * @param {string} [options.sessionId]
 * @param {object} [options.config] extra `apply(ctx, config)` keys
 */
export function createFakeHost({ cwd, sessionId = 'scenario-session', config = {} }) {
  const tools = new Map()
  const handlers = new Map()
  const responses = []
  const calls = []
  const systemSections = []

  const agent = {
    id: sessionId,
    steered: [],
    steer(message) { this.steered.push(message) },
    session: {
      header: { id: sessionId, cwd },
      deriveMessages: () => host.messages,
    },
  }

  function enqueue(...items) {
    responses.push(...items)
    return host
  }

  function nextResponse(call) {
    if (responses.length === 0) throw new Error(`fake-host: no scripted response left for ${call.config.provider}/${call.config.model}`)
    const next = responses.shift()
    return typeof next === 'function' ? next(call) : next
  }

  const llm = {
    listProviders: () => [{ id: 'mock', name: 'Mock' }],
    listModels: async () => [{ id: 'top-tier', name: 'TopTier' }, { id: 'fast-exec', name: 'FastExec' }],
    resolveModelInfo: async (provider, model) => ({
      provider,
      id: model,
      name: model,
      context: { contextWindow: 64000 },
      inputModalities: ['text'],
      reasoning: { efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'high' },
    }),
    prepareCall: async (config, signal) => {
      const call = { config: { ...config }, streamOptions: undefined }
      calls.push(call)
      const response = nextResponse(call)
      if (response?.unavailable) throw new Error(response.unavailable === true ? 'mock model unavailable' : String(response.unavailable))
      if (response?.hang) {
        await new Promise((_, reject) => {
          const abort = () => reject(new Error('mock prepareCall aborted'))
          if (signal?.aborted) abort()
          else signal?.addEventListener('abort', abort, { once: true })
        })
      }
      return {
        config: { ...config, reasoningEffort: config.reasoningEffort ?? 'high' },
        context: { contextWindow: 64000 },
        inputModalities: ['text'],
        stream: async function* (options) {
          call.streamOptions = options
          if (typeof response?.onStream === 'function') await response.onStream({ call, options, host })
          if (response?.delayMs > 0) {
            await new Promise((resolve, reject) => {
              const timer = setTimeout(resolve, response.delayMs)
              options.signal?.addEventListener('abort', () => {
                clearTimeout(timer)
                reject(new Error('mock stream aborted'))
              }, { once: true })
            })
          }
          const text = typeof response?.text === 'function' ? response.text({ call, options, host }) : (response?.text ?? '')
          yield { type: 'text-delta', index: 0, text }
          yield { type: 'usage', usage: response?.usage ?? DEFAULT_USAGE }
          yield {
            type: 'finish',
            reason: { kind: 'stop' },
            ...(response?.replayState === undefined ? {} : { replayState: response.replayState }),
          }
        },
      }
    },
  }

  const ctx = {
    tools: { register(definition) { tools.set(definition.name, definition); return () => tools.delete(definition.name) } },
    get(name) {
      if (name === 'llm') return llm
      if (name === 'systemPrompt') return { section: (definition) => { systemSections.push(definition); return () => {} } }
      return undefined
    },
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    inject(deps, fn) {
      if (Array.isArray(deps) && deps.includes('tools')) fn(ctx)
    },
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(fn)
      return () => {}
    },
  }

  const host = {
    ctx,
    llm,
    agent,
    tools,
    handlers,
    calls,
    systemSections,
    responses,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Finish the scenario task.' }] }],
    enqueue,
    runTool(name, args, options = {}) {
      const execute = handlers.get('tools/execute')?.[0]
      const execution = { agent, name, arguments: args, signal: options.signal ?? new AbortController().signal }
      const next = async () => {
        if (typeof options.mutate === 'function') await options.mutate()
        return { isError: false, content: [{ type: 'text', text: 'ok' }] }
      }
      return execute === undefined ? next() : execute(execution, next)
    },
    runTurnStopping(turn = 1) {
      const listener = handlers.get('agent/turn-stopping')?.[0]
      if (listener === undefined) throw new Error('fake-host: agent/turn-stopping handler is not registered')
      return listener({ agent, turn, signal: new AbortController().signal })
    },
    lastCall() { return calls[calls.length - 1] },
    lastStreamText() { return textOfMessages(calls[calls.length - 1]?.streamOptions?.messages) },
  }

  apply(ctx, { provider: 'mock', model: 'top-tier', ...config })
  return host
}
