import assert from 'node:assert/strict'

const {
  DEFAULT_REVIEW_POLICY,
  evaluateReviewPolicy,
  normalizeReviewPolicy,
  pathMatchesGlob,
  resolveReviewPolicy,
} = await import('../review-policy.js')

// Defaults classify docs-only changes as light trivial reviews.
{
  const result = evaluateReviewPolicy({ changedPaths: ['docs/x.md'], changedLines: 2 })
  assert.equal(result.tier, 'trivial')
  assert.equal(result.action, 'light')
  assert.equal(result.label, 'trivial · light')
  assert.equal(result.reviewEffort, 'low')
  assert.equal(result.fullDiff, false)
  assert.equal(result.budgetMultiplier, 1)
}
assert.equal(evaluateReviewPolicy({ changedPaths: ['README.md'] }).tier, 'trivial')
assert.equal(evaluateReviewPolicy({ changedPaths: ['docs/guide/setup.md'] }).tier, 'trivial')
assert.equal(evaluateReviewPolicy({ changedPaths: ['docs/readme.txt'] }).tier, 'trivial')
assert.equal(evaluateReviewPolicy({ changedPaths: ['notes/readme.txt'], changedLines: 20 }).tier, 'standard')

// A small non-docs change under trivialLines is trivial; a larger one is standard.
{
  assert.equal(evaluateReviewPolicy({ changedPaths: ['src/a.js'], changedLines: 9 }).tier, 'trivial')
  assert.equal(evaluateReviewPolicy({ changedPaths: ['src/a.js'], changedLines: 10 }).tier, 'standard')
}

// Risk paths force high-risk with high reasoning, full diff and +50% budget.
{
  for (const path of ['db/migrations/001.sql', 'src/auth/session.ts', '.github/workflows/ci.yml', 'schema/init.sql', 'Dockerfile', 'packages/db/migrations/x.js']) {
    const result = evaluateReviewPolicy({ changedPaths: [path], changedLines: 1 })
    assert.equal(result.tier, 'high-risk', path)
    assert.equal(result.action, 'high')
    assert.equal(result.reviewEffort, 'high')
    assert.equal(result.fullDiff, true)
    assert.equal(result.budgetMultiplier, 1.5)
    assert.equal(result.label, 'high-risk')
  }
  assert.equal(evaluateReviewPolicy({ changedPaths: ['docs/x.md', 'src/auth/login.ts'] }).tier, 'high-risk')
}

// Custom policies override defaults and `trivial: 'skip'` can skip the model.
{
  const policy = resolveReviewPolicy({ trivial: 'skip', docsPaths: ['notes/**'], trivialLines: 3 })
  assert.equal(policy.trivial, 'skip')
  assert.deepEqual(policy.docsPaths, ['notes/**'])
  assert.equal(policy.trivialLines, 3)
  assert.deepEqual(policy.riskPaths, [...DEFAULT_REVIEW_POLICY.riskPaths])
  assert.equal(evaluateReviewPolicy({ changedPaths: ['notes/a.txt'], reviewPolicy: policy }).action, 'skip')
  assert.equal(evaluateReviewPolicy({ changedPaths: ['README.md'], reviewPolicy: policy }).tier, 'standard')
  assert.equal(evaluateReviewPolicy({ changedPaths: ['src/a.js'], changedLines: 2, reviewPolicy: policy }).tier, 'trivial')
  assert.equal(evaluateReviewPolicy({ changedPaths: ['src/a.js'], changedLines: 2, reviewPolicy: { trivial: 'light' } }).reviewEffort, 'low')
  assert.equal(evaluateReviewPolicy({ changedPaths: ['src/a.js'], changedLines: 2, reviewPolicy: false }).tier, 'standard')
}

// Globs: ** crosses directories, * does not, and bare patterns match a basename.
{
  assert.equal(pathMatchesGlob('README.md', '**/*.md'), true)
  assert.equal(pathMatchesGlob('docs/a/b.md', 'docs/**'), true)
  assert.equal(pathMatchesGlob('src/auth/deep/file.ts', '**/auth/**'), true)
  assert.equal(pathMatchesGlob('Dockerfile', 'Dockerfile'), true)
  assert.equal(pathMatchesGlob('deploy/Dockerfile', 'Dockerfile'), true)
  assert.equal(pathMatchesGlob('src/a.js', '**/*.md'), false)
  assert.equal(pathMatchesGlob('src/auth.ts', '**/auth/**'), false)
}

// Invalid policies are rejected by the normalizer (used by /select validation).
{
  assert.equal(normalizeReviewPolicy({ trivial: 'nope' }), undefined)
  assert.equal(normalizeReviewPolicy({ trivialLines: -1 }), undefined)
  assert.equal(normalizeReviewPolicy({ docsPaths: 'docs/**' }), undefined)
  assert.equal(normalizeReviewPolicy({ riskPaths: [''] }), undefined)
  assert.equal(normalizeReviewPolicy({ unknown: true }), undefined)
  assert.deepEqual(normalizeReviewPolicy({ trivial: 'skip' }), { trivial: 'skip' })
  assert.deepEqual(normalizeReviewPolicy({}), {})
}

console.log('orchestrator-mode review-policy tests passed')
