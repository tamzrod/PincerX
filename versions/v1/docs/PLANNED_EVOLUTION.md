# Planned Evolution: Intent-driven Operation CWAL

Date: 2026-12-04
Status: PROPOSED — design only; not active execution authority.

## Motivation

The existing framework delegates engineering execution but still requires the owner to prepare Active Work, often by asking another AI to compose technical prompts and transferring those into the repository. This is a human bottleneck. The target is to accept an ordinary natural-language request and have the coding agent produce a repository-grounded, bounded work package itself.

## Bootstrap architecture — AGENTS.md

AGENTS.md shall be the primary bootstrap and lightweight router for the evolved framework. A human should be able to submit an ordinary prompt without memorizing or explicitly invoking internal operation commands. The host agent must load AGENTS.md at session entry (or be configured to do so where native discovery is unavailable).

Proposed bootstrap sequence:

1. Read the applicable project authority rules and reconcile the latest handoff, active-work markers and Git state before creating or promoting new work. Detect unfinished work, blockers and conflicting authority. Never silently overwrite, duplicate, abandon or resume unrelated work.
2. Classify the prompt: inquiry/discussion/status (read-only), planning request (draft only), implementation request (plan then execute only within granted authority), explicit operation invocation (route to the corresponding directive), or ambiguous/conflicting intent (resolve before mutation).
3. For new development intent, route to the planning directive: analyze the task, inspect ICC/INDEX.md, zoom in/out through relevant verified map nodes, perform bounded source reads where needed and compose an ordered microtask package.
4. Check promotion and execution authority. Route authorized CURRENT to operation cwal.md; retain unpromoted proposals separately. Existing authorization rules remain binding until a revised policy is approved.
5. Update the durable handoff at every significant planning or execution milestone, including routing decisions, discoveries, task composition, verification and blockers. Preserve actual Git checkpoints subject to publication authority.

Keep AGENTS.md small: it defines routing, essential invariants and pointers, not the entire planning or execution procedure. Load only the directive and context necessary for the selected path. Read-only inquiries must not flow into implementation or promote work; they do not authorize repository mutations. Explicit operation commands remain available as shortcuts. Implicit routing is a proposed change requiring owner-approved directive updates; it is not active today.

Responsibility boundaries:
- AGENTS.md: bootstrap, intent classification, continuity precheck and routing.
- Planning directive (filename TBD): task analysis and microtask composition.
- ICC/INDEX.md and BLACK_SHEEP_WALL.md: targeted repository knowledge and authorized map maintenance.
- operation cwal.md: bounded authorized execution and verification.
- handoff.md: durable progress and precise next safe action across planning and execution.
- Git: authoritative implementation and evidence.

Bootstrap acceptance: an ordinary implementation request routes correctly without a handcrafted technical prompt; inquiries remain read-only; unfinished work is detected before new package creation; unrelated directives are not loaded unnecessarily; a fresh session resumes from coherent handoff and Git state without replaying completed work. Validate native AGENTS.md loading or explicit host configuration for each pilot agent.

## Proposed workflow

1. Check the prompt: capture original intent, explicit constraints, desired outcome and granted authority; distinguish an instruction to implement from a question or discussion.
2. Analyze the task: identify affected capabilities, dependencies, risks, unknowns and likely verification requirements.
3. Check the map: use ICC/INDEX.md and verified semantic nodes to orient the investigation.
4. Zoom in and out as needed: inspect only relevant layers, symbols, contracts and source evidence; zoom out to identify cross-component effects. Treat stale or missing map entries as unknown, use bounded live-source reads, and request map maintenance when required by existing authority. Do not implicitly invoke another operation.
5. Compose microtasks: derive a minimal ordered package with explicit scope, allowed changes, dependencies, acceptance criteria, verification commands, evidence requirements and role boundaries.
6. Establish authority: present or record the proposed package; promote only through the applicable human authorization policy. A future explicit bounded delegation policy may permit promotion from an original implementation request without per-task approval. Until adopted, existing human-only promotion rules remain binding.
7. Execute authorized CURRENT using existing Operation CWAL; verify, archive and advance only within authorized scope.

