# Production Hub/HR Phase 1 Implementation Plan

> **For Codex:** Execute this plan task-by-task with test-driven development. Keep all cloud targets read-only and keep Production employee access closed.

**Goal:** Add an employee-closed, source-owned video workflow path that schedules each clip from a Lead-set Bangkok date, preserves an immutable per-project pattern snapshot, exposes canonical typed My Tasks records, and emits retry-safe v2 evidence for the private HR landing.

**Architecture:** Extend the existing `uat_workflow_*` transaction boundary rather than creating a second workflow writer. One workflow project represents one clip. Published template configuration is validated and snapshotted into project state, while runtime queue/review/submission events remain authoritative. Hub reads actor-scoped projections through the current Worker and HR consumes private append-only evidence keyed by the source event and ordinal.

**Technology:** PostgreSQL/Supabase migrations and PGlite tests; Cloudflare Worker JavaScript; Node test runner; existing production release builder and verifier.

**Safety boundary:** No cloud writes, imports, backfills, grants, staff enablement, real records, media upload, KPI scoring, payroll data, standalone service, or source cutover. Stills/deadline ambiguity remains out of scope.

---

## Task 1: Scheduled pattern snapshot and queue gate

**Files:**
- Add: `supabase/migrations/20261202090000_production_video_phase1.sql`
- Modify: `tests/project-workflow-db.test.mjs`
- Modify: `tests/workflow-templates-db.test.mjs`

1. Add failing native SQL tests for a published three-stage video pattern, Bangkok `scheduled_start_at`, immutable project snapshot, the 7-day-ready / 6-day-warning rule, manual short-window resolution, and a future queue that cannot be submitted early.
2. Run the targeted tests and record the expected failures.
3. Add an additive migration that validates `video_pod`, `footage`, and `editor` stage types, copies the published pattern/release into project state, computes scheduled start at Asia/Bangkok midnight, preserves original and revised due dates, and gates submission on `available_at`.
4. Run the targeted tests until green.

## Task 2: Video Pod, Footage, and Editor transitions

**Files:**
- Modify: `supabase/migrations/20261202090000_production_video_phase1.sql`
- Modify: `tests/project-workflow-db.test.mjs`
- Modify: `tests/workflow-dependency-mode.test.mjs`

1. Add failing tests proving Pod requires Lead approval, Footage completes by submit and hands directly to Editor without a review round, and Editor supports return reason, retry-safe revision, and Lead approval.
2. Add tests for retries, stale versions, distinct responsibility actors, and preserving the existing approve/return callers.
3. Implement the smallest compatible command changes inside the existing workflow transaction and graph unlock path.
4. Run targeted SQL tests until green.

## Task 3: Employee-closed Production Tasks v2

**Files:**
- Modify: `hub-source-api.mjs`
- Modify: `tests/hub-source-api.test.mjs`
- Modify: `tests/project-workflow-api.test.mjs`

1. Add failing route tests for `production_tasks_v2`, typed active/completed IDs, schedule fields, responsibility actor, submission/review linkage, pagination, stale launch denial, and closed employee access.
2. Extend the current actor-scoped workflow projection and Hub descriptors without removing the duplicate Production My Tasks view.
3. Preserve existing routes and launch revalidation; add no broad employee role or Production flag change.
4. Run the Hub and workflow API tests until green.

## Task 4: Workflow evidence v2 and HR contract

**Files:**
- Add: `supabase/migrations/20261202090100_workflow_evidence_events_v2.sql`
- Modify: `tests/workflow-evidence-events.test.mjs`
- Add: `docs/contracts/production-workflow-evidence-v2.md`

1. Add failing tests for schema version 2 fields, stable `(source_event_id, source_ordinal)`, authoritative same-transaction details, null/unknown handling, duplicate retry, rollback, return reason privacy, and direct Footage handoff.
2. Add nullable v2 columns without rewriting v1 evidence: `stage_type`, `clip_title`, `project_version`, `schedule_version`, `pattern_id`, `pattern_release`, `scheduled_start_at`, `queue_at`, `original_due_on`, `revised_due_on`, `responsibility_actor_id`, and `return_reason`.
3. Emit only committed source facts. Do not include media bytes/paths, names, read-time inference, scores, payroll, or historical guesses.
4. Keep all app database roles revoked. Document exact types, nullability, key, grants, trigger order, retry behavior, and HR hold semantics.
5. Run the evidence tests until green.

## Task 5: Release packaging, local acceptance, and handoff

**Files:**
- Modify: `tools/build-production-release.mjs`
- Modify: `tools/verify-production-release.mjs`
- Modify: release-builder/verifier tests selected by `rg "phase 44|receipt history|production builder" tests`
- Update: production release manifest/package generated by the existing builder

1. Add failing tests that preserve the exact installed phases 1-44 and append new migrations after phase 44 without changing earlier SQL bytes, hashes, or provenance.
2. Extend the existing builder/verifier and run its targeted tests.
3. Run the changed workflow, Hub, evidence, and release suites; then run `npm test` once with the repository concurrency limit.
4. Start one isolated local runner only after verifying a free loopback port. Exercise the normal web flow with synthetic closed identities: Lead schedules/starts, Pod submits, Lead approves, Footage submits, Editor receives/submits, Lead returns with reason, Editor resubmits, Lead approves.
5. Record the exact local URL/routes and role-selection instructions without credentials. Leave the runner available for Astra and do not reset shared fixtures.
6. Commit a clean deployable candidate and hand off SHA, manifest, changed files, contract, test results, rollout order, closed flags, and narrow blockers. Do not publish or deploy.

## Verification commands

```powershell
node --disable-warning=ExperimentalWarning --test --test-concurrency=1 tests/project-workflow-db.test.mjs tests/workflow-templates-db.test.mjs tests/workflow-dependency-mode.test.mjs
node --disable-warning=ExperimentalWarning --test --test-concurrency=1 tests/hub-source-api.test.mjs tests/project-workflow-api.test.mjs
node --disable-warning=ExperimentalWarning --test --test-concurrency=1 tests/workflow-evidence-events.test.mjs
node --disable-warning=ExperimentalWarning --test --test-concurrency=1 <release-test-files>
npm test
```

