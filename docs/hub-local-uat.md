# Production Line Local UAT for Hamhang Hub

Run these commands from the integration worktree with Node.js, the locked npm dependencies and Docker Desktop running.

```powershell
npm.cmd ci
npm.cmd run hub-local
```

Open http://127.0.0.1:56420. Sign in with the email address and generated password for the account you need. The ignored `.wrangler/hub-local-56420/identities.env` file contains the synthetic credentials and each GoTrue user ID.

| Identity | Email | Role |
| --- | --- | --- |
| User A | `hub-uat-a@hamhang.test` | Planner team member A |
| User B | `hub-uat-b@hamhang.test` | Planner team member B |
| Admin | `hub-uat-admin@hamhang.test` | Planner and account administrator |

The runner stages the checked-in migrations in an isolated Supabase CLI work directory, starts the project's own stack, and creates the three synthetic accounts. The generated Worker config uses `worker-entry.mjs` and `public/`, enables the Hub source routes, and persists the local Planner Durable Object under the same ignored directory. Hub uses http://localhost:56419, giving Hub and Production Line separate session-cookie hosts. The Supabase API is on port `56421`, Postgres is on `56422`, and the local Worker inspector is on `56431`. Email sign-in goes through the app's `/api/login` and GoTrue. Studio, SMTP and edge functions are disabled for this stack.

The bootstrap resolves Docker's effective endpoint before any daemon operation and pins that endpoint for inspection, startup and cleanup. It accepts local named pipes and Unix sockets. An SSH or TCP Docker endpoint makes the command exit before it reaches the daemon.

If another service owns a required port, use `$env:HHC_HUB_LOCAL_PORT = '56440'` in each PowerShell window. This selects a separate project, Worker on `56440`, Supabase API on `56441`, Postgres on `56442`, inspector on `56451`, and credentials under `.wrangler/hub-local-56440/`.

To preserve the initial database on `56421–56422` and move only the Worker and its inspector, use `$env:HHC_HUB_LOCAL_WORKER_PORT = '56440'` instead. The Worker and both Supabase support ports bind explicitly to `127.0.0.1`. The bootstrap verifies Docker's actual publications before using the stack. If the isolated project has older wide bindings, it recreates only its containers and preserves the data volumes. It uses a temporary local Docker socket for creation and leaves the Docker configuration unchanged.

## Production integration phase-one inspection profile

Use the dedicated `56940` profile for the scheduled video flow. It neither
starts nor resets the shared `56420`/`56440` profiles. The combined Hub return
origin is the exact UAT-only `http://127.0.0.2:56960`; Production origin policy
and flags are unchanged.

```powershell
$env:HHC_HUB_LOCAL_PORT = '56940'
Remove-Item Env:HHC_HUB_LOCAL_WORKER_PORT -ErrorAction SilentlyContinue
npm.cmd run hub-local:db
npm.cmd run hub-local:worker
```

| Component | Address or port |
| --- | --- |
| Production Line Worker | `http://127.0.0.1:56940` |
| Supabase API | `http://127.0.0.1:56941` |
| PostgreSQL | `127.0.0.1:56942` |
| Supabase shadow configuration | `56943` |
| Worker inspector | `127.0.0.1:56951` |
| Combined Hub UI | `http://127.0.0.2:56960` |
| Hub source-login fixture | `http://127.0.0.1:56961` |

The isolated project is `hhc-production-line-hub-56940`; state and private
fixture identities are under ignored `.wrangler/hub-local-56940/`. The Lead,
Pod, Footage, and Editor are four distinct ordinary synthetic users. Only Lead
receives the private, own-project workflow planner entitlement in this profile.
The protected synthetic Admin remains separate for template catalog setup and
is not mapped as a production actor. Routine restart never re-enables a disabled
Lead entitlement. No entitlement row or synthetic identity is seeded by the
production migration/package.

The database bootstrap atomically writes the ignored private actor handoff path;
it never prints its credentials. The combined Hub/HR inspector loads
`.wrangler/hub-local-56940/phase-one-actors.json`. It contains `sourceOrigin`
and `actors.{lead,pod,footage,editor}.{identifier,password,subjectId}`. Only that
path, never its contents, belongs in the cross-project handoff. The legacy
`hub-bindings.env` command remains for the 56420/56440 profiles.

