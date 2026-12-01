import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker from '../worker.mjs';

const origin = 'http://127.0.0.1:56420';
const bearer = 'synthetic.jwt.token';

test('Worker exposes the gated Hub source API in UAT and explicitly enabled Production with backend bearer auth', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, options = {}) => {
    const url = new URL(input);
    const name = url.pathname.split('/').at(-1).replace(/^uat_/, '');
    calls.push({ name, authorization: options.headers.authorization, body: JSON.parse(options.body) });
    if (name === 'profile') return Response.json({ user_id: '10000000-0000-4000-8000-000000000001', planner_tabs: ['w'] });
    if (name === 'tasks') return Response.json({ tasks: [] });
    if (name === 'workflow_list') return Response.json({
      projects: [], tasks: [], notifications: [], has_more: false, next_cursor: null,
      production_tasks_v2: { contract_version: 'production_tasks_v2', active: [], completed: [] },
    });
    return Response.json({ message: 'unexpected' }, { status: 500 });
  });
  const response = await worker.fetch(new Request(origin + '/api/hub/tasks?view=active&page=1', {
    headers: { authorization: `Bearer ${bearer}` },
  }), {
    APP_ENV: 'UAT',
    APP_MODULES: 'planner',
    HUB_SOURCE_API_ENABLED: 'true',
    SUPABASE_URL: 'http://127.0.0.1:56421',
    SUPABASE_PUBLISHABLE_KEY: 'local-publishable-key',
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    contractVersion: 'production_tasks_v2', view: 'active', page: 1, pageSize: 20, total: 0, hasMore: false, items: [],
  });
  assert.deepEqual(calls.map(call => call.name), ['profile', 'tasks', 'workflow_list']);
  assert(calls.every(call => call.authorization === `Bearer ${bearer}`));

  const disabled = await worker.fetch(new Request(origin + '/api/hub/tasks?view=active&page=1', {
    headers: { authorization: `Bearer ${bearer}` },
  }), {
    APP_ENV: 'PROD', APP_MODULES: 'planner', HUB_SOURCE_API_ENABLED: 'false',
  });
  assert.equal(disabled.status, 404);
  const production = await worker.fetch(new Request(origin + '/api/hub/tasks?view=active&page=1', {
    headers: { authorization: `Bearer ${bearer}` },
  }), {
    APP_ENV: 'PROD', APP_MODULES: 'planner', HUB_SOURCE_API_ENABLED: 'true',
    SUPABASE_URL: 'https://oxqbyzzojmkoytvkafsp.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'publishable-test',
  });
  assert.equal(production.status, 200);
  assert.deepEqual((await production.json()).items, []);
});
