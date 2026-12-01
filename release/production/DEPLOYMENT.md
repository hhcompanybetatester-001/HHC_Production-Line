# HHC Production Line — Production handoff

## Exact targets

- Git source: private `hhcadmin/HHC_Production-Line`
- Cloudflare account: `0898cd59640695ae6458cf3d2ce07f27`
- Worker: `hhc-production-line`
- Release target origin: `https://hhc-production-line.hhc-admin.workers.dev`
- Database source: private `hhcadmin/HHC_SQL-Database`
- Supabase project: `oxqbyzzojmkoytvkafsp`
- Supabase URL: `https://oxqbyzzojmkoytvkafsp.supabase.co`
- Project document folder: Shared Drive folder `Production Line_PROD`,
  `https://drive.google.com/drive/folders/1hn6PfTfDfma8rE-5MYKCnSnRafjEgi06`

Integration is the only publisher. The owner workspace performs no Git remote,
Supabase, Auth, or Cloudflare mutation.

## First publish scope

The first profile enables the existing Planner, My Tasks, Calendar subscription,
project approval workflow, Workflow templates, KPI export, and text/document
evidence paths. Source RPCs re-check the signed-in employee for every action.

These capabilities remain closed:

- LAN video Review, until its Agent origin, certificates, durable storage,
  ticket/message keys, setup key, cleanup token, and cleanup function are ready;
- Hub My Tasks source/launch, until the Hub has a production per-user backend
  binding;
- Admin Console command execution, until employee mappings, approval state,
  executor credential, and readback exist. The Product is already locked in
  managed mode, so legacy human access editors and RPCs fail closed meanwhile;
- account activation and Google Calendar write sync, until their exact
  production bindings are supplied;
- the Brief Drive target is configured to the approved existing folder, but is
  not accepted until an approved Production user follows the normal Product
  link and can read an existing project document in the intended job-specific
  subfolder. This acceptance is read-only: do not upload, edit, or change
  sharing on the Production Drive.

The central owner is not a Production Line user by implication. Claiming
central Admin ownership does not create a Product member or entitlement.

Production Line does not own shared Supabase Auth passwords or sessions. Its
Production overlay removes legacy password/activation/reset RPCs and the Auth
password trigger. Product logout clears only the Product cookie and sync
sockets; access revoke is enforced on the next Product request without deleting
sessions that another HHC application may still use.

`WORKFLOWS_ENABLED=true` exposes the text Plot workflow and its My Tasks inbox
inside Production Line. `REVIEW_ENABLED=false` only keeps the separate media
Review surface closed; it does not block text Plot submission or review.
`HUB_SOURCE_API_ENABLED=false` means the Hub cannot read or launch these tasks
yet. Integration may set it to `true` and publish the reviewed profile only
after the Hub has a private per-user backend binding to the release target
origin. That backend forwards the same employee's source bearer; the browser
never receives it. Launch redemption must then revalidate an existing normal
Production Line session for the same actor and must not create, upgrade, or
silently switch a user session.

## Build without publishing

```powershell
npm ci
npm run release:production:build
npm run release:production:dry-run
npm test
```

The build validates the canonical central owner migration and generates:

- `release/production/generated/HHC_SQL-Database/supabase/migrations/`
- `release/production/generated/manifest.json`

The SQL directory is the exact ordered input for the separate database
repository. It contains the canonical owner foundation first, renamed copies of
the tested Production Line migration history, the shared-Auth safety overlay,
the Production authority guard, and then the append-only workflow evidence
migrations. It contains no Auth user, employee, task, project, media, or other
tenant record.

The production builder appends audited, static `REVOKE EXECUTE` postludes to
the six historical phases that temporarily created legacy Product-owned Auth
or session RPCs. The postludes contain no dynamic SQL and keep those RPCs
unavailable to `anon`, `authenticated`, and `service_role` between ordered
migration commits. The shared-Auth safety phase later removes the inert legacy
functions. The artifact contains 46 migrations for audit and clean rebuilds.
Do not concatenate or split them for connector limits. The 432,560-byte
consolidated staging script is not a release input.

Five historical migrations also used PL/pgSQL dynamic `EXECUTE` only to apply
fixed privilege lists. The production builder replaces those complete trailing
blocks with the audited static SQL under
`release/production/sql/static-privileges/`. The manifest records the source
blob, replacement blob, and composed output hashes. No generated migration
contains dynamic `EXECUTE`.

The verifier reconstructs the complete manifest independently, including the
fixed Cloudflare/Supabase targets, central owner migration hash, database order,
Worker entry hash, native asset file manifest/hash, dependency lock, phase
postludes, static privilege rewrites, and the closed binding delta. It fails
when any deploy input is dirty. The dry-run and type scripts then export exact
Git blobs at the verified source baseline to
`.release-build/production-source` and point Wrangler at that directory; they
never bundle mutable checkout files.

The Wrangler dry run writes only to `.release-build/production-worker`; it does
not upload a version or change a route.

## Database installation on the current shared target

Supabase project `oxqbyzzojmkoytvkafsp` is an active shared production database,
not an empty Product database. The central owner foundation is present, its
owner is already claimed, and no Production Line member cohort is installed.
The generated package still includes the canonical owner foundation so a clean
rebuild is complete and auditable. On this existing target, do not reapply `20261130080251_hhc_admin_owner_foundation.sql`.

