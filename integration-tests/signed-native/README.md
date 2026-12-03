# Signed native fixture: source preparation only

This directory and the adjacent `signed-native-*` modules are disposable-test
tools. They are not migrations, application routes, deployment instructions,
or an authorization grant. The application source remains pinned at
`778f702ed6d4d0d575ea15995187727f4f53f78c`.

The proposed fixture uses a newly owned loopback PostgreSQL 17 cluster, a
database named `pl_signed_fixture_<16 lowercase hex>`, PostgREST 16.5, and an
Integration-owned synthetic HS256 issuer. The first 46 generated migrations
provide PL native profile/context and the private workflow-planner entitlement;
parallel phases 47–49 and HR event receivers are outside this fixture. Auth and
storage scaffolding is synthetic. No old data directory, listener, key or
session is reused.

`pre-request.sql` is an unverified fixture candidate. It requires verified
PostgREST claims, a live issuer keeper, matching current session rows and a
shared transaction advisory lock. Issuer create/revoke must use the matching
exclusive lock and the same database authority. The keeper check is performed
before and after waiting for the session lock; an already-authorized in-flight
request can still finish if the keeper dies after its last check. A restart
must clear stale sessions and independently close the native gateway before
registering a fresh keeper. The owner must prove PID/port/data-directory
ownership before installing any SQL; the SQL target check is not ownership
attestation.

The session adapter is injected with its own restricted DB connection and a
mandatory quarantine callback. An uncertain commit is not a success: close
the owned gateway and keeper, reconcile the exact session while closed, then
reopen only after independent readback. Runner issuer `08ec88b` can swallow
notification errors, so the composition owner must enforce ingress closure
and reconciliation when an outcome is uncertain. The bounded signed probe
does not claim to cover arbitrary process hangs or already-admitted requests.
Secrets are accepted only through owner-controlled process memory, inherited
environment or current-user DPAPI, never through argv, logs, chat, or Git.

The probe and issuer-pair unit tests use synthetic dependencies. They do not
prove signed PostgREST, issuer crash handling, native database concurrency,
browser cookies, central binding, real `production.view`, or a hosted session.
The logical HTTPS origin used by a test-only loopback transport must be fixed,
owner-attested and recorded as an adapter; it is not evidence that the same
bytes served a browser at that origin. Until native tests and owner readbacks
pass, the gateway must remain closed and signed Candidate A remains unavailable.
