import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const root = fileURLToPath(new URL('../', import.meta.url));
const userA = '11111111-1111-4111-8111-111111111111';
const userB = '22222222-2222-4222-8222-222222222222';
const sessionA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const sessionB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

async function fixture(t) {
  const source = await readFile(new URL('../sync-hub.mjs', import.meta.url), 'utf8');
  const runtime = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: root,
    compatibilityDate: '2026-11-15',
    modules: [
      { type: 'ESModule', path: root + '/sync-hub-test-entry.mjs', contents: `
        import { PlannerSyncHub } from './sync-hub.mjs';
        export class TestHub extends PlannerSyncHub {
          async webSocketClose(socket, ...args) {
            this.closedAttachments ??= [];
            this.closedAttachments.push(socket.deserializeAttachment());
            return super.webSocketClose(socket, ...args);
          }
          async snapshot() {
            return {
              sockets: this.ctx.getWebSockets().map(ws => ws.deserializeAttachment()),
              closed: this.closedAttachments || [],
              alarm: await this.ctx.storage.getAlarm(),
              stored: [...(await this.ctx.storage.list()).keys()]
            };
          }
          async expireHubLaunch(code) {
            const key = 'hub-launch:' + code;
            const value = await this.ctx.storage.get(key);
            if (!value) return false;
            await this.ctx.storage.put(key, { ...value, expiresAt: Date.now() - 1 });
            return true;
          }
        }
        // Test-only gateway: production routes authenticate before this binding.
        export default {
          fetch(request, env) {
            const url = new URL(request.url);
            if (url.searchParams.has('user')) {
              const headers = new Headers(request.headers);
              headers.set('x-sync-user', url.searchParams.get('user'));
              headers.set('x-sync-session', url.searchParams.get('session'));
              headers.set('x-sync-expires', url.searchParams.get('expires'));
              request = new Request(request, { headers });
            }
            return env.HUB.getByName(url.searchParams.get('room')).fetch(request);
          }
        };
      ` },
      { type: 'ESModule', path: root + '/sync-hub.mjs', contents: source }
    ],
    durableObjects: { HUB: { className: 'TestHub', useSQLite: true } }
  }));
  t.after(() => runtime.dispose());
  const bindings = await runtime.getDurableObjectNamespace('HUB');
  const namespace = {
    getByName(name) {
      const stub = bindings.getByName(name);
      return {
        fetch: (url, init) => runtime.dispatchFetch('https://sync.internal/socket?room=' + encodeURIComponent(name), init),
        async socketUrl(values) {
          const url = new URL(await runtime.ready);
          url.protocol = 'ws:';
          url.search = new URLSearchParams({ room: name, user: values['x-sync-user'], session: values['x-sync-session'], expires: values['x-sync-expires'] });
          return url;
        },
        invalidate: value => stub.invalidate(value),
        disconnect: value => stub.disconnect(value),
        snapshot: () => stub.snapshot(),
        issueHubLaunch: value => stub.issueHubLaunch(value),
        peekHubLaunch: value => stub.peekHubLaunch(value),
        consumeHubLaunch: value => stub.consumeHubLaunch(value),
        expireHubLaunch: code => stub.expireHubLaunch(code)
      };
    }
  };
  const hub = namespace.getByName('uat');
  return { hub, namespace, runtime };
}

function headers(overrides = {}) {
  return {
    Upgrade: 'websocket',
    'x-sync-user': userA,
    'x-sync-session': sessionA,
    'x-sync-expires': String(Math.floor(Date.now() / 1000) + 60),
    ...overrides
  };
}

async function connect(t, hub, overrides = {}, heartbeat = true) {
  // Exercise the real network, including the browser's initial liveness check.
  const socket = new WebSocket(await hub.socketUrl(headers(overrides)));
  const messages = [];
  socket.addEventListener('message', event => messages.push(event.data));
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  if (heartbeat) {
    socket.send('ping');
    await until(() => messages.includes('pong'), 'connection heartbeat succeeds');
    messages.length = 0;
  }
  t.after(() => { if (socket.readyState === 1) socket.close(1000, 'Test complete'); });
  return { socket, messages };
}

