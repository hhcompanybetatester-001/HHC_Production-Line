import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { afterEach, beforeEach, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

let db;
const admin = '00000000-0000-4000-8000-000000000001';
const me = '00000000-0000-4000-8000-000000000002';
const colleague = '00000000-0000-4000-8000-000000000003';
const inactive = '00000000-0000-4000-8000-000000000004';
const deleted = '00000000-0000-4000-8000-000000000005';
const generalId = '00000000-0000-4000-8000-000000000010';
const general = `task:${generalId}`;
const sharedWork = 'work:shared';
const clip = 'clip:clip1:2030-06-15:1';
const token = 'local-fixture-token-for-sheets';
const migrations = new URL('../supabase/migrations/', import.meta.url);
const personalTasksMigration = '20261115135741_uat_personal_tasks_completed_history.sql';
const backfillTest = 'the migration backfills existing checks from both live tasks and old Sheet events';

async function migrate(file) {
  await db.exec(await readFile(new URL(file, migrations), 'utf8'));
}

async function asRole(role, user, fn) {
  return db.transaction(async tx => {
    await tx.exec(`set local role ${role}`);
    if (user) await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [user]);
    return fn(tx);
  });
}

async function rpc(role, user, name, args) {
  const parameters = args.map((_, index) => `$${index + 1}`).join(', ');
  return asRole(role, user, async tx => (
    await tx.query(`select public.${name}(${parameters}) as result`, args)
  ).rows[0].result);
}

const check = (user, id, checked) => rpc('authenticated', user, 'uat_task_check', [id, checked]);
const feed = (...args) => rpc('anon', null, 'uat_task_sheet_feed', args);
const active = user => rpc('authenticated', user, 'uat_tasks_active', []);
const completed = (user, page = 1) => rpc('authenticated', user, 'uat_tasks_completed', [page]);
const createPersonal = (user, title, description = null, date = null) =>
  rpc('authenticated', user, 'uat_personal_task_create', [title, description, date]);

async function task(user, id) {
  const { tasks } = await rpc('authenticated', user, 'uat_tasks', []);
  return tasks.find(row => row.id === id);
}

async function configureFeed() {
  await db.query(`
    insert into uat_private.task_sheet_config (token_digest) values (sha256(convert_to($1, 'UTF8')))
  `, [token]);
}

beforeEach(async ({ name }) => {
  db = new PGlite({ extensions: { pgcrypto } });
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
  for (const file of files) {
    if (file === personalTasksMigration && name === backfillTest) break;
    await migrate(file);
  }

  await db.query('insert into auth.users (id) select unnest($1::uuid[])', [[admin, me, colleague, inactive, deleted]]);
  await db.exec('insert into auth.sessions (id, user_id) select id, id from auth.users');
  await db.query(`
    insert into public.uat_members (user_id, username, full_name, department, system_role,
      planner_person_id, active, deleted_at)
    values ($1, 'admin', 'System administrator', 'Test', 'admin', null, true, null),
           ($2, 'editor', 'ผู้ตัดต่อ', 'Test', 'user', 'editor', true, null),
           ($3, 'coder', 'ผู้เขียน', 'Test', 'user', 'coder', true, null),
           ($4, 'inactive', 'Inactive employee', 'Test', 'user', 'inactive', false, null),
           ($5, 'deleted', 'Deleted employee', 'Test', 'user', 'deleted', false, now())
  `, [admin, me, colleague, inactive, deleted]);
  await db.query(`
    insert into uat_private.general_task (id, title, description, assignee_id, assigned_by_id, due_at, done)
    values ($1, 'ส่งเอกสาร', '', $2, $3, '2030-06-15T17:00:00+07:00', true)
  `, [generalId, me, admin]);
  await db.query('update public.uat_planner set state = $1::jsonb where id', [{
    ch: [{ id: 'yt', on: true }],
    t: [{ id: 'clip1', n: 'ตัดคลิป', chs: ['yt'], ded: ['editor'], dt: ['2030-06-15'] }],
    w: [{ id: 'shared', n: 'งานร่วมกัน', a: ['editor', 'coder'], done: 0 }],
    o: [], pp: [], st: [], cfg: {}
  }]);
});

