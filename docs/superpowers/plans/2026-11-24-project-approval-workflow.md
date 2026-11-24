# UAT Project Approval Workflow Implementation Plan

> **For agentic workers:** Use superpowers:subagent-driven-development for isolated task implementation and review. Steps use checkbox syntax for tracking.

**Goal:** Implement the attached approval/scheduling/extensions/history brief end to end in UAT only, and audit owner/developer/contributor/reviewer behavior.

**Architecture:** Private Supabase project state with row-lock/version/idempotency protected commands and immutable history; existing Worker sessions mediate RPCs and private artifacts. My Task gets a separate workflow inbox and Planner links a stage workspace; legacy Planner state is unchanged.

**Tech Stack:** Existing plain HTML/CSS/JS, Cloudflare Worker modules, Supabase PostgreSQL/Storage, Node test/PGlite and Chromium/Playwright. No new package dependency.

**Spec:** `docs/superpowers/specs/2026-11-24-project-approval-workflow-design.md`; exact shared shapes in `docs/workflow-v1-contract.md`; original attachment is copied beside the design.

## Global Constraints

- UAT only: Worker hhc-production-line, DB xxsxfeiifpmcecaibhhz. Do not deploy/migrate Prod or merge shared branches.
- Start from uat903e8dfa/local4863e95, incorporate currently released ancestor improvements to preserve UAT behavior.
- Default calendar days,23:59 Asia/Bangkok, configurable no-code by system Admin only; published baseline stays immutable.
- All configured reviewers must approve; no skip, majority, timeout approval, self-review or new global business roles.
- No broad permission/share changes; no Calendar/Tasks mirroring, remote desktop, Cash or PEAK work.
- Durable project/stage/round/revision IDs; atomic routing and append-only history; exactly one next assignment.
- Retain exact evidence in private immutable storage, external mutable links supplementary only;20MiB file limit shown.
- Preserve real UAT Work and accounts; use identifiable synthetic UAT projects/accounts, label retained QA history, remove temporary owned test files/accounts only when authorized and safe.

## Review Focus

1. Cross-project Co-Admin, stale/replaced reviewer and direct RPC/API/file requests must be denied server-side.
2. Competing last approvals, retries, return/resubmit/replacement races must not create duplicate downstream tasks or reuse votes.
3. Manual schedule overrides, short windows and late review must preserve baseline, cutoff/timezone and required review buffers.
4. Lost responses/invalid uploads/export failure must retain user input, expose uncertain outcomes and allow safe retry without changing history twice.
5. Extensions after non-Plot stages, schedule conflicts and stale overlapping requests must not silently move final delivery or retroactively rewrite submission commitments.

## Task1 — Database state, scheduling, scoped commands and artifact policies

**Files:** Create a CLI-generated `supabase/migrations/*_uat_project_approval_workflow.sql`; `tests/project-workflow-db.test.mjs`; test fixture helper if necessary. Only SQL/test owner edits these.

**Interfaces:** Implements all `uat_workflow_*` functions and JSON shapes in contract. Consumes existing `uat_private.member()` and real account/tab eligibility.

- [ ] Write failing PGlite tests that call context/preview/create/start, prove Co-Admin scope and ordinary-team denial, and preserve legacy Planner state.
- [ ] Implement private tables/RLS/function grants, defaults, floor scheduling and required validations; confirm RED→GREEN.
- [ ] Add failing lifecycle tests for single/joint approval, return/v2/stale votes, pending replacement, overdue no-backup, final close, exact artifacts and private scope.
- [ ] Implement row-lock/version/idempotency transitions and inbox/history/metrics; confirm tests pass, including lost-response replay and changed payload/key rejection.
- [ ] Add extensions/blockers/report-data tests: pending/rejected unchanged dates, explicit approved downstream/final changes, stale schedule denial, baseline/submit commitment preservation and distinct counters.
- [ ] Test calendar fixture offsets2,3,6,8,9,10, pin final date, rounding/short windows, working weekdays/holidays, Bangkok cutoff boundary and review-vs-author KPI. Commit task files after verification.

