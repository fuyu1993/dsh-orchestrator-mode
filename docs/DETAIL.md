# @fuyu1993/dsh-orchestrator-mode

## Summary

Orchestrator mode (`orchestrator`) is a dual-model agent preset for DeepSeek Harness inspired by Antigravity's Orchestrator setting:

- **Orchestrator model**: stronger, top-tier model responsible for task planning (`orchestrator_plan`), design decisions (`orchestrator_decide`), stall diagnosis (`agent/pre-step`), and structured final review (`orchestrator_review`). Can be assigned per conversation directly from the **Orchestrator** row inside the composer's model menu.
- **Executor model**: faster, lower-cost model executing the plan across retrieval, editing, building, and testing using Standard's full 23-plugin toolset.

## Files & Architecture

- `state.js`: atomic preference persistence (`$DSH_HOME/orchestrator-mode.json`) for both Orchestrator and Executor selections (global default + per-session overrides), live SSE status registry, and per-task token ledger.
- `ui.js`: Host service `orchestrator-mode-api` exposing loopback-only `GET /api/orchestrator-mode/state`, `GET /api/orchestrator-mode/events`, and same-origin `POST /api/orchestrator-mode/select`.
- `index.js`: preset runtime registering `orchestrator_plan`, `orchestrator_decide`, `orchestrator_review`, `orchestrator_select`, `orchestrator_models`, structured `PASS`/`FAIL` verdict parsing, git & non-git workspace fingerprinting, stall intervention, and `agent/turn-stopping` review gate enforcement.
- `client.js`: browser plugin mounting the model-menu `Orchestrator` row (`conversation.input.model.options`), hero pill, header pill, dual-tab settings dialog, live composer dock, custom `tool.call.toolview` cards, and `/orchestrator` slash command.
