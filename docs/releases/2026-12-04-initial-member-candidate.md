# Initial PL membership: source-only interface

This provisional candidate must not be installed as a release. The private
`uat_private.pl_initial_member(uuid)` denies when the central target verifier is
missing; it has no API or service-role grant. Its write path has not yet been
paired with the central owner's verifier. Nothing here has been installed.

Central's work-in-progress `hhc_admin.pl_initial_member_context(uuid)` returns
JSONB. Its final bytes, executing owner, lock order, current actor and lifecycle
checks are not yet pinned. This candidate assumes that provisional JSON shape;
the final implementation must
obtain the approved request, verified subject, employee and HR reference,
approval receipt/version and source-authoritative name and department from that
authority in the same transaction. For a new approved target, PL generates an
opaque connector ID and saves it with the member and receipt; an existing ID is
used only for a verified exact existing pair. The existing
`uat_member_planner_identity` trigger independently generates the native
`planner_person_id` when NULL is inserted; this identifier is not the connector
ID and the trigger is not bypassed. Neither a
browser-provided approval flag nor caller-only `final_qa_current_binding()` is
an acceptable target verifier. A missing, revoked or mismatching authority must
deny the command.

After the owners agree that contract, this candidate intends to create only a
dormant member and its exact source mapping atomically. Existing PL
managed guards stay enabled; access, planner access, tab `w` and
`workflow_planner` remain separately authorized. Exact replay must return the
original receipt without another member; changed subject, employee, approval or
mapping must fail without partial writes. Existing members and real employee
records must never be silently rebound. It explicitly inserts `active=false` (the
existing default is true), and verify user role, no Planner access, empty tabs,
native person ID, and no effective entitlements before issuing a receipt. Reject
orphan entitlements and incompatible mappings; replay must not repair or clear
existing privileges. Tests in
`tests/initial-member-onboarding.test.mjs` use an in-memory central test double;
they are not signed, native PostgreSQL, central or production proof. This code
has not yet been executed or reviewed with that test or the real verifier.