## Task2 — Authenticated Worker API, retained files, report and deployment bundle

**Files:** Create `workflow-api.mjs`, `tests/project-workflow-api.test.mjs`; modify `worker.mjs`, `tools/bundle-planner-deployment.mjs`, and narrowly existing error translations if needed. Root owns these.

**Interfaces:** Contract HTTP endpoints call exact Task1 RPCs and return exact JSON to Task3. Scope UAT only. API preserves actor session/origin checks, returns actionable bounded validation fields.

- [ ] Write failing request tests for environment/auth/origin gates, typed version/UUID validation, SQL error mapping and authorized history/report; observe RED.
- [ ] Implement routes and printable escaped HTML report with immutable counts/timestamps, then GREEN.
- [ ] Write failing private-file tests for bounded size/hash/MIME, upload retries/no overwrite, own-account download, outsider denial and unsafe path prevention; implement and verify.
- [ ] Update exact bundle asset/module list; test preservation of existing routes/assets/worker handlers. Commit task files after tests.

## Task3 — Flow editor, inbox, submission/review/replacement/extension and owner views

**Files:** Create `public/workflows.html`, `public/workflows.js`, `public/workflows.css`, `public/workflow-inbox.js`; modify only `public/index.html`, `public/home.js`, `public/planner.html`; create focused UI behavior tests. UI owner does not edit Worker/SQL/bundler.

**Interfaces:** Consume Task2 contract endpoints and Task1 payload shapes. Use existing uatRequest/session; `showWorkflowInbox(profile)` integrates with existing My Task. Browser details/actions use exact project version and stable per-action request UUID retained through retries.

- [ ] Write failing UI tests/self-checks for default scheduling/Admin-only settings, stage add/remove/reorder, reviewer preview and manual override preservation; implement coherent Thai UI.
- [ ] Add role-specific durable task actions, file/text/link-snapshot submissions, history/round feedback, pending reviewer list/replacement, extension conflict preview and Admin defaults.
- [ ] Prevent active structure editing; preserve typed changes and show explicit retry/reload on errors; no optimistic success. Poll/focus only when no draft/action pending.
- [ ] Integrate isolated workflow inbox and Planner link, retaining legacy task/status/export/calendar behavior. Test reports/mobile/keyboard and commit owned files.

## Task4 — Integration, independent audit, live UAT and release evidence

**Files:** Create `tools/check-project-workflow.mjs`, `tools/check-project-workflow-live.mjs`, `docs/releases/2026-11-24-project-workflow-uat.md` and evidence under ignored `.wrangler/project-workflow/`.

- [ ] Integrate Task1..3 and run full existing/new suite; verify original214 tests remain green.
- [ ] Independent fresh-context reviews cover state/authorization/atomicity and user/owner workflows; fix significant findings using observed failing regressions, record rulings and remaining limits.
- [ ] Browser integration runs real SQL in synthetic fixture with actual Worker/UI: every specified lifecycle/extension/closeout scenario and access denial, including mobile viewport and simulated+2h persistence.
- [ ] Inspect actual UAT schema/settings, apply only the reviewed new migration to UAT, retain deployment rollback/version evidence. Do not apply generic legacy cash migrations to hosted Planner-only DB.
- [ ] Deploy UAT only, verify exact bundle and actual authenticated role accounts, genuine private Storage upload/download/outsider denial, valid approval/handoff/history/export, refresh/relogin and contention/stale requests where possible.
- [ ] Verify pre-existing UAT Work fingerprints and Production version/settings unchanged. Preserve clearly labelled QA project history; deactivate/remove exact temporary QA identities and files only after evidence is captured and deletion is safe. No wipe/reset of shared UAT.
- [ ] Commit changes, publish feature branch (no shared merge), write coverage matrix/permission map/changed files/migration IDs, label all untested cases/browsers/devices/storage paths, report UAT link and practical limits.
