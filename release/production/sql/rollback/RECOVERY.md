# Parallel Planner: backup and recovery decision runbook

**Owner/operator draft; not an authorization or an executable rollback.** The
central release owner controls the target, release slot and any database or
Worker operation. No hosted action was performed to produce this document.
The SQL candidates and hashes are in `hosted-parallel-release-v2.md`.

`hosted-parallel-deactivation-v2.sql` is a **kill switch**: after a verified
drain it closes parallel commands and removes the context capability. It does
not restore the previous engine, evidence emitter, schema, Worker, release
ledger or data. Its closed engine command body is not the original baseline.
The switch leaves projects, events and HR receipts in place. A failed or
ambiguous deactivation is not proof that requests stopped.

## Before installation: recovery evidence and ownership

1. Independently verify the exact authorized target and capture its database,
   server/version, UTC observation time, source instance and release-owner
   approval. Inventory all writers and readers: Worker, direct PostgREST,
   privileged/native callers, background processes and HR receiver/reconciler.
   Capture deployed Worker version, code and asset digests, routes, flags,
   bindings, DO namespace and rollback ownership without exporting secret
   values. The previously observed Worker version is evidence, not a guarantee
   that it still serves traffic; re-read it in the release slot.
2. Using the existing approved backup mechanism, obtain a recoverable,
   encrypted database backup or snapshot with recovery point and retention,
   and verify restoration to a **separate disposable target**. Record its
   handle, time, digest or provider receipt, location and custodian privately.
   No backup or successful restoration has yet been established by this
   document. A snapshot is not permission to overwrite the target: that could
   destroy subsequent business data. Stop if the required backup cannot be
   taken or independently restored.
3. Before changing any function, save its exact `pg_get_functiondef`,
   `pg_proc.prosrc` hash and full signature, OID, owner, raw ACL and effective
   API/PUBLIC EXECUTE, security mode, volatility, strictness, parallel safety,
   language and `proconfig`. Record dependent objects, including policies,
   indexes and constraints. `pg_get_functiondef` alone does **not** capture
   owner, ACL, trigger definitions or all dependencies. Secure the capture,
   hash its exact bytes, and keep credentials and user data out of Git and
   ordinary logs. Verify it matches the live target immediately before use.
4. At minimum capture every existing function changed by the engine and
   evidence candidates: `public.uat_workflow_command`,
   `public.uat_workflow_context`, `public.uat_workflow_detail`,
   `public.uat_workflow_list_pre_video_tasks_v2`,
   `uat_private.capture_workflow_evidence_events`, `wf_draft_errors`,
   `wf_preview`, `wf_start`, `wf_submit`, `wf_review`,
   `wf_review_pre_video_phase1`, `wf_graph_unlock`, `wf_tasks_v2_projects`,
   `wf_extension`, `wf_draft_scope`, `wf_upload` and `wf_artifact_visible`.
   Use the fully qualified signatures in the exact candidate preflights,
   rather than resolving by name alone. Record that the new private helper
   `uat_private.wf_final_parallel_errors(jsonb)` is absent before installation
   and record its actual identity and dependencies afterwards. Also capture
   unchanged authority helpers and source-facing wrappers used by the pinned
   activation preflight. If any object is missing or differs, hold; do not
   loosen an expected hash to force installation or restoration.
5. Save the exact definitions, enabled states, conditions, trigger functions,
   owners and ACLs of the source evidence capture and the HR enrichment,
   receipt and immutability triggers. Record HR receiver version and authorized
   source/tenant registration, plus permitted aggregate source/receipt
   reconciliation. Trigger existence alone proves neither mapping nor HR
   visibility. Preserve source identity `(source_instance,event_id)` and its
   ordinal context; never rewrite a previously committed payload to match a
   different actor or field interpretation.
6. Save the release ledger and constraint definitions, exact historical
   phase receipts and candidate file hashes. The last observed phase is 46;
   recheck it. Existing phases and receipts are append-only: a later recovery
   is a new reviewed compensating phase/receipt, not deletion or rewriting of
   phases 1–46. Coordinate phase-range changes and the ledger with the central
   release owner. Capture the before-state and candidate Worker separately.

