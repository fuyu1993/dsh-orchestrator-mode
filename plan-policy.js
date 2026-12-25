/*
 * Orchestrator mode — adaptive planning policy (v0.9.1 #17).
 *
 * Pure, dependency-free heuristics deciding whether a turn should start with
 * `orchestrator_plan` (`always`), never get nudged (`manual`), or be judged from
 * the user's message (`auto`, the default).
 *
 * `evaluatePlanPolicy` never touches the filesystem, the environment or the
 * clock: identical input always yields the same result. The hint is one fixed
 * sentence per decision (never embeds the score), so the instruction can sit in
 * the static system-prompt prefix without breaking provider prompt caching.
 *
 * @module dsh-orchestrator-mode/plan-policy
 */

export const PLAN_POLICIES = Object.freeze(['auto', 'always', 'manual'])
export const DEFAULT_PLAN_POLICY = 'auto'

// Fixed sentences: they depend only on the decision, never on the score, so two
// turns with the same decision produce byte-identical prompt text.
export const PLAN_HINT = '本轮建议先规划：先调用 `orchestrator_plan` 拆解任务，再按计划执行。'
export const DIRECT_HINT = '本轮可直接执行，无需 `orchestrator_plan`。'

// Heuristic thresholds. Score weights (see `evaluatePlanPolicy`):
//   requirements: +1 per requirement point, capped at `maxScoredRequirementPoints`
//   modules:      +2 when >= 2 file/module refs are mentioned, +1 more at >= 4
//   length:       +1 at `mediumTextChars`, +2 more at `longTextChars`
//   previous Q&A: -1 when the previous assistant turn was pure Q&A
export const PLAN_POLICY_THRESHOLDS = Object.freeze({
  mediumTextChars: 200,
  longTextChars: 600,
  clearRequirementPoints: 3,
  clearModules: 2,
  secondaryRequirementPoints: 2,
  secondaryScore: 6,
  maxScoredRequirementPoints: 5,
})

const NUMBERED_ITEM_RE = /^[ \t]*\d{1,3}[.)、]\s*\S/gm
const BULLET_ITEM_RE = /^[ \t]*[-*+•·]\s+\S/gm

// Longer alternatives come before their prefixes so one verb is counted once.
const ZH_ACTION_VERBS = /(?:实现|添加|新增|增加|加入|修复|修改|更新|删除|移除|重构|迁移|优化|支持|配置|升级|引入|接入|创建|编写|补写|补充|补齐|补上|完善|测试|验证|设计|部署|搭建|拆分|合并|替换|重命名|调整|改造|整理|排查|生成|加上|去掉|改掉|扩展|重写|梳理|检查|修|改|写|加|删|补|查)/g
const EN_ACTION_VERBS = /\b(?:implement|refactor|migrate|optimize|document|configure|integrate|investigate|generate|redesign|rewrite|update|remove|delete|rename|create|write|support|modify|change|split|merge|upgrade|patch|replace|adjust|extract|expose|verify|build|clean|append|insert|drop|add|fix|move|test|check|run|wire|hook|ship|land|port|adopt|introduce|apply|revert)\b/gi
const INFO_VERBS = /(?:解释|说明|介绍|对比|比较|总结|分析|列出|讲讲|说说|描述|讲解|回答)|\b(?:explain|describe|compare|summari[sz]e|list|show|tell|outline|clarify|walk me through|review)\b/gi
const ZH_CONNECTORS = /(?:；|;|、|同时|并且|另外|此外|以及|然后|还要|而且|顺便)/g
const EN_CONNECTORS = /\b(?:and|also|then|plus|as well as)\b/gi
const COMMAS = /[,，]/g

