# Production Line personal-task entry proposal

This follow-up is separate from frozen package `990a9d4a9dfd3daabe7f8022b24935dd0eceba39`. Hub owns its task list; PL owns personal task creation and authorization.

For an existing mapped, active PL member, Hub may request `POST /api/hub/entry/personal-tasks/launch` with the member's PL bearer in `Authorization: Bearer <token>` and an empty body. No task ID, actor ID, destination, or credentials belong in the request body. The response is `{ "url": "<PL origin>/hub/task/launch/<one-time-code>" }`. The response is `no-store`; Hub should navigate to the URL immediately and not log or persist it. The code expires within 60 seconds.

The source resolves the member through its existing profile check at issue and again at redemption. An anonymous browser is directed through normal PL login; a different signed-in PL user gets 403 without consuming the code. An inactive or revoked member cannot redeem it. The source then consumes the code once and redirects to `/`, whose existing My Tasks section includes `+ เพิ่มงานส่วนตัว`; this does not create a task. Existing source `POST /api/tasks/personal` enforces its own membership check when the person submits the form. The entry does not convey Hub session tokens or create permissions.

The endpoint shares `HUB_SOURCE_API_ENABLED` and existing deployment gating with the existing Hub task API. Disabled deployments return 404. No database migration, grant, role, fake task, or change to task launch is required. HTTP errors follow the existing source API (`400` invalid body, `401` missing or invalid bearer, `403` denied member, `404` disabled or expired, `503` unavailable); the redirect code is not reusable.

This is a proposed source contract pending Hub-side acceptance and a joint isolated browser fixture. The already running 56940 profile and frozen release are not modified by this follow-up.