The current hosted target is not a fresh install. Product phase receipts 2–44
are committed and verified, including the shared-Auth safety phase at
`20261201051039` and the revised authority guard
`20261201052000_production_authority_guard.sql`, plus
`20261201090034_production_line_041.sql` (manifest entry 44).
Do not replay or rewrite phases 2–44. The only Product SQL files still to apply
are `20261202090000_production_line_042.sql` (manifest entry 45) followed by
`20261202090100_production_line_043.sql` (manifest entry 46). Each extends the
private receipt range and records its own receipt in one transaction; receipts
2–44 and all corresponding SQL bytes and hashes remain unchanged.

The revised guard never mutates `storage.buckets`. If the unused legacy
`uat-receipts` bucket exists, it must be private, empty, and have no legacy
receipt policies; if it is absent, the guard also succeeds. Bucket removal is
not part of this release and must not be attempted through SQL.

For the official CLI path, commit the generated files into the complete
`hhcadmin/HHC_SQL-Database` checkout, which must also retain the existing Admin,
Pretty Cash, and other application migrations. From that database repository,
run:

```powershell
supabase db push --linked --include-all --dry-run
supabase db push --linked --include-all
```

Before using the official CLI, the database repository must reconcile the 43
already-applied Product phases with the hosted ledger. The dry run must list
exactly two files, in this order:
`20261202090000_production_line_042.sql` and
`20261202090100_production_line_043.sql`. It must not list phases 2–44, the owner
foundation, or any unrelated migration. Abort before the apply command if the
list differs. `--include-all` remains required because the shared ledger
contains later Admin/Cash history that the complete database repository owns.

If the database connector preserves the source migration version, reconcile
the numeric filename prefix directly against
`supabase_migrations.schema_migrations`. If it assigns a new timestamp, record
an immutable deployment mapping from each manifest target filename and SHA-256
to the connector-generated ledger version and its apply receipt in a deployment
copy of `deployment-ledger.template.json`. Every Product phase writes its own
private phase receipt in the same transaction. After every file, run that
entry's concrete `postconditionSql`; the returned phase ID, target, and content
hash must equal the sidecar before continuing. On retry, use the completed
sidecar entry plus that receipt to decide whether the file committed; never
infer success from wall-clock time or replay an uncertain migration. Keep the
completed sidecar with the database release record.

## Required release-owner actions

1. Confirm the project is the intended shared target, capture the change/backup
   record, and verify the existing central owner and non-Product schemas remain
   healthy.
2. Reconcile the canonical owner foundation and completed Product receipts 2–44
   without replaying them. Apply only manifest entries 45 and 46 in order,
   recording each connector ledger version/receipt and running that entry's
   sidecar `postconditionSql` before continuing.
3. Coordinate the private `hhc_hr` receiver and source-to-tenant binding with
   the HR owner. A missing HR tenant binding must hold delivery privately and
   must not block or rewrite the source submission. Do not grant HR application
   roles or expose Product evidence tables directly.
4. Verify Supabase Auth site URL, exact redirect allow-list, mail delivery,
   password/MFA policy, and approved employee account lifecycle.
5. Sign in as the already-claimed central owner and verify
   `hhc_admin_current_actor()` returns active `policy_admin:*`; do not call the
   claim function again as part of this Product release.
6. Install Product member/external-subject mappings through the reviewed central
   administration process. New members start inactive with no Planner tabs;
   grant each required entitlement explicitly after mapping. Do not insert a
   Product self-admin.
7. Generate one cryptographically random 32-byte lowercase hexadecimal
   `SETUP_WORKER_KEY`. With that value present only in the operator process,
   run `npm run release:production:secret-sql`, apply the generated
   `.release-build/production-setup-worker.sql`, then install the same value as
   the Worker secret. The generated SQL contains only the SHA-256 digest and is
   not committed. Set the remaining required names from `secrets.example`;
   never supply a service-role key to this Worker.
   After verification/export, send secret values only through private stdin to
   the exported same-account profile for Cloudflare account `0898cd59640695ae6458cf3d2ce07f27`;
   do not place literal values in shell
   history or the repository:

   ```powershell
   Get-Content -Raw -LiteralPath <private-publishable-key-file> | npx wrangler secret put SUPABASE_PUBLISHABLE_KEY --config .release-build/production-source/wrangler.production.jsonc
   Get-Content -Raw -LiteralPath <private-setup-worker-key-file> | npx wrangler secret put SETUP_WORKER_KEY --config .release-build/production-source/wrangler.production.jsonc
   ```
8. Verify legacy Product role/tab mutation returns `access_managed_by_hub` and
   the provisioning catalog remains unavailable until its reviewed executor
   credential is installed.
9. Run the Wrangler publish from the reviewed commit, inspect Workers logs, and
   complete normal-browser acceptance with a real approved employee.
10. From that normal Product session, open `Production Line_PROD`, retain the
   existing job-specific folder structure, and read an existing project
   document. Record the folder/document readback evidence; do not upload, edit,
   or change sharing during this acceptance step.
11. Inspect Supabase security/performance advisors and record the result.

## Current operational blocker

The central database owner is claimed, but no production Product member mapping
exists and the Admin Console executor is not configured. The package can install
the Product schema while access changes remain fail closed, but a real employee
cannot complete Product authorization until the reviewed identity binding and
explicit grant path are available. This release intentionally does not bypass
that boundary.

Before any publisher command, run `npm ci`, `node
tools/verify-production-release.mjs`, and `npm run
release:production:export-worker` from the frozen commit. Publish only the
exported `.release-build/production-source/wrangler.production.jsonc` profile;
do not point Wrangler at the mutable repository root.
