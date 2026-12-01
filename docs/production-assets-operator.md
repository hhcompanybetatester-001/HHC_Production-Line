# Frozen Production asset operator

This local helper is for the Integration release operator only. It never
publishes Worker code or changes bindings. It verifies the frozen package
commit, source baseline, manifest hash, HHC_Admin account, Worker name, Worker
entry hash, 41-file asset inventory/hash, and reviewed Integration upload module
before it can prepare or upload an asset bucket.

Read the credential-free inventory:

```powershell
node tools/production-assets-operator.mjs manifest
```

For upload, obtain the short-lived asset upload session through the existing
same-account Integration procedure. Keep its `{ "buckets": ..., "jwt": ... }`
JSON in an operator-private file and send it through stdin only:

```powershell
Get-Content -Raw -LiteralPath <private-upload-session-json> | node tools/production-assets-operator.mjs upload
```

The helper reuses `assetKey`, `validateBuckets`, `uploadBuckets`, and
`writePrivateCompletion` from the reviewed Integration asset data-plane module.
It never accepts the JWT in argv and never prints it. Success prints only the
private completion-file path; pass that path, not its contents, to the
Integration publisher. Integration remains responsible for the Worker version,
existing secrets, Durable Object/rate-limit bindings, promotion, and readback.

Frozen identifiers are in
`release/production/assets-operator-lock.json`. If any locked hash or target
changes, the helper fails closed and a newly reviewed lock/package is required.