// "请(?!问)" keeps 请问 (a question) out of the request markers.
const REQUEST_MARKER_RE = /(?:请(?!问)|帮我|帮忙|麻烦|给我|替我|我想要你|需要你|能否|能不能|可不可以|可否)|\b(?:please|can you|could you|would you|will you|i need you to|i want you to|help me|let's|let us|go ahead and)\b/i
const INTERROGATIVE_RE = /(?:如何|怎么|为什么|为何|什么|哪些|哪个|哪里|在哪|多少|是否|要不要|有没有|能否|能不能|可不可以|可否|吗)|(?:^|[.?!。？！\s])(?:how|what|why|when|where|which|who|whether|is|are|does|do|did|should|can|could|would)\b/i

// A request that *starts* with an informational verb ("请总结 … 的设计、实现、
// 测试方案", "Explain …") stays informational even though design/implement/test
// also appear as action verbs in the noun list. It becomes an action request
// again only when a connector links to an editing verb ("… 然后重构 …").
const INFO_LEAD_RE = /^(?:(?:请问|请(?!问)|麻烦|帮我|帮忙|请你|给我|能否|能不能|可不可以)\s*)*(?:你\s*)?(?:帮我\s*|帮忙\s*)?(?:先\s*|再\s*)?(?:总结|解释|说明|介绍|对比|比较|分析|列出|描述|讲解|梳理|讲讲|说说|概括|概述|回答)|^(?:please\s+)?(?:explain|describe|compare|summari[sz]e|list|show|tell|outline|clarify|walk me through|review)\b/i
const EDIT_VERB_SOURCE = '实现|添加|新增|增加|加入|修复|修改|更新|删除|移除|重构|迁移|优化|支持|配置|升级|引入|接入|创建|编写|补充|补齐|完善|部署|搭建|拆分|合并|替换|重命名|调整|改造|生成|测试|设计'
const INFO_THEN_EDIT_RE = new RegExp(
  `(?:然后|并且|另外|此外|同时|还要|而且|接着|随后|再|并|then|and then|also|plus|and)\\s*[^。\\n]{0,24}?(?:${EDIT_VERB_SOURCE}|implement|add|fix|update|remove|delete|refactor|migrate|create|write|support|configure|upgrade|build|test|document|change|modify|split|merge|replace|rename)`,
  'i',
)

// Markers of an assistant turn that edited the workspace. A previous assistant
// message without these markers is treated as pure Q&A (the explicit
// `previousTurnWasQa` boolean always wins over this inference).
const EDIT_EVIDENCE_RE = /(?:^|\n)(?:diff --git |@@ |\+\+\+ |--- )|\b(?:applied|edited|modified|updated|created|wrote|deleted|renamed|patched)\b[^\n]{0,40}\b(?:file|files|path|paths|workspace|codebase)\b|已(?:经)?(?:修改|编辑|创建|写入|更新|删除|重命名|修复|实现|提交|应用)|(?:修改|编辑|更新|新增|删除|创建|写入|修复)了/

const FILE_REF_RE = /(?:^|[\s`'"“”‘’(（\[【{<,，、:：;；=])((?:(?:[\w.@~+-]+)[\\/])*[\w.@~+-]+\.(?:js|mjs|cjs|jsx|ts|mts|cts|tsx|vue|svelte|astro|py|pyi|go|rs|java|kt|kts|rb|php|cs|cpp|cc|cxx|hpp|hh|hxx|h|css|scss|sass|less|styl|html|htm|json|jsonc|yaml|yml|toml|md|mdx|sql|sh|bash|zsh|fish|ps1|bat|cmd|xml|ini|cfg|conf|env|txt|svg|png|jpg|jpeg|gif|webp|ico|woff|woff2|ttf|otf|proto|graphql|gql|tf|tfvars|hcl|lock|gradle|sbt|csproj|sln|ex|exs|erl|hs|ml|swift|dart|lua|nix|zig|nim|pem|crt|sqlite|wasm|map))(?![A-Za-z0-9_/\\])/gi
const PATH_TOKEN_RE = /(?:^|[\s`'"“”‘’(（\[【{<,，、:：;；=])((?:[\w.@~+-]+[\\/])+[\w.@~+-]+)(?![A-Za-z0-9_/\\])/g
const DIR_REF_RE = /(?:^|[\s`'"“”‘’(（\[【{<,，、:：;；=])((?:(?:\.{1,2}[\\/])?[\w.@~+-]+[\\/])+)/g
const NAMED_FILE_RE = /\b(?:Dockerfile|Makefile|Containerfile|Jenkinsfile|Procfile|Gemfile|Rakefile|Vagrantfile|BUILD\.bazel|WORKSPACE)\b/g

// Dot-names that look like files but are runtimes/frameworks, not repository paths.
const IGNORED_FILE_REFS = new Set([
  'node.js', 'vue.js', 'next.js', 'nuxt.js', 'react.js', 'angular.js', 'express.js',
  'electron.js', 'three.js', 'd3.js', 'p5.js', 'deno.js', 'bun.js',
])

// Directory names that group other modules: `packages/web/src/a.ts` is the
// "packages/web" module, not just "packages". Everything else is keyed by its
// first path segment (`web/login.js` -> "web").
const CONTAINER_DIRS = new Set([
  'packages', 'apps', 'libs', 'modules', 'services', 'plugins', 'crates', 'internal',
  'cmd', 'pkg', 'docs', 'tests', 'test', 'scripts', 'config', 'configs', 'examples',
  'fixtures', 'e2e', 'tools',
])
const STOPWORD_MODULE_KEYS = new Set([
  'and', 'or', 'the', 'a', 'an', 'to', 'in', 'for', 'with', 'from', 'on', 'of', 'at',
  'by', 'as', 'is', 'are', 'into', 'via', 'per', 'vs', 'etc',
])

/**
 * Validate a `planPolicy` value. Only the exact strings are accepted; anything
 * else (missing, wrong case, non-string) returns `undefined` so callers can fall
 * back to `DEFAULT_PLAN_POLICY`.
 */
export function normalizePlanPolicy(raw) {
  return PLAN_POLICIES.includes(raw) ? raw : undefined
}

function countMatches(text, pattern) {
  const matches = text.match(pattern)
  return matches === null ? 0 : matches.length
}

function stripUrls(text) {
  // Stop at common sentence punctuation too: "见 https://x/docs，然后修改 web/"
  // must not swallow the verbs that follow a URL without a space.
  return text.replace(/\b(?:https?|ftp|file):\/\/[^\s`'"”’)\]）】>，。；、！？,;]+/gi, ' ')
}

function normalizeRef(raw) {
  let ref = String(raw ?? '').replace(/\\/g, '/').trim()
  while (ref.startsWith('./')) ref = ref.slice(2)
  return ref.replace(/^\/+/, '').replace(/\/+$/, '')
}

function moduleKeyOf(ref) {
  const parts = ref.split('/').filter(part => part.length > 0)
  if (parts.length === 0) return ''
  const head = parts[0].toLowerCase()
  if (parts.length === 1) return head
  if (head === 'src') return parts.length >= 3 ? `src/${parts[1]}`.toLowerCase() : 'src'
  if (CONTAINER_DIRS.has(head)) return parts.length >= 3 ? `${head}/${parts[1]}`.toLowerCase() : head
  return head
}

function extractModuleSignals(text) {
  const clean = stripUrls(text)
  const files = new Map()
  const moduleKeys = new Set()
  const add = (raw, isFile) => {
    const ref = normalizeRef(raw)
    if (ref.length === 0) return
    const lower = ref.toLowerCase()
    if (lower.endsWith(':')) return // URL leftovers such as "https:"
    if (isFile) {
      if (IGNORED_FILE_REFS.has(lower)) return
      if (!files.has(lower)) files.set(lower, ref)
    }
    const key = moduleKeyOf(ref)
    if (key.length > 0 && !STOPWORD_MODULE_KEYS.has(key)) moduleKeys.add(key)
  }
  for (const match of clean.matchAll(FILE_REF_RE)) add(match[1], true)
  for (const match of clean.matchAll(PATH_TOKEN_RE)) add(match[1], false)
  for (const match of clean.matchAll(DIR_REF_RE)) add(match[1], false)
  for (const match of clean.matchAll(NAMED_FILE_RE)) add(match[0], true)
  return {
    files: [...files.values()].sort(),
    modules: [...moduleKeys].sort(),
  }
}

function inferPreviousQa(previousAssistantText) {
  if (typeof previousAssistantText !== 'string') return undefined
  const text = previousAssistantText.trim()
  if (text.length === 0) return undefined
  return !EDIT_EVIDENCE_RE.test(text)
}

/**
 * Re-derive the planning hint from a result with the same fixed sentences that
 * `evaluatePlanPolicy` produces (`result.hint` is already identical). Passing
 * only `{ mode, shouldPlan }` works; malformed input never nags for a plan
 * (returns `DIRECT_HINT`).
 */
export function buildPlanPolicyHint(result) {
  if (result === null || typeof result !== 'object') return DIRECT_HINT
  if (result.mode === 'manual') return ''
  if (result.shouldPlan === true) return PLAN_HINT
  return DIRECT_HINT
}

/**
 * Decide whether the Executor should be nudged to plan this turn.
 *
 * @param {object} [input]
 * @param {'auto'|'always'|'manual'} [input.planPolicy] invalid/missing -> `auto`
 * @param {string} [input.userText] the user's message for this turn
 * @param {string} [input.previousAssistantText] used to infer Q&A when
 *   `previousTurnWasQa` is not given explicitly
 * @param {boolean} [input.previousTurnWasQa] explicit "previous turn was pure Q&A"
 * @returns {{mode:'auto'|'always'|'manual', shouldPlan:boolean, hint:string,
 *   score:number, signals:object}}
 *
 * `auto` plans when the message looks like a multi-requirement, multi-module
 * request (primary gate: >= 3 requirement points AND >= 2 file/module refs), or
 * when it is long and still mentions >= 2 requirement points and modules
 * (secondary gate: score >= 6, suppressed when the previous turn was pure Q&A).
 * Informational-only messages ("explain ...", "how do ...", a request that
 * starts with an informational verb such as 总结/解释 unless a connector links
 * it to an editing verb) never plan in auto.
 *
 * `always` forces `shouldPlan: true`; `manual` never injects anything
 * (`shouldPlan: false`, `hint: ''`). `score` is always the auto-heuristic score
 * so callers can log it for threshold tuning; it never changes the hint text.
 */
export function evaluatePlanPolicy(input = {}) {
  const source = input !== null && typeof input === 'object' ? input : {}
  const mode = normalizePlanPolicy(source.planPolicy) ?? DEFAULT_PLAN_POLICY
  const rawUserText = typeof source.userText === 'string' ? source.userText : ''
  const text = rawUserText.replace(/\r\n?/g, '\n').trim()
  const textLength = text.length
  const threshold = PLAN_POLICY_THRESHOLDS

  const numberedItems = countMatches(text, NUMBERED_ITEM_RE)
  const bulletItems = countMatches(text, BULLET_ITEM_RE)
  const listItems = numberedItems + bulletItems
  const lineItems = text.length === 0 ? 0 : text.split('\n').filter(line => line.trim().length > 0).length
  const actionVerbs = countMatches(text, ZH_ACTION_VERBS) + countMatches(text, EN_ACTION_VERBS)
  const informationalVerbs = countMatches(text, INFO_VERBS)
  const connectorHits = countMatches(text, ZH_CONNECTORS) + countMatches(text, EN_CONNECTORS)
  const commaHits = countMatches(text, COMMAS)
  // Commas/connectors only describe separate requirement clauses once at least
  // one action verb is present; without one, "React, Vue, Angular" is a list of
  // nouns, not a list of tasks.
  const clauseItems = actionVerbs > 0 ? 1 + connectorHits + commaHits : 0
  const lineRequirementItems = actionVerbs > 0 ? lineItems : 0
  const requirementPoints = Math.max(listItems, actionVerbs, clauseItems, lineRequirementItems)

  const { files, modules } = extractModuleSignals(text)
  const moduleCount = Math.max(files.length, modules.length)

  const hasQuestionMark = /[?？]/.test(text)
  const interrogative = INTERROGATIVE_RE.test(text)
  const questionLike = hasQuestionMark || interrogative
  const politeRequest = REQUEST_MARKER_RE.test(text)
  const infoOnly = informationalVerbs > 0 && actionVerbs === 0
  const askOnly = questionLike && !politeRequest && (informationalVerbs > 0 || interrogative)
  const infoLead = INFO_LEAD_RE.test(text)
  const infoThenEdit = infoLead && INFO_THEN_EDIT_RE.test(text)
  const informationalQuestion = infoOnly || askOnly || (infoLead && !infoThenEdit)

  const explicitQa = typeof source.previousTurnWasQa === 'boolean' ? source.previousTurnWasQa : undefined
  const inferredQa = inferPreviousQa(source.previousAssistantText)
  const previousTurnWasQa = explicitQa ?? inferredQa ?? false
  const previousTurnWasQaSourced = explicitQa !== undefined ? 'argument' : inferredQa !== undefined ? 'inferred' : 'default'

  const scoreParts = {
    requirements: Math.min(requirementPoints, threshold.maxScoredRequirementPoints),
    modules: (moduleCount >= threshold.clearModules ? 2 : 0) + (moduleCount >= 4 ? 1 : 0),
    length: (textLength >= threshold.mediumTextChars ? 1 : 0) + (textLength >= threshold.longTextChars ? 2 : 0),
    previousQa: previousTurnWasQa ? -1 : 0,
  }
  const score = Math.max(0, scoreParts.requirements + scoreParts.modules + scoreParts.length + scoreParts.previousQa)

  const primaryGate = requirementPoints >= threshold.clearRequirementPoints && moduleCount >= threshold.clearModules
  const secondaryGate = !primaryGate
    && requirementPoints >= threshold.secondaryRequirementPoints
    && moduleCount >= threshold.clearModules
    && score >= threshold.secondaryScore
    && !previousTurnWasQa

  let shouldPlan
  if (mode === 'always') shouldPlan = true
  else if (mode === 'manual') shouldPlan = false
  else shouldPlan = !informationalQuestion && (primaryGate || secondaryGate)

  let hint
  if (mode === 'manual') hint = ''
  else if (shouldPlan) hint = PLAN_HINT
  else hint = DIRECT_HINT

  return {
    mode,
    shouldPlan,
    hint,
    score,
    signals: {
      textLength,
      lengthBand: textLength >= threshold.longTextChars ? 'long' : textLength >= threshold.mediumTextChars ? 'medium' : 'short',
      numberedItems,
      bulletItems,
      listItems,
      lineItems,
      actionVerbs,
      informationalVerbs,
      connectors: connectorHits,
      commas: commaHits,
      requirementPoints,
      moduleCount,
      modules,
      files,
      hasQuestionMark,
      interrogative,
      politeRequest,
      infoLead: infoLead && !infoThenEdit,
      informationalQuestion,
      previousTurnWasQa,
      previousTurnWasQaSourced,
      primaryGate,
      secondaryGate,
      scoreParts,
    },
  }
}

/**
 * Record helper for the "planned but never edited" counter (wired by the
 * runtime into metrics): a plan is wasted only when this turn was planned and
 * no edit happened. `edited` may be a boolean or a count.
 */
export function isWastedPlan(input = {}) {
  return input !== null && typeof input === 'object' && input.planned === true && !input.edited
}
