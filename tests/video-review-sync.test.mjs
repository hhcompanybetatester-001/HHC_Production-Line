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
const scopeA = '33333333-3333-4333-8333-333333333333';
const scopeB = '44444444-4444-4444-8444-444444444444';

async function fixture(t) {
  const source = await readFile(new URL('../sync-hub.mjs', import.meta.url), 'utf8');
  const runtime = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: root,
    compatibilityDate: '2026-11-15',
    modules: [
      { type: 'ESModule', path: root + '/review-sync-test-entry.mjs', contents: `
        import { PlannerSyncHub } from './sync-hub.mjs';
        export class TestHub extends PlannerSyncHub {
          async snapshot() { return this.ctx.getWebSockets().map(socket => socket.deserializeAttachment()); }
        }
        export default {
          fetch(request, env) {
            const url = new URL(request.url);
            const headers = new Headers(request.headers);
            for (const name of ['user','session','expires','area','scope']) {
              const value = url.searchParams.get(name);
              if (value !== null) headers.set('x-sync-' + name, value);
            }
            return env.HUB.getByName(url.searchParams.get('room')).fetch(new Request(request, { headers }));
          }
        };
      ` },
      { type: 'ESModule', path: root + '/sync-hub.mjs', contents: source },
    ],
    durableObjects: { HUB: { className: 'TestHub', useSQLite: true } },
  }));
  t.after(() => runtime.dispose());
  const bindings = await runtime.getDurableObjectNamespace('HUB');
  const raw = bindings.getByName('uat');
  const hub = {
    async socketUrl(values) {
      const url = new URL(await runtime.ready);
      url.protocol = 'ws:';
      url.search = new URLSearchParams({ room: 'uat', ...values });
      return url;
    },
    invalidateReview: value => raw.invalidateReview(value),
    invalidate: value => raw.invalidate(value),
    disconnect: value => raw.disconnect(value),
    snapshot: () => raw.snapshot(),
  };
  return hub;
}

async function connect(t, hub, { user = userA, session = sessionA, scope = scopeA, area = 'review' } = {}) {
  const socket = new WebSocket(await hub.socketUrl({
    user,
    session,
    expires: String(Math.floor(Date.now() / 1000) + 60),
    area,
    scope,
  }));
  const messages = [];
  socket.addEventListener('message', event => messages.push(event.data));
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  socket.send('ping');
  await until(() => messages.includes('pong'));
  messages.length = 0;
  t.after(() => { if (socket.readyState === 1) socket.close(1000, 'Test complete'); });
  return { socket, messages };
}

async function until(predicate, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (!await predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(await predicate(), true);
}

test('review invalidation reaches only sockets attached to the exact scope', async t => {
  const hub = await fixture(t);
  const first = await connect(t, hub);
  const sameScopeOtherUser = await connect(t, hub, { user: userB, session: sessionB });
  const otherScope = await connect(t, hub, { scope: scopeB });
  await hub.invalidateReview({ scopeId: scopeA, cursor: 12, version: 4 });
  await until(() => first.messages.length === 1 && sameScopeOtherUser.messages.length === 1);
  const expected = { type: 'invalidate', area: 'review', scope_id: scopeA, cursor: 12, version: 4 };
  assert.deepEqual(JSON.parse(first.messages[0]), expected);
  assert.deepEqual(JSON.parse(sameScopeOtherUser.messages[0]), expected);
  assert.deepEqual(otherScope.messages, []);
  assert.equal(JSON.stringify(first.messages).includes(userA), false);
  assert.deepEqual((await hub.snapshot()).map(value => [value.area, value.scopeId]).sort(), [
    ['review', scopeA], ['review', scopeA], ['review', scopeB],
  ].sort());
});

test('general invalidations never enter review sockets and malformed review scopes fail closed', async t => {
  const hub = await fixture(t);
  const review = await connect(t, hub);
  await hub.invalidate({ areas: ['planner', 'tasks'] });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(review.messages, []);
  await assert.rejects(hub.invalidateReview({ scopeId: 'not-a-scope', cursor: 1, version: 1 }));
  await assert.rejects(hub.invalidateReview({ scopeId: scopeA, cursor: -1, version: 1 }));
  await assert.rejects(hub.invalidateReview({ scopeId: scopeA, cursor: 1, version: '1' }));
});

test('logout disconnect still closes all review sockets for only the verified session', async t => {
  const hub = await fixture(t);
  const first = await connect(t, hub);
  const secondTab = await connect(t, hub, { scope: scopeB });
  const otherSession = await connect(t, hub, { user: userB, session: sessionB });
  let closed = 0;
  first.socket.addEventListener('close', () => closed += 1);
  secondTab.socket.addEventListener('close', () => closed += 1);
  await hub.disconnect({ sessionId: sessionA });
  await until(() => closed === 2);
  await hub.invalidateReview({ scopeId: scopeA, cursor: 13, version: 5 });
  await until(() => otherSession.messages.length === 1);
  assert.deepEqual(first.messages, []);
  assert.deepEqual(secondTab.messages, []);
});
