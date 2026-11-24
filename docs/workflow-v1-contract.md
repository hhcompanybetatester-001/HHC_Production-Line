# Workflow V1 implementation contract

See the approved user brief and `docs/superpowers/specs/2026-11-24-project-approval-workflow-design.md`. This file defines shared interfaces for the SQL, Worker and browser implementations. All timestamps are server timestamptz; date-only scheduling uses Asia/Bangkok. All UUIDs are real UUID strings, never names or dates as identities.

## Configuration

`config = {title, brief, starts_on, delivery_on, timezone:'Asia/Bangkok', cutoff:'23:59', day_policy:{mode:'calendar'|'working',weekdays:[1,2,3,4,5],holidays:[]}, stages:[stage...]}`.

`stage = {id, title, brief, deliverable, submission_kind:'text'|'file'|'link', assignee_id, work_weight, review_weight, min_work_days, min_review_days, work_due, review_due, manual_work_due:false, manual_review_due:false, reviewers:[{id,reviewer_id,backup_id:null}]}`.

Limits:1..20 stages;1..8 required review slots/stage; unique stage/slot UUIDs; distinct reviewer identities per stage, no contributor self-review or self-backup; backup cannot duplicate another required reviewer. Active eligible members need Planner access, with w permitted. Planner creation requires current system_role admin/co_admin plus Planner access. Co-Admin can only change projects they plan; ordinary team cannot edit draft. Admin-only defaults and policy/cutoff overrides. Eligibility must be checked again at start and at decisions/replacement.

Each stage contributes ordered work and review intervals. Their positive weights and positive integer minimum schedule days determine suggestions. `preview` always returns suggestions independently of manual dates, and separately validates effective entered dates. Each suggestion has `{stage_id,work_due,review_due,work_offset,review_offset}`. Last review milestone pins final delivery exactly. `errors=[{field,message}]` uses form paths such as `stages.0.review_due`.

## Public SQL RPCs

All names below start `public.uat_`. Private helpers/tables live in uat_private, no direct authenticated/anon table access; public wrappers are narrowly authorized SECURITY DEFINER with empty search_path. Row lock and expected version protect commands; actor+request UUID deduplicates exact retries and refuses key reuse with a different payload.

- `workflow_context()` returns `{profile,can_create,can_settings,defaults:{version,day_policy,cutoff,timezone},people:[{user_id,username,full_name,planner_person_id,can_plan}]}`. No credential data.
- `workflow_settings_save(expected_version bigint, configuration jsonb, request_id uuid)` returns updated defaults; Admin only. Explicit working-week/holiday config, validate at least one weekday and valid time; existing active project snapshots unchanged.
- `workflow_preview(configuration jsonb)` returns `{valid,errors,suggestions,window_days}`. Only planners allowed to preview; project scope enforced for stored mutations.
- `workflow_list()` returns `{projects:[{id,title,status,version,planner_id,starts_on,delivery_on,current_stage}],tasks:[{id,kind:'work'|'review'|'extension',project_id,stage_id,round_id,slot_id,revision_id,title,brief,deliverable,due_on,available_at,pending_reviewers}],notifications:[{id,project_id,kind,message,created_at}]}`. Only own project scope/tasks; backup has no actionable task until replacement. Work task identity is stable for its stage; review identity stable for round+slot. Overdue no-backup alerts are computed on reads, never auto-approve.
- `workflow_detail(target_project uuid)` returns `{id,title,status,version,schedule_version,planner_id,config,baseline,plan,runtime,history,metrics,capabilities:{plan,submit,review,replace,extend,report},people}`. `config` is draft before start, published snapshot after. `plan` is latest approved full configuration containing dates; `baseline` never changes after start. `history` is append-only chronological events `{id,seq,actor_id,actor_name,type,created_at,detail}`. `metrics` includes extension_pending/approved/rejected, approved_date_changes,rework_rounds,reviewer_replacements and per-stage timing/ontime values.
- `workflow_command(target_project uuid,expected_version bigint,action text,payload jsonb,request_id uuid)` returns fresh detail. Creation uses client project UUID/version0, making retry safe. Actions and payloads below. Mutation failures must not increment version or append events.
- `workflow_artifact_reserve(target_project uuid,target_stage uuid,artifact_id uuid,filename text,mime_type text,byte_size bigint,sha256_hex text)` returns artifact metadata `{id,project_id,stage_id,path,filename,mime_type,byte_size,sha256_hex,uploaded}`. Assignee of active assigned stage only; idempotent exact retry; max20MiB and safe MIME list.
- `workflow_artifact_complete(target_artifact uuid)` checks registered owner/current permission and corresponding Storage object existence, returns artifact metadata and marks uploaded. No replacement of existing/sealed bytes.
- `workflow_artifact_read(target_artifact uuid)` returns metadata after access checks. Unsubmitted upload is owner/planner only; submitted artifacts require project access. Files referenced by revision remain immutable.
- Storage helper `workflow_storage_allowed(bucket text,object_name text,access_mode text)` returns boolean with the same identity/scope checks. Bucket `uat-workflow-artifacts`, private, path `projectUUID/artifactUUID`. INSERT permitted for matching reserved upload; SELECT narrowly authorized; no UPDATE/DELETE policy to users. No public URL or sharing expansion.

## Runtime and commands

