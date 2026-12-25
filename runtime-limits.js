/* Orchestrator mode — merge runtime limit overrides over preset defaults. */

export function limitsFor(effective, defaults = {}) {
  const advanced = effective?.advanced !== null && typeof effective?.advanced === 'object'
    ? effective.advanced
    : {}
  const pick = (key, fallback) => {
    const value = advanced[key]
    return value === undefined || value === null ? fallback : value
  }
  return {
    maxReviewRounds: pick('maxReviewRounds', defaults.maxReviewRounds),
    maxCallsPerTask: pick('maxCallsPerTask', defaults.maxCallsPerTask),
    diffMaxChars: pick('diffMaxChars', defaults.diffMaxChars),
    reviewThread: pick('reviewThread', defaults.reviewThread),
    incrementalReview: pick('incrementalReview', defaults.incrementalReview),
    timeoutSeconds: pick('timeoutSeconds', defaults.timeoutSeconds),
    maxTokensPerTask: pick('maxTokensPerTask', undefined),
    maxCostPerTask: pick('maxCostPerTask', undefined),
    budgetAction: pick('budgetAction', 'downgrade'),
  }
}
