# HHC Production Line production release plan

> Owner workspace only. Integration publishes; this plan performs no cloud or
> remote Git write.

**Goal:** Produce a reproducible Cloudflare Worker/assets bundle and a separate,
tenant-data-free Supabase migration package for the first HHC_Admin Production
Line release.

**Architecture:** Keep `worker.mjs` as the composition root and source RPCs as
business authority. Replace environment-name feature decisions with explicit
capabilities, add a production Wrangler profile, add a final production SQL
guard, and build a manifest/checksum release package from the real source.

**Stack:** Cloudflare Workers/Assets/Durable Objects, Supabase Auth/PostgREST/
Storage/PostgreSQL 17, Node.js tests and release tooling.

---

## Task 1: Freeze production behavior with failing tests

**Files:**
- Modify: `tests/project-workflow-api.test.mjs`
- Modify: `tests/workflow-templates-api.test.mjs`
- Modify: `tests/workflow-kpi-entry.test.mjs`
- Modify: `tests/video-review-api.test.mjs`
- Modify: `tests/hub-source-api.test.mjs`
- Modify: `tests/hub-source-worker.test.mjs`
- Create: `tests/production-release.test.mjs`

Add tests that preserve default fail-closed behavior while proving explicit
Production workflow enablement, separate Review enablement, Production Hub
gating, production HTML workflow surfaces, no Cash routes, exact target config,
and forbidden former-tenant/UAT fixture inputs. Run the focused tests and
confirm they fail for the missing behavior.

## Task 2: Add explicit production capability gates

**Files:**
- Modify: `worker.mjs`
- Modify: `hub-source-api.mjs`
- Modify: `review-api.mjs`
- Modify: `public/workflow-inbox.js`
- Modify: `public/workflows.js`
- Modify: `public/index.html`
- Modify: `public/planner.html`
- Modify: workflow labels containing runtime `UAT`

Implement the smallest helpers needed for workflow, Review, and Hub source
capabilities. Production rewriting keeps enabled workflow elements while
removing environment labels. Review media CSP is emitted only for Review-enabled
documents. Keep connector defaults closed.

## Task 3: Add Production deployment inputs

**Files:**
- Create: `wrangler.production.jsonc`
- Modify: `package.json`
- Create: `release/production/DEPLOYMENT.md`
- Create: `release/production/secrets.example`

Declare Worker `hhc-production-line`, current compatibility date,
`nodejs_compat`, source maps, observability, Assets, Durable Object migration,
rate limit bindings, Production vars, and the exact Supabase URL. Include only
secret names in the example. Add validate/dry-run scripts; no deploy script is
allowed in the production release profile.

## Task 4: Export and guard the SQL release

**Files:**
- Create: `supabase/migrations/20261130180000_production_authority_guard.sql`
- Create: `tests/production-database-release.test.mjs`
- Create: `tools/build-production-release.mjs`
- Generated: `release/production/HHC_SQL-Database/supabase/migrations/*.sql`
- Generated: `release/production/manifest.json`

The guard requires the central owner RPC interface, disables historical Cash
authority, verifies zero member/fixture rows for a fresh release, and does not
grant Production Line access to the central owner. The exporter copies only
ordered migrations and hashes every file. It rejects former tenant strings,
fixtures, secrets, seed/local config, and unexpected generated content.

## Task 5: Verify and freeze

Run focused tests, full `npm test`, Wrangler config validation/types, and
`wrangler deploy --dry-run --outdir <temporary>` against the production config.
Run the SQL package on a disposable PostgreSQL/Supabase-compatible test stack
when available, including fresh and idempotent/second-build checks. Inspect the
normal UI entry with a local Production profile and no real credential. Request
an independent code review, fix all Critical/Important findings, rerun the full
verification, then commit the source and immutable release manifest locally.

The final handoff must state what is deployable, what remains blocked, exact
paths/commit/hash, required secret names, and that no cloud or remote write
occurred.