Project status draft/active/closed; row has bigint version and separate schedule_version. Runtime `{current_index,stages:[{id,status:'waiting'|'assigned'|'review'|'approved',available_at,submissions:[{id,revision,body,link,artifact_ids,submitted_at,due_on,baseline_due_on}],rounds:[{id,revision_id,status:'pending'|'approved'|'returned',opened_at,closed_at,slots:[{id,reviewer_id,original_reviewer_id,backup_id,status:'pending'|'approved'|'rejected'|'cancelled',decision_at,reason}]}],approved_revision_id,approved_at}],extensions:[{id,stage_id,requester_id,proposed_due_on,reason,status:'pending'|'approved'|'rejected'|'superseded',requested_at,decided_at,decision_by,decision_reason,schedule_version,changes}],blockers:[]}`. Detail also exposes started_at,delivered_at,closed_at. Only actual final submission sets delivered_at; final gate sets closed_at.

- `create`: `{config,planner_id?}`. Co-Admin planner is self; Admin can explicitly select an eligible planner. Baseline absent. Persist draft even if incomplete; enforce bounded types, IDs and title. Initial history creation event.
- `save_draft`: `{config}`. Draft only. Do not silently modify project planner. Only Admin may change an existing draft's day_policy/cutoff. Co-Admin creation inherits current defaults.
- `start`: `{}`. Full validation, freeze baseline/config, initialize plan/runtime, first stage assigned, availability timestamp/event. Repeated start creates no second assignment.
- `submit`: `{stage_id,body,link,artifact_ids:[uuid]}`. Current assignee only; assigned stage; nonempty body for text, retained uploaded file for file/link (plus http(s) link for link), all files belong to this stage/owner. Append immutable revision, new round and pending slots. Supersede any pending extension for delivered stage with reason/history. No successor yet.
- `decide`: `{stage_id,round_id,slot_id,decision:'approve'|'return',reason}`. Current pending designated reviewer only. Return requires reason and closes/inactivates all remaining requests; same stage assigned back to original contributor. All-required final vote marks stage approved, assigns next stage immediately with original plan dates/exact predecessor evidence, or closes final project once. Return never advances.
- `replace_reviewer`: `{stage_id,round_id,slot_id,substitute_id,reason}`. Scoped project Planner/Admin only, pending slot, current active round, active eligible unique substitute. Preserve approved slots, required count, submitted revision. Record old/new actor IDs and reason. Old reviewer stale vote denied.
- `request_extension`: `{stage_id,proposed_due_on,reason}`. Active assigned contributor only, later than current work_due, one pending request/stage. Persist schedule_version; no dates change. Any stage, not just Plot.
- `decide_extension`: `{extension_id,decision:'approve'|'reject',reason,expected_schedule_version,changes:[{stage_id,work_due,review_due}],delivery_on?,confirm_final_change:false}`. Scoped Planner/Admin. Current request/schedule versions required; reason mandatory. Reject leaves all dates. Approve must include exact explicit new requested stage work_due and only explicit affected dates; whole plan revalidated. Final date changed only with explicit confirmation by scoped Planner/Admin. Keep baseline and all old/new dates in history and notify affected users. Content/round/approvals untouched. A delivered/advanced stage request is non-actionable.
- `blocker`: `{stage_id?,reason}`. Authorized project participant logs explicit blocker, no inferred fault or schedule change.

Command response can expose a committed audit event ID for traceability. Replay of a successful identical command may return the recorded result; the UI reloads current detail before another decision. Stale version returns409 and offers explicit reload preserving typed input, never implicit overwrite.

## Worker HTTP API

Only enabled when APP_ENV=UAT (or local test env explicitly UAT); production returns404 for new routes. Every route requires existing session, mutations require same-origin. Error shape `{error,message,details?:[{field,message}]}`; map SQL conflicts409, forbidden403/not found404, invalid400, unavailable502. Preserve existing API conventions and user identity.

- GET `/api/workflows/context` -> context RPC; GET `/api/workflows` -> list.
- GET `/api/workflows/:projectUUID` -> detail. GET `/:projectUUID/report` -> authorized escaped printable HTML attachment from the same detail; no DB mutation.
- POST `/api/workflows/preview` `{config}` -> preview.
- PUT `/api/workflows/settings` `{version,config,request_id}` -> settings save.
- POST `/api/workflows/:projectUUID/commands` `{version,action,payload,request_id}` -> command.
- POST `/api/workflows/artifacts` `{project_id,stage_id,id,filename,mime_type,byte_size,sha256_hex}` -> reserve.
- PUT `/api/workflows/artifacts/:artifactUUID` raw file -> read registered metadata, enforce owner/current upload permission, size/content-type/hash, upload with upsert=false, complete. On exact retry409 from Storage, verify retained bytes before acknowledging; no overwrite.
- GET `/api/workflows/artifacts/:artifactUUID` -> authorized byte stream with attachment filename, no-store,nosniff. Validate path shape from trusted metadata, no arbitrary upstream URL.

New module `workflow-api.mjs` exports `workflowApi(request,env,url,token)`; returns Response for handled routes. It owns workflow RPC/upload/report errors. Root worker calls it after session/origin checks. Root adds module/new public assets to bundler, retaining unrelated module code/settings.

## Browser ownership

New `public/workflows.html`, `public/workflows.js`, `public/workflows.css` plus `public/workflow-inbox.js` (browser IIFE). UI agent owns these and integration edits to `public/home.js`, `public/index.html`, `public/planner.html`; root owns Worker/bundler/error mapping. `window.showWorkflowInbox(profile)` renders an independent workflow inbox container on My Task, using GET workflows, refreshes every15s/focus while visible, and links relevant actions to `/workflows.html?project=UUID`. It does not mark old tasks complete or mirror anything to calendars. Draft UI uses server preview with generation guards, manual override flags/reset, explicit no-code Admin settings, immutable active view, actor-specific actions, replacement/extension dialogs, history/KPI/report. Preserve typed input on errors. Link upload UI requires retained snapshot and explains the20MiB limit. No automatic external fetch/sharing.