The same bootstrap signs in as the separate synthetic Admin through the normal
local Auth endpoint and idempotently publishes the isolated template
`Phase 1 UAT · Four Actor Video` through the normal template write RPC. It does
not update or reactivate an existing changed/archived fixture. This one-off UAT
template binds Pod, Footage, and Editor to distinct people; it does not change
the product default in which Pod may also perform the filming/Footage handoff.
Run the seed without restarting the Worker:

```powershell
$env:HHC_HUB_LOCAL_PORT = '56940'
npm.cmd run hub-local:db
```

For the ordinary Lead UI path, open `/workflows-templates.html`, find
`Phase 1 UAT · Four Actor Video` under **แม่แบบที่เผยแพร่แล้ว**, choose
**เลือกแม่แบบ**, map Lead/Pod/Footage/Editor, and choose
**เปิดเป็นโครงการร่างใหม่**. Admin remains separate and is not used as Lead.

Use `npm.cmd run hub-local -- reset-passwords` to rotate the selected profile's
existing synthetic passwords through the project's managed password writer. It
revokes the fixture accounts' previous sessions, preserves UUIDs and Planner
data, and leaves all current role and tab assignments in place. Routine startup
assigns default roles and tabs to missing member records only. Use the new values
in the ignored `identities.env`; regenerate legacy Hub bindings only for the
56420/56440 profiles.

The live regression command `npm.cmd run check:hub-local -- rotation` temporarily revokes Fixture B's Work tab, checks the revocation through a routine seed and password rotation, verifies all three previous passwords and sessions fail, and restores B's starting Work access. This command rotates the fixture passwords and requires fresh Hub bindings afterwards.

## Connect the local Hub

With Production Line running, use `npm.cmd run check:hub-local -- bindings` to sign in through the app and generate the ignored `.wrangler/hub-local-56420/hub-bindings.env` file. It provides `HHC_PRODUCTION_ORIGIN` and the server-side `HHC_PRODUCTION_BINDINGS_JSON` mapping from Hub creative to User A and executive to User B. Load this file in the local Hub backend process. Each bearer follows the local session lifetime. Regenerate the file before a joint test and reload the Hub backend when the sessions expire.

## Managed access provisioning profile

Use this profile only for Local UAT with synthetic identities. From the Production Line checkout root, run these PowerShell commands after installing the locked dependencies with `npm.cmd ci`.

```powershell
$env:HHC_HUB_LOCAL_PORT = '56540'
$env:HHC_HUB_LOCAL_WORKER_PORT = '56533'
npm.cmd run hub-local:db
npm.cmd run hub-local:worker
```

Run the checker in a second PowerShell window from the same checkout.

```powershell
$env:HHC_HUB_LOCAL_PORT = '56540'
$env:HHC_HUB_LOCAL_WORKER_PORT = '56533'
npm.cmd run check:access-local
```

The command above is non-mutating and is safe for routine readiness checks. Run the explicit synthetic acceptance separately when the isolated fixture is not being used by another tester.

```powershell
npm.cmd run check:access-local:acceptance
```

The tracked acceptance signs in through the normal application route, creates and completes one synthetic task, then proves that the same app session cannot create another task after `assign_tasks` is revoked and receives the Worker's definitive HTTP 403 membership denial after `access` is revoked. It also sends two commands with one `expectedVersion` and requires exactly one success and one conflict. A `finally` cleanup restores every tested entitlement to its starting state and retries completion of the synthetic task if an intermediate assertion fails. Each task carries a unique exact marker; if creation commits but its response is lost or malformed, cleanup lists only the assignee's active tasks and completes zero or the single exact marker match, never another task. The command reads credentials only from the ignored fixture files and never prints a password, app session, or connector token.

To reproduce the provisioning persistence check, record a credential-free fingerprint, restart only this isolated database profile, and compare a fresh source read. Keep the Worker terminal running; it reconnects after the database returns.

