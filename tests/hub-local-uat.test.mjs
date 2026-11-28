import assert from 'node:assert/strict';
import test from 'node:test';
import { parseEnv } from 'node:util';
import { hubBindingsEnv, localUat, supabaseConfig, workerConfig, supabaseKeys } from '../tools/hub-local-uat.mjs';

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
