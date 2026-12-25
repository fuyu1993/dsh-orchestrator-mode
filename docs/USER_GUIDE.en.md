# Orchestrator Mode · User Guide

> Applies to version: `1.0.0` (this version is authoritative; see "Version history" at the end for differences in earlier versions)
>
> Chinese edition: [使用手册.md](使用手册.md)
>
> This manual is for everyday users: it covers how to use the feature, what you will see, and what to do when something goes wrong. For implementation details, see [DETAIL.md](DETAIL.md).

---

## 1. What is this?

Orchestrator Mode lets **two models split the work** to complete the same task:

| Role | Responsible for | Suggested model |
| --- | --- | --- |
| **Orchestrator** | Reading requirements, choosing an approach, making design trade-offs, and reviewing the final deliverable | A stronger, smarter top-tier model |
| **Executor** | Searching, reading files, editing code, running builds and tests | A faster, cheaper execution-oriented model |

Why split them: retrieval, reading and writing files, and running tests are "legwork" that generates a lot of context, so hand them to a cheaper model; planning and review — the parts that truly need judgment — send only concise summaries and real changes, so **quality is close to using a top-tier model throughout, while the cost is much lower**.

The Orchestrator is **read-only**: it has no file, terminal, or search tools, and only sees the summary the Executor submits, the `git diff`, and verification output. This is not a limitation but the key design that saves tokens.

---

## 2. Installation and upgrade

Run in a terminal (replace `<profile>` with the DSH profile you use, for example `web` or `desktop`):

```bash
# Install or upgrade to the latest version
dsh plugin --profile <profile> add @fuyu1993/dsh-orchestrator-mode
```

After installing, **restart DSH** for the plugin to take effect. Upgrading works the same way: run the command above and restart.

> Version requirement: starting with `v0.7.2` the plugin supports DSH `0.4.*` (currently verified on `0.4.0-alpha.1`); if you are still on DSH `0.3.*`, stay on `v0.7.1`.

Check whether it is currently installed:

```bash
dsh plugin --profile <profile> list
```

---

## 3. First-time setup (3 steps)

### Step 1: Switch to Orchestrator mode

On the home screen for a **new task** (above or next to the input box), find the mode selector and switch to **"Orchestrator mode"**.

After switching, a pill button appears next to the mode selector:

- When not configured, it shows **"Choose Orchestrator"**
- When configured, it shows **"Orchestrator · model name"**

Click it to configure.

### Step 2: Choose the Orchestrator model

The pill opens the **"Orchestrator dual-model settings"** dialog, which has two tabs:

1. **Orchestrator model**: pick the strongest model in your account, the one best suited to planning and code review.
2. **Executor model**: pick a fast model for everyday work; you can also keep following the conversation's current model without picking a separate one.

Click a model row to select it; after the same model row expands, you can also choose its **reasoning effort**.

### Step 3: Confirm the two switches

The dialog has two switches, both on by default and recommended to keep:

- **Final review gate**: tasks that modified files must pass an `orchestrator_review` review before delivery.
- **Auto stall intervention**: after 2 consecutive tool failures by the Executor, the Orchestrator diagnoses once before continuing.

> Whether **before** a conversation (home screen) or **during** one, the selected models apply only to **the current conversation** by default and do not affect other conversations — changing models in a new conversation leaves older conversations on their own models.
> To make them the "default for new conversations", tick "Also set as default for new chats"; conversations already in progress keep their current models, and only conversations started afterwards use the new default.

---

## 4. How a turn runs

