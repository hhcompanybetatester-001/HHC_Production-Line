# Production Workflow Evidence Events for HR Design

วันที่ 1 ธันวาคม 2569

## Intent

Production Line must preserve a minimal authoritative timeline for the real workflow actions that can later support HR KPI reporting. Production Line owns work, assignments, submissions, review decisions, and their evidence. HR owns employee identity/lifecycle and any HR-side KPI interpretation. This change does not score, rank, pay, penalize, or take action against an employee.

The production release is `hhcadmin/HHC_Production-Line` `ea7b3d0d961d212550566fd3fd675c04769d70c0`, whose deterministic local package is `15d5abd9eba4877f0e5aa4e82dca6af8ef26b125`. The current live source is Supabase `uvsdnfwceggaoutelsuf`; Central HHC Prod is `oxqbyzzojmkoytvkafsp`. The live source has Planner/check/task history but no workflow projects, workflow events, or submissions. Integration owns the staged legacy import and its delta; this change does not create a second importer.

## Source semantics already implemented

- `action=create` creates a draft project. It is not confirmation that work has started.
- `action=start` is the explicit confirmation of the baseline plan. It records `started`, assigns the first eligible stage, and sets its database `available_at`.
- A published workflow template and release can be copied into a project draft. The copied project preserves `template_source.id` and `template_source.release`; starting the project freezes that source in its baseline.
- An assignment becomes available through `assigned` at start or `handoff` after the required reviewers approve a predecessor. Dependency-mode workflows can unlock more than one downstream stage.
- There is no separate source action or timestamp for opening, accepting, or reading a work assignment. Hub task availability is a projection of `available_at`; notifications are generated notices, not read receipts.
- `action=submit` is the only contributor submission. The UI labels revision 1 “ส่งงาน” and later revisions “ส่งฉบับแก้ไข”. The same transaction creates a submission UUID, revision number, review round UUID, immutable review slot identities, and `submitted_at/opened_at` from `statement_timestamp()`.
- The submitter sends to every required reviewer slot captured at that time. Each slot is a distinct review task. Replacing a pending reviewer is an explicit `reviewer_replaced` action with old and new recipient identities and a database timestamp.
- `action=decide` supports only `approve` and `return`. Every reviewer decision has its own reviewer actor, slot, round, revision, and server timestamp. `return` closes the round and moves the stage back to `assigned`; the next successful submit creates a new revision. The source has no terminal work-reject action.
- The last required approval emits `handoff` for newly available downstream work or `closed` for the project. The source does not emit a separate `stage_approved` event, so the contract must not invent one.
- `task_check_event`, general tasks, extension decisions, and Planner edits are separate sources and are not submission/review actions in this contract.

The source therefore distinguishes planner, contributor, and reviewer workflow roles. It does not label those roles “Creative Lead” or “Team Lead”. HR/domain mapping may map two different people to those business responsibilities, but the PL event must preserve the actual source actor/recipient instead of merging them.

## Approaches considered

### Worker sends to HR after the response

Rejected. A crash or lost response can commit work without committing HR evidence. A retry would need another durable outbox and reconciliation path.

### HR reads the existing workflow JSON or KPI export

Rejected. Runtime JSON, titles, bodies, reasons, links, artifacts, and names exceed HR's least-privilege need. The current admin KPI export also joins mutable project state and is not an HR receipt contract.

### Capture from `workflow_project` after every runtime update

Rejected for the expanded timeline. It can reconstruct submissions but does not cover draft creation, plan confirmation, or every atomic review/assignment event without duplicating workflow logic.

### Project a sanitized private outbox from `workflow_event` (chosen)

An `AFTER INSERT` trigger on `uat_private.workflow_event` writes one or more immutable, sanitized evidence rows in the same transaction. The source event already has a stable UUID, per-project sequence, actor UUID, and database timestamp. Its whitelisted detail IDs plus the project's frozen config/plan are sufficient to record recipients without reading submission bodies or review reasons.

One source `submitted` event creates a `work_submitted` evidence row and one `review_assigned` row per captured review slot. A source `returned` event creates the returner's `review_decided` row plus a `review_cancelled` row for every other slot that was still pending in the persisted round. Every other supported source event creates one evidence row. Every outbox row receives its own stable UUID and is uniquely keyed by `(source_event_id, source_ordinal)`. Retry of the original command does not create a second source event, and replay of the projector cannot duplicate evidence.

