import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const root = fileURLToPath(new URL('../', import.meta.url));
const state = 'a'.repeat(43);
const verifier = 'b'.repeat(43);
const ref = 'c'.repeat(43);
const subjectId = '11111111-1111-4111-8111-111111111111';
const plain = value => JSON.parse(JSON.stringify(value));

async function fixture(t) {
  const source = await readFile(new URL('../sync-hub.mjs', import.meta.url), 'utf8');
  const runtime = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: root, compatibilityDate: '2026-11-15',
    modules: [
      { type: 'ESModule', path: root + '/sso-storage-test-entry.mjs', contents: `
        import { PlannerSyncHub } from './sync-hub.mjs';
        export class TestHub extends PlannerSyncHub {
          async snapshot() { return { entries: [...await this.ctx.storage.list()], alarm: await this.ctx.storage.getAlarm() }; }
          async expire(key) {
            const value = await this.ctx.storage.get(key);
            if (value) await this.ctx.storage.put(key, { ...value, expiresAt: key === 'sso:transaction' ? Date.now() - 1 : new Date(Date.now() - 1).toISOString() });
          }
        }
        export default { fetch() { return new Response('test only'); } };
      ` },
      { type: 'ESModule', path: root + '/sync-hub.mjs', contents: source }
    ], durableObjects: { HUB: { className: 'TestHub', useSQLite: true } }
  }));
  t.after(() => runtime.dispose());
  return runtime.getDurableObjectNamespace('HUB');
}

test('one-time transaction is state-bound, isolated and consumed atomically', async t => {
  const ns = await fixture(t);
  const hub = ns.getByName('sso:transaction-a');
  const other = ns.getByName('sso:transaction-b');
  const value = { state, verifier, continuation: '/', expiresAt: Date.now() + 60_000 };
  await hub.putTransaction(value);
  assert.equal(await other.takeTransaction(state), null);
  const results = await Promise.all(Array.from({ length: 8 }, () => hub.takeTransaction(state)));
  assert.equal(results.filter(Boolean).length, 1);
  assert.deepEqual(plain(results.find(Boolean)), value);
  assert.equal(await hub.takeTransaction(state), null);
  await assert.rejects(hub.putTransaction(value));
  const snapshot = plain(await hub.snapshot());
  assert(!JSON.stringify(snapshot.entries).includes(verifier), 'consumption removes the PKCE verifier');
  assert(snapshot.alarm > Date.now(), 'spent record expires by alarm');
  const mismatch = ns.getByName('sso:transaction-mismatch');
  await mismatch.putTransaction(value);
  assert.equal(await mismatch.takeTransaction('z'.repeat(43)), null);
  assert.equal(await mismatch.takeTransaction(state), null, 'bad state burns the transaction');
  const malformed = ns.getByName('sso:transaction-malformed');
  await malformed.putTransaction(value);
  assert.equal(await malformed.takeTransaction('invalid'), null);
  assert.equal(await malformed.takeTransaction(state), null, 'malformed state burns the transaction');
  const expiring = ns.getByName('sso:alarm');
  await expiring.putTransaction({ ...value, expiresAt: Date.now() + 500 });
  const until = Date.now() + 5000;
  while ((await expiring.snapshot()).entries.length && Date.now() < until) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.deepEqual(plain((await expiring.snapshot()).entries), [], 'alarm removes unused PKCE material');
});

test('session contains only an opaque reference and expires and revokes without resurrection', async t => {
  const ns = await fixture(t);
  const hub = ns.getByName('sso:session-a');
  const other = ns.getByName('sso:session-b');
  const value = { ref, subjectId, continuation: '/', expiresAt: new Date(Date.now() + 60_000).toISOString() };
  await hub.putSession(value);
  assert.deepEqual(plain(await hub.getSession()), value);
  assert.equal(await other.getSession(), null);
  await assert.rejects(hub.putSession({ ...value, accessToken: 'header.payload.signature' }));
  await hub.deleteSession();
  assert.equal(await hub.getSession(), null);
  await assert.rejects(hub.putSession(value));
  const expired = ns.getByName('sso:session-expiring');
  await expired.putSession(value);
  await expired.expire('sso:session');
  assert.equal(await expired.getSession(), null);
});

test('expired, malformed and oversized inputs fail closed without storing bearer material', async t => {
  const ns = await fixture(t);
  const valid = { state, verifier, continuation: '/', expiresAt: Date.now() + 60_000 };
  for (const bad of [
    { ...valid, state: 'invalid' }, { ...valid, verifier: 'bad' },
    { ...valid, continuation: '//attacker.example/' },
    { ...valid, expiresAt: Date.now() - 1 }, { ...valid, expiresAt: Date.now() + 600_000 },
    { ...valid, bearer: 'header.payload.signature' }
  ]) await assert.rejects(ns.getByName('sso:bad-' + Math.random()).putTransaction(bad));
  const hub = ns.getByName('sso:expired-tx');
  await hub.putTransaction(valid);
  await hub.expire('sso:transaction');
  assert.equal(await hub.takeTransaction(state), null);
  const session = { ref, subjectId, continuation: '/', expiresAt: new Date(Date.now() + 60_000).toISOString() };
  for (const bad of [
    { ...session, ref: 'header.payload.signature' }, { ...session, subjectId: 'someone' },
    { ...session, expiresAt: new Date(Date.now() + 25 * 60 * 60_000).toISOString() },
    { ...session, continuation: 'https://evil.example/' }
  ]) await assert.rejects(ns.getByName('sso:bad-' + Math.random()).putSession(bad));
});
