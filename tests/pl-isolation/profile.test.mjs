import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { inspectPlanner, parseConfig, preflight } from './profile.mjs';

const read = async name => parseConfig(await readFile(new URL('../../' + name, import.meta.url), 'utf8'));
const p = await read('wrangler.production.jsonc');
const local = await read('wrangler.planner-uat.jsonc');
const u = {
  ...local, name: 'planner-fixture-uat', account_id: 'a'.repeat(32),
  workers_dev: false, preview_urls: false, triggers: {crons: []},
  vars: { APP_ENV: 'UAT', APP_MODULES: 'planner', SUPABASE_URL: 'https://database.example',
    GOOGLE_CALENDAR_ORIGIN: 'https://calendar.example', REVIEW_MEDIA_AGENT_ORIGIN: 'https://media.example' }
};
const approval = {
  enabled: true, account_id: u.account_id, name: u.name,
  destinations: Object.fromEntries(Object.entries(u.vars).filter(([k]) => !k.startsWith('APP_'))),
  rate_namespaces: Object.fromEntries(u.ratelimits.map(r => [r.name, r.namespace_id]))
};
const inspect = (patch = {}, a = approval) => inspectPlanner({...u, ...patch}, p, a);
const fixture = async url => JSON.stringify(url.pathname.endsWith('approval.example.json') ? approval :
  url.pathname.endsWith('production.jsonc') ? p : u);

test('a closed planner profile matches offline, never authorizes upload', async () => {
  assert.deepEqual(inspect(), []);
  assert.deepEqual(await preflight([], fixture), []);
  assert.deepEqual(await preflight(['--install'], fixture), ['release_not_authorized']);
  assert.deepEqual(await preflight(['--install', '--config', 'other'], fixture), ['unexpected_arguments']);
  const example = await read('tests/pl-isolation/approval.example.json');
  assert.equal(example.enabled, false);
  assert.ok(inspect({}, example).includes('approval_missing'));
});
test('reject new bindings, nested environment, routes, public exposure and schedules', () => {
  for (const key of ['route','routes','env','services','kv_namespaces','r2_buckets','queues','d1_databases',
      'workflows','secrets','secrets_store_secrets','unsafe','build','define','mystery','keep_vars','assets_extra'])
    assert.ok(inspect({[key]: {}}).includes('unsupported_config_or_binding'), key);
  for (const patch of [
    {workers_dev:true}, {preview_urls:true}, {triggers:{crons:['* * * * *']}}, {triggers:{events:[]}},
    {main:'other.mjs'}, {assets:{...u.assets,directory:'../public'}}, {assets:{...u.assets,remote:true}},
    {durable_objects:{bindings:[{...u.durable_objects.bindings[0],script_name:p.name}]}},
    {migrations:[{...u.migrations[0],deleted_classes:['PlannerSyncHub']}]},
    {vars:{...u.vars,APP_ENV:'PROD'}}, {vars:{...u.vars,HUB_SSO_ENABLED:'true'}}, {vars:null}
  ]) assert.notEqual(inspect(patch).length, 0);
});
test('even a matched approval cannot reuse production names, origins or namespaces', () => {
  assert.ok(inspect({name:p.name}, {...approval,name:p.name}).includes('worker_name_collision'));
  for (const k of Object.keys(approval.destinations)) {
    for (const v of [p.vars.SUPABASE_URL, p.vars.HUB_SSO_HUB_ORIGIN + ':8888', 'https://' + p.name + '.example',
      'https://media.example/path', 'https://invalid.example@media.example', 'http://media.example', '']) {
      const e = inspect({vars:{...u.vars,[k]:v}}, {...approval,destinations:{...approval.destinations,[k]:v}});
      assert.ok(e.includes('destination_unapproved:' + k));
    }
  }
  const a = {...approval,rate_namespaces:Object.fromEntries(p.ratelimits.map(r => [r.name,r.namespace_id]))};
  assert.ok(inspect({ratelimits:p.ratelimits}, a).includes('rate_namespace_unapproved'));
  const [setup,login] = u.ratelimits;
  for (const ratelimits of [[setup], [login,login], [setup,{...login,remote:true}],
    [setup,{...login,simple:{limit:31,period:60}}],[setup,{...login,namespace_id:'0'+login.namespace_id}]])
    assert.ok(inspect({ratelimits}).includes('unapproved_rate_mapping'));
});
test('incomplete references, duplicate keys and read errors fail without returning input', async () => {
  for (const patch of [{services:[]},{vars:{}},{env:{}},{ratelimits:[null]},{account_id:''}])
    assert.ok(inspectPlanner(u, {...p,...patch}, approval).includes('invalid_prod_reference'));
  assert.throws(() => parseConfig('{"name":"one","name":"two"}'));
  assert.deepEqual(await preflight([], async () => {throw Error('private path');}), ['configuration_unreadable']);
});
test('the actual development package blocks its UAT command before any tool can run', async () => {
  const pkg = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.scripts['deploy:uat'], 'node tests/pl-isolation/guard.mjs --install');
  assert.equal(pkg.scripts['check:uat'], 'node tests/pl-isolation/guard.mjs');
  for (const key of ['predeploy:uat','postdeploy:uat']) assert.equal(pkg.scripts[key], undefined);
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('guard.mjs', import.meta.url)), '--install'],
    {env:{},encoding:'utf8',timeout:10000});
  assert.equal(result.status, 1);
  for (const code of ['worker_name_collision','trigger_enabled','exposure_not_disabled',
    'explicit_identity_required','destination_unapproved:SUPABASE_URL','release_not_authorized'])
    assert.ok(result.stderr.includes(code), code);
  for (const value of [p.account_id, p.vars.SUPABASE_URL, local.vars.GOOGLE_CALENDAR_ORIGIN])
    assert.ok(!result.stderr.includes(value));
});

test('require a complete destination list even when both sides omit the same origin', async () => {
  const keys = ['SUPABASE_URL', 'REVIEW_MEDIA_AGENT_ORIGIN', 'GOOGLE_CALENDAR_ORIGIN'];
  for (const missing of [...keys.map(k => [k]), keys.slice(1), keys]) {
    const vars = {...u.vars};
    const destinations = {...approval.destinations};
    for (const k of missing) { delete vars[k]; delete destinations[k]; }
    const a = {...approval,destinations};
    const errors = missing.map(k => 'destination_unapproved:' + k);
    assert.deepEqual(inspect({vars}, a), errors);
    assert.deepEqual(inspect({}, a), errors);
    assert.deepEqual(inspect({vars}), errors);
    const load = async url => JSON.stringify(url.pathname.endsWith('approval.example.json') ? a :
      url.pathname.endsWith('production.jsonc') ? p : {...u,vars});
    assert.deepEqual(await preflight(['--install'], load), [...errors,'release_not_authorized']);
  }
  assert.deepEqual(inspect(), []);
});
