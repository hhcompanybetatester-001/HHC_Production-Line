# Phase 041 parallel handoff evidence candidate

This is a review candidate, not an automatically applied migration. The hosted
phase 041 source records every handoff actor as `reviewer`. A new
`planner_parallel_v1` Filming → Editing direct submission must record the
Filming contributor instead. Earlier immutable evidence remains untouched.

The candidate patches only the existing private capture function after checking
the literal phase 041 function body from repository base `43164927` (the
expected `prosrc` MD5 is `3ea6d178c50a47470d6d587ee7bb0a6d`). This is a
**repository-derived expected value, not an observed hosted fingerprint**. The
existing function OID, owner and ACL are preserved. All other workflow kinds and
review handoffs keep their existing attribution.

For a parallel submit-through handoff, the source checks the frozen stage and
its contributor, an earlier source submission with the same actor, stage,
revision and statement time, and the distinct downstream Editing stage and
recipient. Inconsistent evidence aborts the source transaction. It never
derives the actor or recipient from a later assignment, rewrites historical
evidence, or changes a reader grant.

Phase 041 `work_assigned` does not copy a handoff's `revision_id` or revision
number into that evidence row. This candidate checks the matching submission
before emitting the row but does not add an observable handoff-to-submission
link. Adding one requires a separate source/HR contract and paired tests.

Before any installation, the central release owner must independently verify:

- Exact target, migration ledger, source relation and function OID, owner, ACL,
  trigger binding and enabled status. Compare the installed function's
  `md5(prosrc)` to the expected value above and inspect its full definition;
  a mismatch is a stop condition, not an instruction to substitute a hash.
- The pinned source engine really emits the matching submitted and handoff
  events in the same top-level command, and current native authorizations deny
  unauthorized actor, stale session, and cross-project calls.
- HR confirms the receiver accepts `contributor` for `work_assigned`, matches
  the correct recipient, and its independent native paired test covers actual
  submit, event/ordinal/revision, retry, rollback and denied scope. HR has
  confirmed the role is representable; a paired test has not yet been claimed.
- Restore/backup, active writer maintenance, all applicable dependency hashes,
  independent review, and feature activation order. The candidate has a short
  lock timeout and fails closed. Only the central release operator applies it.

Example metadata readback (the operator verifies the connection target first):

```sql
select p.oid, p.proowner::regrole, p.proacl, p.prosecdef, p.proconfig,
       md5(p.prosrc), pg_get_functiondef(p.oid)
from pg_proc p
where p.oid=to_regprocedure('uat_private.capture_workflow_evidence_events()');

select tgname, tgenabled, pg_get_triggerdef(oid)
from pg_trigger
where tgrelid='uat_private.workflow_event'::regclass and not tgisinternal;
```

Recovery is not a blind replacement while new parallel work is live: first
stop new parallel submissions through the approved authority/feature controls,
drain active transactions, preserve and reconcile committed source/receipt
rows, and coordinate the previous exact function definition with HR. Existing
evidence must not be deleted or silently rewritten. The feature remains closed
until recovery and paired readback pass.

The focused component test inserts synthetic events through a test-only helper
to exercise trigger behavior. It does not establish signed authentication,
real-engine normal submit, a production receiver installation, or browser proof.
