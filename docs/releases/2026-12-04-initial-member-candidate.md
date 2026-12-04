# Initial PL membership: source-only interface

This candidate does not enable onboarding and must not be installed as a
release. `uat_private.pl_initial_member(uuid)` always fails closed. There is no
new API or service-role grant, and no business write. The receipt table is a
private, immutable interface candidate and has not been installed.

Central has proposed `hhc_admin.pl_initial_member_context(uuid)` for a
target-specific check. Its return type, executing owner, lock order, current
actor and lifecycle checks are not yet pinned. The future implementation must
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

After the owners agree that contract, a reviewed implementation should create
only a dormant member and its exact source mapping atomically. Existing PL
managed guards stay enabled; access, planner access, tab `w` and
`workflow_planner` remain separately authorized. Exact replay must return the
original receipt without another member; changed subject, employee, approval or
mapping must fail without partial writes. Existing members and real employee
records must never be silently rebound. Explicitly insert `active=false` (the
existing default is true), and verify user role, no Planner access, empty tabs,
the native person ID, and no effective entitlements before issuing a receipt. Reject
orphan entitlements and incompatible mappings; replay must not repair or clear
existing privileges. Tests in
`tests/initial-member-onboarding.test.mjs` use an in-memory central test double;
they are not signed, native PostgreSQL, central or production proof.