async function until(predicate, message, timeout = 3000) {
  const deadline = Date.now() + timeout;
  let ready = await predicate();
  while (!ready && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
    ready = await predicate();
  }
  assert.ok(ready, message);
}

test('the hub sends only invalidation areas to selected users, never cross-environment sockets', async t => {
  const { hub, namespace } = await fixture(t);
  const first = await connect(t, hub);
  const other = await connect(t, hub, { 'x-sync-user': userB, 'x-sync-session': sessionB });
  const prod = await connect(t, namespace.getByName('prod'));
  await hub.invalidate({ areas: ['tasks'], userIds: [userA], title: 'Private task title', token: 'not-for-client' });
  await until(() => first.messages.length === 1, 'target receives its invalidation');
  assert.deepEqual(JSON.parse(first.messages[0]), { type: 'invalidate', areas: ['tasks'] });
  await hub.invalidate({ areas: ['planner', 'tasks', 'planner'] });
  await until(() => other.messages.length === 1 && first.messages.length === 2, 'room-wide invalidation reaches both users');
  assert.deepEqual(JSON.parse(other.messages[0]), { type: 'invalidate', areas: ['planner', 'tasks'] });
  assert.deepEqual(prod.messages, []);
  const state = await hub.snapshot();
  assert.deepEqual(state.stored, []);
  assert.equal(state.sockets.length, 2);
  for (const attachment of state.sockets) {
    assert.deepEqual(Object.keys(attachment).sort(), ['expiresAt', 'sessionId', 'userId']);
  }
  assert.ok(state.alarm > Date.now(), 'an expiry alarm exists for idle sockets');
});

test('one-time Hub launch records persist only task scope and consume after exact identity validation', async t => {
  const { hub } = await fixture(t);
  const plain = value => JSON.parse(JSON.stringify(value));
  const taskId = 'workflow:work:33333333-3333-4333-8333-333333333333:44444444-4444-4444-8444-444444444444';
  const href = '/workflows.html?project=33333333-3333-4333-8333-333333333333&stage=44444444-4444-4444-8444-444444444444';
  const issued = await hub.issueHubLaunch({ actorId: userA, taskId, href, bearer: 'must-not-be-stored' });
  assert.match(issued.code, /^[A-Za-z0-9_-]{43}$/);
  assert(issued.expiresAt > Date.now() && issued.expiresAt <= Date.now() + 60_000);
  assert.deepEqual(plain(await hub.peekHubLaunch({ code: issued.code })), { actorId: userA, taskId, href, expiresAt: issued.expiresAt });
  assert.deepEqual(plain(await hub.consumeHubLaunch({ code: issued.code, actorId: userB, taskId })), { ok: false, reason: 'identity_mismatch' });
  assert((await hub.peekHubLaunch({ code: issued.code })) !== null, 'an identity mismatch must not burn the code');
  assert.deepEqual(plain(await hub.consumeHubLaunch({ code: issued.code, actorId: userA, taskId: 'task:other' })), { ok: false, reason: 'task_mismatch' });
  assert.deepEqual(plain(await hub.consumeHubLaunch({ code: issued.code, actorId: userA, taskId })), { ok: true, href });
  assert.equal(await hub.peekHubLaunch({ code: issued.code }), null);
  assert.deepEqual(plain(await hub.consumeHubLaunch({ code: issued.code, actorId: userA, taskId })), { ok: false, reason: 'not_found' });

  const expired = await hub.issueHubLaunch({ actorId: userA, taskId: 'task:expires', href: '/?task=task%3Aexpires' });
  assert.equal(await hub.expireHubLaunch(expired.code), true);
  assert.equal(await hub.peekHubLaunch({ code: expired.code }), null);
  assert.deepEqual((await hub.snapshot()).stored, []);

  await assert.rejects(hub.issueHubLaunch({ actorId: 'not-a-user', taskId, href }));
  await assert.rejects(hub.issueHubLaunch({ actorId: userA, taskId: 'contains space', href }));
  await assert.rejects(hub.issueHubLaunch({ actorId: userA, taskId, href: 'https://evil.example/' }));
});

