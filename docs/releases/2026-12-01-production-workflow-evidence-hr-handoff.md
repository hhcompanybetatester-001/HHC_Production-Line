# Production workflow evidence → HR handoff

วันที่ 1 ธันวาคม 2569

## Outcome and ownership

Production Line now captures an immutable, minimal workflow evidence outbox in
the same database transaction as each authoritative workflow action. It does
not calculate a KPI score, pay, penalty, rank, or employee action. Production
Line owns the work/action evidence; HR owns employee identity, lifecycle,
source-to-tenant mapping, and any later KPI interpretation.

Integration remains the only publisher. This branch did not switch the legacy
source, change a real employee's access, deploy a Worker, or run a second legacy
importer.

## Verified targets and provenance

- Production source repository: private `hhcadmin/HHC_Production-Line`.
- Reviewed upstream production reference: `ea7b3d0d961d212550566fd3fd675c04769d70c0`.
- Deterministic package base used for this work:
  `15d5abd9eba4877f0e5aa4e82dca6af8ef26b125`.
- Evidence source commit: `dbb035c`.
- Frozen generated package commit: `7deee4b`.
- Package source baseline: `0cad3bdff14412a89d769aa2c671ab7303479b39`.
- Package source archive SHA-256:
  `06eafa51dca1011f24936310cc0a6f635a266d303caaf70c9214b65e50251b0c`.
- Legacy live source Supabase: `uvsdnfwceggaoutelsuf`.
- Verified legacy live HTTPS origin:
  `https://hhc-production-line-prod.hhcompanybetatester.workers.dev`.
- Central HHC Prod Supabase: `oxqbyzzojmkoytvkafsp`.
- Release target HTTPS origin:
  `https://hhc-production-line.hhc-admin.workers.dev`.
- Frozen phases 1–43 manifest-identity fingerprint:
  `81fbf0becfce7540845fe326d907d9b56ca28f875ff3519aca86e5c070077fdb`.

Integration applied phase 44 to Central HHC Prod at 16:34 ICT and committed the
actual SQL in private `HHC_SQL-Database` commit
`eb489e4748a36e4424c8b8afa57591929dd6d17b`. No Worker redeploy was needed or
performed for this SQL-only release.

## Exact source and generated SQL

- Source migration:
  `supabase/migrations/20261201090034_workflow_evidence_events.sql`
  - source SHA-256:
    `76020b86c6c36fe1b8a8642842868e2418ca82f462a81dc3c97d5b1dc794610b`
- Generated Product phase 44:
  `release/production/generated/HHC_SQL-Database/supabase/migrations/20261201090034_production_line_041.sql`
  - artifact SHA-256:
    `5a7a132367c3c2196038e1ca8004d9d42dcccae470851387c1de2381a107ea9c`
  - content SHA-256:
    `e738e5d7814e272e9d454da03d7b5ccc8f4f6ef7e26b4959d9eed71d894b1d15`
  - phase receipt SHA-256:
    `23568eea3686cc0bc1ac57a4e6b12d42d6f310b290e97860e21ffce7de5f1a59`
  - phase ID:
    `c844c9322334b19674322053e513046d5d12ab06db802662c3669d39528cbfda`

The complete mirror list from `15d5abd..7deee4b` is:

- design/plan: the two `2026-12-01` documents under
  `docs/superpowers/specs/` and `docs/superpowers/plans/`;
- source SQL: `20261201090034_workflow_evidence_events.sql`;
- source tests: `tests/workflow-evidence-events.test.mjs` plus the three updated
  Production release/phase tests;
- release tooling: `tools/build-production-release.mjs` and
  `tools/verify-production-release.mjs`;
- release inputs/artifacts: `release/production/DEPLOYMENT.md`, generated
  deployment copy, manifest, deployment ledger, and phase 44 SQL.

## Legacy/import and cutover boundary

Count-only inspection found no legacy workflow projects, workflow events, or
workflow submissions to backfill. The legacy source does contain Planner,
check, and task history. Integration owns that business snapshot/import and its
delta; this release does not duplicate it and does not synthesize old workflow
times, actors, revisions, names, or scores.

The old application remains authoritative until Integration makes an explicit
cutover decision. If real workflow actions start on the old source before
cutover, pause and choose either a separately approved durable old-source
outbox/ACK/reconciliation path or a controlled primary-source switch. Never run
two uncoordinated workflow writers or advance a cross-project checkpoint by
`max(seq)`/timestamp.

## Schema-qualified contract v1

PL-owned private objects are:

- `uat_private.workflow_evidence_source`;
- `uat_private.workflow_template_stage_instance`;
- `uat_private.workflow_evidence_event`;
- `uat_private.capture_workflow_evidence_events()`;
- trigger `capture_workflow_evidence_events` on
  `uat_private.workflow_event`.

`uat_private.workflow_evidence_event` schema version 1 contains only:

- provenance: `event_id`, `source_event_id`, `source_event_seq`,
  `source_ordinal`, `schema_version`, `event_type`, `source_event_type`,
  `source_app`, nullable `tenant_id`, `source_instance`, `source_timezone`;
- scope: `project_id`, nullable `stage_id`, `task_kind`, `task_key`, nullable
  `template_id`, `template_release`, `template_stage_key`;
- identity at action time: `actor_id`, `actor_workflow_role`, nullable
  `recipient_id`, `recipient_workflow_role`, `previous_recipient_id`;
- linkage: nullable `submission_id`, `previous_submission_id`, `revision`,
  `first_submitted_at`, `review_round_id`, `review_slot_id`,
  `review_decision`;