An ordinary prompt such as "Add UDP support to the Modbus Scanner" should be sufficient input to initiate planning, without requiring a separately handcrafted technical prompt. It does not implicitly authorize release, merge, production access, destructive action, independent verification self-certification or unrelated changes.

Working name for the proposed planning layer: Intent-to-Task Compiler. This is a conceptual component, not a new implemented runner or mandatory command name.

## Mandatory continuous handoff — across planning and execution

Update the handoff at EVERY significant progress milestone, not merely at task completion. This is a core invariant. The agent session is disposable; engineering progress must survive it.

Triggers include:
- intent or authority established, material ambiguity resolved;
- significant investigation finding or map discovery;
- important design decision or change in task decomposition;
- draft package prepared, authorized or promoted;
- meaningful implementation slice completed;
- verification result (PASS, FAIL or NOT_RUN), regression, or blocker identified;
- before voluntary session transition or anticipated context exhaustion;
- task acceptance, archive, advancement or package closure.

A significant milestone is any change that materially affects what a successor needs to know or do. Record it before proceeding to the next significant unit of work. Do not wait for the end of a long task. Avoid rewriting handoff for trivial tool calls.

Minimum handoff fields (concise, evidence-linked):
- original intent, constraints and authority;
- repository, package, branch, CURRENT, QUEUED and status (or explicitly unpromoted planning state);
- significant progress, verified findings, decisions and rationale;
- relevant ICC nodes/source references and changed files;
- tests, exact outcomes and evidence references;
- unresolved issues and precise next safe action;
- actual Git checkpoint and whether local changes remain or remote delivery is verified.

Preserve a coherent latest handoff, not a full conversation transcript. Maintain matching authoritative state markers whenever state changes; planning notes must never imply promotion. Write local durable handoff even when publishing is not authorized. Commit/push only when authorized, non-force, to the designated branch; verify remote SHA before claiming remote persistence. If a checkpoint cannot be published, disclose that limitation. Keep evidence and code consistent with handoff; record unverified work explicitly.

## Resume protocol

A fresh session reads the relevant operation directive, authority markers, latest handoff and actual Git state. Reconcile HEAD, remote and working tree, then resume at the recorded next safe action. Verify disputed or stale facts with bounded reads. Do not replay completed investigations or tests without a specific reason. Stop on unresolved state/authority conflict. A sudden crash may lose uncheckpointed work; frequent meaningful checkpoints reduce that exposure.

ICC preserves repository knowledge; handoff preserves work-in-progress state; Git preserves implementation and durable evidence. None substitutes for another.

## Planned adoption

- Phase 1: Specify prompt interpretation, planning packet, authority gate and handoff schema/triggers.
- Phase 2: Define routing from ordinary prompts, ICC navigation and microtask composition; test on a disposable repository.
- Phase 3: Validate restart/recovery during investigation, implementation and failed verification, including fresh agent/model handoffs.
- Phase 4: Pilot a real bounded engineering request and compare manual task preparation effort, context consumption, correctness and rework against current CWAL.
- Phase 5: Adopt directive/template changes only after owner review of evidence and authority policy.

## Acceptance criteria for evolution

- A regular implementation prompt yields a source-grounded, minimal, testable proposed microtask package without manual prompt transfer.
- Planning uses relevant ICC nodes and bounded source inspection, without unnecessary whole-repo reads.
- Ambiguous or unauthorized scope is not silently expanded; questions do not trigger implementation.
- Every significant planning and execution milestone has a durable, actionable handoff; failed and incomplete work is accurately labeled.
- A fresh session can resume a partially completed task using repository state and handoff without requiring conversation history or replaying completed work.
- Existing human authority, independent verification, publication restrictions and safety constraints are preserved.
- Validation distinguishes actual executed tests from documented plans; no performance improvement is claimed before measurement.

## Non-goals and open decisions

No change to current AGENTS.md, operation directives, active work templates or promotion semantics is made by this proposal. Exact routing syntax, planning artifact location, task granularity, bounded delegation mechanism and pilot metrics remain subject to owner review. This document is not an implementation or validation result.
