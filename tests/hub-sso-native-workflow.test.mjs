import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import worker from '../worker.mjs';
import { createWorkflowFixture, configuration, users } from './helpers/project-workflow-fixture.mjs';

// Isolated PGlite executes the repository's real PL SQL. The transport, broker,
// issuer and claim setting below are synthetic: this is not signed JWT proof.
const source = 'https://production.example.test';
const hub = 'https://hub.example.test';
const fakeToken = 'synthetic.payload.signature';
const fakeRef = 'r'.repeat(43);

function fakeStore() {
  const objects = new Map();
  return { getByName(name) {
    if (!objects.has(name)) {
      let transaction, session;
      objects.set(name, {
        async putTransaction(value) { transaction = structuredClone(value); },
        async takeTransaction(state) {
          if (!transaction || transaction.state !== state) return null;
          const value = transaction; transaction = null; return value;
        },
        async putSession(value) { session = structuredClone(value); },
        async getSession() { return session && structuredClone(session); },
        async deleteSession() { session = null; },
      });
    }
    return objects.get(name);
  }};
}
function cookie(response, name) {
  const header = response.headers.getSetCookie().find(value => value.startsWith(name + '='));
  assert.ok(header, 'expected host-only component cookie');
  return header.split(';')[0];
}

test('SSO reaches native workflow and native tab scope still denies an unentitled member', { timeout: 180000 }, async t => {
  const fixture = await createWorkflowFixture();
  t.after(() => fixture.db.close());
  const outsider = randomUUID();
  await fixture.db.query('insert into auth.users(id) values ($1)', [outsider]);
  await fixture.db.query('insert into auth.sessions(id,user_id) values ($1,$1)', [outsider]);
  await fixture.db.query(`insert into public.uat_members(user_id,full_name,department,planner_role,planner_person_id,system_role,username)
    values($1,'synthetic outsider','QA','team','synthetic outsider','user','synthetic-outsider')`, [outsider]);
  const draft = await fixture.command(users.planner, randomUUID(), 0, 'create', { config: configuration() });
  const project = await fixture.command(users.planner, draft.id, draft.version, 'start');
  let actor = users.author, brokerActive = true;
  const nativeCalls = [];
  const env = {
    APP_ENV: 'UAT', APP_MODULES: 'planner', WORKFLOWS_ENABLED: 'true', HUB_SSO_ENABLED: 'true',
    HUB_SSO_SOURCE_ORIGIN: source, HUB_SSO_HUB_ORIGIN: hub,
    HUB_SSO_CLIENT_ID: 'production', HUB_SSO_CLIENT_SECRET: 's'.repeat(48),
    SUPABASE_URL: 'https://db.example.test', SUPABASE_PUBLISHABLE_KEY: 'synthetic',
    PLANNER_SYNC: fakeStore(), ASSETS: { fetch: async () => new Response('fixture asset') },
  };
  t.mock.method(globalThis, 'fetch', async (input, options = {}) => {
    const url = new URL(input);
    if (url.origin === hub) {
      if (!brokerActive) return Response.json({ error: 'revoked' }, { status: 401 });
      const expires_at = new Date(Date.now() + 60000).toISOString();
      if (url.pathname === '/sso/token') return Response.json({ session_ref: fakeRef, expires_at });
      if (url.pathname === '/sso/introspect') return Response.json({ active: true, subject_id: actor, access_token: fakeToken, expires_at });
    }
    if (url.origin === 'https://db.example.test') {
      assert.equal(new Headers(options.headers).get('authorization'), 'Bearer ' + fakeToken);
      const name = url.pathname.split('/').pop();
      assert.ok(['uat_profile', 'uat_workflow_context', 'uat_workflow_detail', 'uat_workflow_command'].includes(name));
      nativeCalls.push({ name, actor });
      try {
        const payload = options.body ? JSON.parse(options.body) : {};
        const result = await fixture.as(actor, tx => {
          if (name === 'uat_workflow_detail') return tx.query('select public.uat_workflow_detail($1) as value', [payload.target_project]);
          if (name === 'uat_workflow_command') return tx.query('select public.uat_workflow_command($1,$2,$3,$4,$5) as value',
            [payload.target_project, payload.expected_version, payload.action, payload.payload, payload.request_id]);
          return tx.query(`select public.${name}() as value`);
        });
        return Response.json(result.rows[0].value);
      } catch (error) {
        if (error.code === '42501' || error.code === 'PT403') return Response.json({ code: error.code, message: 'forbidden' }, { status: 403 });
        if (error.code === 'PT404') return Response.json({ code: error.code, message: 'not_found' }, { status: 404 });
        if (error.code === 'PT409') return Response.json({ code: error.code, message: 'workflow_conflict' }, { status: 409 });
        throw error;
      }
    }
    throw new Error('Unexpected component destination');
  });
  const call = (path, init) => worker.fetch(new Request(source + path, init), env, {});
  const enter = async () => {
    const start = await call('/auth/sso/start');
    assert.equal(start.status, 303);
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    const response = await call('/auth/sso/callback', {
      method: 'POST', headers: { origin: hub, cookie: cookie(start, '__Secure-pl_sso_tx'), 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code: 'c'.repeat(43), state }),
    });
    assert.equal(response.status, 200);
    return cookie(response, '__Host-pl_sso');
  };

  const authorizedCookie = await enter();
  let response = await call('/api/workflows/context', { headers: { cookie: authorizedCookie } });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).profile.user_id, users.author);
  assert.ok(nativeCalls.some(value => value.name === 'uat_workflow_context' && value.actor === users.author));
  response = await call('/api/workflows/' + project.id, { headers: { cookie: authorizedCookie } });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).id, project.id);
  const requestId = randomUUID();
  const command = { version: project.version, action: 'submit', request_id: requestId,
    payload: { stage_id: project.runtime.stages[0].id, body: 'Synthetic component submission', artifact_ids: [] } };
  const submit = cookieValue => call('/api/workflows/' + project.id + '/commands', {
    method: 'POST', headers: { origin: source, cookie: cookieValue, 'content-type': 'application/json' }, body: JSON.stringify(command),
  });
  const counts = async () => (await fixture.db.query(`select
    (select count(*)::int from uat_private.workflow_event where project_id=$1) as events,
    (select count(*)::int from uat_private.workflow_receipt where request_id=$2) as receipts`, [project.id, requestId])).rows[0];
  const before = await counts();
  actor = outsider;
  const outsiderCookie = await enter();
  assert.ok([403, 404].includes((await submit(outsiderCookie)).status));
  assert.deepEqual(await counts(), before);
  actor = users.author;
  response = await submit(authorizedCookie);
  assert.equal(response.status, 200);
  const submitted = await response.json();
  assert.equal(submitted.id, project.id);
  assert.equal(submitted.version, project.version + 1);
  const afterSubmit = await counts();
  assert.equal(afterSubmit.receipts, before.receipts + 1);
  assert.equal(afterSubmit.events, before.events + 1);
  response = await submit(authorizedCookie);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).version, submitted.version);
  assert.deepEqual(await counts(), afterSubmit);
  brokerActive = false;
  assert.equal((await call('/api/workflows/context', { headers: { cookie: authorizedCookie } })).status, 401);

  brokerActive = true;
  actor = users.noWork;
  const noWorkCookie = await enter();
  response = await call('/api/workflows/context', { headers: { cookie: noWorkCookie } });
  assert.equal(response.status, 403);
  assert.ok(nativeCalls.some(value => value.name === 'uat_workflow_context' && value.actor === users.noWork));
  actor = outsider;
  response = await call('/api/workflows/' + project.id, { headers: { cookie: outsiderCookie } });
  assert.ok([403, 404].includes(response.status), `unassigned native outsider denied; got ${response.status}`);
  assert.ok(nativeCalls.some(value => value.name === 'uat_workflow_detail' && value.actor === outsider));
});
