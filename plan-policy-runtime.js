/*
 * Orchestrator mode — per-turn planPolicy hint for the dynamic system section.
 *
 * DSH evaluates a systemPrompt.section text callback for each assembly and
 * passes the receiving session. We read that session's derived messages,
 * extract the current user request and the previous assistant reply, and let
 * the pure plan-policy heuristics choose the fixed hint sentence.
 */

import { evaluatePlanPolicy } from './plan-policy.js'
import { freshStore, getRuntimeDefaults, resolveEffectiveConfig } from './state.js'

export function messageTextOf(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(block => block?.type === 'text' && typeof block.text === 'string' ? block.text : '')
    .filter(Boolean)
    .join('\n')
}

export function planPolicyHintForMessages(messages, planPolicy) {
  const list = Array.isArray(messages) ? messages : []
  let lastUserIndex = -1
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (list[index]?.role === 'user' && list[index]?.source?.form !== 'notice') {
      lastUserIndex = index
      break
    }
  }
  if (lastUserIndex < 0) return ''
  const userText = messageTextOf(list[lastUserIndex])
  let previousAssistantText
  for (let index = lastUserIndex - 1; index >= 0; index -= 1) {
    if (list[index]?.role === 'assistant') {
      previousAssistantText = messageTextOf(list[index])
      break
    }
  }
  return evaluatePlanPolicy({ planPolicy, userText, previousAssistantText }).hint
}

export function planPolicyHintForSession(session) {
  try {
    const sessionId = session?.header?.id
    const effective = resolveEffectiveConfig(freshStore(), sessionId, getRuntimeDefaults())
    if (effective.planPolicy === 'manual') return ''
    let messages
    try {
      messages = session?.deriveMessages?.()
    } catch {}
    return planPolicyHintForMessages(messages, effective.planPolicy)
  } catch {
    return ''
  }
}
