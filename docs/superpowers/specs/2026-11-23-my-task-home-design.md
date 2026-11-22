# UAT My Task home

Approved by the user on 2026-11-23: implement and deploy to UAT only. Production must remain unchanged.

Use a dark purple workbench inspired by the supplied screenshots. A simple task list with Today, Tomorrow, All and Completed filters sits beside the selected task detail on desktop. Overdue tasks remain prominent. On mobile, open a task detail and return to the same list position.

Preserve personal task creation, assignment, completed paging, date planning, session handling and guarded automatic refresh. The personal completion checkbox and the source clip status are separate. Source status uses the existing planner permission checks and optimistic version conflict protection. No invented completion percentage, comments or checklist.

The approved shared Drive folder is a Worker secret, BRIEF_DRIVE_FOLDER_URL. The frontend links only to /api/resources/briefs. The endpoint validates the session through the existing profile RPC before redirecting, with no-store and no-referrer headers. Only HTTPS drive.google.com/drive/folders/ destinations are accepted. Authorized users can see the destination after opening it. Do not commit the actual URL.

No database migration or new dependency is needed. Work in the isolated checkout and feature branch. Verify behavior, responsive layout, server authorization, stale saves and regressions before UAT deployment. Record the Production deployment before and after as a read-only check.
