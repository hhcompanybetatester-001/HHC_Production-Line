# Isolated signed-native Planner composition

This is an integration-fixture recipe, not a release or hosted-database
instruction. Keep the issuer, PostgREST, database and browser under their
respective fixture owners. The normal source baseline is
`778f702ed6d4d0d575ea15995187727f4f53f78c`; the fixture source is based on
`66b8954a165992c0a5ecf333f5990afbcc179eab`.

1. Bootstrap a new, owner-attested loopback cluster with the 778 generated
   manifest `70010e1ed067972246f9fb2e1d25fc0cf959e212b2efb754df013ad4ff562ea5`.
   `bootstrap.mjs` verifies all 49 hashes and installs only the first 46 files;
   check ledger phases 2–46 and empty business events before continuing.
2. Install the exact HR private landing and 001–003 in this order, with every
   original guard intact. The prior HR synthetic auth bootstrap must not run
   over this fixture: it creates the same roles and schemas and replaces the
   PostgREST claims model. The HR pair at commit `cadc4f684ef13ae6fd943096f6e4fd18c864a525`
   supplies Git-LF bytes for 001–003.

   | Source | SHA-256 |
   | --- | --- |
   | Integration `hr_production_workflow_evidence_landing.sql` | `9f1de0952afd1264e128e2f045e55fb11a045954bb6516c6eba1e512b4645426` |
   | HR `sql/001_phase041_private_readback.sql` | `de3dfb74e2688c34b564fb43e6ca1258cd505bfd961bd90a6fdae24e8fb994ec` |
   | HR `sql/002_workflow_evidence_v2_draft.sql` | `5b2d50bd099479b564682838983e93d095eca1779e5f0de5cf4704c5e6d4b4d7` |
   | HR `sql/003_scoped_counterparts_draft.sql` | `08f81534f9596f57418493cd81dcc6c972d633fe7203d2ff50b6fef9534c41f8` |

   Read back the enabled receiver trigger and `hhc_hr.capture_workflow_evidence_event()`
   owner `postgres` and prosrc MD5 `47789f54b49816d56fdb8da31eb8b3af`;
   verify one registered source and no initial source events or HR receipts.
3. Apply generated phases 47, 48 and 49 in order. Their full SHA-256 values
   are `f652c7ecd4568bb9ea0611a1003e783a52b2ca202414419789ed51967148613f`,
   `7b8a349a7425422f2fadc5f8558faf36977b340b0e998fdb4c7fa7a39b89d2a9`
   and `3bf464173ef5cf6bd4f12a13bdf126ae36f01ae5210c425c7cc3d87d72cd7cad`.
   Phase 49 checks the exact source, ownership, ACL and HR receiver before
   activation. Do not remove guards. Check the ledger and empty event and
   receipt counts at each stage. The phase-49 deactivation is a kill switch,
   not a complete data-preserving restoration.
4. Compose the Integration-owned signed issuer and this fixture's durable
   `session_authority`/`auth.sessions` through the reviewed server-only key
   and store interface. Use independent gateway/keeper supervision and close
   before reconciliation on uncertain writes. Prove signed positive and
   negative requests, revoke, issuer loss, direct REST denial and restart
   before treating this as an authenticated source. The guard's keeper check
   does not cancel a request already past its final check.
5. Provision only the approved synthetic subjects through their actual HR,
   central and native PL paths. Employee binding does not imply PL membership,
   an assignment, or Creator authority. The existing local-only
   `tools/hub-local-uat.mjs` entitlement seed is not a hosted provisioning path;
   any adaptation needs an owner-reviewed, limited synthetic fixture. Do not
   use the previous HR test's co-admin as evidence of an ordinary Creator.
6. After the signed caller and native entitlement are confirmed, verify the
   caller's profile and workflow context, then use the normal Worker launch
   route and inspect each assignee's native My Tasks under that assignee's own
   session. Hub My Tasks and browser SSO are separate tests with their own
   flags and source authority. Preserve request IDs and the existing retry
   contract; do not infer successful login from a database claim fixture.

The HR `hr-package-pair-9e6dfcc-retry-20261203` scripts demonstrate the same
49 database bytes in a different disposable cluster. They hardcode that old
cluster and manufacture SQL claims, so they must not run unchanged here and
do not establish signed HTTP or ordinary-role access. Source/HR handoff
submission and revision fields remain unknown where phase 041 emits NULL.
