import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import worker from '../worker.mjs';

const db = new PGlite({ extensions: { pgcrypto } });
const migrations = new URL('../supabase/migrations/', import.meta.url);
const editor = '00000000-0000-4000-8000-000000000001';
const colleague = '00000000-0000-4000-8000-000000000002';
const admin = '00000000-0000-4000-8000-000000000003';
const editorSecret = 'a'.repeat(64);
const colleagueSecret = 'b'.repeat(64);
const rotatedSecret = 'c'.repeat(64);
const editorGoogleSecret = 'd'.repeat(64);
const colleagueGoogleSecret = 'e'.repeat(64);
const rotatedGoogleSecret = 'f'.repeat(64);
const digest = secret => createHash('sha256').update(secret, 'utf8').digest('hex');
const editorDigest = digest(editorSecret);
const colleagueDigest = digest(colleagueSecret);
const rotatedDigest = digest(rotatedSecret);
const inactive = { active: false, created_at: null };
const plannerModifiedAt = '2026-11-15T10:00:00+00:00';

test('the Worker and durable database queue sync two connected assignees through moves, failures and disconnect', async t => {
  const origin = 'https://uat.hamhang.example';
  const path = '/api/calendar/google-sync';
  const key = '1'.repeat(64);
  const env = {
    APP_ENV: 'UAT', APP_MODULES: 'planner', SUPABASE_URL: 'https://uat.db.example',
    SUPABASE_PUBLISHABLE_KEY: 'fixture', GOOGLE_CALENDAR_ORIGIN: origin,
    GOOGLE_CALENDAR_CLIENT_ID: 'fixture', GOOGLE_CALENDAR_CLIENT_SECRET: 'fixture',
    GOOGLE_CALENDAR_SYNC_KEY: key, GOOGLE_CALENDAR_TOKEN_KEY: '2'.repeat(64),
  };
  const state = (await db.query('select state from public.uat_planner where id')).rows[0].state;
  await db.query("insert into uat_private.google_calendar_worker (key_digest) values (decode($1, 'hex'))", [digest(key)]);
  t.after(async () => {
    await db.exec('delete from uat_private.google_calendar_connection; delete from uat_private.google_calendar_worker');
    await db.query('update public.uat_planner set state = $1 where id', [state]);
  });

  const work = { id: 'sync-qa', n: 'Sync QA', s: '2030-06-15', e: '2030-06-15', a: ['editor'] };
  const plan = patch => db.query('update public.uat_planner set state = $1 where id',
    [{ ...state, t: [], o: [], w: patch ? [{ ...work, ...patch }] : [] }]);
  const calendars = new Map();
  const revoked = [];
  let failFor = null;
  let googleWrites = 0;
  const scope = 'https://www.googleapis.com/auth/calendar.app.created';

  const workerRpc = (operation, input, capability) => db.transaction(async tx => {
    await tx.exec('set local role anon');
    await tx.query("select set_config('request.headers', $1, true)", [
      JSON.stringify({ 'x-hamhang-calendar-key': capability }),
    ]);
    return (await tx.query('select public.uat_google_calendar_worker($1, $2) as result',
      [operation, input])).rows[0].result;
  });
  await assert.rejects(workerRpc('status', { user_id: editor }, '3'.repeat(64)), /calendar_worker_forbidden/);

  t.mock.method(globalThis, 'fetch', async (address, options) => {
    const url = new URL(address);
    if (url.pathname.endsWith('/uat_profile')) {
      const jwt = options.headers.authorization.split('.')[1];
      return Response.json({ user_id: JSON.parse(Buffer.from(jwt, 'base64url')).sub });
    }
    if (url.pathname.endsWith('/uat_google_calendar_worker')) {
      const { operation, input } = JSON.parse(options.body);
      const result = await workerRpc(operation, input, options.headers['x-hamhang-calendar-key']).catch(error => {
        t.diagnostic(operation + ': ' + error.message);
        throw error;
      });
      return Response.json(result);
    }
    if (url.pathname === '/token') {
      const params = options.body;
      const user = params.get('code') || params.get('refresh_token').slice('refresh-'.length);
      return Response.json({ access_token: user, refresh_token: 'refresh-' + user, scope });
    }
    if (url.pathname === '/revoke') {
      revoked.push(options.body.get('token'));
      return new Response(null, { status: 200 });
    }
    const user = options.headers.authorization.slice('Bearer '.length);
    assert.equal(url.origin, 'https://www.googleapis.com');
    if (url.pathname === '/calendar/v3/calendars' && options.method === 'POST') {
      calendars.set(user, new Map());
      return Response.json({ id: user });
    }
    const target = calendars.get(user);
    const [, calendarId, eventId] = /\/calendars\/([^/]+)(?:\/events(?:\/([^/]+))?)?$/.exec(url.pathname);
    assert.equal(calendarId, user);
    if (options.method === 'DELETE' && !eventId) {
      calendars.delete(user);
      return new Response(null, { status: 204 });
    }
    if (options.method === 'DELETE') {
      return new Response(null, { status: target.delete(eventId) ? 204 : 410 });
    }
    googleWrites++;
    if (user === failFor) return Response.json({}, { status: 503 });
    const event = JSON.parse(options.body);
    if (options.method === 'PUT' && !target.has(event.id)) return Response.json({}, { status: 404 });
    if (options.method === 'POST' && target.has(event.id)) return Response.json({}, { status: 409 });
    target.set(event.id, event);
    return Response.json(event);
  });

  const request = async (user, method = 'GET', suffix = '', body) => {
    const claims = Buffer.from(JSON.stringify({ sub: user, session_id: user,
      exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
    return worker.fetch(new Request(origin + path + suffix, {
      method,
      headers: { origin, cookie: '__Host-hamhang_session=test.' + claims + '.fixture',
        'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), env);
  };
  const sync = () => worker.scheduled({}, env);
  const status = async user => (await (await request(user)).json()).state;
  const connect = async user => {
    const auth = await (await request(user, 'POST')).json();
    const url = new URL(auth.authorization_url);
    assert.equal(url.searchParams.get('scope'), scope);
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    const input = { code: user, state: url.searchParams.get('state') };
    assert.equal((await request(user === editor ? colleague : editor, 'POST', '/complete', input)).status, 400);
    const completed = await request(user, 'POST', '/complete', input);
    assert.equal(completed.status, 202, await completed.text());
    assert.equal((await request(user, 'POST', '/complete', input)).status, 400);
  };
  await plan({});
  await connect(editor);
  await connect(colleague);
  const stored = (await db.query('select encrypted_token from uat_private.google_calendar_connection')).rows;
  assert.equal(stored.length, 2);
  assert.ok(stored.every(record => /^[\w-]+\.[\w-]+$/.test(record.encrypted_token) &&
    !record.encrypted_token.includes('refresh-')));
  await sync();
  assert.equal(await status(editor), 'synced');
  assert.equal(calendars.get(editor).size, 1, 'only the assigned Planner work is sent');
  assert.equal(calendars.get(colleague).size, 0);
  const originalId = [...calendars.get(editor).keys()][0];

  await plan({ s: '2030-06-16', e: '2030-06-16' });
  await sync();
  assert.equal(calendars.get(editor).get(originalId).start.date, '2030-06-16');
  assert.equal(calendars.get(editor).size, 1);
  const previousWrites = googleWrites;
  assert.equal((await request(editor, 'POST', '/retry')).status, 202);
  await sync();
  assert.equal(googleWrites, previousWrites + 1);
  assert.equal(calendars.get(editor).size, 1);

  failFor = colleague;
  await plan({ a: ['colleague'] });
  await sync();
  assert.equal(calendars.get(editor).size, 0);
  assert.equal(calendars.get(colleague).size, 0);
  assert.equal(await status(colleague), 'retrying');
  failFor = null;
  await db.query("update uat_private.google_calendar_connection set next_at = now() where user_id = $1", [colleague]);
  await sync();
  assert.equal(calendars.get(colleague).get(originalId).summary, 'Sync QA');
  assert.equal(await status(colleague), 'synced');

  await plan(null);
  await sync();
  assert.equal(calendars.get(colleague).size, 0);
  assert.equal((await request(colleague, 'DELETE')).status, 202);
  await sync();
  assert.equal(calendars.has(colleague), false);
  assert.equal(await status(colleague), 'disconnected');
  assert.deepEqual(revoked, ['refresh-' + colleague]);
  assert.equal(calendars.has(editor), true);
});

before(async () => {
  await db.exec(`
    create schema auth;
    create schema storage;
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create table auth.users(id uuid primary key, email text, encrypted_password text, deleted_at timestamptz);
    create table auth.sessions(id uuid primary key, user_id uuid references auth.users on delete cascade);
    create function auth.jwt() returns jsonb language sql stable
      as 'select jsonb_build_object(''session_id'', nullif(current_setting(''request.jwt.claim.sub'', true), ''''))';
    create function auth.uid() returns uuid language sql stable
      as 'select nullif(current_setting(''request.jwt.claim.sub'', true), '''')::uuid';
    create table storage.buckets(id text primary key, name text, public boolean,
      file_size_limit bigint, allowed_mime_types text[]);
    create table storage.objects(bucket_id text, name text);
    alter table storage.objects enable row level security;
  `);
  const files = (await readdir(migrations)).filter(file => file.endsWith('.sql')).sort();
  for (const file of files) await db.exec(await readFile(new URL(file, migrations), 'utf8'));

  await db.query('insert into auth.users (id) select unnest($1::uuid[])', [[editor, colleague, admin]]);
  await db.exec('insert into auth.sessions (id, user_id) select id, id from auth.users');
  await db.query(`
    insert into public.uat_members (user_id, username, full_name, department, system_role, planner_person_id)
    values ($1, 'editor', 'Editor', 'Test', 'user', 'editor'),
           ($2, 'colleague', 'Colleague', 'Test', 'user', 'colleague'),
           ($3, 'admin', 'Admin', 'Test', 'admin', 'admin')
  `, [editor, colleague, admin]);
  await db.query(`
    insert into uat_private.general_task (title, description, assignee_id, assigned_by_id, due_at)
    values ('General task', 'Internal note', $1, $2, '2030-06-15T17:00:00+07:00')
  `, [editor, admin]);
  await db.query(`
    with created as (
      insert into uat_private.personal_task (owner_id, title, description)
      values ($1, 'Personal task', 'Private note') returning id
    )
    insert into uat_private.task_plan (user_id, task_id, planned_on)
    select $1, 'personal:' || id, '2030-06-15' from created
  `, [editor]);
  await db.query('update public.uat_planner set state = $1::jsonb, updated_at = $2 where id', [{
    ch: [{ id: 'yt', on: true }],
    t: [{ id: 'clip1', n: 'ตัดคลิป', note: 'Internal clip note', chs: ['yt'],
      ded: ['editor'], dt: ['2030-06-15'] }],
    w: [
      { id: 'shared', n: 'งานร่วมกัน', note: 'Internal work note', a: ['editor', 'colleague'],
        s: '2030-06-16', e: '2030-06-18' },
      { id: 'undated', n: 'Undated work', a: ['editor'] },
      { id: 'other', n: 'Other work', a: ['colleague'], s: '2030-06-15' },
      { id: 'admin', n: 'Admin work', a: ['admin'], s: '2030-06-15' }
    ],
    o: [{ tid: 'clip1', k: '2030-06-15', n: 1, ete: '2030-06-14' }],
    pp: [], st: [], cfg: {}
  }, plannerModifiedAt]);
});

beforeEach(async () => {
  await db.exec(`
    update public.uat_members set active = true, deleted_at = null where not active;
    update auth.users set deleted_at = null where deleted_at is not null;
    delete from uat_private.calendar_subscription;
    delete from uat_private.calendar_google_subscription;
  `);
});

after(() => db.close());

async function asRole(role, user, sql, args = []) {
  return db.transaction(async tx => {
    await tx.exec(`set local role ${role}`);
    if (user) await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [user]);
    return (await tx.query(sql, args)).rows[0].result;
  });
}

function status(user, role = 'authenticated') {
  return asRole(role, user, 'select public.uat_calendar_subscription_status() as result');
}

function create(user, digest, replace = false, role = 'authenticated') {
  return asRole(role, user, 'select public.uat_calendar_subscription_create($1, $2) as result', [digest, replace]);
}

function revoke(user, role = 'authenticated') {
  return asRole(role, user, 'select public.uat_calendar_subscription_delete() as result');
}

function feed(secret, role = 'anon') {
  return asRole(role, null, 'select public.uat_calendar_subscription_feed(subscription_secret => $1) as result', [secret]);
}

function googleStatus(user, role = 'authenticated') {
  return asRole(role, user, 'select public.uat_calendar_google_subscription_status() as result');
}

function createGoogle(user, secret, replace = false, role = 'authenticated') {
  return asRole(role, user, 'select public.uat_calendar_google_subscription_create($1, $2) as result', [digest(secret), replace]);
}

function revokeGoogle(user, role = 'authenticated') {
  return asRole(role, user, 'select public.uat_calendar_google_subscription_delete() as result');
}

function googleFeed(secret, role = 'anon') {
  return asRole(role, null, 'select public.uat_calendar_google_subscription_feed(subscription_secret => $1) as result', [secret]);
}

test('subscription management requires an authenticated active member and direct table access is disabled', async () => {
  await assert.rejects(status(editor, 'anon'), { code: '42501' });
  await assert.rejects(status(null), { code: '42501' });
  await assert.rejects(create(editor, editorDigest, false, 'anon'), { code: '42501' });
  await assert.rejects(revoke(editor, 'anon'), { code: '42501' });
  await assert.rejects(feed(editorSecret, 'authenticated'), { code: '42501' });
  for (const role of ['anon', 'authenticated', 'service_role']) {
    await assert.rejects(asRole(role, editor, 'select * from uat_private.calendar_subscription'), { code: '42501' });
  }
  const { rows } = await db.query(`
    select relrowsecurity from pg_class where oid = 'uat_private.calendar_subscription'::regclass
  `);
  assert.deepEqual(rows, [{ relrowsecurity: true }]);
});

test('only exact lowercase hexadecimal strings can be stored as digests or accepted as link tokens', async () => {
  for (const malformed of [null, '', editorDigest.toUpperCase(), editorDigest.slice(1), editorDigest + '\n', 'z'.repeat(64)]) {
    await assert.rejects(create(editor, malformed), { code: '22023' });
    assert.equal(await feed(malformed), null);
  }
  assert.equal(await feed(editorSecret), null);
  assert.deepEqual(await status(editor), inactive);
});

test('the feed requires the original link token even if its stored digest is known', async () => {
  await create(editor, editorDigest);
  const result = await asRole('anon', null, 'select public.uat_calendar_subscription_feed($1) as result', [editorDigest]);
  assert.equal(result, null);
  assert.ok(await feed(editorSecret));
});

test('subscription status and rotation are scoped to the signed-in owner', async () => {
  assert.deepEqual(await status(editor), inactive);
  const created = await create(editor, editorDigest);
  assert.deepEqual(Object.keys(created).sort(), ['active', 'created_at']);
  assert.equal(created.active, true);
  assert.ok(Math.abs(Date.now() - Date.parse(created.created_at)) < 30_000);
  assert.deepEqual(await status(editor), created);
  assert.deepEqual(await status(colleague), inactive);
  await assert.rejects(create(editor, rotatedDigest), { code: 'PT409', message: 'calendar_subscription_exists' });
  assert.ok(await feed(editorSecret));
  assert.equal(await feed(rotatedSecret), null);

  await assert.rejects(create(colleague, editorDigest), { code: '23505' });
  const colleagueStatus = await create(colleague, colleagueDigest);
  const rotated = await create(editor, rotatedDigest, true);
  assert.deepEqual(await status(editor), rotated);
  assert.deepEqual(await status(colleague), colleagueStatus);
  assert.equal(await feed(editorSecret), null);
  assert.ok(await feed(rotatedSecret));
  assert.ok(await feed(colleagueSecret));
});

test('anonymous subscription requests see only the owner’s dated planner assignments in Bangkok', async () => {
  await create(editor, editorDigest);
  await create(colleague, colleagueDigest);
  assert.deepEqual(await feed(editorSecret), { modified_at: plannerModifiedAt, tasks: [
    { id: 'clip:clip1:2030-06-15:1', title: 'ตัดคลิป', source: 'clip', due_date: '2030-06-14' },
    { id: 'work:shared', title: 'งานร่วมกัน', source: 'work', due_date: '2030-06-18' }
  ] });
  assert.deepEqual(await feed(colleagueSecret), { modified_at: plannerModifiedAt, tasks: [
    { id: 'work:other', title: 'Other work', source: 'work', due_date: '2030-06-15' },
    { id: 'work:shared', title: 'งานร่วมกัน', source: 'work', due_date: '2030-06-18' }
  ] });
});

test('deleting a subscription immediately revokes its feed and preserves another owner’s link', async () => {
  await create(editor, editorDigest);
  await create(colleague, colleagueDigest);
  assert.deepEqual(await revoke(editor), inactive);
  assert.deepEqual(await revoke(editor), inactive);
  assert.deepEqual(await status(editor), inactive);
  assert.equal(await feed(editorSecret), null);
  assert.ok(await feed(colleagueSecret));
});

test('suspension and Auth soft-deletion invalidate the feed even if its digest still exists', async () => {
  await create(editor, editorDigest);
  await db.query('update public.uat_members set active = false where user_id = $1', [editor]);
  assert.equal(await feed(editorSecret), null);
  await assert.rejects(status(editor), { code: '42501' });
  await assert.rejects(create(editor, rotatedDigest, true), { code: '42501' });
  await db.query('update public.uat_members set active = true where user_id = $1', [editor]);
  assert.ok(await feed(editorSecret));

  await db.query('update auth.users set deleted_at = now() where id = $1', [editor]);
  assert.equal(await feed(editorSecret), null);
  await assert.rejects(status(editor), { code: '42501' });
});

test('the primary administrator’s subscription receives no planner assignments', async () => {
  await create(admin, editorDigest);
  assert.deepEqual(await feed(editorSecret), { modified_at: plannerModifiedAt, tasks: [] });
});

test('the Google link requires active membership to manage and its private table has no direct access', async () => {
  await assert.rejects(googleStatus(editor, 'anon'), { code: '42501' });
  await assert.rejects(googleStatus(null), { code: '42501' });
  await assert.rejects(createGoogle(editor, editorGoogleSecret, false, 'anon'), { code: '42501' });
  await assert.rejects(revokeGoogle(editor, 'anon'), { code: '42501' });
  await assert.rejects(googleFeed(editorGoogleSecret, 'authenticated'), { code: '42501' });
  for (const role of ['anon', 'authenticated', 'service_role']) {
    await assert.rejects(asRole(role, editor, 'select * from uat_private.calendar_google_subscription'), { code: '42501' });
  }
  const { rows } = await db.query(`
    select relrowsecurity from pg_class where oid = 'uat_private.calendar_google_subscription'::regclass
  `);
  assert.deepEqual(rows, [{ relrowsecurity: true }]);

  await assert.rejects(asRole('authenticated', editor,
    'select public.uat_calendar_google_subscription_create($1) as result', ['not a digest']), { code: '22023' });
  await createGoogle(editor, editorGoogleSecret);
  assert.equal(await googleFeed(digest(editorGoogleSecret)), null);
  assert.equal(await googleFeed(editorGoogleSecret.toUpperCase()), null);
  await db.query('update public.uat_members set active = false where user_id = $1', [editor]);
  assert.equal(await googleFeed(editorGoogleSecret), null);
  await assert.rejects(googleStatus(editor), { code: '42501' });
  await db.query('update public.uat_members set active = true where user_id = $1', [editor]);
  assert.ok(await googleFeed(editorGoogleSecret));
  await db.query('update auth.users set deleted_at = now() where id = $1', [editor]);
  assert.equal(await googleFeed(editorGoogleSecret), null);
  await assert.rejects(googleStatus(editor), { code: '42501' });
});

test('the Google link can be created, rotated, and revoked independently of Apple and other members', async () => {
  const appleStatus = await create(editor, editorDigest);
  assert.deepEqual(await googleStatus(editor), inactive);
  const created = await createGoogle(editor, editorGoogleSecret);
  assert.equal(created.active, true);
  assert.deepEqual(await googleStatus(editor), created);
  assert.deepEqual(await googleStatus(colleague), inactive);
  assert.equal(await googleFeed(editorSecret), null);
  assert.equal(await feed(editorGoogleSecret), null);
  await assert.rejects(createGoogle(editor, rotatedGoogleSecret), {
    code: 'PT409', message: 'calendar_subscription_exists'
  });
  await assert.rejects(createGoogle(colleague, editorGoogleSecret), { code: '23505' });
  await createGoogle(colleague, colleagueGoogleSecret);

  const rotated = await createGoogle(editor, rotatedGoogleSecret, true);
  assert.deepEqual(await googleStatus(editor), rotated);
  assert.equal(await googleFeed(editorGoogleSecret), null);
  assert.ok(await googleFeed(rotatedGoogleSecret));
  assert.deepEqual(await status(editor), appleStatus);
  assert.ok(await feed(editorSecret));

  await revoke(editor);
  assert.equal(await feed(editorSecret), null);
  assert.ok(await googleFeed(rotatedGoogleSecret));
  await create(editor, editorDigest);
  assert.deepEqual(await revokeGoogle(editor), inactive);
  assert.deepEqual(await revokeGoogle(editor), inactive);
  assert.equal(await googleFeed(rotatedGoogleSecret), null);
  assert.ok(await googleFeed(colleagueGoogleSecret));
  assert.ok(await feed(editorSecret));
});

test('the same Google link serves only the owner’s planner assignments and reflects rescheduled due dates', async () => {
  await createGoogle(editor, editorGoogleSecret);
  await createGoogle(colleague, colleagueGoogleSecret);
  await createGoogle(admin, rotatedGoogleSecret);
  const expectedTasks = [
    { id: 'clip:clip1:2030-06-15:1', title: 'ตัดคลิป', source: 'clip', due_date: '2030-06-14' },
    { id: 'work:shared', title: 'งานร่วมกัน', source: 'work', due_date: '2030-06-18' }
  ];
  assert.deepEqual(await googleFeed(editorGoogleSecret), { modified_at: plannerModifiedAt, tasks: expectedTasks });
  assert.deepEqual((await googleFeed(colleagueGoogleSecret)).tasks.map(task => task.id), ['work:other', 'work:shared']);
  assert.deepEqual((await googleFeed(rotatedGoogleSecret)).tasks, []);

  const movedClipDate = '2030-06-17';
  const movedWorkDate = '2030-06-20';
  const movedAt = '2026-11-15T10:01:00+00:00';
  try {
    await db.query(`
      update public.uat_planner
      set state = jsonb_set(jsonb_set(state, '{o,0,ete}', to_jsonb($1::text)), '{w,0,e}', to_jsonb($2::text)),
        updated_at = $3 where id
    `, [movedClipDate, movedWorkDate, movedAt]);
    assert.deepEqual(await googleFeed(editorGoogleSecret), {
      modified_at: movedAt,
      tasks: [{ ...expectedTasks[0], due_date: movedClipDate }, { ...expectedTasks[1], due_date: movedWorkDate }]
    });
  } finally {
    await db.query(`
      update public.uat_planner
      set state = jsonb_set(jsonb_set(state, '{o,0,ete}', to_jsonb($1::text)), '{w,0,e}', to_jsonb($2::text)),
        updated_at = $3 where id
    `, [...expectedTasks.map(task => task.due_date), plannerModifiedAt]);
  }
});

