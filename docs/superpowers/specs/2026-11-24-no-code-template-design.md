# No-code workflow template design (UAT only)

Approved direction: configure and reuse project workflow/assignments without code, using the existing secured workflow and Planner. The previous parallel/all-required execution and immutable baseline remain the authority.

Approaches considered: embedding live rules into legacy Planner Work would mix unrelated persistence/authorization, while an external workflow engine adds permissions and infrastructure. Use a private versioned catalog with an operator-friendly form, plus existing draft and My Task paths.

Admin maintains templates by job type, edits a private draft, publishes immutable numbered releases, retires templates from new selection, or reopens a retired draft explicitly. Existing scoped Admin/Co-Admin planners can select a published template and map reusable local labels to existing eligible people, or use fixed named identities. An approval route is chosen as a published template variant before starting; no custom scripts, automatic skipping, serial gates, broad access or live structure changes are added. All V1 review slots remain parallel and required. Existing non-template projects remain usable.

The template first materializes an unsaved project copy, with fresh identities and eligible assignment bindings; project owner must review dates/assignments and manually save/start through V1. No migration rewrites legacy Work or existing project data. Existing workflow inbox remains the operational surface. No deploy, merge, production, external notifications, new permissions or costs.
