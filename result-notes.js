/* Orchestrator mode — notes attached to a successful Orchestrator tool result. */

export function resultNoteLines(fallback, res, fallbackNote) {
  const lines = []
  if (fallback !== undefined) lines.push(fallbackNote(fallback.from, fallback.to, fallback.reason))
  if (typeof res?.redactionCount === 'number' && res.redactionCount > 0) {
    lines.push(`已脱敏 ${res.redactionCount} 处（secret-like values were replaced with «redacted:<kind>» before sending）`)
  }
  if (res?.truncated === true) lines.push('Truncated at Orchestrator max output tokens.')
  if (typeof res?.budgetNotice === 'string' && res.budgetNotice.length > 0) lines.push(res.budgetNotice)
  return lines
}