The projector does not need to read the just-mutated runtime. `workflow_event.detail` already carries the stage, submission, round, slot, decision source type, and assignment/replacement IDs needed for its event. Frozen `config/plan` supplies template and assignment identities. For a submission, the plan's ordered reviewer slots are the same slots used by `wf_submit`; prior committed evidence supplies `previous_submission_id` and `first_submitted_at`. For a return, the previously persisted current round identifies which other slots were still pending and must be cancelled. This avoids the known stale-runtime ordering problem.

HR owns its private `hhc_hr` landing, receipt, employee mapping, and projection. It consumes by evidence `event_id`, never by `max(seq)` or timestamp. A source event and all its evidence rows commit or roll back together. HR-side unknown mappings remain pending and must not block normal PL use.

## Database design

Production Line owns these private objects:

- `uat_private.workflow_evidence_source`: one migration-created row. PostgreSQL generates the immutable `source_instance` UUID when the migration is applied, so the installed database has a real technical identity without guessing an HR tenant or copying a company identifier. `tenant_id` remains nullable until Integration verifies the HR binding. Timezone is `Asia/Bangkok`.
- `uat_private.workflow_template_stage_instance`: private server-issued mappings from each materialized project stage UUID to `template_id:release:stage-position`. The template apply RPC creates this mapping; draft validation rejects a swapped/forged key while allowing stage reorder that preserves the issued UUID/key pair. Ad-hoc stages have no key and remain an unknown classification.
- `uat_private.workflow_evidence_event`: append-only outbox rows.
- `uat_private.capture_workflow_evidence_events()`: a trigger projector that accepts only supported source event types and copies only whitelisted identifiers/timestamps.
- `capture_workflow_evidence_events`: `AFTER INSERT` trigger on `uat_private.workflow_event`.

Event schema version 1 contains:

- identity/provenance: `event_id`, `source_event_id`, `source_event_seq`, `source_ordinal`, `schema_version=1`, `event_type`, `source_event_type`, `source_app=production_line`, nullable `tenant_id`, `source_instance`, `source_timezone`
- scope: `project_id`, nullable `stage_id`, `task_kind`, `task_key`, nullable `template_id`, nullable `template_release`, nullable `template_stage_key`
- people at that time: `actor_id`, `actor_workflow_role`, nullable `recipient_id`, nullable `recipient_workflow_role`, nullable `previous_recipient_id`
- work/review linkage: nullable `submission_id`, `previous_submission_id`, `revision`, `first_submitted_at`, `review_round_id`, `review_slot_id`, and `review_decision`
- time: `occurred_at` and `created_at`, both `timestamptz`

Supported `event_type` values are:

- `project_draft_created` from source `created`
- `project_confirmed` from source `started`
- `work_assigned` from source `assigned` or `handoff`
- `work_submitted` and one `review_assigned` per review slot from source `submitted`
- `review_reassigned` from source `reviewer_replaced`
- `review_decided` with `review_decision=approve|return` from source `review_approved|returned`
- `review_cancelled` for each still-pending sibling slot closed by source `returned`
- `project_closed` from source `closed`

`task_key` uses the same source identities as Hub: `workflow:work:<project>:<stage>` and `workflow:review:<round>:<slot>`. It is a scoped technical key, not a title or employee key. Project-level evidence has both `task_kind` and `task_key` null. `source_event_seq` is retained only for within-project display/audit; consumers must not use it as a cross-project checkpoint.

The canonical event matrix is:

| event type | actor role | recipient role | task kind | required linkage |
| --- | --- | --- | --- | --- |
| `project_draft_created` | `planner` | null | null | project; optional template |
| `project_confirmed` | `planner` | null | null | project; optional template |
| `work_assigned` from `assigned` | `planner` | `contributor` | `work` | stage + recipient |
| `work_assigned` from `handoff` | `reviewer` | `contributor` | `work` | stage + recipient |
| `work_submitted` | `contributor` | null | `work` | submission + revision + round |
| `review_assigned` | `contributor` | `reviewer` | `review` | submission + revision + round + slot + recipient |
| `review_reassigned` | `planner` | `reviewer` | `review` | submission + round + slot + previous/new recipient |
| `review_decided` | `reviewer` | `contributor` | `review` | submission + revision + round + slot + decision |
| `review_cancelled` | `reviewer` | `reviewer` | `review` | submission + revision + round + cancelled slot/recipient |
| `project_closed` | `reviewer` | null | null | project + final stage/submission linkage where present |

`template_id/release` and the server-issued `template_stage_key` are copied when a project was instantiated from a template; the key is stable across project instances while `stage_id` stays project-specific. A manually authored stage has a null key and is reported as unknown rather than classified from its title/text. Submission/review rows carry the matching submission revision. Only `work_submitted` requires `previous_submission_id` and `first_submitted_at`; revision 1 has a null previous ID and its own time as the first time. If the migration is installed between revisions, the projector uses the proven prior submission UUID/time already persisted in the pre-command stage runtime; missing evidence remains null rather than being invented.