- time: `occurred_at` and `created_at`, both `timestamptz`.

Supported `event_type` values are `project_draft_created`,
`project_confirmed`, `work_assigned`, `work_submitted`, `review_assigned`,
`review_reassigned`, `review_decided`, `review_cancelled`, and
`project_closed`. Review decisions are only `approve` or `return`; the source
does not currently implement terminal work reject or an `advise` decision.

Each row has a stable source event plus ordinal, and every HR receiver must be
idempotent on evidence `event_id`. `source_event_seq` is for within-project
display/audit only and is not a cross-project commit checkpoint. Times are
stored as UTC `timestamptz`; presentation uses `Asia/Bangkok`.

Template classification is accepted only from a server-issued project-stage ↔
template-stage mapping. Ad-hoc or unproven stages remain unknown and are never
classified from titles or text.

## Data and rights boundary

Allowed fields are the technical identifiers, role snapshots, revision/round
linkage, provenance, and server/database times listed above.

The contract excludes employee names, emails, project/stage/template titles,
bodies, links, files, artifacts, comments, return reasons, notification/read
state, credentials, sessions, passwords, permissions, and KPI scores.

All three PL tables use RLS and revoke all privileges from `public`, `anon`,
`authenticated`, and `service_role`. HR gets no general `SELECT` on workflow,
runtime JSON, source events, or the PL outbox. HR receives through its own
private `hhc_hr` landing/receipt trigger and DB-owner reconciliation function.
Unknown tenant/employee mappings stay pending; they do not create an HR account,
grant access, or block the PL action.

## Local acceptance evidence

Shared Local UAT root: `http://127.0.0.1:56440`. The fixture was not reset.
Synthetic role labels were:

- `ADMIN`: Creative Lead/planner for the current legacy authorization model;
- `A` / `hub-uat-a`: Plot contributor;
- `B` / `hub-uat-b`: Team Lead/reviewer.

Independent Codex Browser acceptance completed the normal UI flow: confirm
project → contributor submit revision 1 → reviewer return with a reason →
contributor submit revision 2 → reviewer approve and close. Owner-side aggregate
SQL found 10 unique v1 evidence rows for the synthetic acceptance project,
covering draft/confirm/assignment, both submission/review assignments, both
review decisions, and close. No credentials, reason text, or employee data were
copied into this document.

Native database regressions additionally prove wrong-role/direct authenticated
read denial, first/revision linkage, retry, two concurrent projects, receiver
rollback, reviewer replacement, sibling cancellation on return, template-stage
anti-swap, and post-install revision upgrade behavior. The focused release
suite passed 24/24; the focused workflow suite passed 68/68 before packaging.

## HR attach and enable sequence

1. Reconcile Product receipts 2–43 and apply only phase 44. Verify its receipt
   with the exact ledger `postconditionSql`.
2. As DB owner, read the generated `source_instance`. Do not invent a tenant
   UUID or derive one from an email/company name.
3. HR installs its private `hhc_hr` landing, idempotent receipt function,
   source mapping, and attach/reconcile trigger against the exact v1 contract.
   No HR/master foreign key is required up front.
4. If a verified tenant mapping exists, bind it through one controlled
   Integration migration/update. If it does not, keep HR attribution pending;
   PL capture remains active and normal submission remains available.
5. Run one normal source action and verify same-transaction landing/readback,
   duplicate rejection/idempotency, unknown mapping hold, and receiver failure
   rollback. Reconcile by stable `event_id`, not a maximum sequence.

## Application enablement

`wrangler.production.jsonc` has `WORKFLOWS_ENABLED=true`,
`REVIEW_ENABLED=false`, and `HUB_SOURCE_API_ENABLED=false`. Text Plot workflow
does not need the media Review feature. Hub My Tasks must not be described as
available until Integration installs a private per-user backend binding to
`https://hhc-production-line.hhc-admin.workers.dev`, then explicitly enables
`HUB_SOURCE_API_ENABLED` in a reviewed Worker release. The Hub backend forwards
the same employee's source bearer; the browser never receives it. Launch
redemption revalidates an existing normal PL session for the same actor and
must not create, upgrade, or silently switch a session.

## Failure and rollback behavior

- If phase 44 fails, its transaction rolls back the schema change, receipt-range
  extension, and receipt together. Do not infer success from elapsed time.
- After phase 44 succeeds, do not delete or rewrite evidence as rollback. Keep
  the source outbox authoritative and repair/reconcile the private HR receiver.
- A failing attached receiver deliberately rolls back the source action. If the
  HR receiver itself causes an outage, Integration/HR may detach or disable that
  receiver in a reviewed DB-owner change while retaining PL capture, then
  reconcile missed HR receipts from stable evidence IDs before reattaching.
- Missing tenant/employee mapping is not a receiver error and must not block PL.
- Do not switch the legacy source or deploy the Worker as an automatic SQL
  rollback step.

## Separate employee-access release

The current workflow source still sets `can_create` and permits create/template
apply only for `system_role in ('admin','co_admin')`. Existing `assign_tasks`
and `planner_admin` entitlements do not grant safe workflow planning. Therefore
a real Creative Lead must not be promoted to application admin merely to create
workflows.

The approved next release is a distinct `workflow_planner` entitlement managed
through Admin Console. It will allow creation and planning only for projects
owned by that employee and use of current published templates, while denying
global workflow defaults, template authoring/publishing, account management,
unowned-project planning, and other admin surfaces. Revoke must affect an
existing session on its next source request. This access release is not phase
41, is not required to keep phase 41 capture installed, and grants no real
employee access until separately reviewed and enabled.