test('personal entry stores an explicit scope, not a task, and consumes exactly once', async t => {
  const { hub } = await fixture(t);
  const issued = await hub.issueHubLaunch({ actorId: userA, entry: 'personal-tasks', href: '/' });
  const record = await hub.peekHubLaunch({ code: issued.code });
  assert.equal(record.entry, 'personal-tasks');
  assert.equal(record.taskId, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(await hub.consumeHubLaunch({ code: issued.code, actorId: userB, entry: 'personal-tasks' }))), { ok: false, reason: 'identity_mismatch' });
  assert.deepEqual(JSON.parse(JSON.stringify(await hub.consumeHubLaunch({ code: issued.code, actorId: userA, entry: 'personal-tasks' }))), { ok: true, href: '/' });
  assert.equal(await hub.peekHubLaunch({ code: issued.code }), null);
  await assert.rejects(hub.issueHubLaunch({ actorId: userA, entry: 'personal-tasks', href: '/admin' }));
  await assert.rejects(hub.issueHubLaunch({ actorId: userA, entry: 'personal-tasks', taskId: 'task:fake', href: '/' }));
});

test('malformed and expired internal connection identities are rejected', async t => {
  const { hub } = await fixture(t);
  for (const invalid of [
    { 'x-sync-user': '' }, { 'x-sync-user': 'team-uat' },
    { 'x-sync-session': '' }, { 'x-sync-session': 'not-a-session' },
    { 'x-sync-expires': 'Infinity' }, { 'x-sync-expires': '-1' },
    { 'x-sync-expires': String(Math.floor(Date.now() / 1000) - 1) }
  ]) {
    const response = await hub.fetch('https://sync.internal/socket', { headers: headers(invalid) });
    assert.equal(response.status, 401);
  }
  assert.equal((await hub.fetch('https://sync.internal/socket')).status, 426);
  assert.equal((await hub.fetch('https://sync.internal/socket', { method: 'POST' })).status, 405);
});

test('private empty or malformed recipient lists never widen into a room broadcast', async t => {
  const { hub } = await fixture(t);
  const first = await connect(t, hub);
  await hub.invalidate({ areas: ['tasks'], userIds: [] });
  await assert.rejects(hub.invalidate({ areas: ['tasks'], userIds: null }));
  await assert.rejects(hub.invalidate({ areas: ['tasks'], userIds: ['not-a-user'] }));
  await assert.rejects(hub.invalidate({ areas: ['private task name'] }));
  await hub.invalidate({ areas: ['planner'] });
  await until(() => first.messages.length === 1, 'valid signal still works after invalid input');
  assert.deepEqual(JSON.parse(first.messages[0]), { type: 'invalidate', areas: ['planner'] });
});

test('a disconnected session closes its tabs while another session stays subscribed', async t => {
  const { hub } = await fixture(t);
  const current = await connect(t, hub);
  const currentSecondTab = await connect(t, hub);
  const otherSession = await connect(t, hub, { 'x-sync-session': sessionB });
  let closed = 0;
  current.socket.addEventListener('close', () => closed++);
  currentSecondTab.socket.addEventListener('close', () => closed++);
  await hub.disconnect({ sessionId: sessionA });
  await until(() => closed === 2, 'logout closes every socket of the current session', 10000);
  await until(async () => (await hub.snapshot()).closed.length === 2, 'server completes both closes');
  for (const attachment of (await hub.snapshot()).closed) {
    assert.equal(attachment.terminated, true, 'revoked connection stays logically retired across hibernation');
  }
  await hub.invalidate({ areas: ['tasks'] });
  await until(() => otherSession.messages.length === 1, 'another session remains usable');
  assert.deepEqual(current.messages, []);
  assert.deepEqual(currentSecondTab.messages, []);
});

