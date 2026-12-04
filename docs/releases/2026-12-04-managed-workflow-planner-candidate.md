# Managed workflow planner candidate

This draft proposes a separate, closed native command for the existing
`workflow_planner` entitlement. The existing five-argument managed connector
does not accept this entitlement. It does not install a new entitlement
table, promote an account, approve an employee, provision a real identity, or
change the native workflow authorization rules. The existing workflow gate
continues to require current PL membership and the `w` tab; ordinary creators
need the private entitlement, while native admin and co-admin retain their
existing inherited capability.

The proposed identity readback represents the **direct** `workflow_planner`
entitlement. The new command is restricted to ordinary native members. A
co-admin may retain the inherited ability to create; that is distinct from the
direct assignment and is not changed by this draft. Admin Console owns its
localized labels and must distinguish direct from inherited capability.

The SQL candidate is a separately reviewed additive overlay after the already
installed PL phases, including the parallel phases if those are present. It
must not rewrite or reorder installed migration receipts. The rollout owner
must install and verify the SQL before serving a Worker that advertises the new
catalog key. No production route, flag, data, role or entitlement is changed
by this document.

The proposed private signed command checks the central verifier in the same
transaction before locking and checking PL identity, then checks a
receipt before the source version CAS, mutation and immutable audit. Revoking a
direct entitlement must affect native authorization on the next source request
in the same user session without affecting assignment-only work. These behaviors
have not yet been tested in PostgreSQL.

The existing `access_entitlements(member)` helper is marked `IMMUTABLE` because
it originally reads only its argument. The candidate must read the entitlement
table and therefore make this helper `VOLATILE`: a stable or immutable helper
can retain the calling statement's snapshot and miss a change made earlier in
the same managed command. The current command's before/after readback and
source version must be exercised against real PostgreSQL before release.

The existing connector protocol authenticates its backend token and records
the actor as `hub`; it does not carry an approval ID or the identity of an
approver. Admin and Central must independently establish that only an approved
request can dispatch the connector command. A PL receipt is evidence of the
source mutation, not proof that human or independent approval occurred.
Central source `efa436afdfbd83e47d850c0e59b1776967724101` proposes
`hhc_admin.pl_creator_native_request_check(text,bigint,uuid,text,boolean,text,text)`.
Its request revision and target are not provided by the current five-argument
connector. Worker `778f702` sends an anonymous PostgREST bearer and a separate
connector token: that token is not a signed actor. The `040` same-transaction
wrapper calls `uat_private.pl_creator_signed_command(text,bigint,uuid,text,boolean,text,text)`
and `hhc_admin.pl_creator_source_receipt(text)`, both closed to API/service roles.
The central source authority,
the verified signed-session bridge, a narrowly reviewed EXECUTE grant to the
actual PL function owner, source receipt/observation reconciliation and a global
lock-order proof remain unavailable. The candidate fails preflight when its
authority or owner privilege is missing and gives no API/service EXECUTE grant
to the new command. It is not a runnable or hosted approval path.

The signed command records `actorSubject` only from `auth.uid()` after central
verifies and locks the signed actor/session. The existing audit's fixed
`actor='hub'` is a legacy connector label, not proof of the signer or approver.
The signed actor and correlation fields are in the immutable private receipt.
The source receipt reader rechecks current reconciliation authority, locks
receipt and audit rows, and recomputes the command fingerprint. It never derives
the receipt version from the current direct bit. The signed authority, owner
permissions and native SQL behavior remain untested.

PostgreSQL row locks in the reader require its actual function owner to hold
SELECT and UPDATE on at least one column of each receipt and audit table. The
draft preflight checks the creating role, which owns the new functions at
creation; any later ownership change requires a fresh ACL check. Independently
verify the exact owner and minimum privileges in the native fixture, including
that immutable triggers still reject writes. No API role or broad table grant
is supplied by this draft.

Central authority is checked before PL receipt replay; therefore revoking the
current authority can prevent use of an existing receipt through the dispatch
path. A separate narrowly authorized receipt-recovery path is still required.
The immutable command receipt's version is distinct from any later observation;
this draft does not implement the observation helper or conflate those values.

