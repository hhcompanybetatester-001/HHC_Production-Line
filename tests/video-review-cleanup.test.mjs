import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import worker from '../worker.mjs';

const cleanupToken = 'c'.repeat(64);
const first = '10000000-0000-4000-8000-000000000001';
const second = '10000000-0000-4000-8000-000000000002';
const scope = '10000000-0000-4000-8000-000000000003';

async function edge(fetch, overrides = {}) {
  let handler;
  const env = {
    SUPABASE_URL: 'https://database.example.test',
    SUPABASE_SECRET_KEYS: '{"default":"sb_secret_fixture"}',
    REVIEW_CLEANUP_TOKEN: cleanupToken,
    ...overrides,
  };
  const source = await readFile(new URL('../supabase/functions/uat-review-cleanup/index.ts', import.meta.url), 'utf8');
  runInNewContext(stripTypeScriptTypes(source), {
    Deno: { env: { get: name => env[name] }, serve: value => { handler = value; } },
    URL, Headers, Request, Response, TextEncoder, crypto, fetch, console,
  });
  return ({ token = cleanupToken, method = 'POST' } = {}) => handler(new Request('https://edge.example.test', {
    method,
    headers: token === null ? {} : { authorization: 'Bearer ' + token },
  }));
}

test('cleanup rejects missing or incorrect credentials before any privileged request', async () => {
  let calls = 0;
  const invoke = await edge(async () => { calls += 1; return Response.json({}); });
  assert.equal((await invoke({ token: null })).status, 403);
  assert.equal((await invoke({ token: 'wrong' })).status, 403);
  assert.equal((await invoke({ method: 'GET' })).status, 405);
  assert.equal(calls, 0);
});

test('cleanup fails closed when the current Supabase secret key configuration is absent or malformed', async () => {
  for (const overrides of [
    { SUPABASE_SECRET_KEYS: '', SUPABASE_SECRET_KEY: '', SUPABASE_SERVICE_ROLE_KEY: '' },
    { SUPABASE_SECRET_KEYS: '{broken', SUPABASE_SECRET_KEY: '', SUPABASE_SERVICE_ROLE_KEY: '' },
    { SUPABASE_URL: 'not-a-url' },
  ]) {
    let calls = 0;
    const invoke = await edge(async () => { calls += 1; return Response.json({}); }, overrides);
    const response = await invoke();
    assert.equal(response.status, 503);
    assert.equal(calls, 0);
  }
});

test('authoritative candidates are bounded, deleted one-by-one, and marked with idempotent success', async () => {
  const calls = [];
  const candidates = [
    { id: first, path: scope + '/' + first, state: 'abandoned', cleanup_attempts: 1 },
    { id: second, path: scope + '/' + second, state: 'abandoned', cleanup_attempts: 2 },
  ];
  const invoke = await edge(async (url, options) => {
    calls.push({ path: url.pathname, method: options.method, body: options.body && JSON.parse(options.body), headers: options.headers });
    assert.equal(options.headers.get('apikey'), 'sb_secret_fixture');
    assert.equal(options.headers.get('authorization'), null);
    if (url.pathname.endsWith('/uat_review_cleanup_candidates')) {
      assert.deepEqual(JSON.parse(options.body), { batch_size: 100 });
      return Response.json(candidates);
    }
    if (url.pathname.includes('/storage/v1/object/')) return new Response(null, { status: url.pathname.endsWith(first) ? 204 : 404 });
    if (url.pathname.endsWith('/uat_review_cleanup_mark')) {
      assert.equal(JSON.parse(options.body).deletion_succeeded, true);
      return Response.json({ ok: true });
    }
    throw new Error('unexpected request ' + url.pathname);
  });
  const response = await invoke();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { selected: 2, deleted: 2, failed: 0, remaining: false });
  assert.equal(calls.filter(call => call.method === 'DELETE').length, 2);
  assert.equal(calls.filter(call => call.path.endsWith('/uat_review_cleanup_mark')).length, 2);
  assert.equal(JSON.stringify(calls).includes(cleanupToken), false);
});

test('a storage failure is recorded for retry while successful candidates still complete', async () => {
  const marks = [];
  const invoke = await edge(async (url, options) => {
    if (url.pathname.endsWith('/uat_review_cleanup_candidates')) return Response.json([
      { id: first, path: scope + '/' + first, state: 'abandoned', cleanup_attempts: 1 },
      { id: second, path: scope + '/' + second, state: 'abandoned', cleanup_attempts: 1 },
    ]);
    if (url.pathname.includes('/storage/v1/object/')) return new Response(null, { status: url.pathname.endsWith(first) ? 503 : 204 });
    const body = JSON.parse(options.body);
    marks.push(body);
    return Response.json({ ok: true });
  });
  const response = await invoke();
  assert.equal(response.status, 503);
  assert.deepEqual(marks, [
    { target_attachment: first, deletion_succeeded: false, cleanup_failure_code: 'storage_503' },
    { target_attachment: second, deletion_succeeded: true, cleanup_failure_code: null },
  ]);
  assert.deepEqual(await response.json(), { selected: 2, deleted: 1, failed: 1, remaining: true });
});

test('committed, malformed, or over-limit database output can never become a deletion target', async () => {
  for (const candidates of [
    [{ id: first, path: scope + '/' + first, state: 'committed', cleanup_attempts: 0 }],
    [{ id: 'bad', path: '../private', state: 'abandoned', cleanup_attempts: 1 }],
    Array.from({ length: 101 }, (_, index) => ({
      id: '10000000-0000-4000-8000-' + String(index).padStart(12, '0'),
      path: 'scope/item-' + index,
      state: 'abandoned',
      cleanup_attempts: 1,
    })),
  ]) {
    let deletes = 0;
    const invoke = await edge(async (url) => {
      if (url.pathname.endsWith('/uat_review_cleanup_candidates')) return Response.json(candidates);
      deletes += 1;
      return new Response(null, { status: 204 });
    });
    assert.equal((await invoke()).status, 502);
    assert.equal(deletes, 0);
  }
});

test('scheduled maintenance invokes cleanup without making calendar sync depend on it', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (address, options = {}) => {
    const url = new URL(address);
    calls.push({ url, options });
    if (url.pathname === '/functions/v1/uat-review-cleanup') {
      return new Response('cleanup unavailable', { status: 503 });
    }
    throw new Error(`unexpected fetch ${url}`);
  });

  await worker.scheduled({}, {
    APP_ENV: 'UAT',
    SUPABASE_URL: 'https://project.supabase.co',
    SUPABASE_PUBLISHABLE_KEY: 'publishable',
    REVIEW_CLEANUP_TOKEN: cleanupToken,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.pathname, '/functions/v1/uat-review-cleanup');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers.authorization, `Bearer ${cleanupToken}`);
  assert.equal(calls[0].options.headers.apikey, 'publishable');
});