test('an unprimed socket receives a Close and is excluded from subsequent invalidations', async t => {
  const { hub } = await fixture(t);
  const cold = await connect(t, hub, {}, false);
  await hub.disconnect({ sessionId: sessionA });
  // workerd issue #8185 can delay TCP EOF for cold hibernating sockets even
  // after the Close exchange. CLOSING is observable proof of the Close frame;
  // authorization retirement must never depend on physical TCP teardown.
  await until(() => cold.socket.readyState >= 2, 'cold client receives the server Close');
  assert.deepEqual((await hub.snapshot()).sockets, []);
  await hub.invalidate({ areas: ['planner'] });
  assert.deepEqual(cold.messages, []);
});

test('user revocation closes only the selected user and an empty scope does nothing', async t => {
  const { hub } = await fixture(t);
  const first = await connect(t, hub);
  const other = await connect(t, hub, { 'x-sync-user': userB, 'x-sync-session': sessionB });
  let firstClosed = false;
  first.socket.addEventListener('close', () => { firstClosed = true; });
  await hub.disconnect({ userIds: [] });
  await assert.rejects(hub.disconnect({}));
  await hub.disconnect({ userIds: [userA] });
  await until(() => firstClosed, 'revoked user is disconnected');
  await hub.invalidate({ areas: ['planner'] });
  await until(() => other.messages.length === 1, 'unaffected employee still receives updates');
});

test('an idle connection expires without requiring any broadcast or client message', async t => {
  const { hub } = await fixture(t);
  const short = await connect(t, hub, { 'x-sync-expires': String(Math.floor(Date.now() / 1000) + 2) });
  const long = await connect(t, hub, { 'x-sync-user': userB, 'x-sync-session': sessionB });
  let closeCode;
  short.socket.addEventListener('close', event => { closeCode = event.code; });
  await until(() => closeCode !== undefined, 'expiry alarm closes idle socket', 6000);
  assert.equal(closeCode, 4001);
  await hub.invalidate({ areas: ['tasks'] });
  await until(() => long.messages.length === 1, 'later expiry remains connected');
  assert.deepEqual(short.messages, []);
  assert.ok((await hub.snapshot()).alarm > Date.now(), 'alarm advances to remaining session expiry');
});

test('clients can heartbeat but cannot publish invalidations to other users', async t => {
  const { hub } = await fixture(t);
  const attacker = await connect(t, hub);
  const other = await connect(t, hub, { 'x-sync-user': userB, 'x-sync-session': sessionB });
  attacker.socket.send('ping');
  await until(() => attacker.messages.length === 1, 'heartbeat gets a pong');
  assert.equal(attacker.messages[0], 'pong');
  let closeCode;
  attacker.socket.addEventListener('close', event => { closeCode = event.code; });
  attacker.socket.send(JSON.stringify({ type: 'invalidate', areas: ['planner'] }));
  await until(() => closeCode !== undefined, 'publishing client is closed');
  assert.equal(closeCode, 1008);
  await hub.invalidate({ areas: ['tasks'], userIds: [userB] });
  await until(() => other.messages.length === 1, 'server can still publish');
  assert.deepEqual(JSON.parse(other.messages[0]), { type: 'invalidate', areas: ['tasks'] });
});

test('socket limits stop one session from occupying unlimited connections', async t => {
  const { hub } = await fixture(t);
  let accepted = 0;
  for (let index = 0; index < 25; index++) {
    const response = await hub.fetch('https://sync.internal/socket', { headers: headers() });
    if (response.status === 429) break;
    assert.equal(response.status, 101);
    accepted++;
    const socket = response.webSocket;
    socket.accept();
    t.after(() => { if (socket.readyState === 1) socket.close(); });
  }
  assert.ok(accepted >= 2 && accepted < 25, 'normal multi-tab use works, then the session is bounded');
  await connect(t, hub, { 'x-sync-user': userB, 'x-sync-session': sessionB });
});