afterEach(() => db.close());

test('personal checks override the native status without changing it or another assignee’s status', async () => {
  const before = await task(me, general);
  assert.equal(before.done, true);
  assert.equal(before.my_checked, null);
  assert.equal(before.my_checked_at, null);
  assert.deepEqual(await check(me, general, true), { checked: true, checked_at: null });

  const unchecked = await check(me, general, false);
  assert.equal(unchecked.checked, false);
  assert.ok(Number.isFinite(Date.parse(unchecked.checked_at)));
  assert.deepEqual(await check(me, general, false), unchecked);
  const reloaded = await task(me, general);
  assert.equal(reloaded.done, true);
  assert.equal(reloaded.my_checked, false);
  assert.equal(reloaded.my_checked_at, unchecked.checked_at);

  const checked = await check(me, sharedWork, true);
  assert.equal((await task(me, sharedWork)).my_checked_at, checked.checked_at);
  assert.equal((await task(me, sharedWork)).done, false);
  assert.equal((await task(colleague, sharedWork)).my_checked, null);
  assert.equal((await check(me, clip, true)).checked, true);
  assert.equal((await task(me, clip)).done, false);
});

test('checks require an active assignee', async () => {
  await assert.rejects(check(colleague, general, true), { code: 'PT404' });
  await assert.rejects(check(colleague, clip, true), { code: 'PT404' });
  await assert.rejects(check(inactive, general, true), { code: '42501' });
  await assert.rejects(check(me, general, null), { code: '22023' });
  await assert.rejects(rpc('anon', null, 'uat_task_check', [general, true]), { code: '42501' });
});

test('the feed requires the configured token and only exports active staff and recorded transitions', async () => {
  await assert.rejects(feed(token), { code: 'PT401' });
  await configureFeed();
  await assert.rejects(feed('wrong'), { code: 'PT401' });
  await assert.rejects(feed(null), { code: 'PT401' });

  await check(me, general, true);
  const unchecked = await check(me, general, false);
  await check(me, general, false);
  const workCheck = await check(me, sharedWork, true);
  const clipCheck = await check(me, clip, true);
  await db.query("update public.uat_members set username = 'new-editor', full_name = 'ชื่อใหม่' where user_id = $1", [me]);
  const exported = await feed(token);
  assert.deepEqual(exported.staff, [
    { username: 'coder', full_name: 'ผู้เขียน' },
    { username: 'new-editor', full_name: 'ชื่อใหม่' }
  ]);
  assert.deepEqual(exported.events.map(({ seq, occurred_at, ...event }) => event), [
    { username: 'editor', full_name: 'ผู้ตัดต่อ', task_title: 'ส่งเอกสาร', checked: false, source: 'general', task_id: general },
    { username: 'editor', full_name: 'ผู้ตัดต่อ', task_title: 'งานร่วมกัน', checked: true, source: 'work', task_id: sharedWork },
    { username: 'editor', full_name: 'ผู้ตัดต่อ', task_title: 'ตัดคลิป', checked: true, source: 'clip', task_id: clip }
  ]);
  assert.ok(exported.events.every(event => /^\d+$/.test(event.seq) && Number.isFinite(Date.parse(event.occurred_at))));
  assert.deepEqual(exported.events.map(event => event.occurred_at), [unchecked, workCheck, clipCheck].map(change => change.checked_at));
  assert.deepEqual((await feed(token, exported.events[0].seq)).events, exported.events.slice(1));
  await assert.rejects(asRole('anon', null, tx => tx.query('select * from uat_private.task_sheet_config')), { code: '42501' });
  await assert.rejects(asRole('authenticated', me, tx => tx.query('delete from uat_private.task_check_event')), { code: '42501' });
});

