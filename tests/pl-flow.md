# Video planning check

From the PL repository root with its local test dependencies installed, run `node tests/pl-flow.mjs`. The script uses the existing in-memory workflow fixture and never launches a Worker.

Checks a seven-day plan, assignment, My Task queues, lead review, handoff to the editor, a returned cut, resubmission and approval of revision 2. Input consists of synthetic text only. Media upload, company isolation, live accounts, dates in a deployed calendar and the UAT route are outside this check.
