# Production Line workflow evidence v2

Status: source contract frozen for coordinated HR receiver work. The Production
Line migration is `supabase/migrations/20261202090100_workflow_evidence_events_v2.sql`.
It is additive to phase 041 and does not grant an application or HR role direct
table access.

## Physical source and delivery boundary

- Source table: `uat_private.workflow_evidence_event`.
- Stable receipt key: `(source_event_id uuid, source_ordinal smallint)`; the pair
  has a unique constraint. `event_id uuid` is the source row primary key.
- Provenance: `source_app='production_line'`, immutable `source_instance uuid`,
  `source_timezone='Asia/Bangkok'`, and nullable `tenant_id uuid`. Missing tenant
  binding holds HR attribution/visibility; it never blocks the source command.
- `source_event_seq` is local diagnostic ordering only. A receiver must not use a
  maximum sequence/timestamp as a cross-transaction checkpoint. Receive by the
  stable key in the same transaction, or reconcile unacknowledged keys.
- Production Line owns the source event and private outbox. HR owns its private
  landing/receipt and employee mapping. No HR/master foreign key is required in
  this source table.
- No submission body, link, artifact/footage reference, file, person name,
  notification-read claim, score, pay, password, auth token, or role grant is in
  this contract.

## Transaction and trigger order

1. The existing `public.uat_workflow_command` locks the idempotency receipt and
   workflow project and validates the actor through the normal entry point.
2. `uat_private.wf_event` inserts the authoritative source event.
3. The existing `capture_workflow_evidence_events` `AFTER INSERT` trigger maps it
   to one or more stable evidence rows.
4. `enrich_workflow_evidence_v2` is a `BEFORE INSERT` trigger on the evidence
   table. For a published `video_phase1` snapshot only, it writes the complete v2
   snapshot before constraints and any HR-owned `AFTER INSERT` receiver run.
5. A receiver error aborts the evidence row, source event, workflow mutation,
   and command receipt together. Retrying the same command cannot create a
   second stable key.
6. The project row is persisted after source events. V2 records therefore store
   the authoritative post-command `project_version`; this is regression-tested
   for start, Footage handoff, return, resubmission, and close.

HR should attach only a private, idempotent `AFTER INSERT` receiver or reconcile
by the stable key. It must not add a second Production Line writer.

## Exact columns

Physical `NOT NULL` columns inherited from v1:

| Column | PostgreSQL type |
| --- | --- |
| `event_id` | `uuid` |
| `source_event_id` | `uuid` |
| `source_event_seq` | `bigint` |
| `source_ordinal` | `smallint` |
| `schema_version` | `smallint` |
| `event_type` | `text` |
| `source_event_type` | `text` |
| `source_app` | `text` |
| `source_instance` | `uuid` |
| `source_timezone` | `text` |
| `project_id` | `uuid` |
| `actor_id` | `uuid` |
| `actor_workflow_role` | `text` |
| `occurred_at` | `timestamptz` |
| `created_at` | `timestamptz` |

Physically nullable identity/link columns inherited from v1:

| Column | PostgreSQL type |
| --- | --- |
| `tenant_id` | `uuid` |
| `stage_id` | `uuid` |
| `task_kind` | `text` |
| `task_key` | `text` |
| `template_id` | `uuid` |
| `template_release` | `integer` |
| `template_stage_key` | `text` |
| `recipient_id` | `uuid` |
| `recipient_workflow_role` | `text` |
| `previous_recipient_id` | `uuid` |
| `submission_id` | `uuid` |
| `previous_submission_id` | `uuid` |
| `revision` | `integer` |
| `first_submitted_at` | `timestamptz` |
| `review_round_id` | `uuid` |
| `review_slot_id` | `uuid` |
| `review_decision` | `text` |

Additive v2 columns are physically nullable so all historical schema-v1 rows
remain unchanged:

| Column | PostgreSQL type | V2 meaning |
| --- | --- | --- |
| `stage_type` | `text` | Published semantic stage: `video_pod`, `footage`, or `editor`; null on project-only events. |
| `clip_title` | `text` | Source clip/workflow title snapshot. Required for v2. |
| `project_version` | `bigint` | Post-command source version. Required and positive for v2. |
| `schedule_version` | `bigint` | Effective schedule snapshot version; null only while the project is still a draft. |
| `pattern_id` | `uuid` | Published pattern/template ID. Required for v2. |
| `pattern_release` | `integer` | Published immutable pattern release. Required and positive for v2. |
| `scheduled_start_at` | `timestamptz` | Effective T at Bangkok midnight; null on the draft-created event only. |
| `original_start_on` | `date` | Source project start date in the authoritative baseline available at this event. |
| `revised_start_on` | `date` | Latest project start date only when different from `original_start_on`; otherwise null. |
| `original_delivery_on` | `date` | Source clip delivery date in the authoritative baseline, separate from stage deadlines. |
| `revised_delivery_on` | `date` | Latest clip delivery date only when different from `original_delivery_on`; otherwise null. |
| `queue_at` | `timestamptz` | Queue entry for the responsibility represented by this task evidence. On a work resubmission after return it is the stage `returned_at`, not the first queue time. |
| `original_due_on` | `date` | Baseline due date for this work/review task. |
| `revised_due_on` | `date` | Effective task due date only when different from the baseline; otherwise null. |
| `responsibility_actor_id` | `uuid` | Actor responsible for this evidence task at that time: assignee/submitter/reviewer as applicable. |
| `return_reason` | `text` | Required only for a v2 `review_decided`/`return` row. |
| `rework_queue_at` | `timestamptz` | Required only for that return row; the instant work re-enters the contributor queue. |

For schema v1 every additive v2 column is constrained to null. For schema v2,
`clip_title`, `project_version`, `pattern_id`, and `pattern_release` are required;
the effective schedule fields are additionally required after draft creation.

## Evidence events and source meanings

| `event_type` | Source fact |
| --- | --- |
| `project_draft_created` | Initial draft exists; its dates are proposals, not an effective T. |
| `project_confirmed` | Lead/planner confirmed the immutable per-job pattern and effective schedule. |
| `work_assigned` | A stage entered a contributor queue. Footage-to-Editor handoff creates this fact directly. |
| `work_submitted` | Contributor committed a revision. `previous_submission_id` and `first_submitted_at` preserve the proven chain. |
| `review_assigned` | A real required review slot opened. Footage produces no review row. |
| `review_reassigned` | A review slot was reassigned; previous and current recipients are preserved. |
| `review_decided` | Actual reviewer approved or returned that exact slot/revision. |
| `review_cancelled` | A pending sibling review slot was cancelled by a return. |
| `project_closed` | All required final review conditions closed the workflow. |

`approve` and `return` keep their existing source semantics. This release does
not add Advise, still-image rules, a permanent Reject state, or KPI scoring.

## ACL and activation

`uat_private.workflow_evidence_event` has RLS enabled and `ALL` revoked from
`public`, `anon`, `authenticated`, and `service_role`. The enrichment function
also has `ALL` revoked from those roles. This migration adds no public RPC and no
`GRANT`.

The source migration may be installed while `tenant_id` is null and employee
access remains closed. HR visibility begins only after the separately reviewed
private receiver and verified tenant/employee mapping are active. Historical
unknown values remain null; this contract never fabricates names, times, dates,
or classifications.
