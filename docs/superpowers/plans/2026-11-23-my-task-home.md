# My Task UAT implementation

1. Add failing behavioral tests for authenticated Drive redirects and assigned clip context/status changes.
2. Add a small server helper using the existing tasks, profile, planner_slice and planner_patch RPCs. Preserve database authorization and version conflicts.
3. Add the responsive task workbench, reusing existing creation, planning, completion and paging actions. Pause refresh while editing and discard stale detail reads.
4. Run the test suite and browser checks at 320, 375, 414, 768 and desktop widths. Review the entire change and fix findings.
5. Package assets, set the UAT secret and deploy only hhc-production-line. Verify UAT login, private redirect and homepage; compare Production's deployment unchanged. Publish source on a feature branch.

Implementation and final review complete. User authorization covers UAT deployment; no additional approval gate.

Validation: 158/158 Node tests; browser checks for Today/Tomorrow/All/Completed, history paging, personal/assignment forms, completion, date/status draft guards, resource URL and 320/375/414/768/1440 widths. Desktop and mobile screenshots visually reviewed.

Final: fixed read-only summary-tab status controls — `read-only planner tabs show context without offering an unusable status editor` RED→GREEN, suite 158/158.
Final: fixed independent draft loss and controls editable during a pending status save — browser `--draft-guards` reproduced both failures RED→GREEN, suite 158/158.
Final: no rulings, deferred minor findings or declined review areas.

Deployment: UAT only. Production baseline version b3815405-2c28-4727-9cd8-93ec54d59c75 recorded before deployment. The actual Drive URL is absent from repository/public assets and configured as a UAT Worker secret.

Released on 2026-11-23 (Asia/Bangkok): UAT version c2298be5-8bc4-4d15-b380-b95ac0f6a298, 100% traffic. Application source commit 84c5af9e33944190950e922840c7c03bc000ead0 on codex/my-task-home-uat. No merge to the shared uat branch.

Post-deploy smoke check passed: admin login, five deployed assets match local source exactly, authenticated brief redirect 303/no-store/no-referrer, anonymous access 401, all filters, original forms opened without creating records, no mobile overflow, zero browser page errors. Production deployment version and public homepage SHA-256 both unchanged. Existing primary-admin task projection contains no tasks; no sample records were inserted into UAT.