test('the event cursor can fetch a full page and then the remaining checks', async () => {
  await configureFeed();
  await asRole('authenticated', colleague, tx => tx.exec(`
    do $$ begin
      for i in 1..252 loop
        perform public.uat_task_check('work:shared', i % 2 = 1);
      end loop;
    end $$;
  `));
  const first = (await feed(token)).events;
  const remaining = (await feed(token, first.at(-1).seq)).events;
  assert.equal(first.length, 250);
  assert.equal(remaining.length, 2);
  const seqs = [...first, ...remaining].map(event => BigInt(event.seq));
  assert.ok(seqs.every((seq, index) => seq > (seqs[index - 1] ?? 0n)));
  assert.deepEqual((await feed(token, remaining.at(-1).seq)).events, []);
});

test('personal tasks and their completion history are private to the owner and never enter the Sheet feed', async () => {
  await configureFeed();
  const { id } = await createPersonal(me, '  Private task  ', '  Private note  ', '2030-06-15');
  assert.match(id, /^personal:[0-9a-f-]{36}$/);
  assert.deepEqual((await active(me)).tasks.find(row => row.id === id), {
    id, source: 'personal', title: 'Private task', description: 'Private note',
    assigned_by: null, assigned_at: (await task(me, id)).assigned_at, due_at: null,
    planned_on: '2030-06-15', done: false, my_checked: null, my_checked_at: null
  });

  await db.query("update public.uat_members set system_role = 'co_admin' where user_id = $1", [colleague]);
  for (const other of [admin, colleague]) {
    assert.equal(await task(other, id), undefined);
    assert.equal((await active(other)).tasks.some(row => row.id === id), false);
    await assert.rejects(check(other, id, true), { code: 'PT404' });
    await assert.rejects(rpc('authenticated', other, 'uat_task_plan', [id, '2030-06-16']), { code: 'PT404' });
  }
  await assert.rejects(createPersonal(inactive, 'Inactive'), { code: '42501' });
  await assert.rejects(createPersonal(me, '   '), { code: '22023' });
  await assert.rejects(createPersonal(me, 'Task', null, 'infinity'), { code: '22023' });
  await assert.rejects(rpc('anon', null, 'uat_personal_task_create', ['Task', null, null]), { code: '42501' });

  await rpc('authenticated', me, 'uat_task_plan', [id, '2030-06-16']);
  const done = await check(me, id, true);
  assert.deepEqual(await check(me, id, true), done);
  assert.equal((await active(me)).tasks.some(row => row.id === id), false);
  const archived = (await completed(me)).tasks.find(row => row.id === id);
  assert.equal(archived.completed_at, done.checked_at);
  assert.equal(archived.planned_on, '2030-06-16');
  assert.equal(archived.can_reopen, true);
  for (const other of [admin, colleague]) {
    assert.equal((await completed(other)).tasks.some(row => row.id === id), false);
    await assert.rejects(check(other, id, false), { code: 'PT404' });
  }

  await check(me, sharedWork, true);
  await check(me, id, false);
  assert.equal((await active(me)).tasks.find(row => row.id === id).my_checked, false);
  assert.equal((await completed(me)).tasks.some(row => row.id === id), false);
  assert.deepEqual((await feed(token)).events.map(event => event.task_id), [sharedWork]);
  assert.deepEqual((await db.query('select task_id from uat_private.task_check_event')).rows, [{ task_id: sharedWork }]);
  await db.query(`insert into uat_private.task_check_event
    (occurred_at, user_id, username, full_name, task_title, action, source, task_id)
    values (now(), $1, 'editor', 'Editor', 'Private task', 'checked', 'personal', $2)`, [me, id]);
  assert.deepEqual((await feed(token)).events.map(event => event.task_id), [sharedWork]);
  await assert.rejects(asRole('authenticated', me, tx => tx.query('select * from uat_private.personal_task')), { code: '42501' });
  await assert.rejects(asRole('authenticated', me, tx => tx.query('select * from uat_private.completed_task')), { code: '42501' });
});

