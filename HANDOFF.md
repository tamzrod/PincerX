### Milestone: Operation CWAL v2 installed and verified (2026-12-07)

### Installation source
- Official repository: `https://github.com/tamzrod/operation_cwal.git`
- Upstream commit: `fec30965294a969cceb301ba2b75a7cddade196d` (branch `main`, MIT).
- Prior state: no CWAL installation existed in PincerX (no `versions/`, `workflow/`, or `ICC/`); this was a clean V2 install, not a migration.

### What was installed
- Root bootstrap in `AGENTS.md`: upstream Operation CWAL version selector (V2 default, V1 explicit) followed by the existing PincerX notes, which remain binding.
- Both official bundles copied unmodified: `versions/v1/**` (V1 compatibility) and `versions/v2/**` (default methodology); `versions/LICENSE` preserves upstream attribution.
- V2 runtime initialized from official templates: `workflow/v2/state.md`, `workflow/v2/handoff.md`, `workflow/v2/tasks/`, `workflow/v2/archive/`.
- Target ICC entry point: `ICC/INDEX.md` with `STATUS: NO VERIFIED BASELINE` (no map bootstrap was performed; that requires separately authorized BLACK SHEEP WALL bootstrap).
- PincerX project milestone log: `HANDOFF.md`. Update it at every significant PincerX milestone in addition to the V2 operational handoff required by `workflow/v2/STATE.md`.
- V1 compatibility: `versions/v1/` is preserved unchanged. V1 runtime state (`workflow/active_work/README.md`, root `handoff.md`) is initialized only when an authorized V1 package is created.
- The PincerX instructions below remain binding and take precedence where they are stricter (project safety, scope restrictions, and TTS/GPU/service boundaries).

### Verified mechanisms
- **Default version:** V2 routes from `AGENTS.md` → `versions/v2/ROUTER.md`.
- **V1 compatibility:** `versions/v1/**` is byte-identical to upstream; V1 is selected only with `use CWAL v1`; no V1 runtime state was created.
- **Configurable failure counter:** per-task threshold recorded as `3` (upstream default) in `workflow/v2/state.md`; owner-configurable by ordinary prompt (e.g. `set CWAL failure threshold to 2`), with persistent counters and no retroactive reset.
- **Task decomposition / micro-task execution:** `versions/v2/PLAN.md` (progressive intent-to-task planning + failure-triggered decomposition, max depth 3) and `versions/v2/EXECUTE.md` (bounded attempts, attempt IDs, retry-or-split accounting) plus `templates/microtask.md`.
- **Persistent project mapping / knowledge navigation:** `versions/v2/MAP.md` (BLACK SHEEP WALL navigation/maintenance) + `ICC/FORMAT.md` and target `ICC/INDEX.md`; map is a cache, Git remains authoritative.
- **Active work tracking:** single authoritative `workflow/v2/state.md` with statuses IDLE/PLANNING/AWAITING_AUTHORITY/REPLANNING/TASK_IN_PROGRESS/BLOCKED/WORK_PACKAGE_READY; CURRENT/queued objectives and task/archive records.
- **Handoff requirements:** `workflow/v2/STATE.md` requires handoff updates at every significant milestone, before meaningful units and before context exhaustion; this project's `HANDOFF.md` is also updated per existing PincerX governance.

### Verified evidence
- `diff -r` confirmed both installed bundles match upstream `versions/v1` and `versions/v2` exactly.
- Bootstrap chain, templates, failure-threshold field, state/handoff files, task archive and ICC entry point all present and consistent.
- No PincerX product source, TTS implementation, GPU configuration or running service was modified. The pre-existing untracked `benchmark/**` artifacts were intentionally excluded.
- Product test suite was not run; this installation is documentation/configuration only.

### Current state / next action
- CWAL V2 is the default execution methodology; V1 remains available for explicit selection.
- Owner acceptance of package `CWAL-V2-INSTALL-2026-12-07` is the next gate. A verified ICC map remains optional and separately authorized.
- Local installation commit is on `feature/qwen-tts`; no push was performed.
