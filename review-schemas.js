/* Orchestrator mode — shared output schemas for review findings/conflicts. */

export function makeReviewFindingSchema(objectSchema) {
  return objectSchema({
    severity: { type: 'string' },
    file: { type: 'string' },
    line: { type: 'number' },
    problem: { type: 'string' },
    fix: { type: 'string' },
    id: { type: 'string' },
    status: { type: 'string' },
    roundsOpen: { type: 'number' },
    resolvedRound: { type: 'number' },
    anchored: { type: 'boolean' },
    anchorReason: { type: 'string' },
    unanchoredRounds: { type: 'number' },
    downgradedFrom: { type: 'string' },
    downgradeNote: { type: 'string' },
    carriedForward: { type: 'boolean' },
    synthetic: { type: 'boolean' },
    source: { type: 'string' },
    sources: { type: 'array', items: { type: 'string' } },
    dispute: objectSchema({
      status: { type: 'string' },
      reason: { type: 'string' },
      note: { type: 'string' },
    }),
  })
}

export function makeConflictFindingSchema(objectSchema) {
  return objectSchema({
    id: { type: 'string' },
    severity: { type: 'string' },
    line: { type: 'number' },
    problem: { type: 'string' },
  })
}
