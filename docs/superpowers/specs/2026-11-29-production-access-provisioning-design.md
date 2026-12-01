# Production Line Access Provisioning Design

**Date:** 2026-11-29
**Baseline:** `c2bd566`
**Scope:** isolated Local UAT with synthetic identities only

## Outcome

Hamhang Hub Admin Console becomes the only human channel for granting or revoking Production Line application access, administrative role, Planner access, Planner tabs, and general-task assignment authority. Production Line remains the source of truth: it stores the effective access state, applies every business authorization check, returns fresh readback, and records immutable command receipts and audit events.

Business assignment stays in Production Line. General-task assignees, Planner clip/work assignees, Workflow stage assignees, current review slots, approve/return decisions, extension requests, checklists, and Review evidence are not provisioning entitlements.

## Current authorization model

The effective employee authorization record is `public.uat_members`:

- `active`: application access.
- `system_role`: `user`, `co_admin`, or protected break-glass `admin`.
- `planner_role`: `none`, `team`, or `admin`.
- `planner_tabs`: exact existing codes `l,c,s,d,w,e,ec,k,tm`.
- `planner_person_id`: source-owned row-scope binding; not a free-form Hub entitlement.
- `can_assign_tasks`: direct general-task assignment grant. Admin and Co-Admin inherit this authority.

`system_role=admin` is never provisionable and is never mapped to a Hub employee. Team groups remain directory filters, not authorization scopes. Review/KPI permissions continue to derive from tab `w` plus source project ownership, assignment, current reviewer slot, maker-checker, and workflow state.

## Catalog

`GET /api/access-provisioning/catalog` returns `applicationId: "production"`, `assignmentModel: "multi_entitlement"`, capabilities `read_actual`, `assign_role`, `revoke_role`, and `managed_mode_enforced`, and these source-approved keys. The last capability is returned only after the database independently authenticates the connector and confirms managed mode; an unmanaged, mismatched, malformed, or unavailable status returns `503` and no catalog.

| Key | Meaning | Risk |
| --- | --- | --- |
| `access` | Active Production Line account | sensitive |
| `co_admin` | Source Co-Admin; primary Admin excluded | privileged |
| `planner_access` | Planner role `team` or `admin` | sensitive |
| `planner_admin` | Planner role `admin`; implies Planner access | privileged |
| `assign_tasks` | Effective ability to assign general tasks | sensitive |
| `planner_tab_l` | List | standard |
| `planner_tab_c` | Calendar | standard |
| `planner_tab_s` | Monthly summary | standard |
| `planner_tab_d` | Completed work | standard |
| `planner_tab_w` | Work, Workflow, Review eligibility | sensitive |
| `planner_tab_e` | Edit plan | sensitive |
| `planner_tab_ec` | Edit calendar | sensitive |
| `planner_tab_k` | Team KPI | sensitive |
| `planner_tab_tm` | All-team directory | sensitive |

Identity readback reports effective entitlements. Therefore `planner_admin` also reports `planner_access`, and Co-Admin reports `assign_tasks`. A request to revoke an inherited entitlement fails with `422 entitlement_inherited` until its parent role is revoked; it never reports a false successful revoke.

## Wire contract and errors

All three endpoints require the dedicated backend bearer in `ACCESS_PROVISIONING_TOKEN`. The browser never receives it. Worker comparison uses SHA-256 plus `crypto.subtle.timingSafeEqual`; Postgres independently verifies the same credential through a custom header against a stored SHA-256 digest.

- `GET /api/access-provisioning/catalog`
- `GET /api/access-provisioning/identities/:encodedExternalSubject`
- `POST /api/access-provisioning/commands` with `{type, externalSubject, role, expectedVersion}` and `Idempotency-Key`

Responses always use `Cache-Control: no-store`. The source returns `401` for missing/invalid service authentication, `403` for unmapped/protected identities, `404` for a syntactically valid unknown mapping, `409` for stale `expectedVersion` or idempotency-key reuse with a different command, `422` for invalid/unsupported/dependency-conflicting commands, and `503` when managed mode cannot reach its authoritative store. No simulated success or cached fallback is permitted.

`sourceVersion` is an opaque decimal string backed by a per-mapping monotonic bigint. Every changed command increments it. A first no-op command records an `already_applied` receipt without incrementing it. An exact retry returns the original receipt even if later commands advanced the identity version.

## Persistence and transaction boundaries

Migration `20261129093000_uat_access_provisioning.sql` adds private tables:

