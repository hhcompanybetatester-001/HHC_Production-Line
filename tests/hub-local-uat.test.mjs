import assert from 'node:assert/strict';
import test from 'node:test';
import { parseEnv } from 'node:util';
import { hubBindingsEnv, localUat, supabaseConfig, workerConfig, supabaseKeys } from '../tools/hub-local-uat.mjs';
import { assertLoopbackPublications, loopbackContainerRequest } from '../tools/hub-local-docker.mjs';

test('Supabase host publication is validated against actual Docker IPv4 and IPv6 bindings', () => {
  const local = localUat();
  const good = [
    { '8000/tcp': [{ HostIp: '127.0.0.1', HostPort: '56421' }] },
    { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '56422' }] },
  ];
  assert.doesNotThrow(() => assertLoopbackPublications(local, good));
  for (const address of ['0.0.0.0', '::', '', '192.0.2.5']) {
    const bad = [{ '8000/tcp': [...good[0]['8000/tcp'], { HostIp: address, HostPort: '56421' }] }, good[1]];
    assert.throws(() => assertLoopbackPublications(local, bad), /loopback/);
  }
});

test('Docker create only rewrites the expected dedicated Supabase publications', () => {
  const request = { HostConfig: { NetworkMode: 'isolated', PortBindings: { '5432/tcp': [{ HostIp: '', HostPort: '56422' }] } } };
  const dbName = 'supabase_db_hhc-production-line-hub-56420';
  const rewritten = loopbackContainerRequest(localUat(), dbName, request);
  assert.equal(rewritten.HostConfig.PortBindings['5432/tcp'][0].HostIp, '127.0.0.1');
  assert.equal(rewritten.HostConfig.NetworkMode, 'isolated');
  assert.throws(() => loopbackContainerRequest(localUat(), 'another-project', request), /publication/);
  assert.throws(() => loopbackContainerRequest(localUat(), dbName, {
    HostConfig: { PortBindings: { '5432/tcp': [{ HostIp: '', HostPort: '55322' }] } },
  }), /publication/);
});

test('Hub Local UAT has its own Supabase project and rejects the existing shared ports', () => {
  const local = localUat();
  assert.equal(local.origin, 'http://127.0.0.1:56420');
  assert.equal(local.supabaseOrigin, 'http://127.0.0.1:56421');
  assert.match(supabaseConfig(local), /^project_id = "hhc-production-line-hub-56420"$/m);
  assert.match(supabaseConfig(local), /\[db\]\nport = 56422/);
  assert.equal(localUat('56440').supabaseOrigin, 'http://127.0.0.1:56441');
  for (const bad of ['55321', '56321', '56421', 'https://localhost:56420', '65535']) {
    assert.throws(() => localUat(bad), /port/);
  }
});

test('Hub Local UAT runs the real Worker entry with the Planner Durable Object and source feature enabled', () => {
  const config = workerConfig(localUat());
  assert.match(config.main, /[/\\]worker-entry\.mjs$/);
  assert.match(config.assets.directory, /[/\\]public$/);
  assert.deepEqual(config.durable_objects.bindings, [{ name: 'PLANNER_SYNC', class_name: 'PlannerSyncHub' }]);
  assert.deepEqual(config.ratelimits?.map(binding => binding.name), ['SETUP_RATE_LIMIT', 'LOGIN_RATE_LIMIT']);
  assert.deepEqual(config.vars, {
    APP_ENV: 'UAT', APP_MODULES: 'planner', HUB_SOURCE_API_ENABLED: 'true', HUB_UI_ORIGIN: 'http://localhost:56419',
  });
  assert.equal(config.workers_dev, false);
});

test('the real Worker can avoid an occupied app port while retaining the isolated database', () => {
  const local = localUat('56420', '56440');
  assert.equal(local.origin, 'http://127.0.0.1:56440');
  assert.equal(local.supabaseOrigin, 'http://127.0.0.1:56421');
  assert.equal(local.stateDir, localUat().stateDir);
  assert.throws(() => localUat('56420', '55321'), /port/);
});

test('Hub Local UAT accepts credentials only for its own local Supabase API', () => {
  const payload = { API_URL: 'http://127.0.0.1:56421', PUBLISHABLE_KEY: 'sb_publishable_fake', SECRET_KEY: 'sb_secret_fake' };
  assert.deepEqual(supabaseKeys(localUat(), payload), { publishable: payload.PUBLISHABLE_KEY, service: payload.SECRET_KEY });
  assert.throws(() => supabaseKeys(localUat(), { ...payload, API_URL: 'http://127.0.0.1:55321' }), /isolated/);
  assert.throws(() => supabaseKeys(localUat(), { ...payload, SECRET_KEY: '' }), /credentials/);
});

test('local Hub bindings preserve separate per-user tokens when loaded by a Hub process', () => {
  const saved = parseEnv(hubBindingsEnv(localUat(), { A: 'a.synthetic.token', B: 'b.synthetic.token' }));
  assert.equal(saved.HHC_PRODUCTION_ORIGIN, 'http://127.0.0.1:56420');
  assert.deepEqual(JSON.parse(saved.HHC_PRODUCTION_BINDINGS_JSON), {
    creative: { token: 'a.synthetic.token' }, executive: { token: 'b.synthetic.token' },
  });
  assert.throws(() => hubBindingsEnv(localUat(), { A: 'a.synthetic.token', B: 'a.synthetic.token' }), /distinct/);
});
