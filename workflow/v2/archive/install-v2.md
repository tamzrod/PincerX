# install-v2 — Install and initialize Operation CWAL v2
Role: Installer/verifier (single writer)
Objective and package scope reference: Package `CWAL-V2-INSTALL-2026-12-07`. Install and initialize upstream Operation CWAL v2 as the default execution methodology and verify its documented mechanisms.
Allowed paths / prohibited actions: Allowed: `AGENTS.md`, `versions/**`, `workflow/v2/**`, `ICC/**`, `HANDOFF.md`. Prohibited: PincerX TTS implementation, GPU configuration, service restarts, unrelated product changes, unrelated untracked artifacts, pushes without authority.
Dependencies / required source entry points: Official upstream `tamzrod/operation_cwal` (AGENTS.md, README.md, versions/v1/**, versions/v2/**); existing PincerX `AGENTS.md` and `HANDOFF.md`.
Acceptance criteria / verification commands / evidence: V2 default bootstrap originates in `AGENTS.md`; V1 bundle preserved unchanged; V2 runtime state/handoff/tasks/archive initialized; failure threshold configurable and recorded (default 3); decomposition, micro-task execution, persistent mapping/navigation and handoff mechanisms present; existing PincerX governance preserved; bundles byte-identical to upstream (`diff -r`); installation committed without unrelated changes.
Publication and continuation authority: Local commit authorized on `feature/qwen-tts`; no push, merge, release, deployment or service control authorized.
Safety boundaries: Documentation/configuration installation only. No production access, destructive operations, TTS/GPU changes or service disruption.
Parent task / split depth (original = 0): Original task, split depth 0.
Original acceptance mapping (if split child): N/A (not a split child).
Bounded attempt / stopping condition: Attempt `install-v2-a1`. Stop after installation verification and the authorized local commit; do not begin another micro-task.

## Outcome — PASS (attempt install-v2-a1)
- Installed from `fec30965294a969cceb301ba2b75a7cddade196d` (MIT); bundles verified identical to upstream.
- V2 is default via root `AGENTS.md`; V1 remains available with explicit `use CWAL v1`; no V1 runtime state created.
- `workflow/v2/state.md`, `workflow/v2/handoff.md`, task archive and `ICC/INDEX.md` initialized from official templates/starter.
- Failure threshold recorded as 3 (owner-configurable); no failures; no split.
- PincerX product source, TTS, GPU config and running services untouched.
