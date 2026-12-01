# Production Line Access Provisioning Implementation Plan

> Execute in the isolated `production-line-access-provisioning-uat` worktree only. Do not modify or stop the serving `c2bd566` UAT stack.

**Goal:** Make Hub Admin Console the sole human access-management channel for Production Line Local UAT while preserving source-owned business authorization.

**Architecture:** A dedicated Worker API authenticates Hub's backend bearer and calls secret-authenticated Postgres RPCs. Private SQL tables own stable subject mapping, versioning, idempotency, immutable audit, and transactional entitlement changes. A DB-backed managed switch closes legacy UI/Worker/RPC paths; the isolated bootstrap alone enables it.

**Stack:** Cloudflare Worker/Wrangler, Supabase Postgres/Auth/PostgREST, vanilla browser UI, Node test runner, isolated Supabase Docker stack.

---

### Task 1: Lock contract behavior with failing Worker tests

**Files:**
- Create: `tests/access-provisioning-api.test.mjs`
- Create: `access-provisioning-api.mjs`
- Modify: `worker.mjs`

Write tests first for catalog, auth, bounded JSON, exact path decoding, expectedVersion/idempotency validation, status mapping, no secret leakage, and routing before browser session/origin enforcement. Confirm RED, implement the smallest handler and Worker composition, then confirm GREEN.

### Task 2: Lock authoritative SQL behavior with failing database tests

**Files:**
- Create: `tests/access-provisioning-db.test.mjs`
- Create: `supabase/migrations/20261129093000_uat_access_provisioning.sql`

Test fresh migration and upgrade from `c2bd566`: effective catalog projection, protected/unmapped subject denial, per-identity version precondition, changed/no-op commands, exact idempotent retry after a later command, reused-key fingerprint conflict, inherited entitlement rejection, append-only audit, immediate Product denial without deleting shared Auth sessions, and direct legacy RPC denial only in managed mode. Confirm each test fails for the expected reason before implementing SQL.

### Task 3: Close legacy human mutation without closing business work

**Files:**
- Modify: `worker.mjs`
- Modify: `public/admin.js`
- Modify: `public/admin.html`
- Modify: `tests/worker.test.mjs`
- Create: `tests/access-provisioning-admin-ui.test.mjs`

Test managed-mode denial for single/bulk/create routes, UI notice and hidden controls, retained password recovery, retained team-group controls, and unchanged unmanaged behavior. Add `/api/me` managed capability, fail-closed route guards, and the UI branch. Run Worker/UI tests and existing account/bulk tests.

### Task 4: Add isolated bootstrap profile and synthetic mappings

**Files:**
- Modify: `tools/hub-local-uat.mjs`
- Modify: `tests/hub-local-uat.test.mjs`
- Create: `tools/check-access-provisioning-uat.mjs`
- Modify: `package.json`
- Modify: `docs/hub-local-uat.md`

Test the only new allowed tuple: database base `56540`, Worker `56533`, API `56541`, DB `56542`, shadow `56543`, inspector `56544`. Bootstrap generates a dedicated secret, stores only its digest in the isolated DB, seeds stable synthetic Hub subjects, writes secrets only to ignored files, and preserves all old profiles. Add an automated service-route check without printing credentials.

### Task 5: Prove revocation through actual source actions

**Files:**
- Modify: `tests/access-provisioning-db.test.mjs`
- Modify: `tools/check-access-provisioning-uat.mjs`
- Create: `tools/check-access-provisioning-live-uat.mjs`
- Create: `tests/check-access-provisioning-live-uat.test.mjs`
- Modify: `docs/hub-local-uat.md`
- Modify: `package.json`

With one retained browser/session identity, prove Planner action succeeds before a relevant entitlement revoke and fails after it. Prove general-task assignment remains business-owned, reviewer/approver maker-checker still applies, and access revoke invalidates the existing source session. Restart the isolated stack and confirm mapping, entitlements, versions, and receipts persist.

### Task 6: Full verification and handoff

Run focused tests, `npm test`, the isolated database/Worker check, listener/publication checks, and Codex Browser against the normal UI entry. Inspect `git diff --check`, status, and secret/log output. Request independent code review, resolve findings, rerun the full suite, commit, and send Integration the SHA, checkout, non-secret env names, launcher commands, exact origin, catalog, supported/unsupported scopes, and disclosed five-minute media-ticket limitation.