```powershell
npm.cmd run check:access-local:persistence:snapshot
npm.cmd run hub-local:stop-db
npm.cmd run hub-local:db
npm.cmd run check:access-local:persistence:verify
npm.cmd run check:access-local
```

The snapshot is stored under ignored `.wrangler/hub-local-56540/` state and contains only the source version, a SHA-256 fingerprint of the canonical entitlement readback, and a non-secret idempotency key/receipt pair for an `access` no-op. The verify command fails if the identity changes or replaying that exact command does not return the same receipt after restart.

| Component | Address or port |
| --- | --- |
| Production Line Worker | `http://127.0.0.1:56533` |
| Hub UI return origin | `http://localhost:56531` |
| Supabase API | `http://127.0.0.1:56541` |
| PostgreSQL | `127.0.0.1:56542` |
| Supabase shadow database configuration | `56543` |
| Worker inspector | `127.0.0.1:56544` |

The isolated project is `hhc-production-line-hub-56540`. Its Worker persistence and ignored env files are under `.wrangler/hub-local-56540/`.

- `identities.env` holds the three synthetic app logins and UUIDs. The backend maps `creative` to `hub-uat-a@hamhang.test` and `executive` to `hub-uat-b@hamhang.test`. The protected synthetic primary Admin has no Hub provisioning mapping.
- `worker.env` holds the Supabase values and enables managed mode with `ACCESS_PROVISIONING_MANAGED` and `ACCESS_PROVISIONING_TOKEN`. The database stores that token's SHA-256 digest.
- `access-provisioning.env` provides `HHC_PRODUCTION_ACCESS_PROVISIONING_ORIGIN` and `HHC_PRODUCTION_ACCESS_PROVISIONING_TOKEN`. The bootstrap installs this file atomically and reuses its token on retries. Load it directly into the local Hub backend environment after database bootstrap succeeds. The token authenticates the backend connector. The synthetic app logins are separate.

Managed mode makes the Hub Admin Console responsible for employee access changes. Production Line continues to authorize business actions at the source. The Worker checks the database and the stable private mappings before serving. Routine startup preserves the connector token, employee passwords, mappings, versions, and receipts. The routine checker reads the managed catalog and both identities, replays an `assign_role access` no-op for `creative`, and confirms current access through a fresh read. The no-op requires `creative` to already have access and records a receipt. The explicit acceptance and persistence commands above carry the reversible mutation and restart checks. The `56420` and `56440` profiles continue to serve the earlier unmanaged UAT flow.

## Persistence check

With the Worker listening, save one synthetic Work item through the app.

```powershell
npm.cmd run check:hub-local -- save
```

The check signs in all three accounts and writes through `PUT /api/planner` as User A. It checks that the Work appears only in User A's My Tasks among the two team users and that User B cannot edit it from Planner's shared overview. Stop the Worker with Ctrl+C, then stop and start only this Supabase project. The stop command preserves the project's data.

```powershell
npm.cmd run hub-local:stop-db
npm.cmd run hub-local:db
npm.cmd run hub-local:worker
```

In a separate terminal, run `npm.cmd run check:hub-local -- read`. The check uses fresh sessions and compares the stored Work to the pre-restart receipt. For a simulated two-hour interval on the SQL clock, run `node --test tests/work-persistence-db.test.mjs`. That test advances PGlite's clock by two hours. A two-hour wall-clock observation under a hosted account is a separate acceptance check.

## Schema verification

```powershell
node --test tests/hub-local-uat.test.mjs tests/hub-local-schema.test.mjs tests/workflow-dependency-mode.test.mjs tests/video-review-workflow.test.mjs tests/video-review-db.test.mjs
```

The dependency and Review tests use a fresh database with migrations applied by filename. The upgrade test constructs the `5a53a4f` schema, saves a Review-enabled workflow, then applies the two older Single Line migrations followed by Review return threads. It verifies the existing workflow survives, the draft persists, the Review media requirement still applies, and a plain-text return rejects an unrelated Review thread. The bootstrap uses the Supabase CLI's local migration path with `--include-all` to include older pending migrations.

The Hosted Drive provider, Inventory Hold bridge, production credentials and cloud deployment are outside this local stack.