- configuration: managed-mode switch and credential digest;
- external-subject mapping: stable opaque subject to `uat_members.user_id` plus source version;
- receipt: digest of idempotency key, command fingerprint, outcome, receipt UUID, version;
- append-only audit event: actor `hub`, subject mapping, before/after entitlement snapshots, receipt, time.

The provisioning RPC takes the same account-control advisory lock as legacy updates, locks the mapping/member row, checks the version, applies one entitlement, records receipt/audit, and returns fresh effective readback in one transaction. Raw bearer values, external credentials, browser tokens, and passwords are never stored in receipts, responses, or logs.

When `access` is revoked, shared Supabase Auth sessions remain owned by Auth and are not deleted by Production Line. The membership change is effective on the next source action because existing SQL guards re-read `uat_members`; Worker also disconnects the user's Product sync sockets after a changed command. This preserves sessions used by other HHC applications without extending Product access. Pre-issued Review Media Agent playback/download tickets retain their existing maximum five-minute capability lifetime; no new ticket can be issued after source access is lost. This bounded limitation is disclosed rather than represented as immediate media-ticket revocation.

## Managed-mode closure

The database configuration defaults to unmanaged in the migration. Only the isolated bootstrap enables it, seeds synthetic mappings, and installs the token digest. This prevents a future migration application from silently changing hosted or existing UAT behavior.

While managed mode is enabled:

- `PUT /api/admin/users`, `PUT /api/admin/users/bulk`, and `POST /api/admin/users` fail closed with `403 access_managed_by_hub`.
- Admin UI hides account creation, single-user role/status/person/tab editors, and bulk access controls, and shows a Thai Hub-managed notice.
- Local UAT retains its password/PIN recovery fixtures. The Production overlay removes Product-owned password mutation, activation/reset/history RPCs and the Auth password trigger; Supabase Auth owns password recovery. Production logout clears only the Product cookie and Product sync sockets.
- Team-group editing remains a business directory operation.
- Database wrappers reject direct authenticated calls to `uat_admin_update_user`, `uat_admin_bulk_planner_access`, `uat_account_creation_check`, and account registration when managed mode is on. Provisioning uses a separate secret-authenticated RPC, so connector outage cannot reopen the legacy path.

The protected primary Admin remains unchanged and outside employee provisioning because it is the source break-glass identity, not an ordinary employee role. Managed mode still blocks that Admin, every Co-Admin, and every other human from changing employee access in Production Line. The provisioning bearer is a separate backend integration credential represented in Postgres only by its digest; it is not an employee service principal and grants no interactive session. Soft deletion is not used for ordinary revocation; `access` only suspends/reactivates the membership and preserves history. No project ownership transfer or business-assignment migration is added.

## File architecture

- `access-provisioning-api.mjs`: contract validation, bounded body parsing, bearer authentication, PostgREST calls, response/error mapping; no browser session logic.
- `worker.mjs`: route composition before browser-origin/session checks, sync disconnect after changed access, managed-mode API gating, `/api/me` UI capability flag.
- `supabase/migrations/20261129093000_uat_access_provisioning.sql`: authoritative mapping/version/idempotency/audit, effective entitlement projection, transactional command, legacy DB guards.
- `public/admin.js` and `public/admin.html`: managed notice and removal of legacy human access editors, while preserving identity recovery and team-group workflows.
- `tools/hub-local-uat.mjs`: explicit isolated profile only: Worker `127.0.0.1:56533`, Supabase API/DB/shadow `56541/56542/56543`, inspector `56544`; secret files remain ignored.
- `tools/check-access-provisioning-uat.mjs`: non-mutating normal service-route contract and idempotency readiness check.
- `tools/check-access-provisioning-live-uat.mjs`: explicit reversible same-session revoke, version-conflict, task cleanup, and restart fingerprint acceptance using synthetic identities.
- tests: API contract/security, SQL concurrency/idempotency/legacy denial, Admin UI managed state, bootstrap isolation, and real action revocation.

## Acceptance

1. Catalog and identity readback match the actual source record and never expose a secret.
2. Expected-version conflict, idempotent retry after later changes, fingerprint conflict, unknown/protected mapping, and source outage behave as specified.
3. Legacy Worker and direct RPC grant/revoke routes remain closed in managed mode, including when the Hub connector is unavailable.
4. An already signed-in synthetic user can perform an allowed native action; after scope revoke the next Product request is denied while the shared Supabase Auth session remains available to other applications.
5. General task, Planner assignment, Workflow review/approval, maker-checker, checklist, and Review authorization rules remain source-owned.
6. Fresh and incremental schema tests, focused tests, full `npm test`, isolated local restart/readback, and Codex Browser checks all pass.
