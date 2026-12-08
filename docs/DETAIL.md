# @fuyu1993/dsh-orchestrator-mode

## Summary

Orchestrator mode (`orchestrator`) is a dual-model agent preset for DeepSeek Harness inspired by Antigravity's Orchestrator setting:

- **Orchestrator model**: stronger, top-tier model responsible for task planning (`orchestrator_plan`), design decisions (`orchestrator_decide`), stall diagnosis (`agent/pre-step`), and structured final review (`orchestrator_review`). Can be assigned per conversation directly from the **Orchestrator** row inside the composer's model menu.
- **Executor model**: faster, lower-cost model executing the plan across retrieval, editing, building, and testing using Standard's full 23-plugin toolset.

## Files & Architecture

- `state.js`: atomic preference persistence (`$DSH_HOME/orchestrator-mode.json`) for both Orchestrator and Executor selections (global default + per-session overrides), live SSE status registry, per-task token ledger, and the shared per-session orchestration record (plan, decisions, reviews, usage) written by the preset runtime and read by the host route.
- `ui.js`: Host service `orchestrator-mode-api` exposing loopback-only `GET /api/orchestrator-mode/state`, `GET /api/orchestrator-mode/events`, `GET /api/orchestrator-mode/orchestration`, and same-origin `POST /api/orchestrator-mode/select`. The orchestration route merges the shared record with root-session events (tail-scanned tool calls, `todo/write` checklist, assistant usage, model selection), falls back to whole-log inspection when a preset switch sits beyond the 480-event tail, and exposes review findings, the quality-gate state and replayed `orchestrator_decide` entries. After a host restart the same fields are reconstructed from events.
- `index.js`: preset runtime registering `orchestrator_plan`, `orchestrator_decide`, `orchestrator_review`, `orchestrator_select`, `orchestrator_models`, structured `PASS`/`FAIL` verdict parsing, git & non-git workspace fingerprinting, stall intervention, `agent/turn-stopping` review gate enforcement, and orchestration-record publishing for the panel. Repository evidence covers untracked new files and staged content in an unborn repository; review `screenshots` become durable image attachments through `ctx.attachments`; the per-turn review budget resets by user-message count; stall diagnosis names up to three consecutive failing tools.
- `client.js`: browser plugin mounting the model-menu `Orchestrator` row (`conversation.input.model.options`), hero pill, header pill and `◈ 编排` entry, dual-tab settings dialog, live composer dock, custom `tool.call.toolview` cards, `/orchestrator` slash command, and the right-Sidebar orchestration page (`sidebarRightTabs` type + `sidebar.right.pane.tab` body) showing planner/executor seats, plan, review findings + gate, design decisions, checklist and step flow. The page polls only while open and visible, and re-fetches immediately on SSE live-status changes.
