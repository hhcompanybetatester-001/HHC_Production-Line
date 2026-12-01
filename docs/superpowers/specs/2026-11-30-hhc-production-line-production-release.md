# HHC Production Line production release

Status: approved owner preparation on 2026-11-30. Integration alone publishes.

## Outcome

Prepare one immutable, reviewed release for the private repository
`hhcadmin/HHC_Production-Line` and the Cloudflare Worker
`hhc-production-line` at `https://hhc-production-line.hhc-admin.workers.dev`.
The Worker uses Supabase production project `oxqbyzzojmkoytvkafsp`
(`https://oxqbyzzojmkoytvkafsp.supabase.co`) as its only data authority.

The database handoff is a separate, ordered SQL package for
`hhcadmin/HHC_SQL-Database`. It depends on the central owner foundation that
exposes `public.hhc_admin_claim_owner()` and
`public.hhc_admin_current_actor()`. The Production Line release never creates
an Auth user, assigns the central owner a Production Line entitlement, seeds
an employee, or creates fixture business data.

## Source decision

The release starts at integrated commit `988607f`. It contains the original
Production Line source (`57dec82`), Review workbench (`5a53a4f`), Workflow v2,
Planner persistence, Hub task-source adapter, and managed access-provisioning
guard. Using the old production commit or only `57dec82` would omit accepted
business behavior.

Three approaches were considered:

1. **Config-only Planner release.** Safest diff, but it hides the integrated
   project workflow and does not meet the requested business scope.
2. **Capability-gated integrated release (selected).** Keep the tested RPC and
   UI implementation, replace UAT-only runtime decisions with explicit
   production capabilities, and default every unavailable external connector
   to closed.
3. **Rename every `uat_*` SQL object and RPC.** Cleaner names, but it would
   rewrite a large, already tested database/Worker contract immediately before
   first production installation. The risk is disproportionate. `uat_*`
   remains a legacy internal identifier, not an environment or tenant link.

## File-level architecture

- `worker-entry.mjs` is the Cloudflare module entry and exports the Worker and
  `PlannerSyncHub` Durable Object.
- `worker.mjs` is the composition root: session boundary, route dispatch,
  production capability gates, security headers, static assets, scheduled
  work, and Supabase transport.
- `workflow-api.mjs` owns project/work/review/extension commands and private
  evidence transport. Authorization remains in source RPCs.
- `review-api.mjs` owns scoped Review comments, fields, attachments, and LAN
  media tickets. Production Review remains disabled until the media Agent,
  certificates, secrets, storage, and cleanup function are approved.
- `hub-source-api.mjs` is the source-owned My Tasks projection and one-time
  launch contract. Production Hub source remains disabled until the Hub has a
  production executor/session binding.
- `access-provisioning-api.mjs` is the source-owned entitlement adapter.
  Production managed mode remains disabled until the central Admin Console has
  real employee mappings, approvals, executor credentials, and readback.
- `sync-hub.mjs` and `sync-notifications.mjs` own same-source invalidation only;
  no identity or grant is derived from the Durable Object.
- `public/` contains the actual Product UI. Production HTML rewriting removes
  only environment labels. Product surfaces are controlled by explicit
  capabilities rather than by the word `UAT`.
- `supabase/migrations/` remains the source migration history. The release
  exporter creates a database-repository package without seed scripts, local
  config, fixtures, credentials, or tenant data.
- `release/production/` contains the audited manifest, database dependency,
  deployment decisions, and reproducible build/hash metadata. Generated
  artifacts are never a second application source.

## Production capabilities

The Worker requires `APP_ENV=PROD` and `APP_MODULES=planner`.

- `WORKFLOWS_ENABLED=true` exposes the accepted project workflow, templates,
  KPI, My Tasks workflow inbox, and source-authorized evidence. This is part of
  the selected Production scope.
- `REVIEW_ENABLED=true` is separately required for video Review routes and UI.
  It must not be set for the first publish without the approved media Agent
  origin, Agent keys, Worker setup key, cleanup token, TLS, durable media path,
  and cleanup Edge Function.
- `HUB_SOURCE_API_ENABLED=true` is separately required for the Hub source API
  and launch redemption. It must remain false until the production Hub has a
  per-user server binding; a browser never receives that bearer.
- `ACCESS_PROVISIONING_MANAGED=true` and `ACCESS_PROVISIONING_TOKEN` enable the
  managed source adapter. They must remain absent until the central Admin
  Console executor and immutable employee-to-source mapping exist. Enabling
  managed mode closes legacy human access mutation even if the connector is
  unavailable; there is no simulated fallback.
- Google Calendar, Brief Drive, account activation, and LAN Review each stay
  unavailable unless their exact approved binding is supplied.

## Database authority and ownership

The central owner foundation is installed first. Production Line migrations
then install source-owned membership, Planner, task, workflow, evidence, and
provisioning objects. A final production guard migration:

- proves both central owner RPCs exist with the expected zero-argument JSON
  interface;
- records no owner UUID or email in the Production Line schema;
- disables legacy Cash API/RPC/storage objects that came from the historical
  combined migration, because Pretty Cash is a different application owner;
- leaves Production Line empty of members, mappings, projects, tasks, media,
  and business records;
- leaves managed provisioning off until Integration configures a reviewed
  server credential and mappings.

The historical `uat_*` SQL identifiers remain private compatibility names.
No former Cloudflare tenant URL, Local UAT origin, fixture identity, or test
secret is a release input.

## Security boundaries

- Browser authentication uses the Supabase publishable key and end-user JWT.
- The service-role key is never needed by this Worker and must not be supplied.
- Secrets are Cloudflare secrets, never Wrangler vars, assets, responses,
  release manifests, logs, or SQL.
- Every business action is re-authorized by a source RPC using the current
  end-user JWT.
- Central owner identity is authority only for the central Admin Console. It
  does not imply Production Line membership or a Product role.
- Cash routes are closed at the Worker and historical Cash SQL authority is
  revoked/disabled by the Production guard migration.
- Production defaults fail closed for Review, Hub, provisioning, account
  activation, Google Calendar, and Drive until their bindings are complete.

## Required owner decisions before publish

Integration must provide or approve:

1. the Cloudflare account/Worker publish step and the non-secret publishable
   key variable;
2. Supabase Auth site URL, exact redirect allow-list, SMTP/account creation,
   password policy, MFA policy, and the verified employee accounts;
3. the production employee/member and external-subject mapping process;
4. whether the first publish includes only text/document workflow evidence or
   also the separately approved LAN video Review stack;
5. Google Calendar OAuth origin/credentials and Brief Drive folder, if enabled;
6. Hub task-source and access-provisioning executor credentials after those
   production adapters exist;
7. backup/change window, migration application, advisor review, and rollback
   record.

Until items 2–3 are completed, the artifact is deployable but the Product is
not operational for real employees. This is an explicit release blocker, not a
reason to create a self-admin or fixture user.