test('completed tasks remain as checked-time snapshots through title changes and reassignment', async () => {
  const before = await task(me, clip);
  const done = await check(me, clip, true);
  await db.exec(`
    update public.uat_planner set state = jsonb_set(state, '{t,0,n}', '"New title"') where id;
  `);
  assert.equal((await task(me, clip)).title, 'New title');
  const snapshot = { ...before, my_checked: true, my_checked_at: done.checked_at, completed_at: done.checked_at, can_reopen: true };
  assert.deepEqual((await completed(me)).tasks[0], snapshot);
  await db.exec(`
    update public.uat_planner set state = jsonb_set(state, '{t,0,ded}', '["coder"]') where id;
  `);
  assert.equal(await task(me, clip), undefined);
  assert.deepEqual((await completed(me)).tasks[0], { ...snapshot, can_reopen: false });
  assert.equal((await active(colleague)).tasks.find(row => row.id === clip).title, 'New title');
  assert.equal((await completed(colleague)).total, 0);
  await assert.rejects(check(me, clip, false), { code: 'PT404' });
  await db.exec(`update public.uat_planner set state = state - 't' where id`);
  assert.deepEqual((await completed(me)).tasks[0], { ...snapshot, can_reopen: false });
});

test('completion history paginates by completion time and includes legacy native done tasks', async () => {
  assert.deepEqual(await completed(colleague, 99), { page: 1, page_size: 50, total: 0, tasks: [] });
  const native = (await completed(me)).tasks[0];
  assert.equal(native.id, general);
  assert.equal(native.completed_at, null);
  assert.equal(native.can_reopen, true);
  assert.equal((await active(me)).tasks.some(row => row.id === general), false);
  await check(me, general, false);
  assert.equal((await completed(me)).total, 0);
  assert.equal((await active(me)).tasks.find(row => row.id === general).my_checked, false);

  await asRole('authenticated', colleague, tx => tx.exec(`
    do $$ declare task_id text; begin
      for i in 1..51 loop
        task_id := public.uat_personal_task_create('Task ' || i, null, null)->>'id';
        perform public.uat_task_check(task_id, true);
      end loop;
    end $$;
  `));
  // Give the last two items the same completion time across the page boundary.
  await db.query(`update uat_private.completed_task
    set completed_at = timestamptz '2030-01-01 00:00:00+00' +
      greatest(2, split_part(details->>'title', ' ', 2)::int) * interval '1 hour'
    where user_id = $1`, [colleague]);
  const first = await completed(colleague, 0);
  const second = await completed(colleague, 9);
  assert.equal(first.page, 1);
  assert.equal(first.page_size, 50);
  assert.equal(first.total, 51);
  assert.equal(first.tasks.length, 50);
  assert.equal(second.page, 2);
  assert.equal(second.total, 51);
  assert.deepEqual(first.tasks.slice(0, -1).map(row => row.title),
    Array.from({ length: 49 }, (_, index) => `Task ${51 - index}`));
  assert.deepEqual([first.tasks.at(-1).title, second.tasks[0].title].sort(), ['Task 1', 'Task 2']);
  assert.ok(first.tasks.at(-1).id < second.tasks[0].id);
  assert.equal(first.tasks.at(-1).completed_at, second.tasks[0].completed_at);
  await check(colleague, first.tasks[0].id, false);
  assert.equal((await completed(colleague, 2)).page, 1);
  assert.equal((await completed(colleague, 2)).total, 50);
});

test(backfillTest, async () => {
  await rpc('authenticated', me, 'uat_task_plan', [clip, '2030-06-14']);
  const clipCheck = await check(me, clip, true);
  await check(me, general, false);
  const workCheck = await check(me, sharedWork, true);
  await db.exec(`update public.uat_planner set state =
    jsonb_set(jsonb_set(state, '{w,0,n}', '"Renamed work"'), '{t,0,ded}', '["coder"]') where id`);
  await migrate(personalTasksMigration);

  const { tasks } = await completed(me);
  assert.equal(tasks.length, 2);
  const workRow = tasks.find(row => row.id === sharedWork);
  assert.equal(workRow.title, 'งานร่วมกัน');
  assert.equal(workRow.completed_at, workCheck.checked_at);
  assert.equal(workRow.can_reopen, true);
  const clipRow = tasks.find(row => row.id === clip);
  assert.equal(clipRow.title, 'ตัดคลิป');
  assert.equal(clipRow.planned_on, '2030-06-14');
  assert.equal(clipRow.completed_at, clipCheck.checked_at);
  assert.equal(clipRow.can_reopen, false);
  assert.equal((await completed(colleague)).total, 0);
});

