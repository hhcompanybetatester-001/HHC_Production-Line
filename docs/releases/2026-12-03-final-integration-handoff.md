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

The target's release ledger records Production Line 041, 042 and 043 at
orders 44, 45 and 46 respectively. Live readback also confirms the 042 video
wrappers and their private aliases. Do not reinstall those phases. The donor's
parallel SQL calls a synthetic-only authorization function and grants its new
RPC to `authenticated`. A Worker feature flag does not protect that RPC from
direct PostgREST calls. Do not install that SQL or activate either side until
the hosted migration, live caller authority, direct-RPC denial, receiver and
rollback have been independently reviewed.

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
`production_tasks_v2`; live `uat_workflow_list` and its private projection
provide that contract. An earlier inference that it was absent was incorrect.
Prove the existing projection and actual source-to-Hub behavior with authorized
synthetic roles before activation. Preserve the existing task envelope and
personal assignment scope.

The central release owner controls target verification, source and receiver
order, backup/recovery, independent review, flag activation and rollback.
No hosted migration, secrets, grants, test accounts or business records were
created by this worktree.

Hub owner source review reports that Hub `57e7480` shows the PL application as
`source_unavailable` even with an active mapping. The current PL task ticket
requires an existing matching PL session and does not create one. The PL native
workflow/My Tasks proof must therefore be reported separately from a Hub card,
Hub task launch and single-login proof. The two Hub/source feed flags do not
enable the PL native workflow, and the proposed Hub broker is a separate
later dependency. A warm PL session or a link alone is not single-login proof.

Live metadata also shows the existing private `wf_can_plan` permits an active
native admin/co-admin or an employee with an enabled workflow planner
entitlement; native eligibility additionally requires the existing active
member, planner role and workflow tab. An earlier statement that only admins
could create on the hosted target was incorrect. This readback does not prove
that any approved hosted synthetic user currently has the entitlement. Do not
create an account or change an entitlement to fill that evidence gap.
