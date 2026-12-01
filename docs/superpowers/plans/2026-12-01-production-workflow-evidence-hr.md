# Production Workflow Evidence to HR Implementation Plan

> Execute inline with `superpowers:executing-plans`; follow RED→GREEN and do not deploy.

**Goal:** Add a private same-transaction workflow evidence outbox, generate the Central Production package, and prove normal Local UAT behavior.

**Spec:** `docs/superpowers/specs/2026-12-01-production-submission-hr-event-design.md`

**Architecture:** An `AFTER INSERT` trigger on authoritative `uat_private.workflow_event` projects whitelisted IDs/timestamps into `uat_private.workflow_evidence_event`. A singleton source row supplies a generated source instance and optional verified tenant binding. HR attaches its private DB-owner receiver/reconciler later; application roles receive no table access.

**Stack:** PostgreSQL/Supabase migrations, PGlite native integration tests, Node test runner, deterministic Production release builder, Wrangler dry-run, Hub Local UAT.

## Global constraints

- Work only in this isolated feature worktree based on `15d5abd9eba4877f0e5aa4e82dca6af8ef26b125`.
- No hosted Supabase write, deploy/switch, push/merge, employee access change, secret copy, or second importer.
- Synthetic Local data only; no person/task content in Git/chat.
- Missing HR mapping cannot fail PL. No score, payroll, employee lifecycle write, notification-read inference, or active-work-time claim.
- Do not invent advise, terminal work reject, or assignment accept/open/read actions.

## Interfaces

- Producer: `uat_private.wf_event(...)` inserts stable `uat_private.workflow_event`.
- Source: `uat_private.workflow_evidence_source` with generated source UUID, nullable tenant, Bangkok timezone.
- Outbox: `uat_private.workflow_evidence_event`, primary `event_id`, unique `(source_event_id, source_ordinal)`.
- Projector: `uat_private.capture_workflow_evidence_events()`; trigger `capture_workflow_evidence_events`.
- Hub keys: `workflow:work:<project>:<stage>` and `workflow:review:<round>:<slot>`.
- HR: private DB-owner trigger/reconciler keyed by `event_id`; no app-role outbox grant.
- Release: next generated `production_line_041`; prior generated SQL bytes unchanged.

## Task 1: Implement and prove the evidence contract

**Files:** create `tests/workflow-evidence-events.test.mjs`; create through CLI `supabase/migrations/*_workflow_evidence_events.sql`; keep the spec/plan current.

1. Write a normal-flow test using `createWorkflowFixture()` and real `command()` calls: create draft with `template_source`, start, submit, review. Run `node --test tests/workflow-evidence-events.test.mjs`.
   Expected: FAIL because the outbox relation does not exist.
2. Run `npx supabase migration new workflow_evidence_events`. In that generated file implement typed tables, checks, FK/indexes, RLS/revokes, trigger function, and trigger with `set search_path=''`.
3. Project: created→draft-created; started→confirmed; assigned/handoff→work-assigned; submitted→work-submitted plus ordered review-assigned rows; reviewer-replaced→review-reassigned; approval/return→review-decided; return also cancels persisted pending sibling slots; closed→project-closed. Ignore other types.
4. Run the target test. Expected: GREEN for template provenance, null-tenant first submit, actor/recipient/task/stage/revision/round/slot/time, return/cancel/resubmit, and close.
5. Add RED→GREEN cases for exact retry, two-project concurrency, replacement, failing synthetic HR trigger atomic rollback, tenant binding only affecting future rows, direct deny for anon/authenticated/service_role, unrelated actions producing no evidence, and forbidden columns absent.
6. Run focused regression:
   `node --test tests/project-workflow-db.test.mjs tests/workflow-dependency-mode.test.mjs tests/workflow-templates-db.test.mjs tests/workflow-kpi.test.mjs tests/video-review-workflow.test.mjs tests/hub-source-api.test.mjs tests/task-checks.test.mjs tests/workflow-evidence-events.test.mjs`
   Expected: all pass.
7. Commit spec, plan, test, migration as `feat: capture workflow evidence for HR`.

## Task 2: Generate and verify the Production package

**Files:** update `tests/production-release.test.mjs` if count assertions require it; regenerate `release/production/generated/**`.

1. Update release expectations first for source migration, generated `production_line_041`, count, and provenance. Run:
   `node --test tests/production-release.test.mjs tests/production-release-repro.test.mjs tests/production-database-release.test.mjs tests/production-database-phases.test.mjs`
   Expected: FAIL before regeneration.
2. Run `npm run release:production:build` from committed clean source.
   Expected: exact new migration only, no fixture/tenant/identity/secret/UAT leakage.
3. Run the four release tests and `npm run release:production:dry-run`.
   Expected: native apply/verifier/Worker dry-run pass without hosted mutation.
4. Commit release test/generated artifact as `build: package workflow evidence migration`.

## Task 3: Local UI/role/SQL acceptance and handoff

**Files:** create `docs/releases/2026-12-01-production-workflow-evidence-hr-handoff.md`.

1. Run `npm run hub-local`. Expected: isolated synthetic 564xx services; credentials remain ignored.
2. With Codex Browser, use normal UI: planner creates/confirms; contributor sends v1; reviewer returns; contributor sends v2; reviewer approves. Verify a wrong role is denied. Never reveal credentials/tokens.
3. As DB owner, aggregate-read matching evidence IDs/roles/revisions/times; as authenticated, verify direct SELECT denied.
4. Document verified hashes/project refs/count-only legacy scope, exact source/generated SQL names, schema-qualified v1 contract, allow/deny fields, rights, HR install/enable/rollback steps, and old-app cutover decision. Send Integration the exact files and Local root/role labels.
5. Commit as `docs: hand off workflow evidence rollout`.
6. Run `npm test`, `npm run release:production:dry-run`, `git status --short`, and `git log --oneline -5`.
   Expected: full suite/dry-run green and three verifiable commits.

## Review focus

- Trigger-time correctness despite `wf_event` preceding current runtime persistence.
- Parallel-return cancellation, replacement, dependency multi-unlock, one-to-many ordinals.
- Retry/concurrency without max-seq checkpoints.
- Missing HR mapping versus receiver failure behavior.
- RLS/grants/search path/text exclusion/identity snapshots.
- Release provenance and unchanged prior migration bytes.

