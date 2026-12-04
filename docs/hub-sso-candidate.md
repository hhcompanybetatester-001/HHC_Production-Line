# Hub entry candidate

This receiver is disabled unless `HUB_SSO_ENABLED` is explicitly `true`. It
uses the Hub broker interface pinned by the Hub owner at `3b07cc79dc274e76aa5f8abfdfcb1a5c19c54bc0`.
It does not provision accounts, grant permissions, register a broker client,
or change any existing feature flag. The broker and source origins, client ID,
and per-client secret must be provisioned through the release owner; the
secret must never be placed in source, browser storage, or logs.

The browser starts at `/auth/sso/start`. The source stores a PKCE transaction
in its existing Durable Object namespace, exchanges the callback form code
with the broker, and uses a same-origin landing before continuing. Each
protected HTTP request introspects the opaque broker reference and checks the
current native PL profile against its verified subject; the native workflow
RPC still applies its own current assignment and authorization rules. The
broker's identity and central authorization checks are prerequisites, not
replaced by the profile check. Hub My Apps discovery and task launch are
separately gated and require their own matching Hub and source configuration.

The candidate `GET /api/hub/entry/capability` is independently default-off
behind `HUB_ENTRY_API_ENABLED` and also requires the SSO receiver to be
configured and enabled. It accepts only the end-user bearer, no query or body,
and returns only `{allowed:true,subjectId}` after the existing native profile
and current-session check. It does not read a source browser cookie or require
the workflow tab or Planner-creation entitlement. The check validates receiver
configuration, not live Hub or Durable Object availability. A disabled route
returns 404; invalid session, native denial, and unavailable source return 401,
403, and 503 respectively. Responses are no-store. The Hub separately verifies
issuer and audience, the registered destination, central caller binding, and
`production.view`; none is asserted by this source capability.

Source logout invalidates only the PL handle, then returns to the configured Hub;
it does not sign out the Hub. Hub global logout, issuer family revocation, the
actual identity-to-employee mapping and native signed end to end remain
independent integration gates. A broker/store failure denies access.
Existing SSO sessions cannot open the long-lived `/api/sync` socket because its
messages cannot yet be checked against revoked Hub sessions; the existing
HTTP polling fallback remains available. In Planner SSO mode, source pages and
protected APIs do not fall back to a native PL session or password login. A
missing/expired source session returns through the Hub. Per-tab and host-only
short-lived retry guards limit automatic retries; neither is authorization.
Malformed/duplicate retry guards, authority denials and outages fail closed.
Production with unsupported modules or disabled SSO is unavailable rather than
showing a separate login. Standalone UAT without SSO retains its native login;
network failures show a status rather than a credential form in either mode.

Local component tests use synthetic broker/issuer responses. A native SQL
fixture can separately exercise source workflow authorization with synthetic
claims; neither proves a signed user session, a hosted route, cross-app logout,
or a deployment. Browser verification, explicit Hub client registration,
live issuer/authority checks, and the serial release slot remain required.
