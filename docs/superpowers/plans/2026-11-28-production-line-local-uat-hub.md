# Production Line Local UAT and Hub Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Produce one isolated Local UAT that composes Single Line with integrated video review and exposes authoritative Production Line tasks to Hamhang Hub.

**Architecture:** Build from `5a53a4f`, selectively integrate the accepted `23651af` donor, keep source authorization in Supabase/Worker, and add a backend bearer source module plus a private one-time launch exchange. Hosted Drive and Inventory Hold remain explicit gates.

**Tech Stack:** Cloudflare Worker/Miniflare, JavaScript modules, Supabase/Postgres/PGlite, Durable Objects, Node test runner, Chromium/Codex Browser.

**Spec:** `docs/superpowers/specs/2026-11-28-production-line-local-uat-hub-design.md`

## Global Constraints

- Local-only; do not deploy or mutate Hosted UAT/Prod, real users, real Drive, real footage, or cloud permissions.
- Preserve every existing dirty worktree. Work only in `feat/production-line-local-uat-hub`.
- Use exact current assignment for list/detail/launch/redemption; never trust a browser actor id.
- Keep `done` independent from `myChecked`; Hub has no business-action mutation.
- Do not expose access tokens in URLs, logs, JSON responses, or client JavaScript.
- Add every new Worker import to `tools/bundle-planner-deployment.mjs`.

## Review Focus

- Reassigned task: old actor must lose detail and launch access immediately.
- Concurrent workflow branches: commands must target the requested stage, not a stale primary index.
- Oversized/malformed Hub pages and IDs: reject explicitly; never truncate or merge silently.
- Launch replay/expiry: one code works once for the same identity and exact task only.
- Review media CSP: only review HTML may connect to or play from the LAN agent.

---

### Task 1: Compose Single Line with the Frame.io baseline

**Files:** donor commit `23651af`; conflicts expected in `public/workflows.js`, `workflow-api.mjs`, `tools/bundle-planner-deployment.mjs`; SQL migration `20261125025500_uat_single_line_workflow.sql`.

**Interfaces:** Preserve stage-aware `uat_workflow_command` and the later Frame.io `wf_submit`, review guards, and LAN `wf_upload` behavior.

- [ ] Cherry-pick `23651af` without touching donor worktrees and inspect every overlapping hunk.
- [ ] Add focused tests for two active dependency stages, exact-stage submit/review/extension, and video-required inline routing.
- [ ] Run the focused Single Line, workflow, and review tests; fix only composition defects.
- [ ] Commit the composed donor change.

### Task 2: Add the backend Hub task projection

**Files:** create `hub-source-api.mjs`; create `tests/hub-source-api.test.mjs`; modify `worker.mjs`.

**Interfaces:** `hubSourceApi(request, env, url, ctx, deps)` returns a `Response`; deps provide bearer profile/native/workflow RPC calls and launch storage.

- [ ] Write failing tests for bearer-only auth, active/completed pagination, field caps/types, native/workflow stable IDs, deduplication, reassignment, and 64 KiB response bound.
- [ ] Implement the smallest projection using existing `uat_tasks*` and `uat_workflow_list/detail` source RPCs; omit optional metadata when the source has no real value.
- [ ] Add list and exact detail routes under `/api/hub/tasks` and safe error mapping.
- [ ] Run the new tests and existing task/workflow API tests.

### Task 3: Add single-use source launch and redemption

**Files:** modify `hub-source-api.mjs`, `sync-hub.mjs`, `worker.mjs`; modify tests for Hub source and sync hub.

**Interfaces:** `PlannerSyncHub.issueHubLaunch(record)` and `readHubLaunch({code})`/`consumeHubLaunch({code})`; records contain actor/task scope only, expire in 60 seconds, and are deleted only for a successful same-identity redemption.

- [ ] Write failing tests for empty-body launch, bearer non-persistence, expiry, replay, reassignment before redemption, exact deep links, login return, and actor-B denial without silent account switching.
- [ ] Implement cryptographic code issuance and private Durable Object storage.
- [ ] Revalidate the exact descriptor with an existing normal same-identity session; otherwise redirect to normal login and retry redemption after login. Never mint a session from the launch record.
- [ ] Run source, Durable Object, auth/session, and workflow tests.

### Task 4: Align Single Line UI, Review audit, and CSP

**Files:** modify `public/workflows.js`, Single Line task UI files, `review-api.mjs`, `worker.mjs`; add or modify focused UI/API tests and a migration only if structured audit persistence requires it.

**Interfaces:** Video-required cards link to the canonical `/review.html` scope; ordinary inline submissions keep existing handlers. Review return sends a structured root reference.

- [ ] Write failing tests for canonical Review routing and review-only media CSP.
- [ ] Write a failing API/DB assertion that the selected root comment survives as structured audit data without altering reason text.
- [ ] Implement the minimum UI/API/SQL changes and retain current source permission checks.
- [ ] Run workflow UI, review integration, deployment bundle, and CSP tests.

### Task 5: Make the Local UAT bootstrap isolated and reproducible

**Files:** modify `tools/seed-local.mjs` or add a scoped bootstrap; create a local runner under `tools/`; update `.dev.vars.example` and README without secrets.

**Interfaces:** Production Line `56420`, Hub `56419`, dependencies `56421-56431`; two bound source users and one unbound denial identity.

- [ ] Write a failing self-check for configured loopback ports/project id and setup-key digest.
- [ ] Parameterize the seed/bootstrap instead of hardcoding `55321`; refuse non-loopback and occupied foreign projects.
- [ ] Start the isolated database/Worker/media agent and emit only URLs, usernames, and safe setup instructions.
- [ ] Verify seeded authenticated sessions, Storage, workflow fixtures, and process restart.

### Task 6: Package, integrate with Hub, and verify normal entry points

**Files:** modify `tools/bundle-planner-deployment.mjs`; update architecture/release evidence docs. Hub files are owned by the Hub project and are not edited here.

**Interfaces:** Hub consumes the finalized `/api/hub/tasks` contract with one backend bearer per source identity and suppresses `PL-201`/`PL-202` fixtures when configured.

- [ ] Add the new Worker module to the connector bundle and run a dry local bundle/import check.
- [ ] Send the finalized contract, env names, bootstrap command, URLs, and mock identity mapping to the Hub owner.
- [ ] Run `npm test` and all focused local integration checkers; record exact counts and failures.
- [ ] Use Codex Browser on the normal Production Line and Hub origins for list/open/reassign/checklist/source completion, workflow/KPI, Planner restart, and Review poster/media/denial.
- [ ] Document simulated evidence and the remaining Hosted/Prod gates; do not claim deferred Hold/Drive/real soak work.
