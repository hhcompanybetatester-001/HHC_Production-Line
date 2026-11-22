# My Task UAT implementation

1. Add failing behavioral tests for authenticated Drive redirects and assigned clip context/status changes.
2. Add a small server helper using the existing tasks, profile, planner_slice and planner_patch RPCs. Preserve database authorization and version conflicts.
3. Add the responsive task workbench, reusing existing creation, planning, completion and paging actions. Pause refresh while editing and discard stale detail reads.
4. Run the test suite and browser checks at 320, 375, 414, 768 and desktop widths. Review the entire change and fix findings.
5. Package assets, set the UAT secret and deploy only hhc-production-line. Verify UAT login, private redirect and homepage; compare Production's deployment unchanged. Publish source on a feature branch.

Progress: isolated source checkout and dependencies ready; implementation in progress. User authorization covers UAT deployment; no additional approval gate.
