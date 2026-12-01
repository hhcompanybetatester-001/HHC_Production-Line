# Calendar Subscription UAT Implementation Plan

> Work through the database, iCalendar feed, and browser controls independently and verify them together before publishing UAT.

**Goal** Let a Hamhang member subscribe once to their own read-only planner calendar and show or hide it in Google Calendar or Apple Calendar.

**Architecture** The Worker generates a per-user random URL and persists only its digest. Supabase verifies the URL token against that digest on each fetch. The Worker returns an iCalendar feed of the current assignments for the link's active owner. The owner can rotate or revoke the link from an authenticated session.

**Constraints** UAT only. Planner `clip` and `work` assignments with a date only. Use Bangkok all-day deadlines. Export the title and the protected planner link. A subscription URL grants read access to anyone holding it. Visibility and refresh cadence belong to the calendar client.

1. Add the private digest table and owner-scoped RPCs. Test access, rotation, revocation, and suspension.
2. Serialize dated assignments to iCalendar. Test stable UIDs, all-day dates, escaped fields, and UTF-8 line folding.
3. Add My Task controls for issuing, copying, replacing, and revoking the link. Verify the visible instructions and responsive UI.
4. Test authenticated link management and anonymous feed requests with a valid or revoked URL. Verify the connector build contains the new browser and Worker modules.
5. Deploy the migration and Worker solely to `HHC_Production-Line` UAT. Verify the real feed and subscribe with a UAT fixture on the company Google Calendar when available.

