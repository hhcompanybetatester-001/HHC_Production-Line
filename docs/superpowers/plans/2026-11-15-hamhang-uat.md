# HAMHANG UAT Implementation Plan

**Goal** Deliver two UAT modules that share verified accounts and use PostgreSQL for persistence. The production environment is a later deployment of the accepted version.

**Architecture** Cloudflare Worker serves the existing planner UI and the cash request UI. It forwards authenticated requests to Supabase using the user's access token. PostgreSQL validates roles and transitions, and Storage holds private evidence. UAT uses synthetic data.

1. Verify database behavior with PostgreSQL tests for stale planner saves, protected settings, same-requester approval, returns, and repeated payment confirmation. Create the Supabase migration and test against PostgreSQL.
2. Serve sign-in and both modules with Wrangler. Replace the planner's sheet connector and demo role with versioned reads and writes tied to the server account. Implement the cash form, evidence upload, role-specific actions and history.
3. Start the local Supabase stack using Docker, create UAT-only test users, and check both modules end to end. Deploy the same UAT build once the company hosting accounts are available.

**UAT workflow assumption** Purchasing submits, HR reviews or returns, and Accounting confirms payment. Accounting can close a paid request. The company can confirm this sequence when testing.

