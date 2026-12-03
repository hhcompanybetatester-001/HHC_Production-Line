# Parallel Planner SQL v2: review handoff

This is a review candidate, not an authorization to apply. It preserves the
existing `public.uat_workflow_command` and `uat_workflow_context` OIDs and ACLs;
it creates no API grant or Cloudflare setting. On activation the existing
authenticated command can execute `launch_parallel` for callers who currently
pass native `wf_can_plan`, actor binding and planner eligibility. Direct
parallel `create`, `save_draft` and `start` commands remain denied. Existing
nonparallel and video workflows retain their original entry points.

The action accepts `payload={config,expected_actor_id}`, `expected_version=0`
and a caller-supplied request UUID. The actor assertion is compared with the
verified native actor before any receipt or write; it never selects a person
or grants authority. The action creates and starts in one source transaction.
The exact same actor/key/payload returns the same project; a mismatched payload
or actor is denied. A structured `outcome=rejected,reason=validation` response
is emitted only after the exception subtransaction has rolled back the receipt,
draft, event and start work, and the exact request has been durably sealed in
the enclosing transaction. The Worker and browser require `sealed=true` and
matching request/project IDs before clearing the marker. A delayed duplicate
cannot create the project after a policy or eligibility change. Other ambiguous
errors must retain the client retry marker.

The same native command exposes `resolve_parallel` with the original actor,
project and request UUID. A private, application-inaccessible resolution row
and transaction-scoped actor/request lock fence late launches; a server-authored
committed outcome requires current native access. Only an exact `sealed` or
`committed` outcome permits the browser to clear its marker. A timeout, revoked
access, mismatched request or unknown state is not evidence of a rollback.
The action requires READ COMMITTED and rechecks authority after waiting.
Each sealed request persists a private row so a late launch cannot reopen it.
There is currently no database rate limit or retention policy for these rows:
an authorized Planner can create many sealed rows without creating projects.
Review this operational and abuse risk before activation; do not delete a
fence while a delayed request could still arrive.

## Candidate order and hashes

Current target metadata showed phase 46 as the latest receipt. The central
operator independently rechecks target, phase history and all hashes before
assigning the next phase numbers. Do not renumber or regenerate phases 1–46.
Each phase must have its normal append-only receipt and constraint update in
the same transaction, in the repository's established release model.

1. Handoff evidence correction `phase041-parallel-handoff-evidence.sql`,
   SHA-256 `b0aeb488b333f43781a28ae9ecdeb191bd2731f38cb9b5da1b478721fbef0a9b`.
   The target's original capture body, trigger, owner and ACL must match the
   guarded readback. No old evidence is rewritten.
2. Closed engine `hosted-parallel-engine-atomic-v2.sql`, SHA-256
   `35de1e1e29cd109c40101215713c01ef9b7f24ac5c771e04eea8e911a396294a`.
   It combines the tested gate and engine in one transaction, retains native
   ACLs and does not activate the parallel action. It is reproducible from the
   pinned inputs with `node tests/helpers/package-hosted-parallel-v2.mjs`.
3. Serial activation `hosted-parallel-activation-v2.sql`, SHA-256
   `43652807e4bc32fc4529283759a04dbf3d7ff3255366731d7a5e9dfac10f2767`.
   It preflights exact post-engine source functions, ACLs, authority and HR
   triggers, then advertises `final_parallel_launch` only for the existing
   native `can_plan` caller. It opens the action on database commit; therefore
   it belongs in the approved serialized release slot with the matching Worker.

`hosted-parallel-deactivation-v2.sql`, SHA-256
`dc3692fd8a6bd3235913d6ae4945a299ebc46c1c29ebfab585972625e5bfd4e7`,
closes the action and removes its context capability while retaining all
projects, events and receipts. Stop new work and independently verify that
old transactions have drained before executing; a table lock alone does not
drain calls already executing an earlier function definition. Coordinate
Worker rollback, HR receipt reconciliation and later reactivation separately.

## Evidence and remaining gates

`node --test --test-concurrency=1 tests/phase041-parallel-gate.test.mjs
tests/hosted-parallel-engine-component-v2.test.mjs
tests/hosted-parallel-activation-v2.test.mjs` is the isolated component
regression. Its activation fixture first demonstrates the unmodified SQL
rejects a missing HR receiver, then removes only that HR preflight in memory
to test context, ACL preservation and deactivation. This adapted run is not
an HR or production installation proof. The component clock transition is
simulated by changing a synthetic record's `available_at`, and its synthetic
artifact checks compare metadata rather than uploading or playing a file.

The HR owner must pair the exact v2 source against its real receipt functions
on native PostgreSQL, including two simultaneous same-key calls, launch versus
resolve in both lock orders, rollback, revoked access while waiting, same-actor
retry, wrong actor, source/receipt counts and raw reason.
Use only their approved disposable accounts and dataset. The 041 handoff
receipt does not itself expose submission/revision linkage or return reason;
do not infer either from a later event. The full source/HR history contract is
a separate item.

Existing task projection filters by native assignment; it does not establish
that two different auth subjects are different HR employees without active
verified mappings. The normal candidate and restricted production GUI, real
signed sessions, permission denial, Hub pairing and full-suite/independent
review remain required. Nothing here provisions an employee, changes a grant,
uploads a file, deploys a Worker, or approves a release.
