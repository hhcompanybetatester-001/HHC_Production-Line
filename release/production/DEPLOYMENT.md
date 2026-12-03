# Production Line — Planner-first release handoff

This document describes the restricted Planner candidate. It is **not** an
authorization to apply SQL or publish a Worker. Integration's single release
owner controls the production slot and all hosted operations. Independent
review, ordinary authorized synthetic-role browser acceptance and the exact
target and recovery checks below must pass before a release decision.

The former first-install instructions in earlier copies of this document are
historical only and must not be executed for this release. In particular, do
not replay installed Product phases, use `supabase db push --include-all`,
create accounts or employees, grant or change permissions, generate or rotate
secrets, or change Cloudflare bindings and settings to make this candidate
pass. The existing managed authority and native assignment checks remain in
force. Role labels and HR mappings alone do not prove a login or entitlement.

## Target and scope

The intended source is `hhcadmin/HHC_Production-Line`, the shared database is
Supabase project `oxqbyzzojmkoytvkafsp`, and the Worker is
`hhc-production-line` in Cloudflare account `0898cd59640695ae6458cf3d2ce07f27`.
These identifiers specify the target; the release owner must independently
re-read the active account, project, Worker version, traffic, routes, code,
assets, flags, bindings and Durable Object namespace in the approved slot.
An earlier observation is not a current readback.

This candidate adds a parallel Planner path while retaining native permissions,
the existing workflow entry points and other applications' authority. The
Filming handoff evidence change applies to new events only. It does not rewrite
committed source events or HR receipts. Existing projections do not establish
an HR submission/revision link or return reason where the source does not
provide one; do not infer those fields.

`WORKFLOWS_ENABLED=true` and the observed closed flags are not evidence that
this candidate is deployed. In particular, `HUB_SOURCE_API_ENABLED=false`
keeps Hub task source/launch closed; do not count native Production Line My
Tasks as Hub My Tasks or change either application's flag in this release
without its separately approved paired release. Preserve existing secrets,
bindings, rate limits, routes, Durable Object namespace and managed access
settings. The separate media Review surface and account activation remain
closed under the observed profile. The actual target must be re-read.

## Build and verify the artifact

Freeze one reviewed source commit **S** including the source SQL overlays,
recovery files, application and build tools. In a clean isolated clone at S,
with the verified canonical `HHC_SQL-Database` owner foundation available via
the existing `HHC_SQL_DATABASE_ROOT` configuration, run:

```powershell
node tools/build-production-release.mjs
node tools/verify-production-release.mjs
```

The builder replaces `release/production/generated` in that clone; do not run
it over an operator's existing generated evidence. The generated manifest must
identify `sourceBaseline` as S, and the independently reconstructed manifest,
database files, Worker entry and complete asset inventory must verify. Keep the
generated files and their hashes as a release artifact from S; a second commit
of generated output is not required. Run the approved tests and independently
compare the candidate Worker and assets with the latest deployed readback.
Building and verifying do not authorize upload, migration or activation.

The local baseline tests exercise phases 1–46 separately from the new overlays.
An isolated fixture without the HR receiver must reject activation and retain
the prior receipt and function state; this is not an HR integration proof.
Record the independent native receiver pairing and signed browser results
separately, including failed attempts and applicable timeout limits.

The package retains the central owner foundation and historical Product SQL for
audit and clean rebuilds. Their presence is **not** an instruction to install
them on this shared target. The historical builder's static privilege rewrites
and Auth lockdowns are recorded in the manifest; review each new overlay on its
own merits rather than assuming all packaged SQL has identical implementation.

## Database release gate

The last observed Product phase is 46. In the serial slot, re-read and
reconcile the shared migration ledger, the private Product receipts, hashes,
target identity and relevant source, HR receiver, trigger, owner and ACL
metadata. Confirm the previously installed phases 1–46 and their identities;
do not replay, renumber, replace or delete them. If the target differs, any
receipt is ambiguous, or another release advanced the ledger, stop and have the
central owner resolve the discrepancy. File timestamps and phase numbers are
not reservations.

Before installing any source overlay, the HR owner must first confirm that the
actual compatible receiver, source and tenant binding, immutable receipt
behavior and authorized read scope are in place. Any needed receiver deployment
belongs to its owner and precedes the source overlays. A trigger's existence
alone is not proof of compatibility. Obtain the owner-pinned receiver and
native pairing evidence, the independent review, and the signed ordinary-role
browser and denial evidence required for this candidate before opening the
Planner action. No new application grant or security setting is authorized by
this handoff.

Only after those checks and explicit serial approval, the owner may consider
the three reviewed source overlays in this order:

1. `20261203110000_parallel_handoff_evidence.sql` — event-time handoff
   attribution for new evidence.
2. `20261203110100_parallel_engine_closed.sql` — engine with the parallel
   launch gate closed.
3. `20261203110200_parallel_activation.sql` — opens the reviewed action and
   advertises its context capability on commit; coordinate it with the matching
   reviewed Worker in the approved slot.

These files are separate from the repository's automatically scanned
`supabase/migrations` inputs. The generated deployment ledger lists the
appended phases and concrete receipt queries; it is a plan, not proof of
execution. Recheck version availability and all target preconditions immediately
before any apply. For each approved transaction, record the exact artifact hash,
connector ledger mapping and returned private receipt before continuing. If an
acknowledgement is lost, inspect the matching receipt and current authority;
do not blindly retry or infer a commit from elapsed time. No application,
fixture or helper should automatically apply the candidates.

## Recovery and Worker rollback

Before installation, the central owner must establish and independently verify
an appropriate backup and recovery point, capture the exact function and
trigger definitions, owners, ACLs, dependencies, historical receipts and
current Worker version/assets/settings, and verify a restoration on a separate
disposable target. Follow the packaged `rollback/RECOVERY.md`; its checks and
the required maintenance and complete writer drain are prerequisites, not
results claimed by this document. Preserve business history and immutable HR
receipts.

If installation stops after phase 47 or 48, follow the phase-specific
intermediate-state and drain procedure in `rollback/RECOVERY.md`: reconcile the
exact receipt and function state, stop writers and hold for review. Phase 47
alone does not establish that the closed engine gate is installed. Do not
apply phase 49 merely to enable recovery; the phase-49 kill
switch is not valid for those earlier states. No automated full restoration for
either intermediate state is provided.

The separately packaged `rollback/20261203110200_parallel_deactivation.sql`
is a **kill switch**, not a full database restoration. It closes the parallel
action after the approved stop and independently verified drain; it does not
restore the previous engine, emitter, schema, Worker, receipts or data. It is
not in the deployment ledger or automatic apply list. A failed or ambiguous
deactivation does not prove that requests stopped. If parallel history exists
or its absence cannot be proven, retain it and use a separately reviewed
forward repair as described in the recovery runbook.

Worker rollback is a separate owner-controlled operation: re-read and verify
the intended previous deployment, code, assets, routes, flags, bindings and
traffic before using the provider's approved rollback procedure. An historical
receipt recorded version `bdc8dd0e-b10c-4977-b0f1-9a089c06b157` and deployment
`5395522e-ec5c-4ca9-8c1e-150875329453`; this is evidence of a prior observation,
not proof that it is still the active or complete rollback target. Do not reset
Durable Objects or secrets. Reconcile source and HR receipts and obtain the
owners' approval before reopening traffic.

Worker #4 compatibility with retained parallel history and persisted Durable
Object state is not established by the prior source or component tests. Require
the exact Worker/assets and a separately owned fixture with legacy and parallel
history and existing DO state, or record those checks as unknown and hold.