Before installation, the source owner must inspect existing entitlement rows
and managed identity mappings. The candidate should fail closed if an enabled
direct entitlement already has a managed mapping: publishing a newly visible
role under an unchanged source version would otherwise invalidate an existing
Admin read. Such data needs separately reviewed reconciliation; the migration
must not silently reset it. A direct entitlement assigned while the identity is
inactive must not be silently enabled for a later activation. Revocation of a
previously assigned dormant entitlement should still be possible and must
advance the managed source version when the stored state changes.

## Worker and SQL compatibility

Source inspection of Worker `778f702` shows that its catalog does not contain
`workflow_planner`. Its identity route rejects any entitlement outside that
catalog with 503, and its command validator rejects this role before sending it
to the database. Thus the old Worker cannot read an enabled direct entitlement,
revoke it, or retry a prior command for this role. This is a source finding, not
a claim about the current hosted Worker. Other role operations and workflow
access must not be assumed unaffected without a matching test.

The paired Worker source in this candidate lists `workflow_planner` in the
catalog and accepts it in identity readback. Its existing token-only command
validator rejects both assignment and revocation of that key; all prior keys
retain their existing route. Catalog visibility alone does not route an Admin
request to the signed Creator executor. The Admin consumer must explicitly
route this role through the reviewed Creator approval and execution path before
release; an older consumer may present a generic request button whose connector
dispatch cannot perform this operation. No role grant follows from this catalog.

The reviewed SQL overlay must precede the Worker that advertises the role.
While the old Worker still serves the connector, keep every new-role command
path closed, including direct SQL/RPC paths, and prevent identity mapping changes
from exposing a pre-existing enabled row. Verify that no managed identity has
an enabled direct entitlement. The overlay's proposed guard fails rather
than silently exposing a previously enabled mapped row with an unchanged source
version. After deployment of the matching Worker, verify catalog and identity
readback on the exact serving version before allowing independently approved
commands. All grants remain subject to existing Admin approval and source
authority; neither the migration nor the catalog grants an entitlement.

## Rollback and in-flight commands

This is an operator plan to review and test, not an available rollback script.
Do not switch to the old Worker or remove SQL while an enabled direct role,
pending grant, uncertain dispatch, or unreviewed reconciliation remains. Pause
new provisioning dispatches and drain or otherwise safely fence **all** paths
that can send new-role commands; verify that previously dispatched operations
have finished. A point-in-time zero count alone does not prove a concurrent
grant cannot commit afterward. The exact pause and fence mechanism must be
provided and independently verified by the deployment owner; do not weaken a
managed guard or revoke access to unrelated application operations.

Reconcile every pending or ambiguous operation against its original request ID,
native idempotency key, receipt and current sourceVersion before deciding its
outcome. A lost acknowledgement is not proof that a command failed. Distinguish
the version recorded in the immutable receipt from a later identity readback;
an intervening approved change can advance the latter and requires an explicit
reconciliation decision. Preserve both receipts and audit history.

If separately authorized revocation is appropriate, use the future verified
signed Creator path and native revoke with the current version and a distinct
approved request and idempotency key for each direct entitlement. This path is
not available in the current draft. Confirm the receipt, the new
version and identity readback; repeat the locked/fenced zero and pending-command
checks after all revocations. Do not auto-revoke simply to make rollback pass.
If approval, dispatch fencing, readback, receipt correlation, or a clean zero
cannot be proven, keep the compatible Worker and SQL adapter and hold rollback.

Only then may a reviewed SQL rollback and old-Worker transition be attempted in
the order proven by the isolated compatibility tests. Preserve disabled rows,
all existing identities, versions, receipts and workflow evidence; never reset
them to manufacture a compatible state. A co-admin's inherited planner ability
is distinct and is not removed by revoking the direct entitlement. The current
draft has no tested rollback implementation or proof of cross-version behavior.

The source tests use synthetic identities and connector credentials. They do
not prove a signed issuer, Admin approval, installed production schema or a
hosted grant. Native PostgreSQL concurrency, signed UI and the serial release
remain separate gates; no formal release review is requested by this draft.