The inventory must include the actual dependency graph, not just this minimum
list. Protect private backup material using the operator's existing controls;
share only paths, checksums and non-sensitive status.

## If installation stopped between phases

Keep maintenance in effect, stop new writes and retries on all inventoried
paths, and independently verify the drain below. Resolve ambiguous responses
using the exact phase receipt, migration ledger and live function, trigger,
owner and ACL readback. A missing acknowledgement does not establish commit.
Preserve existing receipts and business history. If the actual target differs
from the candidate phase ordering below, hold for the central release owner.

* **After phase 47 only:** the evidence capture change and receipt are
  installed; this does not establish the engine, its closed gate or activation.
  Verify capture, trigger, HR receiver and legacy source/receipt reconciliation
  against the baseline. Keep the intermediate state under maintenance and stop
  all writers for owner review. Do not apply phase 49 or run its deactivation
  SQL to make recovery possible.
* **After phase 48, before phase 49:** the engine is installed with the parallel
  command gate closed, but existing workflow functions have also changed.
  Recheck exact closed command and context definitions, receipt, ACLs, triggers,
  legacy behavior and HR reconciliation. The closed gate alone is not proof
  of legacy compatibility. Do not apply phase 49 merely to run deactivation:
  its preflight expects activated command and context definitions.
* **After phase 49:** the launch capability is open until the verified drain
  and owner-controlled deactivation below. Deactivation is a kill switch;
  its source bytes have no compensating ledger receipt. A separately reviewed
  append-only compensating receipt is required. A failed or ambiguous switch
  does not prove that requests stopped.

After phase 47 or 48, retaining the intermediate state under maintenance and
pursuing a reviewed forward repair is the default. Baseline restoration
requires the separate criteria below; no prebuilt full restoration or proven
rollback of either intermediate state is provided. Never rewrite a receipt,
disable a trigger to force progress, or overwrite the database from an
unverified backup.

## Stop, drain, then close

1. Enter the existing approved maintenance mode and stop **all** new writes
   and retries through every inventoried path. Coordinate direct database,
   PostgREST, Worker, background and HR traffic, including pending client
   retries. Keep this exclusion in force through inspection and the entire
   recovery transaction. Do not invent a new permission, managed-mode bypass
   or broad trigger disable. If the existing controls cannot stop every
   writer, hold rather than claiming a drain.
2. An authorized database operator checks active and idle-in-transaction
   sessions, open transactions and locks, prepared transactions, scheduled
   jobs and background work for the exact database and affected callers.
   Inspect only the minimum metadata needed; do not record request bodies,
   SQL query text containing user data, session credentials or tokens. The
   operator must have enough visibility to rule out hidden relevant sessions;
   an empty or partially visible `pg_stat_activity` result is insufficient.
   Resolve ambiguous acknowledgements with the original receipt/key and
   current authority. Wait for completion or rollback; do not blindly retry.
3. Obtain an independently witnessed, timestamped drain record while the
   ingress controls remain effective. A table lock alone does not drain a
   function already executing its older definition. If a session can still
   begin or an old transaction's outcome is unknown, hold. Do not terminate
   sessions or restore snapshots as an implicit part of this runbook.
4. Only if phase 49 is confirmed active, in the authorized serial slot and
   after fresh hash/owner/ACL checks, apply the reviewed deactivation candidate
   with a separately reviewed compensating release receipt. Re-read its exact
   post-state, ensure the launch path and context capability are closed, and
   check the existing authority and HR triggers remain unchanged. Keep the
   system in maintenance until the release owner and HR owner reconcile actual
   committed work. After phase 47 or 48 use the intermediate-state procedure
   above; this deactivation preflight is not valid.

## Decide whether baseline code can be restored

