import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  compactFinding,
  extractEvidencePaths,
  findingIdOf,
  mergeReviewRound,
  normalizeFindingPath,
  parsePlanSteps,
  recomputeVerdict,
  validateDisputes,
} from './review-quality.js'
import { readSessionEvents, todosForSession } from './ui-inspect.js'
import { evaluateReviewPolicy } from './review-policy.js'
import { isSensitivePath } from './evidence.js'
import { prepareBudgetCall } from './budget-runtime.js'
import { formatAttributionSection } from './attribution.js'
import { readReviewRuleSet, REVIEW_RULES_MAX_CHARS, DEFAULT_REVIEW_RULES_DIR } from './review-rules.js'
import { buildReviewHookPayload, runReviewHook } from './review-hook.js'
import { planSecondaryReview, settleSecondaryReview, startSecondaryReview } from './secondary-runtime.js'
import { makeReviewFindingSchema, makeConflictFindingSchema } from './review-schemas.js'

export function registerReviewTool(runtime) {
  const { ADVANCED_BOUNDS, MAX_FORWARDED_IMAGES, MAX_THREAD_ROUNDS, ORCHESTRATOR_REVIEW_PROMPT, admitScreenshotCandidates, appendSessionOrchestrationEntry, cacheHitRate, clip, collectRepositoryEvidence, conversationUserMessageCount, ctx, diffEvidenceSince, effectiveFor, estimateMessagesTokens, extractConversationDigest, fallbackFor, fallbackNote, formatCallUsage, getSessionOrchestration, limitsFor, mergeCallUsage, objectSchema, orchestratorSessionId, parseReviewVerdict, patchSessionOrchestration, priorityPathsFor, readContextExcerpts, readScreenshotCandidates, redactSecretsEnabled, repairReviewJson, repoRelativePath, requirementsSignature, resolveContextBudget, resolveGitRoot, reviewRulesFile, routeKeyOf, runOrchestrator, selectionForKind, sensitivePaths, shellCheckLines, stateOf, summarizeRequirementChecks, syncReviewTurn, text, totalInputTokens, usageLine } = runtime
  const reviewFindingSchema = makeReviewFindingSchema(objectSchema)
  const conflictFindingSchema = makeConflictFindingSchema(objectSchema)
  return   ctx.tools.register({
      name: 'orchestrator_review',
      description: 'Submit the completed work to the Orchestrator model for final quality gate review against the user requirements. Automatically attaches ground-truth git diff / workspace snapshot plus your verification commands and outputs. Returns structured verdict (pass | pass_with_notes | fail) and severity-ranked findings with stable ids. Findings still unresolved from the previous round can be disputed once each via `disputes` (max 5; reason <= 600 characters).',
      parameters: objectSchema({
        verification: {
          type: 'string',
          description: 'Exact build, test, lint, or visual checks you actually ran and their observed output. Never claim unrun checks.',
        },
        summary: {
          type: 'string',
          description: 'Brief summary of what was implemented or changed.',
        },
        focus: {
          type: 'array',
          items: { type: 'string' },
          description: 'Specific risk areas to inspect closely.',
        },
        screenshots: {
          type: 'array',
          items: { type: 'string' },
          description: 'Paths (relative to the session working directory) to rendered screenshots or visual artifacts inspected for UI/HTML/SVG deliverables. The runtime turns supported PNG/JPEG/WebP/GIF files into real image attachments for the Orchestrator model.',
        },
        fullDiff: {
          type: 'boolean',
          description: 'Send the complete repository diff this round instead of only what changed since the previous review.',
        },
        contextFiles: {
          type: 'array',
          items: { type: 'string' },
          description: 'Read-only excerpts to attach for cross-file context: "path" or "path:start-end", relative to the workspace. Binary files, ignored paths and anything outside the repository are skipped.',
        },
        disputes: {
          type: 'array',
          maxItems: 5,
          items: objectSchema({
            findingId: {
              type: 'string',
              description: 'Stable id ([id: f_…]) of an unresolved finding from the previous review round.',
            },
            reason: {
              type: 'string',
              description: 'Why the finding is wrong or out of scope (required, at most 600 characters).',
            },
            evidence: {
              type: 'string',
              description: 'Optional concrete diff/check evidence supporting the dispute.',
            },
          }, ['findingId', 'reason']),
          description: 'Dispute up to 5 unresolved findings from the previous review round. Each finding id may be disputed only once; the reviewer answers "upheld" or "withdrawn", and a withdrawn finding no longer locks the gate. reason is required and limited to 600 characters.',
        },
      }),
      output: {
        schema: objectSchema({
          verdict: { type: 'string' },
          summary: { type: 'string' },
          provider: { type: 'string' },
          model: { type: 'string' },
          round: { type: 'number' },
          reviewTier: { type: 'string' },
          skipped: { type: 'boolean' },
          requirementChecks: {
            type: 'array',
            items: objectSchema({
              requirement: { type: 'string' },
              status: { type: 'string' },
              evidence: { type: 'string' },
            }),
          },
          requirements: objectSchema({
            total: { type: 'number' },
            satisfied: { type: 'number' },
            issues: {
              type: 'array',
              items: objectSchema({
                requirement: { type: 'string' },
                status: { type: 'string' },
                evidence: { type: 'string' },
              }),
            },
          }),
          findings: { type: 'array', items: reviewFindingSchema },
          resolvedFindings: { type: 'array', items: reviewFindingSchema },
          planChecks: {
            type: 'array',
            items: objectSchema({
              step: { type: 'string' },
              status: { type: 'string' },
              note: { type: 'string' },
            }),
          },
          disputes: {
            type: 'array',
            items: objectSchema({
              findingId: { type: 'string' },
              reason: { type: 'string' },
              evidence: { type: 'string' },
              decision: { type: 'string' },
              note: { type: 'string' },
            }),
          },
          secondaryReview: objectSchema({
            provider: { type: 'string' },
            model: { type: 'string' },
            verdict: { type: 'string' },
            skipped: { type: 'boolean' },
            reason: { type: 'string' },
            findingCount: { type: 'number' },
          }),
          conflicts: {
            type: 'array',
            items: objectSchema({
              file: { type: 'string' },
              primary: { type: 'string' },
              secondary: { type: 'string' },
              primaryFindings: { type: 'array', items: conflictFindingSchema },
              secondaryFindings: { type: 'array', items: conflictFindingSchema },
            }),
          },
          usage: { type: 'string' },
          spend: { type: 'string' },
          unavailable: { type: 'boolean' },
          interrupted: { type: 'boolean' },
          fallback: objectSchema({
            provider: { type: 'string' },
            model: { type: 'string' },
            reason: { type: 'string' },
          }),
          note: { type: 'string' },
        }, ['verdict', 'summary', 'provider', 'model']),
        render: (_args, value) => {
          const lines = [
            `Orchestrator Review · ${value.provider} / ${value.model}${value.round === undefined ? '' : ` · round ${value.round}`} · [${String(value.verdict).toUpperCase()}]${value.reviewTier ? ` · ${value.reviewTier}` : ''}`,
            '',
            value.summary,
          ]
          if (value.secondaryReview) lines.push('', `Secondary reviewer: ${value.secondaryReview.provider}/${value.secondaryReview.model}${value.secondaryReview.skipped ? ' · skipped' : value.secondaryReview.verdict ? ` · ${value.secondaryReview.verdict}` : ''}`)
          if (Array.isArray(value.conflicts) && value.conflicts.length > 0) lines.push('', `Review conflicts (审查分歧): ${value.conflicts.map(c => `${c.file} (${c.primary}/${c.secondary})`).join('; ')}`)
          if (Array.isArray(value.findings) && value.findings.length > 0) {
            lines.push('', 'Findings:')
            for (const f of value.findings) {
              const loc = f.file ? `${f.file}${f.line === undefined ? '' : `:${f.line}`} ` : ''
              const badges = []
              if (typeof f.id === 'string' && f.id.length > 0) badges.push(`id: ${f.id}`)
              if (f.status === 'persisting') badges.push(`unresolved ×${f.roundsOpen ?? 2}`)
              else if (f.status === 'new') badges.push('new')
              if (f.dispute?.status === 'upheld') badges.push('dispute upheld')
              if (typeof f.source === 'string' && f.source.length > 0) badges.push(`source: ${f.source}`)
              const badge = badges.length === 0 ? '' : ` (${badges.join(', ')})`
              lines.push(`- [${f.severity}]${badge} ${loc}${f.problem}${f.fix ? ` -> Fix: ${f.fix}` : ''}`)
              if (typeof f.anchorReason === 'string' && f.anchorReason.length > 0) {
                lines.push(`  ↳ not anchored: ${f.anchorReason}`)
              }
              if (typeof f.downgradeNote === 'string' && f.downgradeNote.length > 0) {
                lines.push(`  ↳ ${f.downgradeNote}`)
              }
              if (f.dispute?.status === 'upheld') {
                lines.push(`  ↳ executor dispute upheld${typeof f.dispute.note === 'string' && f.dispute.note.length > 0 ? `: ${f.dispute.note}` : ''}`)
              }
            }
          }
          if (Array.isArray(value.resolvedFindings) && value.resolvedFindings.length > 0) {
            lines.push('', 'Resolved findings:')
            for (const f of value.resolvedFindings) {
              const loc = f.file ? `${f.file}${f.line === undefined ? '' : `:${f.line}`} ` : ''
              const withdrawn = f.status === 'withdrawn'
              lines.push(`- [${withdrawn ? 'withdrawn' : 'resolved'}] ${loc}${f.problem}${withdrawn && f.dispute?.note ? ` — ${f.dispute.note}` : ''}`)
            }
          }
          if (Array.isArray(value.planChecks) && value.planChecks.length > 0) {
            lines.push('', 'Plan checks:')
            for (const check of value.planChecks) {
              lines.push(`- ${check.step}: ${check.status}${typeof check.note === 'string' && check.note.length > 0 ? ` — ${check.note}` : ''}`)
            }
          }
          if (Array.isArray(value.disputes) && value.disputes.length > 0) {
            lines.push('', 'Executor disputes:')
            for (const dispute of value.disputes) {
              lines.push(`- ${dispute.findingId}: ${dispute.decision}${typeof dispute.note === 'string' && dispute.note.length > 0 ? ` — ${dispute.note}` : ''}`)
            }
          }
          const requirements = value.requirements
          if (requirements !== undefined && requirements !== null && typeof requirements.total === 'number' && requirements.total > 0) {
            lines.push('', `Requirement checks: ${requirements.satisfied ?? 0}/${requirements.total} satisfied`)
            for (const item of Array.isArray(requirements.issues) ? requirements.issues : []) {
              if (typeof item?.requirement !== 'string' || item.requirement.length === 0) continue
              lines.push(`- [${item.status}] ${item.requirement}${item.evidence ? ` — ${item.evidence}` : ''}`)
            }
          }
          if (value.note) lines.push('', value.note)
          if (value.usage) lines.push('', `usage: ${value.usage}`)
          if (value.spend) lines.push('', value.spend)
          return text(lines.join('\n'))
        },
      },
      // The internal call timeout honours runtime overrides; the Host-level tool
      // timeout only needs to be an upper bound.
      timeoutMs: (ADVANCED_BOUNDS.timeoutSeconds.max + 60) * 1000,
      async execute(args, exec) {
        if (exec.agent === undefined) throw new Error('orchestrator_review needs a calling agent')
        const effective = effectiveFor(exec.agent)
        let selection = selectionForKind(effective, 'review')
        if (selection === undefined) {
          throw new Error('No Orchestrator model is chosen. Tell the user to pick one in the model menu Orchestrator row.')
        }
        const rootId = effective.rootId
        const state = stateOf(rootId)
        // This round's limits honour the session/global runtime overrides, so a
        // changed review cadence applies immediately without a restart.
        const limits = limitsFor(effective)
        const reviewThreadMode = limits.reviewThread
        const reviewIncremental = limits.incrementalReview
        const reviewThreading = reviewIncremental && reviewThreadMode !== 'off'
        if (state.calls >= limits.maxCallsPerTask) {
          throw new Error(`This task reached the ${limits.maxCallsPerTask}-call Orchestrator limit. Report any unresolved risks directly to the user.`)
        }
  
        syncReviewTurn(state, conversationUserMessageCount(exec.agent), rootId)

        // v0.8.1: the dispute ledger belongs to one turn. protocol.js's
        // syncReviewTurn resets state.lastFindings on a new turn; mirror that
        // here for our own field without needing to touch protocol.js.
        if (state.reviewQualityTurn !== state.turnMarker) {
          state.reviewQualityTurn = state.turnMarker
          state.disputedIds = new Set()
        }
        if (!(state.disputedIds instanceof Set)) state.disputedIds = new Set()
        const previousFindings = (Array.isArray(state.lastFindings) ? state.lastFindings : [])
          .filter(finding => finding !== null && typeof finding === 'object')
          .map(finding => ({
            ...finding,
            ...(typeof finding.id === 'string' && finding.id.trim().length > 0
              ? { id: finding.id.trim() }
              : { id: findingIdOf(finding) }),
            ...(typeof finding.roundsOpen === 'number' && finding.roundsOpen > 0 ? {} : { roundsOpen: 1 }),
          }))
        const availableFindingIds = new Set(previousFindings.map(finding => finding.id))
        // Validate BEFORE any Orchestrator call: a malformed/duplicate/unknown
        // dispute must reject the tool call without spending tokens.
        const disputeCheck = validateDisputes(args.disputes, availableFindingIds, state.disputedIds)
        if (!disputeCheck.ok) throw new Error(disputeCheck.error)
        const disputedNow = disputeCheck.disputes

        // Resolve a budget downgrade before route/thread selection: a cheaper
        // model must start with a fresh reviewer session and full diff, never
        // inherit the primary model's replayState or incremental slice.
        const budgetPrep = await prepareBudgetCall({
          effective, limits, state, rootId, selection, llm: ctx.get('llm'),
        })
        if (budgetPrep.selection !== selection) selection = budgetPrep.selection

        const budget = await resolveContextBudget(selection, exec.signal)
        const digest = extractConversationDigest(exec.agent.session.deriveMessages(), budget)
        const cwd = exec.agent.session.header.cwd
        const screenshotRead = readScreenshotCandidates(
          cwd,
          args.screenshots,
          Math.max(0, MAX_FORWARDED_IMAGES - digest.images.length),
        )
        const reqSig = requirementsSignature(digest)
        const repoRoot = cwd === undefined
          ? undefined
          : await resolveGitRoot(cwd, exec.signal).catch(() => undefined)
        const priority = priorityPathsFor(state, cwd, repoRoot, args.focus)
        // An edit made while this review is in flight must never be unlocked by
        // the verdict that was computed before it. The review records the counter
        // now and re-checks it once the reply arrives.
        const startedSeq = state.mutationSeq ?? 0
        let evidence
        try {
          evidence = await collectRepositoryEvidence(cwd, exec.signal, limits.diffMaxChars, priority, state.turnBaseHead)
        } catch {}
        // Risk-graded review policy: classify from the paths and stats the
        // runtime just collected (the non-Git fallback also returns changedPaths).
        const policyPaths = Array.isArray(evidence?.changedPaths)
          ? evidence.changedPaths
          : [...(evidence?.chunks?.keys?.() ?? []), ...(evidence?.untracked?.keys?.() ?? [])]
        const policyStat = evidence?.diffStat
        const policyChangedLines = evidence?.policyChangedLines !== undefined
          ? evidence.policyChangedLines
          : policyStat === undefined
            ? undefined
            : (Number(policyStat.added) || 0) + (Number(policyStat.removed) || 0)
        let reviewPolicyResult = evaluateReviewPolicy({
          changedPaths: policyPaths,
          changedLines: policyChangedLines,
          reviewPolicy: effective.advanced?.reviewPolicy,
        })
        if (reviewPolicyResult.action === 'skip' && previousFindings.length > 0) {
          // Never bypass a previously failed gate just because the next edit is
          // tiny; the reviewer must still resolve its open findings.
          reviewPolicyResult = {
            ...reviewPolicyResult,
            action: 'light',
            label: 'trivial · light',
            reviewEffort: 'low',
            reason: `${reviewPolicyResult.reason}; previous findings still open`,
          }
        }
        let reviewDiffBudget = limits.diffMaxChars
        if (reviewPolicyResult.tier === 'high-risk' && evidence !== undefined) {
          reviewDiffBudget = Math.round(limits.diffMaxChars * reviewPolicyResult.budgetMultiplier)
          try {
            evidence = await collectRepositoryEvidence(cwd, exec.signal, reviewDiffBudget, priority, state.turnBaseHead)
          } catch {}
        }
        if (reviewPolicyResult.reviewEffort !== undefined && selection.reasoningEffort !== reviewPolicyResult.reviewEffort) {
          selection = { ...selection, reasoningEffort: reviewPolicyResult.reviewEffort }
        }
        // The policy-adjusted reasoning effort is part of the route key. Reset
        // only after that adjustment so a light/high-risk round does not drop
        // the running review thread (and its previous findings) every time.
        const routeKey = routeKeyOf(selection)
        if (
          (state.reviewRouteKey !== undefined && state.reviewRouteKey !== routeKey)
          || (state.reviewReqSig !== undefined && state.reviewReqSig !== reqSig)
          || (state.reviewThread !== undefined && (!reviewThreading || state.reviewThread.routeKey !== routeKey || state.reviewThread.reqSig !== reqSig))
        ) {
          state.reviewThread = undefined
          state.reviewEvidence = undefined
          state.threadCacheIneffective = false
          state.reviewEpoch = (state.reviewEpoch ?? 0) + 1
        }
        state.reviewRouteKey = routeKey
        state.reviewReqSig = reqSig
        // A re-review only needs the files that changed since the last round; the
        // unchanged ones were already judged and are listed by name instead. An
        // explicit `fullDiff` request or a high-risk policy wins over the
        // incremental window.
        const wantFullDiff = args.fullDiff === true || reviewPolicyResult.fullDiff
        const evidenceText = evidence === undefined
          ? undefined
          : (reviewIncremental && !wantFullDiff
              ? (diffEvidenceSince(state.reviewEvidence, evidence, Math.max(2000, reviewDiffBudget - 4000), priority) ?? evidence.text)
              : evidence.text)
  
        const forceIncludePaths = new Set()
        const addForcePath = (raw) => {
          // Findings quote repository-relative diff paths, while focus entries are
          // resolved from the session cwd; add both forms so either matches.
          const value = raw.replace(/\\/g, '/').replace(/^\.\//, '')
          if (value.length > 0) forceIncludePaths.add(value)
          const normalized = repoRelativePath(cwd, repoRoot, raw)
          if (normalized.length > 0) forceIncludePaths.add(normalized)
        }
        for (const finding of previousFindings) {
          if (typeof finding?.file === 'string' && finding.file.trim().length > 0) {
            addForcePath(finding.file.trim())
          }
        }
        for (const raw of Array.isArray(args.focus) ? args.focus : []) {
          if (typeof raw === 'string' && raw.trim().length > 0) addForcePath(raw.trim())
        }
        const singleTurnEvidenceText = () => {
          if (evidence === undefined) return undefined
          if (!reviewIncremental || wantFullDiff) return evidence.text
          return diffEvidenceSince(
            state.reviewEvidence,
            evidence,
            Math.max(2000, reviewDiffBudget - 4000),
            priority,
            forceIncludePaths,
          ) ?? evidence.text
        }
  
        // Project red lines and any explicitly requested code excerpts are
        // read-only context: rules are static (they live in the cached prefix),
        // excerpts are per-round.
        const attributionSection = formatAttributionSection(state.attributions, evidence?.changedPaths ?? [])
        const contextRoot = repoRoot ?? cwd
        const reviewRuleSet = reviewRulesFile === false
          ? { text: '', files: [], omitted: [], warnings: [], effective: [] }
          : readReviewRuleSet(contextRoot, {
              legacyPath: reviewRulesFile,
              rulesDir: DEFAULT_REVIEW_RULES_DIR,
              changedPaths: Array.isArray(evidence?.changedPaths) ? evidence.changedPaths : [],
              maxChars: REVIEW_RULES_MAX_CHARS,
            })
        const reviewRules = reviewRuleSet.text.length === 0 ? undefined : reviewRuleSet.text
        const reviewRuleFiles = reviewRuleSet.files
        if (state.reviewThread !== undefined && state.reviewThread.reviewRulesSnapshot !== reviewRules) {
          state.reviewThread = undefined
          state.reviewEvidence = undefined
          state.threadCacheIneffective = false
          state.reviewEpoch = (state.reviewEpoch ?? 0) + 1
        }
        const contextExcerpts = readContextExcerpts(
          contextRoot,
          Array.isArray(args.contextFiles) ? args.contextFiles.filter(item => typeof item === 'string') : [],
          undefined,
          { redactSecrets: redactSecretsEnabled, sensitivePaths, checkIgnored: redactSecretsEnabled },
        )
  
        const round = state.reviewRoundsInTurn + 1

        if (reviewPolicyResult.action === 'skip') {
          state.reviewGate = 'passed'
          state.dirty = false
          state.nudges = 0
          state.errorStreak = 0
          state.shellFailStreak = 0
          state.reviewRoundsInTurn = round
          state.lastFindings = []
          const summary = `Review skipped by reviewPolicy (${reviewPolicyResult.label}: ${reviewPolicyResult.reason}).`
          appendSessionOrchestrationEntry(rootId, 'reviews', {
            verdict: 'pass',
            summary,
            findings: [],
            round,
            provider: selection.provider,
            model: selection.model,
            reviewTier: reviewPolicyResult.label,
          })
          patchSessionOrchestration(rootId, {
            reviewGate: 'passed',
            usage: { ...state.usage },
          })
          return {
            verdict: 'pass',
            summary,
            provider: selection.provider,
            model: selection.model,
            round,
            findings: [],
            reviewTier: reviewPolicyResult.label,
            skipped: true,
            note: `reviewPolicy: ${reviewPolicyResult.label} (${reviewPolicyResult.reason})`,
          }
        }

        // ---- v0.8.1 review-quality context ---------------------------------
        // Anchoring scope: every path this round's evidence actually covers,
        // plus the explicitly requested read-only excerpts.
        const evidenceRoot = repoRoot ?? cwd
        const evidenceScope = new Set()
        const addScopePath = (file) => {
          if (typeof file !== 'string' || file.length === 0) return
          const normalized = normalizeFindingPath(file)
          if (normalized.length === 0) return
          // A withheld sensitive path is listed as changed but was never read:
          // it cannot anchor a finding or be opened to count its lines.
          if (redactSecretsEnabled && isSensitivePath(normalized, sensitivePaths)) return
          evidenceScope.add(normalized)
        }
        for (const file of evidence?.chunks?.keys?.() ?? []) addScopePath(file)
        for (const file of evidence?.untracked?.keys?.() ?? []) addScopePath(file)
        for (const file of Array.isArray(evidence?.changedPaths) ? evidence.changedPaths : []) {
          addScopePath(file)
        }
        for (const excerpt of Array.isArray(contextExcerpts?.included) ? contextExcerpts.included : []) {
          addScopePath(excerpt?.path)
        }
        for (const file of extractEvidencePaths(evidence?.text)) addScopePath(file)
        const lineCountCache = new Map()
        const lineCountOf = (file) => {
          if (lineCountCache.has(file)) return lineCountCache.get(file)
          let count
          try {
            if (evidenceRoot === undefined || file.length === 0) throw new Error('no evidence root')
            if (redactSecretsEnabled && isSensitivePath(file, sensitivePaths)) throw new Error('sensitive path withheld')
            const full = join(evidenceRoot, file)
            const stats = statSync(full)
            if (stats.isFile() && stats.size <= 8 * 1024 * 1024) {
              const content = readFileSync(full, 'utf8')
              count = content.length === 0 ? 0 : content.split('\n').length - (content.endsWith('\n') ? 1 : 0)
            }
          } catch {}
          lineCountCache.set(file, count)
          return count
        }
        const normalizeRoundFinding = (finding) => {
          if (finding === null || typeof finding !== 'object') return finding
          if (typeof finding.file !== 'string' || finding.file.trim().length === 0) {
            return { ...finding, id: findingIdOf(finding) }
          }
          const rawFile = finding.file.trim()
          const candidates = [normalizeFindingPath(rawFile)]
          try {
            const fromCwd = normalizeFindingPath(repoRelativePath(cwd, repoRoot, rawFile))
            if (fromCwd.length > 0 && !candidates.includes(fromCwd)) candidates.push(fromCwd)
          } catch {}
          const file = candidates.find(candidate => evidenceScope.has(candidate)) ?? candidates[0]
          const normalized = { ...finding, file }
          return { ...normalized, id: findingIdOf(normalized) }
        }
        let todoList
        try {
          todoList = todosForSession(ctx, exec.agent.session, readSessionEvents(exec.agent.session), () => undefined)
        } catch {}
        const planSteps = Array.isArray(state.planSteps) && state.planSteps.length > 0
          ? state.planSteps
          : parsePlanSteps(state.plan)
        const touchedFiles = [...(state.touchedFiles ?? [])].slice(-40)
        const previousFindingsSection = previousFindings.length === 0
          ? []
          : [
              '',
              '[previous round findings — verify whether each was resolved]',
              'For EVERY id below return findingStatuses: [{ id, status: "resolved" | "persisting" }]. List only still-unresolved findings in `findings`; resolved ids belong in findingStatuses only.',
              ...previousFindings.map((finding) => {
                const location = typeof finding.file === 'string' && finding.file.length > 0
                  ? `${finding.file}${typeof finding.line === 'number' ? `:${finding.line}` : ''} `
                  : ''
                const rounds = typeof finding.roundsOpen === 'number' && finding.roundsOpen > 1
                  ? ` (unresolved ×${finding.roundsOpen})`
                  : ''
                return `- [${finding.severity}] ${location}[id: ${finding.id}]${rounds} ${clip(String(finding.problem ?? ''), 300)}`
              }),
            ]
        const disputeFindingById = new Map(previousFindings.map(finding => [finding.id, finding]))
        const executorDisputesSection = disputedNow.length === 0
          ? []
          : [
              '',
              '[executor disputes]',
              'The Executor disputes these previous-round findings. Judge each against the actual code evidence and return one disputeDecisions entry per id: { id, decision: "upheld" | "withdrawn", note }. Withdraw only when the finding is wrong, unsupported by the evidence, or out of scope.',
              ...disputedNow.flatMap((dispute) => {
                const finding = disputeFindingById.get(dispute.findingId)
                const summary = finding === undefined
                  ? '(previous finding unavailable)'
                  : `[${finding.severity}]${typeof finding.file === 'string' && finding.file.length > 0
                      ? ` ${finding.file}${typeof finding.line === 'number' ? `:${finding.line}` : ''}`
                      : ''} ${clip(String(finding.problem ?? ''), 300)}`
                return [
                  `- [id: ${dispute.findingId}] ${summary}`,
                  `  Executor reason: ${clip(dispute.reason, 600)}`,
                  ...(typeof dispute.evidence === 'string' && dispute.evidence.length > 0
                    ? [`  Executor evidence: ${clip(dispute.evidence, 1200)}`]
                    : []),
                ]
              }),
            ]
        const planChecklistSection = [
          '',
          '[plan vs. checklist]',
          ...(planSteps.length > 0
            ? ['Planned steps:', ...planSteps.map(step => `- ${step.id}: ${step.text}`)]
            : [state.plan
                ? 'Planned steps: (the accepted plan has no S1./S2. numbered steps; evaluate the [accepted plan] text as written)'
                : 'Planned steps: (no plan was recorded for this task)']),
          'Latest todo checklist:',
          ...(Array.isArray(todoList) && todoList.length > 0
            ? todoList.slice(0, 40).map(todo => `- [${todo.status}] ${todo.content}`)
            : ['- (unknown: no todo checklist was available from the session)']),
          'Files edited in this round:',
          ...(touchedFiles.length > 0 ? touchedFiles.map(file => `- ${file}`) : ['- (none recorded)']),
          ...(planSteps.length > 0
            ? ['For each planned step above include planChecks: [{ "step": "S1", "status": "done" | "skipped" | "deviated", "note": "optional" }]. A skipped or deviated step is advisory unless a matching requirementChecks entry is "missing".']
            : []),
        ]
        const buildUserMessage = (textBody, imageList) => {
          const content = [{ type: 'text', text: clip(textBody, budget * 3) }]
          for (const attachment of imageList) {
            if (attachment !== undefined) content.push({ type: 'image', attachment })
          }
          return { role: 'user', content }
        }
        const buildSubmissionLines = (attachedImages, extraNotes, unchangedList) => [
          `Verification commands & real outputs:\n${clip(args.verification ?? '(none provided by Executor)', 6000)}`,
          ...((() => {
            const observed = shellCheckLines(state)
            return observed.length === 0 ? [] : ['', ...observed]
          })()),
          ...(Array.isArray(args.screenshots) && args.screenshots.length > 0
            ? [`Screenshots / visual artifacts:\n${args.screenshots.map(s => `- ${s}`).join('\n')}`]
            : []),
          ...(attachedImages.length > 0
            ? [`Attached ${attachedImages.length} screenshot image(s) from disk for visual review.`]
            : []),
          ...(unchangedList.length > 0
            ? [`Screenshots unchanged since earlier round: ${unchangedList.map(c => c.requested).join(', ')}`]
            : []),
          ...(extraNotes.length > 0
            ? [`Unattached screenshots: ${extraNotes.join('; ')}`]
            : []),
          ...(Array.isArray(args.focus) && args.focus.length > 0 ? [`Focus areas: ${args.focus.join(', ')}`] : []),
        ]
        // A rebuilt single-turn prompt keeps the convergence context as one line
        // per earlier round instead of replaying the whole thread.
        const roundTrail = (getSessionOrchestration(rootId)?.reviews ?? [])
          .slice(-3)
          .map(entry => `R${entry?.round ?? '?'} ${String(entry?.verdict ?? '').toUpperCase()}: ${clip(String(entry?.summary ?? ''), 120)}`)
          .filter(line => line.trim().length > 0)
  
        const buildFullReviewMessage = (screenshotImages, screenshotNotes, forceFullEvidence = false) => {
          const fullEvidence = forceFullEvidence ? evidence?.text : singleTurnEvidenceText()
          const sections = [
            '[user requirements]',
            digest.userRequirements,
            ...(reviewRules === undefined ? [] : ['', '[repository review rules]', reviewRules]),
            ...(state.plan ? ['', '[accepted plan]', clip(state.plan, 2500)] : []),
            ...(state.decisions.length > 0
              ? ['', '[design decisions]', ...state.decisions.slice(-3).map((d, i) => `(${i + 1}) ${d}`)]
              : []),
            '',
            '[final review submission from Executor]',
            ...(cwd === undefined ? [] : [`Working directory: ${cwd}`]),
            ...(args.summary ? [`Executor summary:\n${clip(args.summary, 4000)}`] : []),
            ...buildSubmissionLines(screenshotImages, screenshotNotes, []),
            ...(roundTrail.length > 0
              ? ['', '[earlier review rounds of this task]', ...roundTrail]
              : []),
            ...previousFindingsSection,
            ...executorDisputesSection,
            ...planChecklistSection,
            ...(fullEvidence ? ['', fullEvidence] : []),
            ...(attributionSection ? ['', attributionSection] : []),
            ...(contextExcerpts === undefined
              ? []
              : ['', '[requested code context — read only, for cross-file verification]', contextExcerpts.text]),
          ]
          return buildUserMessage(sections.join('\n'), [...digest.images, ...screenshotImages])
        }
  
        let messagesToSend
        let pendingUserMsg
        let sentScreenshotCandidates = []
        // A very long thread is rebuilt from scratch (new sessionId) instead of
        // being mutated in place: rewriting old turns would break the upstream
        // prefix cache and any replayState-based deduplication.
        const longThreadReset = reviewThreading
          && state.reviewThread !== undefined
          && state.reviewThread.messages.length >= MAX_THREAD_ROUNDS * 2
        if (longThreadReset) {
          state.reviewThread = undefined
          state.reviewEpoch = (state.reviewEpoch ?? 0) + 1
        }
        let activeReviewMode = !reviewThreading
          ? 'single_config'
          : (state.threadCacheIneffective
              ? 'single_auto_no_cache'
              : longThreadReset
                ? 'single_long_thread'
                : 'threaded')
  
        const canAttemptFollowUp = reviewThreading
          && !state.threadCacheIneffective
          && state.reviewThread !== undefined
          && state.reviewThread.messages.length >= 2
  
        if (canAttemptFollowUp) {
          const thread = state.reviewThread
          const sentBefore = thread.sentScreenshots ?? new Map()
          const freshCandidates = []
          const unchangedCandidates = []
          for (const candidate of screenshotRead.candidates) {
            if (sentBefore.get(candidate.key) === candidate.sha256) unchangedCandidates.push(candidate)
            else freshCandidates.push(candidate)
          }
          const freshAdmitted = await admitScreenshotCandidates(freshCandidates)
          const followUpNotes = [...screenshotRead.notes, ...freshAdmitted.notes]
          const followUpSections = [
            `[re-review round ${round} — incremental update]`,
            ...(state.plan && state.plan !== thread.planSnapshot
              ? ['', '[updated accepted plan]', clip(state.plan, 2500)]
              : []),
            ...(state.decisions.length > thread.decisionsCount
              ? [
                  '',
                  '[new design decisions since last review]',
                  ...state.decisions.slice(thread.decisionsCount).slice(-3).map((d, i) => `(${i + 1}) ${d}`),
                ]
              : []),
            ...previousFindingsSection,
            ...executorDisputesSection,
            ...(args.summary ? ['', `Executor summary:\n${clip(args.summary, 4000)}`] : []),
            '',
            ...buildSubmissionLines(freshAdmitted.images, followUpNotes, unchangedCandidates),
            ...planChecklistSection,
            ...(evidenceText ? ['', evidenceText] : []),
            ...(attributionSection ? ['', attributionSection] : []),
            ...(contextExcerpts === undefined
              ? []
              : ['', '[requested code context — read only, for cross-file verification]', contextExcerpts.text]),
            '',
            'Re-check the findings from your earlier review against the updated evidence and verification outputs above, and reply with the updated JSON verdict. Include findingStatuses with one entry per [id: ...] listed above, a disputeDecisions entry for every [executor disputes] item, and planChecks for the planned steps.',
          ]
          const followUpMsg = buildUserMessage(followUpSections.join('\n'), freshAdmitted.images)
          const candidateMessages = [...thread.messages, followUpMsg]
          const measuredBase = typeof thread.lastPromptTokens === 'number' && thread.lastPromptTokens > 0
          const candidateTokens = measuredBase
            ? thread.lastPromptTokens + estimateMessagesTokens('', [thread.messages.at(-1), followUpMsg])
            : estimateMessagesTokens(ORCHESTRATOR_REVIEW_PROMPT, candidateMessages)
          if (candidateTokens <= budget) {
            messagesToSend = candidateMessages
            pendingUserMsg = followUpMsg
            sentScreenshotCandidates = freshAdmitted.admittedCandidates
            activeReviewMode = 'threaded'
          } else {
            // Thread grew past the context budget: reset to a fresh single-turn
            // incremental prompt instead of overflowing the context window,
            // re-admitting all screenshots so the fresh call sees them all.
            state.reviewThread = undefined
            state.reviewEpoch = (state.reviewEpoch ?? 0) + 1
            const restAdmitted = await admitScreenshotCandidates(unchangedCandidates)
            const allImages = [...freshAdmitted.images, ...restAdmitted.images]
            const allNotes = [...screenshotRead.notes, ...freshAdmitted.notes, ...restAdmitted.notes]
            pendingUserMsg = buildFullReviewMessage(allImages, allNotes)
            messagesToSend = [pendingUserMsg]
            sentScreenshotCandidates = [...freshAdmitted.admittedCandidates, ...restAdmitted.admittedCandidates]
            activeReviewMode = 'single_budget'
          }
        } else {
          const allAdmitted = await admitScreenshotCandidates(screenshotRead.candidates)
          const allNotes = [...screenshotRead.notes, ...allAdmitted.notes]
          pendingUserMsg = buildFullReviewMessage(allAdmitted.images, allNotes)
          messagesToSend = [pendingUserMsg]
          sentScreenshotCandidates = allAdmitted.admittedCandidates
        }
  
        const reviewSessionId = orchestratorSessionId(
          rootId,
          state.turnMarker,
          state.reviewEpoch > 0 ? `e${state.reviewEpoch}` : undefined,
        )
        const secondaryPlan = planSecondaryReview(effective.secondaryReviewer, reviewPolicyResult.tier, budgetPrep.budget.status)
        const secondaryPending = startSecondaryReview({
          plan: secondaryPlan,
          runOrchestrator,
          agent: exec.agent,
          buildMessage: () => buildFullReviewMessage([], [], true),
          sessionId: orchestratorSessionId(rootId, state.turnMarker, `secondary-r${round}-e${state.reviewEpoch}`),
          systemPrompt: ORCHESTRATOR_REVIEW_PROMPT,
          signal: exec.signal,
          timeoutSeconds: limits.timeoutSeconds,
        })
        let secondaryReview = secondaryPlan?.review
        let secondaryConflicts = []
        let secondaryNote = secondaryPlan?.note
        let res = await runOrchestrator({
          agent: exec.agent,
          selection,
          budgetPrep,
          systemPrompt: ORCHESTRATOR_REVIEW_PROMPT,
          messages: messagesToSend,
          sessionId: reviewSessionId,
          kind: 'review',
          signal: exec.signal,
          timeoutSeconds: limits.timeoutSeconds,
        })
        let activeSelection = res.usedSelection ?? selection
        let fallback
        // A backup model must never inherit another model's conversation or an
        // incremental slice: the retry starts a fresh reviewer with the full diff.
        if (res.unavailable && !res.interrupted && res.budgetStopped !== true) {
          const fallbackRoute = fallbackFor(effective, selection)
          const backup = fallbackRoute === undefined || reviewPolicyResult.reviewEffort === undefined
            ? fallbackRoute
            : { ...fallbackRoute, reasoningEffort: reviewPolicyResult.reviewEffort }
          if (backup !== undefined) {
            state.reviewThread = undefined
            state.reviewEpoch = (state.reviewEpoch ?? 0) + 1
            const fallbackAdmitted = await admitScreenshotCandidates(screenshotRead.candidates)
            const fallbackNotes = [...screenshotRead.notes, ...fallbackAdmitted.notes]
            const fallbackMessage = buildFullReviewMessage(fallbackAdmitted.images, fallbackNotes, true)
            const retried = await runOrchestrator({
              agent: exec.agent,
              selection: backup,
              systemPrompt: ORCHESTRATOR_REVIEW_PROMPT,
              messages: [fallbackMessage],
              sessionId: orchestratorSessionId(rootId, state.turnMarker, `fb${state.reviewEpoch}`),
              kind: 'review',
              signal: exec.signal,
              timeoutSeconds: limits.timeoutSeconds,
            })
            if (!retried.unavailable || retried.interrupted) {
              if (!retried.interrupted) fallback = { from: selection, to: backup, reason: res.failure }
              activeSelection = retried.usedSelection ?? backup
              res = retried
              pendingUserMsg = fallbackMessage
              messagesToSend = [fallbackMessage]
              sentScreenshotCandidates = fallbackAdmitted.admittedCandidates
              state.reviewRouteKey = routeKeyOf(activeSelection)
              // The primary attempt may have marked the review path unavailable;
              // the backup answered, so the gate is usable again.
              state.reviewUnavailable = false
              // The incremental baseline is only advanced after the verdict parses
              // and the workspace is confirmed unchanged (see below).
            }
          }
        }
  
        let secondarySettled
        if (secondaryPending !== undefined) {
          try { secondarySettled = await secondaryPending } catch {}
        }
        const invalidateReviewSession = () => {
          state.reviewThread = undefined
          state.reviewEpoch = (state.reviewEpoch ?? 0) + 1
        }
  
        if (res.interrupted) {
          invalidateReviewSession()
          return {
            verdict: 'interrupted',
            summary: 'Orchestrator review was interrupted because the user sent a new message.',
            provider: activeSelection.provider,
            model: activeSelection.model,
            round,
            reviewTier: reviewPolicyResult.label,
            findings: [],
            interrupted: true,
          }
        }
  
        if (res.budgetStopped === true) {
          state.reviewGate = 'exhausted'
          state.dirty = false
          state.nudges = 0
          const summary = res.failure ?? 'Orchestrator budget limit reached; calls are stopped for this task.'
          appendSessionOrchestrationEntry(rootId, 'reviews', {
            verdict: 'unavailable',
            summary,
            findings: [],
            round,
            reviewTier: reviewPolicyResult.label,
            provider: activeSelection.provider,
            model: activeSelection.model,
          })
          patchSessionOrchestration(rootId, {
            reviewGate: state.reviewGate,
            reviewMode: activeReviewMode,
            usage: { ...state.usage },
          })
          return {
            verdict: 'unavailable',
            summary: `${summary} The quality gate was released as exhausted.`,
            provider: activeSelection.provider,
            model: activeSelection.model,
            round,
            reviewTier: reviewPolicyResult.label,
            findings: [],
            note: res.budgetNotice ?? '预算停止：Orchestrator 调用已停止，质量闸门按 exhausted 放行。',
          }
        }

        if (res.unavailable) {
          invalidateReviewSession()
          appendSessionOrchestrationEntry(rootId, 'reviews', {
            verdict: 'unavailable',
            summary: clip(res.failure ?? 'Orchestrator unavailable', 300),
            findings: [],
            round,
            reviewTier: reviewPolicyResult.label,
            provider: activeSelection.provider,
            model: activeSelection.model,
          })
          patchSessionOrchestration(rootId, {
            reviewGate: state.reviewGate,
            reviewMode: activeReviewMode,
            usage: { ...state.usage },
          })
          return {
            verdict: 'unavailable',
            summary: `Orchestrator unavailable: ${res.failure}. Proceed with your own verified checks and disclose that Orchestrator review was unavailable.`,
            provider: activeSelection.provider,
            model: activeSelection.model,
            round,
            reviewTier: reviewPolicyResult.label,
            findings: [],
            unavailable: true,
          }
        }
  
        const redactionCount = res.redactionCount ?? 0
        const redactionNote = redactionCount === 0
          ? undefined
          : `已脱敏 ${redactionCount} 处（secret-like values were replaced with «redacted:<kind>» before sending）`
        let parsed = parseReviewVerdict(res.text)
        let recoveredFrom = undefined
        let reviewUsage = res.usage
        if (!parsed.ok && state.calls < limits.maxCallsPerTask) {
          const repaired = await repairReviewJson(exec.agent, activeSelection, res.text, exec.signal, budget, limits.timeoutSeconds)
          if (repaired !== undefined) {
            recoveredFrom = parsed.error
            parsed = repaired.parsed
            // The repair call is a real Orchestrator call: its tokens belong in
            // the usage line shown for this round.
            reviewUsage = mergeCallUsage(res.usage, repaired.usage)
          }
        }
        if (secondarySettled?.ok === true && secondarySettled.result?.usage !== undefined) {
          reviewUsage = mergeCallUsage(reviewUsage, secondarySettled.result.usage)
        }
        if (!parsed.ok) {
          invalidateReviewSession()
          state.reviewGate = 'failed'
          state.reviewRoundsInTurn = round
          state.dirty = false
          state.nudges = 0
          state.lastFindings = [{
            id: findingIdOf({ severity: 'major', problem: parsed.error }),
            severity: 'major',
            problem: parsed.error,
            fix: 'Re-run orchestrator_review.',
            status: 'new',
            roundsOpen: 1,
          }]
          appendSessionOrchestrationEntry(rootId, 'reviews', {
            verdict: 'fail',
            summary: clip(parsed.error, 300),
            findings: state.lastFindings.map(compactFinding).filter(Boolean),
            round,
            reviewTier: reviewPolicyResult.label,
            provider: activeSelection.provider,
            model: activeSelection.model,
            ...(fallback === undefined
              ? {}
              : {
                  fallback: {
                    provider: fallback.to.provider,
                    model: fallback.to.model,
                    reason: clip(String(fallback.reason ?? ''), 160),
                  },
                }),
          })
          patchSessionOrchestration(rootId, {
            reviewGate: state.reviewGate,
            reviewMode: activeReviewMode,
            usage: { ...state.usage },
          })
          res.publishLive?.({ status: 'review_fail', verdict: 'fail', summary: parsed.error })
          const failNotes = [
            ...(fallback === undefined ? [] : [fallbackNote(fallback.from, fallback.to, fallback.reason)]),
            ...(redactionNote === undefined ? [] : [redactionNote]),
            ...(parsed.raw ? [`Raw response excerpt:\n${parsed.raw}`] : []),
          ]
          return {
            verdict: 'fail',
            summary: parsed.error,
            provider: activeSelection.provider,
            model: activeSelection.model,
            round,
            reviewTier: reviewPolicyResult.label,
            findings: state.lastFindings,
            ...(fallback === undefined
              ? {}
              : {
                  fallback: {
                    provider: fallback.to.provider,
                    model: fallback.to.model,
                    reason: clip(String(fallback.reason ?? ''), 160),
                  },
                }),
            ...(failNotes.length === 0 ? {} : { note: failNotes.join(' ') }),
          }
        }

        if (secondaryPlan !== undefined) {
          const outcome = await settleSecondaryReview({ plan: secondaryPlan, pending: secondarySettled, primary: parsed })
          secondaryReview = outcome.review
          secondaryConflicts = outcome.conflicts
          secondaryNote = outcome.note
        }

        // Merge this round into the running finding history.
        // Statuses, evidence anchoring, automatic downgrades and executor
        // disputes all feed the ACTIVE findings here, and the gate verdict is
        // recomputed from that merged list (not just the reviewer's raw list).
        const normalizedCurrent = (Array.isArray(parsed.findings) ? parsed.findings : []).map(normalizeRoundFinding)
        const merged = mergeReviewRound({
          previous: previousFindings,
          current: normalizedCurrent,
          findingStatuses: parsed.findingStatuses,
          disputes: disputedNow,
          disputeDecisions: parsed.disputeDecisions,
          round,
          reviewTier: reviewPolicyResult.label,
          scope: evidenceScope,
          lineCountOf,
        })
        const planChecks = Array.isArray(parsed.planChecks) ? parsed.planChecks : []
        parsed.verdict = recomputeVerdict({
          findings: merged.findings,
          requirementChecks: parsed.requirementChecks,
          rawVerdict: parsed.rawVerdict,
          adjusted: merged.adjusted,
        })
        parsed.findings = merged.findings
        for (const dispute of disputedNow) state.disputedIds.add(dispute.findingId)

        const staleDuringReview = (state.mutationSeq ?? 0) !== startedSeq
  
        if (!staleDuringReview && evidence !== undefined && reviewIncremental) {
          state.reviewEvidence = { chunks: evidence.chunks, untracked: evidence.untracked, withheld: evidence.withheld ?? [] }
        }
  
        const measuredPromptTokens = totalInputTokens(res.usage)
        const roundPromptTokens = measuredPromptTokens > 0
          ? measuredPromptTokens
          : estimateMessagesTokens(ORCHESTRATOR_REVIEW_PROMPT, messagesToSend)
        const prevPromptTokens = state.reviewThread?.lastPromptTokens ?? 0
        const explicitZeroCache = typeof res.usage?.cacheReadTokens === 'number' && res.usage.cacheReadTokens === 0
        const noCacheOnFollowUp = reviewThreadMode === 'auto'
          && messagesToSend.length >= 3
          && explicitZeroCache
          && prevPromptTokens >= 1500
  
        if (noCacheOnFollowUp) {
          state.threadCacheIneffective = true
          state.reviewThread = undefined
          state.reviewEpoch = (state.reviewEpoch ?? 0) + 1
          activeReviewMode = 'single_auto_no_cache'
        } else if (recoveredFrom !== undefined) {
          // The assistant reply is a rewritten version of a malformed draft, so it
          // cannot be bound to the draft's `replayState`. Move the next round to a
          // clean session instead of poisoning the thread.
          state.reviewThread = undefined
          state.reviewEpoch = (state.reviewEpoch ?? 0) + 1
        } else if (reviewThreading && !state.threadCacheIneffective) {
          const sentUserMsg = res.sentMessages?.at(-1) ?? pendingUserMsg
          const assistantMsg = {
            role: 'assistant',
            content: [{ type: 'text', text: res.text }],
            ...(res.replayState === undefined
              ? {}
              : { source: { provider: activeSelection.provider, replayState: res.replayState } }),
          }
          const baseMessages = state.reviewThread !== undefined ? state.reviewThread.messages : []
          const sentScreenshots = new Map(state.reviewThread?.sentScreenshots ?? [])
          if (sentUserMsg?.content?.some(block => block?.type === 'image') === true) {
            for (const candidate of sentScreenshotCandidates) {
              sentScreenshots.set(candidate.key, candidate.sha256)
            }
          }
          state.reviewThread = {
            routeKey: routeKeyOf(activeSelection),
            reqSig,
            planSnapshot: state.plan,
            decisionsCount: state.decisions.length,
            reviewRulesSnapshot: reviewRules,
            messages: [...baseMessages, sentUserMsg, assistantMsg],
            sentScreenshots,
            lastPromptTokens: roundPromptTokens,
          }
        }
  
        state.nudges = 0
        state.errorStreak = 0
        state.shellFailStreak = 0
        state.reviewRoundsInTurn = round
        state.lastFindings = parsed.findings
        if (staleDuringReview) {
          state.dirty = true
          // A failed verdict still locks the gate; a pass only means "needs one
          // more look" because the reviewed bytes are already stale.
          state.reviewGate = parsed.verdict === 'fail' ? 'failed' : 'needs_review'
        } else {
          state.dirty = false
          state.reviewGate = parsed.verdict === 'fail' ? 'failed' : 'passed'
        }
        const requirements = summarizeRequirementChecks(parsed.requirementChecks)
        const reviewCacheHitRate = cacheHitRate(res.usage)
        appendSessionOrchestrationEntry(rootId, 'reviews', {
          verdict: parsed.verdict,
          summary: clip(parsed.summary, 300),
          findings: parsed.findings.slice(0, 6).map(compactFinding).filter(Boolean),
          ...(merged.resolvedFindings.length === 0
            ? {}
            : { resolvedFindings: merged.resolvedFindings.slice(-6).map(compactFinding).filter(Boolean) }),
          ...(planChecks.length === 0 ? {} : { planChecks }),
          ...(merged.disputes.length === 0 ? {} : { disputes: merged.disputes }),
          ...(secondaryReview === undefined ? {} : { secondaryReview }),
          ...(secondaryConflicts.length === 0 ? {} : { conflicts: secondaryConflicts }),
          ...(requirements === undefined ? {} : { requirements }),
          ...(reviewCacheHitRate === undefined ? {} : { cacheHitRate: reviewCacheHitRate }),
          round,
          reviewTier: reviewPolicyResult.label,
          provider: activeSelection.provider,
          model: activeSelection.model,
          ...(fallback === undefined
            ? {}
            : {
                fallback: {
                  provider: fallback.to.provider,
                  model: fallback.to.model,
                  reason: clip(String(fallback.reason ?? ''), 160),
                },
              }),
        })
        patchSessionOrchestration(rootId, {
          reviewGate: state.reviewGate,
          reviewMode: activeReviewMode,
          usage: { ...state.usage },
        })
  
        res.publishLive?.({
          status: parsed.verdict === 'fail' ? 'review_fail' : 'review_pass',
          verdict: parsed.verdict,
          findingsCount: parsed.findings.length,
          summary: clip(parsed.summary, 120),
        })
  
        const usage = formatCallUsage(reviewUsage)
        const spend = usageLine(state.usage)
        const notes = []
        if (reviewRuleFiles.length > 0) notes.push(`本轮生效审查规则：${clip(reviewRuleFiles.join(', '), 500)}`)
        if (secondaryNote) notes.push(secondaryNote)
        if (secondaryConflicts.length > 0) notes.push(`审查分歧：${secondaryConflicts.map(c => `${c.file} (主审 ${c.primary} / 副审 ${c.secondary})`).join('; ')}`)
        if (staleDuringReview) {
          notes.push('The workspace changed while this review was running; the new changes still need a follow-up review before delivery.')
        }
        if (typeof res.budgetNotice === 'string' && res.budgetNotice.length > 0) notes.push(res.budgetNotice)
        if (recoveredFrom !== undefined) {
          notes.push('Recovered from a malformed review response; the verdict JSON was repaired once.')
        }
        if (fallback !== undefined) {
          notes.push(fallbackNote(fallback.from, fallback.to, fallback.reason))
        }
        if (redactionNote !== undefined) notes.push(redactionNote)
        if (recoveredFrom === undefined && res.truncated) {
          notes.push('Truncated at Orchestrator max output tokens.')
        }
        if (merged.downgraded.length > 0) {
          notes.push(`Downgraded unanchored major finding(s) to minor after two consecutive unanchored rounds: ${merged.downgraded
            .map(finding => `${finding.file ?? '(no file)'}: ${finding.anchorReason ?? 'not anchored'}`)
            .join('; ')}`)
        }
        if (effective.onReviewComplete !== undefined) {
          const hookPayload = buildReviewHookPayload({
            verdict: parsed.verdict,
            summary: parsed.summary,
            findings: parsed.findings,
            provider: activeSelection.provider,
            model: activeSelection.model,
            round,
            reviewTier: reviewPolicyResult.label,
            usage: usage ?? reviewUsage,
            ...(spend === undefined ? {} : { spend }),
          })
          const hookResult = await runReviewHook({
            hook: effective.onReviewComplete,
            cwd: contextRoot,
            payload: hookPayload,
          })
          if (hookResult.ok === false && typeof hookResult.warning === 'string' && hookResult.warning.length > 0) {
            notes.push(hookResult.warning)
          }
        }
        return {
          verdict: parsed.verdict,
          summary: parsed.summary,
          provider: activeSelection.provider,
          model: activeSelection.model,
          round,
          reviewTier: reviewPolicyResult.label,
          ...(fallback === undefined
            ? {}
            : {
                fallback: {
                  provider: fallback.to.provider,
                  model: fallback.to.model,
                  reason: clip(String(fallback.reason ?? ''), 160),
                },
              }),
          requirementChecks: parsed.requirementChecks,
          ...(requirements === undefined ? {} : { requirements }),
          findings: parsed.findings,
          ...(merged.resolvedFindings.length === 0 ? {} : { resolvedFindings: merged.resolvedFindings }),
          ...(planChecks.length === 0 ? {} : { planChecks }),
          ...(merged.disputes.length === 0 ? {} : { disputes: merged.disputes }),
          ...(secondaryReview === undefined ? {} : { secondaryReview }),
          ...(secondaryConflicts.length === 0 ? {} : { conflicts: secondaryConflicts }),
          ...(usage === undefined ? {} : { usage }),
          ...(spend === undefined ? {} : { spend }),
          ...(notes.length === 0 ? {} : { note: notes.join(' ') }),
        }
      },
    })
}
