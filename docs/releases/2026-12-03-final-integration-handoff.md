# Production Line Final integration handoff

This worktree starts from `HHC_Production-Line` main
`43164927a0510f501c140ceb0e831c2bc55cfb83`. The Final parallel-workflow
donor is `98a31336cc8ef9754415eafbc9174143d8657ed9`. The donor's local UAT
SQL is not an installable hosted migration.

## Independent signed-out language slice

The signed-out shell uses the app's Thai/English catalog, keeps the user's
selection on this origin, and translates sign-in, activation, validation and
credential setup. Test fixtures are local-only. The release owner must verify
the Worker-served assets and include their hashes in the native release
manifest before promotion. A synthetic browser test is not a hosted acceptance.

## Parallel workflow and source authority

The hosted database was observed at Production Line phase 041. The donor's
parallel SQL calls phase 042 private aliases and a synthetic-only authorization
function, and grants its new RPC to `authenticated`. A Worker feature flag
does not protect that RPC from direct PostgREST calls. Do not install that SQL
or activate either side until the hosted migration, live caller authority,
direct-RPC denial, receiver and rollback have been independently reviewed.
Installing the entire phase 042 merely to satisfy these dependencies is not
part of this handoff.

An isolated donor-based component checkpoint is
`58e0cd3e9954f5d94549568f14fd7a1586b1d77f`. It enforces one shared review
lead for the reviewed Plot/Graphic/Editing stages, no filming review, and
rejects a single-slot reviewer replacement for this workflow kind. It is not
a hosted migration or an authorization approval. The source implementation
has component coverage for the same-key retry and a simulated revocation. It
must also handle retry after ambiguous acknowledgement and reopen without
creating a second job; concurrent native PostgreSQL and browser reopen proof
are still required.

Phase 041 currently assigns the `reviewer` actor role to every `handoff`.
The new direct Filming-to-Editing handoff is performed by the filming
contributor. Any source correction must use authoritative event-time facts,
preserve old evidence, and be paired with the HR receiver before enablement.

## Hub pairing and rollout

Keep PL `HUB_SOURCE_API_ENABLED` and Hub `PRODUCTION_TASKS_ENABLED` closed
until the Hub ticket/session contract, issuer-family revocation, current
central and native authority, scoped source task projection, and launch
rechecks have all passed together. The existing source launch ticket is
actor-bound but does not create a PL session. The existing adapter expects
`production_tasks_v2`, which is not established on the observed phase 041
baseline. Preserve the existing task envelope and personal assignment scope.

The central release owner controls target verification, source and receiver
order, backup/recovery, independent review, flag activation and rollback.
No hosted migration, secrets, grants, test accounts or business records were
created by this worktree.