The event does not contain employee names, project/stage/template titles, bodies, links, artifacts, review comments/reasons, notification status, scores, credentials, sessions, passwords, or permissions.

## Timing and interpretation

All authoritative action times are database `timestamptz` values in UTC; UI/report display uses `Asia/Bangkok`.

- Assignment-to-submit elapsed time is the wall-clock difference from `work_assigned` (or the prior `review_decided=return`) to `work_submitted`.
- Review waiting/response elapsed time is the wall-clock difference from `review_assigned` (or `review_reassigned` for the replacement) to that slot's `review_decided`.
- A revision count is the source revision number; rework count is `max(revision-1,0)` only where a preceding source return exists.
- These elapsed values are not proof of active working hours. They include off-hours and waiting unless a later HR policy explicitly transforms them.
- Missing legacy events/timestamps remain unknown. The importer must not synthesize them from row order, names, or current state.

## Identity and HR contract

HR remains the authority for `(tenantId, employeeId)` and employee lifecycle. PL identifies `source_app + source_instance + actor_id/recipient_id`. HR resolves those tuples through explicit tenant/source/employee mappings. An unknown tenant or actor remains pending and unresolved; neither side invents an employee, name, time, or score.

A later verified source-to-tenant binding may be written only by a controlled Integration migration/DB-owner update to `workflow_evidence_source`; future PL events snapshot it while previously captured immutable rows remain null. HR's source mapping applies that verified binding to both old pending and new receipts. Application roles cannot edit it.

HR gets no general read grant on `workflow_project`, `workflow_event`, runtime JSON, evidence, or the PL outbox. Both PL tables have RLS enabled and all public, `anon`, `authenticated`, and `service_role` privileges revoked. During coordinated Central Prod installation, HR attaches an `AFTER INSERT` trigger owned by the trusted database owner to insert idempotently into its private `hhc_hr` landing/receipt. HR reconciliation runs through a private DB-owner/`security definer` function and anti-joins stable `event_id`; it is not an application-role SELECT grant. The exact HR landing/function names remain HR-owned and do not change the PL schema contract.

## Local and release behavior

Local migrations create a database-generated source identity with no HR tenant binding. Tests use normal `uat_workflow_command` actions rather than inserting evidence rows. They cover draft versus confirmation, assignment, first submit without a tenant, per-reviewer delivery, approval, mandatory return/resubmission linkage, reviewer replacement, exact retry, concurrent projects, receiver-trigger rollback, and direct read denial.

The Production package builder must include the ordered migration. Integration applies the PL migration and HR receiver in a controlled order, reads the generated source instance, binds a verified HR tenant when available, and tests duplicate/readback/rollback. Missing HR tenant/employee mappings hold the HR receipt/projection as pending; they do not block or change normal PL transactions. This task does not apply a cloud migration, switch the live source, grant employee access, or deploy the Worker.

## Existing-app delta

The current live source has no workflow events or submissions, so there is no historical workflow timeline to backfill. Integration continues to import and reconcile Planner/check/task history separately. If workflow actions become active on the old source before Central HHC Prod cutover, that requires a separately approved cross-project outbox/ACK rollout; this design does not silently create two active workflow writers.

## Acceptance

- Normal create and start actions produce distinct draft-created and confirmed evidence; confirmation captures the template release when present.
- Starting/handoff creates exactly one work assignment per newly available stage with the actual recipient and source task key.
- A normal first submit succeeds with `tenant_id` null, creates one work submission and one review assignment per required reviewer, and preserves actor/recipient/stage/submission/round/slot/server time.
- A return cancels every still-pending sibling review assignment, and a later resubmission links the real review decision to the revision chain and preserves the first submission time. No duration is labelled active work time.
- Each reviewer approval/return stays separate. The final approval's existing handoff/close event remains the only evidence of downstream availability/final closure.
- Reviewer replacement records old and new recipients without duplicating the review task. Dependency-mode unlocks create one source `handoff` and one work assignment evidence row per newly available stage.
- Exact request retry creates no duplicate. Concurrent projects are both present without relying on sequence or timestamp order.
- A deliberately failing HR-style receiver trigger rolls back workflow, source event, and evidence together; unresolved HR mapping itself does not fail PL.
- Authenticated application users cannot read or mutate source/outbox tables directly.
- Draft saves, notification generation, task checks, and unrelated Planner events create no workflow evidence event.
- The generated Production package contains the migration and existing tests remain green.