1. **You send a request**: describe what you want as usual; no special prompt is needed.
2. **The Executor scouts first**: it quickly searches files and reads key code, then puts together a summary.
3. **The Orchestrator proposes a plan**: the Executor calls `orchestrator_plan`, the Orchestrator is woken up, and outputs "Goal and constraints / Design decisions / Execution plan / Verification plan". While planning, a progress bar appears above the input box showing **"Orchestrator planning"**.
4. **The Executor gets to work**: it edits code and runs builds and tests according to the plan.
5. **Ask when there is a fork in the road**: on design trade-offs, requirement ambiguity, or repeated failures, it calls `orchestrator_decide` and the Orchestrator gives a clear ruling.
6. **Final review**: the Executor gathers verification commands and their real output and calls `orchestrator_review`; the Orchestrator compares your original request, this turn's real diff, and the verification results and returns `PASS` / `PASS WITH NOTES` / `FAIL`.
7. **Rework on any blocker/major**: the Executor fixes the issues and is reviewed again, up to 3 rounds by default; if it still does not pass, it stops and honestly reports the disagreement to you.
8. **Delivery**.

> Re-reviews (round 2 onwards) **continue the same review session**: the previous round's verdict stays in the conversation, and only the **files changed since the last review** are sent to the Orchestrator; unchanged files are listed as "already reviewed, unchanged"; if nothing changed, it says "identical to the previous round" directly. Re-reviews are therefore usually much cheaper than the first round. Planning, decisions, and reviews also share the same system-prompt prefix, so model routing can reuse prefix caching.

**Small tasks do not waste calls**: greetings, one-line Q&A, and tiny edits usually do not trigger planning or review.

**Interrupting the Orchestrator**: send a new message directly, or click the stop button in the input box; an in-flight Orchestrator call is interrupted immediately and the Executor reads your new message first. You can also stop only "this Orchestrator call" — both the running progress bar and the orchestration panel offer **`Stop call`** (0.7.0+), without interrupting the whole conversation.

---

## 5. Interface tour

### 5.1 Home screen (before a conversation)

- **Mode selector**: switch to "Orchestrator mode".
- **Orchestrator pill**: configure the Orchestrator and the Executor; when unconfigured, it highlights "Choose Orchestrator".
- The small **"Executor: model name"** tag to the right of the pill: shows the current default Executor so you can confirm the pairing.

### 5.2 Input bar and model menu

Click the **model selector** at the bottom right of the input box. Besides "Model" and "Reasoning effort", the menu has an **`Orchestrator`** row:

- The right side shows the current Orchestrator model (or "Choose Orchestrator").
- Clicking it opens the settings dialog, so you can switch models for **the current conversation** at any time without going back to the home screen.

### 5.3 Conversation header

After a conversation starts, two entries appear in the title bar:

- **Orchestrator pill**: shows the current model; while the Orchestrator is working it shows a pulsing dot and elapsed seconds. Click it to switch the Orchestrator/Executor or toggle the gate.
- **`◈ Orchestration` button**: opens the right-hand orchestration panel (see 5.6). If the host has no right sidebar, this button is hidden automatically.

### 5.4 Progress bar above the input box

When the Orchestrator is invoked, a status bar appears above the input box, for example:

- **Orchestrator planning (model) · 123 chars**
- **Orchestrator deciding** / **Orchestrator checking stall** / **Orchestrator reviewing**
- After waiting more than 15 seconds it appends "waiting Ns"; after 35 seconds it shows "up to N min; send a message or stop to interrupt" (N comes from the backend's real `timeoutSeconds`, 5 minutes by default)

When it finishes, a result summary appears briefly: **"Orchestrator final review passed"**, **"Orchestrator review requested fixes"**, **"Orchestrator stall check: on track"**, **"Orchestrator unavailable"**. The summary collapses automatically after 15 seconds; click the `×` on the right to dismiss it immediately.

### 5.5 Orchestrator tool cards

In the conversation, planning/decisions/reviews appear as dedicated cards instead of a big block of raw text:

- Title: **"Orchestrator plan / decision / review"**, with the model name and a one-line summary on the right.
- Review cards carry a colored verdict badge: `PASS`, `PASS WITH NOTES`, `FAIL`.
- Click a card to expand it: the top half is the request, the bottom half is the Orchestrator's full output.

### 5.6 Right-hand "Orchestration" panel (0.2.0+)

Click **`◈ Orchestration`** in the conversation header (or "Open orchestration panel" at the bottom of the settings dialog) to open it. This panel is **only available in Orchestrator mode**: conversations in other modes have no entry point, and if a conversation switches to another mode midway, an already-open panel closes automatically. The panel contains:

| Section | Contents |
| --- | --- |
| **Seats** | Orchestrator and Executor: model, reasoning effort, call count, tokens; highlighted while the Orchestrator is working. **Clicking a seat opens the settings page for that role directly.** |
| **Plan** | The complete plan of the most recent `orchestrator_plan`, with Markdown rendering; expand/collapse when it is long. |
| **Review** (0.2.1+; trajectory since 0.6.0, actionable since 0.7.0, exportable since 0.7.1, grading and cross-round tracking since 0.8.1, PR/trailer export since 0.9.0) | The most recent review's verdict, summary, and findings list (with file and line); with multiple review rounds the top shows an `R1 ✗ · R2 ✓` trail that you can click to revisit any round and hover to see that round's summary and cache-share change. Since 0.6.0 it also shows "Requirements N/M" and highlights `partial` / `missing` items. Since 0.7.0 it offers **`Reset review session`** and (when the gate is locked) **`Allow once`** buttons; when a fallback model takes over it shows `Fallback · <model>`. Since 0.7.1 you can **`Copy round summary`** (Markdown for plan/decision/review/usage), and each finding can also be copied individually. Since 0.8.1 findings carry "New / Unresolved ×N / Resolved / Withdrawn" badges, with resolved and withdrawn items grouped separately; upheld disputes are shown in red with "Dispute upheld", and unanchored findings note the downgrade reason; the top of the review area shows this round's `reviewPolicy` tier (`trivial · light` / `trivial · skip` / `standard` / `high-risk`). Since 0.9.0 you can copy the **PR description** / **commit trailer**, or save the PR description under the repository's `.dsh/reviews/`. The plan area shows `✓` completed / `⤼ deviated` / `– skipped` per step. |
| **Design decisions** (0.2.1+) | This task's `orchestrator_decide` records, still replayable after a restart; since 0.7.0, advice from automatic stall intervention also appears here marked `Stall · #step`. |
| **Checklist** | The Executor's `todo_write` list: `✓` done / `▶` in progress / `○` not started. |
| **Step flow** | Every tool call in this turn: who ran it, duration, success/failure/canceled. With many steps or failures you can filter **All / Planner steps / Failed steps**; failed steps can be expanded to see the error summary. |
| **Statistics** (0.9.0+) | With `metrics: true`, aggregates the last 30 days by preset / model pairing: tasks, first-pass rate, average review rounds, cache hit rate, and average cost; supports **Clear stats**. |
| **Subagent attribution / secondary review** (0.9.1+) | Shows task summaries and changed files for subagent calls; with `secondaryReviewer` enabled, shows the secondary reviewer model, verdict, and finding sources, and lists same-file "Review conflicts" separately. |
| **Footer** | This turn's token usage and cache share for both seats (shows "cache not reported" when upstream does not report it), the Orchestrator's thinking tokens/time, and cumulative usage for this task; with `pricing` configured, shows seat / task / counterfactual estimated cost and savings percentage; at 80% / 100% of budget it shows the warning and action. |

The badges at the top of the panel show the mode and the **quality gate state**: `Needs review` / `Gate locked` / `Passed` / `Limit reached`. When there are no reviewable changes yet (for example, just planned and no files edited yet), no gate badge is shown, so that "clean" is not misread as "needs review".

The panel refreshes only while it is **open and visible**; starting or finishing an Orchestrator call refreshes it immediately, and otherwise it polls every 2 seconds while running and every 8 seconds while idle.

The copy buttons in the panel header and review area use the system clipboard; if the browser does not support it, they fail silently without affecting other features.

**Keyboard and screen-reader access (v1.0.0)**: use the panel-toggle shortcut to open or close the orchestration panel. On Desktop the default is `Alt+O`; on Web the host's shortcut rules reserve `Alt+O`, so the default is `Mod+Alt+Shift+O` (⌘⌥⇧O on macOS / Ctrl+Alt+Shift+O on Windows) and Web Linux stays unbound. You can rebind it in the host's **Keyboard shortcuts** settings; if the default conflicts with a host shortcut, the command is not registered. The panel is fully keyboard-operable: switch review rounds with the arrow keys or copy a finding without a mouse. Controls carry accessible names, and changes to the gate state are announced to screen readers.

### 5.7 The `/orchestrator` slash command

Type `/orchestrator` in the input box:

- Pick a model directly → quickly switch the Orchestrator; only **the current conversation** changes, other conversations are unaffected.
- Choose **"None (disable Orchestrator)"** → temporarily turn the Orchestrator off.
- Choose **"Open Orchestrator & Executor settings…"** → open the two-tab settings dialog.

> In hosts without a browser interface (pure TUI, etc.), you can fall back to tools: `orchestrator_select` to choose models/toggle the gate, and `orchestrator_models` to view the model catalogue and the current configuration.

---

## 6. Quality gate: when you will be "stopped"

With the "Final review gate" enabled:

1. **Files were changed but you try to wrap up without a review**: the system reminds you (the Executor) to run verification first and call `orchestrator_review`, up to 2 reminders by default.
2. **The review did not pass (a blocker or major exists)**: the gate stays locked, the Executor receives the concrete list of issues, and must be reviewed again after fixing them.
3. **3 rounds in a row did not pass**: automatic retries stop, and the Executor is required to report honestly to you "what is still unresolved". You can then decide for yourself: keep asking for fixes, or accept the current state.

What the review verdicts mean:

| Verdict | Meaning |
| --- | --- |
| `PASS` | All requirements are met with verification evidence; there are no substantive issues |
| `PASS WITH NOTES` | Only minor / nit-level notes; delivery is not blocked |
| `FAIL` | A blocker / major exists, or required verification is missing or failed |

**Turning the gate off**: turn off "Final review gate" in the settings dialog (it only applies within the configured scope). With it off you can still call review manually; it is just no longer enforced.

**Risk-based grading**: by default `reviewPolicy` sends documentation-only or very small changes through a low-effort light review; with `trivial: 'skip'`, the runtime lets such changes through directly without calling the review model. Changes touching high-risk paths such as migrations / auth / workflows / `*.sql` / `Dockerfile` still force high reasoning effort, the full diff, and a 50% larger diff budget; as long as the previous round has unresolved findings, the skip policy will not let them through. Tool results and the panel state this round's tier; see section 9 for configuration.

**Cost and budget**: with `pricing` configured, the panel's seats, this task, and this turn show estimated cost and the savings percentage "if the Orchestrator were used throughout"; without configured prices only tokens are shown, with "pricing not configured". `maxTokensPerTask` / `maxCostPerTask` (advanced settings, unset by default) warn at 80% in the Dock and in tool results, and at 100% apply `budgetAction` to downgrade, ask, or stop; budgets count per turn and reset on a new turn. With `metrics: true`, the panel's "Statistics" view shows the last 30 days' pairing performance and can be cleared. The review area can also copy the PR description / commit trailer, or save the PR description to the repository's `.dsh/reviews/`.

**Collaboration and extensibility (v0.9.1)**: `.dsh/review-rules/*.md` can inject only the rules relevant to this turn's changes, using `paths:` and `priority:` (the legacy `.dsh/orchestrator-review.md` still works as global rules); `secondaryReviewer` can optionally enable a secondary reviewer in an independent session for parallel cross-review; `planPolicy` lets the system prompt adaptively suggest whether to plan first based on the task; `onReviewComplete` can hand redacted JSON to a local command after the review completes (no shell).

**When the Orchestrator is unavailable**: for example, the model is not configured, quota is exhausted, or the network fails — the Executor continues with its own judgment and explicitly tells you "review unavailable" in its final reply.

---

## 7. Automatic intervention after repeated errors

When enabled, if the Executor has **2 consecutive** tool failures (for example a failing command or a failed edit), the Orchestrator first performs a lightweight diagnosis:

- If the Executor is already recovering correctly, the Orchestrator replies only `NO_CONCERNS` and **does not bother you** (the status bar briefly shows "on track").
- If it sees the direction is off, it gives concrete troubleshooting advice, inserted into the conversation as a hint message, and the Executor adjusts accordingly.

The failure count resets: one success, or one intervention, clears it to zero.

---

## 8. Letting review "see" more: screenshots and images

The Orchestrator has no tools and cannot open files itself. Two kinds of content are therefore sent to it proactively:

1. **Images you attach in the conversation**: passed to the Orchestrator automatically (provided the selected model supports image input). Good for design mockups and error screenshots.
2. **Rendered screenshots in the workspace (more useful since 0.3.0)**: for UI / HTML / SVG tasks, have the Executor include screenshot paths when calling review, for example:

   ```text
   Please review this change; screenshots are at shots/panel-light.png and shots/panel-dark.png
   ```

   The runtime turns supported images in the workspace (PNG / JPEG / WebP / GIF) into real image attachments for the Orchestrator; if a path is outside the workspace, the file is too large, or the format is unsupported, it falls back to a one-line text note instead of interrupting the review.

---

## 9. Configuration

Config file: `$DSH_HOME/orchestrator-mode.json` (default `~/.dsh/orchestrator-mode.json`).

You normally do not need to edit it; the keys below can also be adjusted in the preset configuration (`cordis.patch.yml`):

| Key | Default | Description |
| --- | --- | --- |
| `requireReview` | `true` | Whether to require a passing review before wrapping up when there are changes |
| `autoStallIntervention` | `true` | Whether to automatically ask the Orchestrator to diagnose after 2 consecutive tool failures, or 3 consecutive failing shell commands (edit-test loop) |
| `maxReviewRounds` | `3` | Maximum number of automatic intercepts / re-review requests in one turn |
| `maxCallsPerTask` | `30` | Maximum Orchestrator calls per task |
| `maxNudges` | `2` | Maximum reminders when review is forgotten |
| `timeoutSeconds` | `300` | Timeout for a single Orchestrator call (seconds) |
| `diffMaxChars` | `28000` | Character budget for the diff sent to review (`focus` and files edited this turn are kept first; focus files that do not fit keep a head slice) |
| `outputMaxChars` | `14000` | Truncation limit for a single plan / decision output (characters) |
| `incrementalReview` | `true` | Re-reviews send only files changed since the last review; set to `false` to send the full diff every round |
| `reviewThread` | `'auto'` | Multi-round review session mode: `auto` (falls back to single-round incremental when no prefix cache is detected), `always` (falls back only when over budget), `off` (always single-round incremental) |
| `roleEfforts` | Not set | Per-stage reasoning-effort overrides, e.g. `{ plan: high, decide: low, stall: low, review: high }`; stages not configured inherit the main Orchestrator's effort |
| `stallSelection` | Not set | Dedicated lightweight model for automatic stall diagnosis (`{ provider, model }`); reuses the main Orchestrator when unset |
| `reviewRulesFile` | `.dsh/orchestrator-review.md` | Repository-level review red-lines file (relative to the repository root, limited to 4000 characters); set to `false` to disable |
| `fallbackSelection` | Not set | Primary/fallback model: when the primary model is unavailable (rate-limited/timeout), automatically switch to the fallback model and retry once (a user-initiated interrupt does not downgrade) |
| `advanced` | Not set | Runtime parameter overrides: `maxReviewRounds`, `maxCallsPerTask`, `diffMaxChars`, `reviewThread`, `incrementalReview`, `timeoutSeconds`, `maxTokensPerTask`, `maxCostPerTask`, `budgetAction`; saved in the settings dialog's "Advanced settings" and take effect immediately |
| `redactSecrets` | `true` | Before sending to review, refuse to read sensitive paths (`.env`, private keys, credential files, etc.) and replace common secrets with `«redacted:<kind>»`; set to `false` to restore 0.7.1 behavior |
| `sensitivePaths` | Not set | Additional sensitive-path glob list (e.g. `["**/*.vault"]`), applied together with the built-in rules |
| `reviewPolicy` | Not set | Risk-graded review: when unset, `trivial: 'light'`, `trivialLines: 10`, `docsPaths: ['**/*.md', 'docs/**']`, `riskPaths: ['**/migrations/**', '**/auth/**', '.github/workflows/**', '**/*.sql', 'Dockerfile']`; documentation-only or tiny changes get low effort (`'skip'` may skip them), high-risk paths force high reasoning effort, the full diff, and a 1.5× diff budget; set to `false` to disable grading (always standard review); can also be overridden in `/select`'s `advanced.reviewPolicy` |
| `pricing` | Not set | Model price table (per million tokens), e.g. `{"openai/gpt-4o":{"input":2.5,"output":10,"cacheRead":1.25,"currency":"USD"}}`; prices from host model metadata take precedence; when missing, only tokens are shown, with "pricing not configured" |
| `metrics` | `false` | Whether to enable local historical metrics (written only to `$DSH_HOME/orchestrator-mode/metrics.jsonl`, never uploaded; the file rolls over past 5 MB keeping recent records; the panel's Statistics view can clear them) |
| `budgetAction` | `downgrade` | Action at 100% of budget: `downgrade` (default; switch to stallSelection / fallbackSelection), `ask` (pause and ask the user to confirm), or `stop` (stop calling; the gate releases as exhausted); can also be overridden via `advanced.budgetAction` |
| `planPolicy` | `auto` | Adaptive planning policy: `auto` dynamically hints based on user message length, requirement points, cross-module references, and the previous turn's Q&A signals; `always` forces planning; `manual` does not intervene at all |
| `secondaryReviewer` | Not set | Optional secondary reviewer `{ provider, model, reasoningEffort?, when: 'high-risk' \| 'always' }`; triggered only for high-risk changes by default; the two reviewers run in parallel in independent sessions, findings are labelled with their source, opposing verdicts are listed as review conflicts, cost counts toward the budget and the secondary review is skipped when the budget is insufficient |
| `onReviewComplete` | Not set | Post-review local hook `{ command: string[], timeoutSeconds? }` (10 seconds by default, at most 120 seconds); can only be configured in `cordis.patch.yml` or the local preference file, not written through the UI; executed with `execFile` and no shell, with the redacted verdict JSON on stdin; failures/timeouts only log a warning and do not affect the gate |

**Preference file (v1.0.0)**: the file carries a `schemaVersion`, and older files are upgraded automatically when read. If the file cannot be parsed, the original is backed up as `orchestrator-mode.json.corrupt-<ts>` and the plugin continues with defaults; the settings dialog mentions this once.

---

## 10. FAQ

**Q: I can't see the Orchestrator pill / orchestration entry?**

Check in order:

1. Is the current conversation in **Orchestrator mode** (the pill only appears in Orchestrator mode)?
2. Is it a **subagent conversation**? Subagents do not show the entry points.
3. Does the host have a **right sidebar**? Without one, `◈ Orchestration` is hidden automatically; all other features are unaffected.
4. Is the plugin installed and has **DSH been restarted**?

**Q: I clicked "Choose Orchestrator" but there are no models to choose from?**

This means DSH has no usable model routes yet. Configure at least one model in DSH's model/provider settings first, then come back and choose.

**Q: What if the review keeps failing?**

Open the **Review** section of the right-hand "Orchestration" panel, or expand the review card in the conversation, to see the concrete `blocker` / `major` issues (they include file and line). Pass the issues back to the Executor to fix, or just say "fix this one". After 3 rounds in a row the system stops and reports the remaining disagreement; it does not loop forever.

**Q: Why is "cache" always 0% in the orchestration panel?**

The cache hit rate depends on whether the selected model route itself reuses context. Re-reviews continue the same review session (stable `sessionId` + `replayState`), so routes with prefix caching will start showing hits; if the selected route (for example some Antigravity auxiliary calls) explicitly reports `0` cache and the first-round input reaches the threshold, the default `reviewThread: 'auto'` automatically falls back to single-round incremental prompts on later reviews, avoiding linear growth of multi-round history; routes that do not report cache are not switched by mistake. Every call's tool result shows `N in / M out (P% cached)` (no percentage when cache is not reported), so you can see directly whether the route reports cache.

**Q: The review has been running for a long time with no result?**

A single call times out after 5 minutes by default (`timeoutSeconds` is adjustable). On timeout, insufficient quota, or network failure, the Executor keeps working and shows "review unavailable". You can send a new message to interrupt the current call directly.

**Q: Why is Orchestrator more expensive instead?**

Common reasons:

- Planning and execution use **the same top-tier model** (the panel hints that you should pair a stronger Orchestrator with a faster, cheaper Executor).
- Small tasks also frequently trigger `plan` / `decide`. Watch the call counts at the bottom of the orchestration panel; if necessary, turn off the gate in settings or switch to a cheaper Orchestrator.

**Q: The panel header says "Standard mode", even though I am clearly using Orchestrator?**

Usually DSH was not restarted, or the host version is old. Restart DSH first; if it is still wrong, confirm the plugin version is `0.2.0` or later.

**Q: Review does not see the contents of files I just created?**

Fixed since `0.2.1`: the source of untracked new files is sent to review as evidence. If it still does not appear, make sure the plugin is upgraded and DSH restarted.

**Q: Does `PASS WITH NOTES` count as passing?**

Yes. It means there are only minor / nit-level notes and delivery is not blocked; you can ask the Executor to address them if you want.

**Q: I edited the preference file by hand and now my settings are gone?**

Since v1.0.0, an unparseable `orchestrator-mode.json` is backed up in the same directory as `orchestrator-mode.json.corrupt-<ts>`, and the plugin continues with defaults; the settings dialog mentions this once. Fix the JSON in the backup and rename it back over `orchestrator-mode.json` to restore your settings.

---

## 11. Uninstall

```bash
dsh plugin --profile <profile> remove @fuyu1993/dsh-orchestrator-mode
```

Restart DSH. History in existing conversations is unaffected; the config file `~/.dsh/orchestrator-mode.json` can be deleted manually to clear the default selections.

---

## 12. Version history

| Version | Highlights |
| --- | --- |
| `0.1.0` | Core dual-model capabilities: planning, decisions, final review, quality gate, stall intervention |
| `0.1.1` | Release pipeline fixes (no user-facing impact) |
| `0.2.0` | Right-sidebar "Orchestration" panel: seats, plan, checklist, step flow |
| `0.2.1` | Review evidence completion (untracked new files, unborn repositories), screenshots as real image attachments, panel review/decisions/gate, SSE live refresh |
| `0.2.2` | Click a seat to jump to its settings, step filtering and failure expansion, `/state` incremental scanning, shared model discovery, per-round usage stats |
| `0.3.0` | Review diff prioritizes `focus` and files edited this turn; lightweight repair of review JSON |
| `0.4.0` | Re-reviews send only files changed since the last review (`incrementalReview`) |
| `0.5.0` | Re-reviews continue the same review session and show cache share; planning/decisions/reviews share a system-prompt prefix |
| `0.5.1` | Cache accounting fix (total input includes cacheRead/cacheWrite), screenshot deduplication, automatic single-round fallback on routes without cache, fixes for Chinese-character and space-containing paths, real-time panel gate sync |
| `0.6.0` | Committed changes can be reviewed too (including the first commit), edit→test infinite-loop detection, requirements check display, panel review trail and cache trend |
| `0.6.1` | Read-only commands no longer run a full `git diff`, review evidence collected in parallel, review thread calibrated with real usage and safely rebuilt past 6 rounds, panel shows the review mode |
| `0.6.2` | Fixed the panel's Executor cache hit rate double-counting the denominator |
| `0.6.3` | Model selection isolated per conversation: switching in a new chat no longer rewrites old chats; in-progress conversations are frozen before promoting to the global default |
| `0.6.4` | Lazy freezing of conversations that inherit the default, Monorepo subdirectory Git path and fingerprint fixes, gate `clean`/`exhausted` badges, extended tool fingerprint detection, concurrent edit protection, review JSON hardening, unborn incremental baseline, single-round review blind-spot fix and rework-round stats, screenshot symlink validation |
| `0.6.5` | DSH `0.3.0-rc.1` adaptation: preset list aligned with Standard (`tool-office` → `tool-document`, restored `tool-cordis`), tool execution reads the `arguments` field, declares `engines.dsh` and adds an `npm run compat:check` self-check |
| `0.6.6` | Preference writes take effect immediately, model catalogue concurrency and single-flight, model selection metadata timeout, panel incremental checks and a complete review trail after restart, usage replay fills in cache share, focus slicing for large diffs and complete stats, Dock banner auto-collapse and copy sync |
| `0.7.0` | Runtime-measured shell checks cross-verified (fresh/stale), per-stage reasoning effort and a lightweight stall model, panel stop call/reset review/allow once and stall intervention history, repository-level review rules and `fullDiff` / `contextFiles` on-demand context |
| `0.7.1` | Primary/fallback model automatic downgrade with disclosure, dual-model pairing presets (applied from the settings dialog and `/orchestrator`), advanced parameters in the UI taking effect immediately, panel cache-trend tooltip and round summary / finding copy |
| `0.7.2` | DSH `0.4.*` adaptation: preset list adds `progress-updates`, removes the two retired `workflow` entries and the `delegation` group, `engines.dsh` becomes `^0.4.0-alpha.1`; the compatibility self-check covers groups, config keys, and client declarations and joins weekly CI |
| `0.8.0` | Sensitive-information protection for review evidence (refuse sensitive paths + secret redaction), cross-platform CI matrix, scenario-level replay test fixtures, docs consistency checks, `client.js` and `index.js` split |
| `0.8.1` | Cross-round finding tracking and evidence anchoring, Executor dispute channel (`disputes`), risk-graded review policy (`reviewPolicy`), content-level evidence for non-Git workspaces, structured plan steps and deviation checks (`planChecks`) |
| `0.9.0` | Cost conversion and "how much was saved" comparison (`pricing`), per-task token / cost budget gate (`maxTokensPerTask` / `maxCostPerTask` / `budgetAction`), local historical metrics and pairing statistics (`metrics`), richer retrospective export (PR description / commit trailer / save to repository) |
| `0.9.1` | Subagent change attribution, optional dual-reviewer cross-review (`secondaryReviewer`), adaptive planning trigger (`planPolicy`), path-scoped repository review rules, post-review local hook (`onReviewComplete`) |
| `1.0.0` | Stabilization and general availability: versioned preference file (`schemaVersion`, migrations, corruption recovery), DSH `0.4.*` latest-available compatibility re-verification, accessibility, keyboard shortcuts, and this English user guide |

---

If you have questions or suggestions, feedback is welcome in [GitHub Issues](https://github.com/fuyu1993/dsh-orchestrator-mode/issues).