**Default after any parallel business history is forward repair.** If a
parallel project, command, source event, receipt or downstream reference has
committed, or its absence cannot be proved, do not restore old engine or
capture definitions. An old emitter can misattribute a direct Filming handoff;
old readers and engine code may not understand parallel state. Keep immutable
source and HR rows, use the kill switch, and have the source and HR owners
review a compatible forward repair and its reconciliation before reopening.
Never delete events, rewrite receipts, infer missing submission/revision/reason,
or use a maximum sequence as proof that all events have been received.

A **conditional code-only restoration** may be proposed only when all of the
following are proven together under the continuing stop and drain: no parallel
work/history or uncertain acknowledgement exists; all affected legacy work is
consistent; exact pre-install bytes and complete metadata/dependencies were
captured and independently checked; current definitions still match the
expected candidate state; HR confirms old capture semantics cannot alter any
existing or future evidence; and a matching disposable restoration passed.
An owner-reviewed compensating migration must restore the captured existing
function definitions without dropping/recreating their OIDs, and recheck exact
owner, ACL, security mode, settings, dependencies and trigger state in the
same controlled release. Unexpected ACL/owner drift is a stop condition, not
permission to grant access. The new helper may have dependencies; do not drop
it merely to make a schema appear identical. If it is retained, state that
the schema is not an exact pre-install copy. The immutable ledger still records
the later compensating phase even if existing function bodies are restored.

Automated full restoration is **not guaranteed** by these candidates. In
particular, no reviewed restoration migration or real target backup is provided
here. Unavailable baseline bytes, failed dependency checks, unexpected object
state, a writer that cannot be drained, or evidence/history uncertainty means
hold and use a separately reviewed forward repair. Never restore an old
snapshot over the live database as a routine rollback.

## Disposable proof before any proposed restoration

Use a fresh, isolated PostgreSQL database and cluster with synthetic data,
separate ports and sessions. Install the pinned baseline through phase 46,
actual relevant source and HR receiver functions, trigger/role/ACL metadata,
and candidate pair in the release owner's intended order. Record every exact
input hash, PostgreSQL version, adaptations and teardown; a synthetic SQL
claims fixture is not proof of signed authentication or production behavior.

* Before any parallel event, capture the baseline, install and deactivate, then
  exercise the proposed restoration. Compare existing function definitions,
  OIDs, owners, ACLs, attributes, dependencies, triggers and ledger receipts;
  report any remaining new helper or other schema delta explicitly. Verify
  nonparallel behavior and existing source-to-HR reconciliation.
* With two real connections and a test-only pause, hold an old command open
  while the operator attempts the stop/drain. Prove recovery does not begin
  until that transaction commits or rolls back; then close the gate and check
  exact source and HR receipt keys and counts. A lock acquisition by itself is
  not this proof. Repeat for an ambiguous acknowledgement and safe same-key
  receipt read; do not claim a browser or signed-session test from this.
* Commit a synthetic parallel event and show that the decision procedure
  refuses baseline restoration, retains the source event and HR receipt and
  leaves forward repair required. Reconciliation must be idempotent and must
  compare stable source keys, not sequence maxima. Do not alter or erase
  committed evidence. Separately verify the actual target's Worker, signed
  authorization, HR scope and application journey in its approved gate.

Record the precise test outputs and independent reviewer sign-off. These tests
are required proposals, not results claimed by this document.

## Worker version and retained state

Historical version `bdc8dd0e-b10c-4977-b0f1-9a089c06b157` (Worker #4) is an
observed previous deployment, not a verified compatible fallback. Its old
source has no parallel launch endpoint. Whether it can safely display and
reopen legacy and already-committed parallel history, or preserve existing
Durable Object state and sessions across a version switch, is unproved by the
current component tests. Unchanged DO source is not a state-preservation test.
Use an owner-approved isolated fixture with exact Worker #4 bytes/assets,
retained synthetic legacy and parallel records and existing DO state before
claiming compatibility. Record exact version, artifact hashes, role/session
scope, before/after state, denials and limits. If fixture or bytes are missing,
mark coverage unknown and hold the release decision. Never reset the DO
namespace or infer that Worker rollback restores database or receipt state.
