import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const read = path => readFile(new URL('../' + path, import.meta.url), 'utf8');
const execute = promisify(execFile);

test('Production Wrangler profile names the shared HHC_Admin target and defaults unavailable connectors closed', async () => {
  const config = JSON.parse(await read('wrangler.production.jsonc'));
  assert.equal(config.name, 'hhc-production-line');
  assert.equal(config.main, 'worker-entry.mjs');
  assert.equal(config.compatibility_date, '2026-11-30');
  assert.deepEqual(config.compatibility_flags, ['nodejs_compat']);
  assert.equal(config.workers_dev, true);
  assert.equal(config.preview_urls, false);
  assert.equal(config.upload_source_maps, true);
  assert.equal(config.observability.enabled, true);
  assert.equal(config.observability.redact_query_string, true);
  assert.deepEqual(config.vars, {
    APP_ENV: 'PROD',
    APP_MODULES: 'planner',
    SUPABASE_URL: 'https://oxqbyzzojmkoytvkafsp.supabase.co',
    BRIEF_DRIVE_FOLDER_URL: 'https://drive.google.com/drive/folders/1hn6PfTfDfma8rE-5MYKCnSnRafjEgi06',
    WORKFLOWS_ENABLED: 'true',
    REVIEW_ENABLED: 'true',
    REVIEW_MEDIA_AGENT_ORIGIN: 'https://hhc-production-line.hhc-admin.workers.dev',
    HUB_SOURCE_API_ENABLED: 'true',
    HUB_ENTRY_API_ENABLED: 'true',
    HUB_SSO_ENABLED: 'true',
    HUB_SSO_SOURCE_ORIGIN: 'https://hhc-production-line.hhc-admin.workers.dev',
    HUB_SSO_HUB_ORIGIN: 'https://hhc-hamhang-hub.hhc-admin.workers.dev',
    HUB_SSO_CLIENT_ID: 'production',
    ACCESS_PROVISIONING_MANAGED: 'true',
    ACCOUNT_ACTIVATION_ENABLED: 'false',
  });
  assert.equal(JSON.stringify(config).includes('hhcompanybetatester'), false);
  assert.deepEqual(config.secrets.required,['SUPABASE_PUBLISHABLE_KEY','HUB_SSO_CLIENT_SECRET','PL_WIF_PRIVATE','PL_MEDIA_COMMIT_KEY','REVIEW_MEDIA_TICKET_KEY']);
  for(const key of config.secrets.required)assert.equal(key in config.vars,false);
});

test('Production setup-key bootstrap writes only its digest into an operator SQL file', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hhc-production-secret-sql-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = join(directory, '.release-build', 'production-setup-worker.sql');
  const key = '0123456789abcdef'.repeat(4);
  const tool = fileURLToPath(new URL('../tools/build-production-secret-sql.mjs', import.meta.url));
  await execute(process.execPath, [tool], { cwd: directory, env: { ...process.env, SETUP_WORKER_KEY: key } });
  const sql = await readFile(output, 'utf8');
  const digest = createHash('sha256').update(key).digest('hex');
  assert.doesNotMatch(sql, new RegExp(key));
  assert.match(sql, new RegExp(digest));
  assert.match(sql, /insert into uat_private\.account_setup_worker/);
  assert.match(sql, /on conflict \(id\) do update/);
});

test('Production builders reject arbitrary output paths without deleting or overwriting them', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hhc-production-output-safety-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const target = join(directory, 'do-not-touch');
  const sentinel = join(target, 'sentinel.txt');
  await mkdir(target);
  await writeFile(sentinel, 'keep');
  const releaseTool = fileURLToPath(new URL('../tools/build-production-release.mjs', import.meta.url));
  const secretTool = fileURLToPath(new URL('../tools/build-production-secret-sql.mjs', import.meta.url));
  await assert.rejects(execute(process.execPath, [releaseTool, target], { cwd: directory }), /output arguments are not supported/);
  assert.equal(await readFile(sentinel, 'utf8'), 'keep');
  await assert.rejects(execute(process.execPath, [secretTool, sentinel], {
    cwd: directory,
    env: { ...process.env, SETUP_WORKER_KEY: '0123456789abcdef'.repeat(4) },
  }), /output arguments are not supported/);
  assert.equal(await readFile(sentinel, 'utf8'), 'keep');
});

test('Production SQL guard requires central owner authority without self-grant or tenant data', async () => {
  const sql = await read('release/production/sql/20261201052000_production_authority_guard.sql');
  assert.match(sql, /hhc_admin_current_actor\(\)/);
  assert.match(sql, /hhc_admin_claim_owner\(\)/);
  assert.match(sql, /Production Line release requires the central HHC Admin owner foundation/);
  assert.match(sql, /drop table public\.uat_cash_events/);
  assert.match(sql, /drop table public\.uat_cash_requests/);
  assert.doesNotMatch(sql, /delete\s+from\s+storage\.buckets/i);
  assert.match(sql, /bucket\.public/);
  assert.doesNotMatch(sql, /hhc_admin@hamhang\.co|insert into (?:public\.)?uat_members/i);
});

test('Production release inputs contain no former tenant origin, fixture identity or deploy command', async () => {
  const [deployment, secrets, packageSource] = await Promise.all([
    read('release/production/DEPLOYMENT.md'),
    read('release/production/secrets.example'),
    read('package.json'),
  ]);
  const releaseInputs = deployment + '\n' + secrets;
  assert.doesNotMatch(releaseInputs, /hhcompanybetatester|\.uat\.|(?:fixture|synthetic)[-_a-z0-9.]*@/i);
  assert.doesNotMatch(secrets, /=\S/);
  const scripts = JSON.parse(packageSource).scripts;
  assert.ok(scripts['release:production:build']);
  assert.ok(scripts['release:production:dry-run']);
  assert.equal(Object.keys(scripts).some(name => name === 'deploy:production' || name === 'deploy:prod'), false);
});

test('Planner handoff requires receiver-first, receipt-aware serial release without replaying installed phases', async () => {
  const deployment = await read('release/production/DEPLOYMENT.md');
  assert.match(deployment, /not\*\* an\s+authorization to apply SQL or publish a Worker/i);
  assert.match(deployment, /installed phases 1–46 and their identities;\s+do not replay/i);
  assert.match(deployment, /receiver deployment\s+belongs to its owner and precedes the source overlays/i);
  assert.match(deployment, /explicit serial approval/i);
  assert.match(deployment, /do not blindly retry/i);
  assert.doesNotMatch(deployment, /^\s*supabase\s+db\s+push\b/im);
  const overlays = ['20261203110000_parallel_handoff_evidence.sql',
    '20261203110100_parallel_engine_closed.sql', '20261203110200_parallel_activation.sql'];
  assert(overlays.every(name => deployment.includes(name)));
  assert(deployment.indexOf(overlays[0]) < deployment.indexOf(overlays[1]));
  assert(deployment.indexOf(overlays[1]) < deployment.indexOf(overlays[2]));
});

test('recovery handoff separates kill switch, full restoration and Worker rollback', async () => {
  const deployment = await read('release/production/DEPLOYMENT.md');
  assert.match(deployment, /kill switch\*\*, not a full database restoration/i);
  assert.match(deployment, /maintenance and complete writer drain/i);
  assert.match(deployment, /Worker rollback is a separate owner-controlled operation/i);
  assert.match(deployment, /not in the deployment ledger or automatic apply list/i);
});

test('Planner handoff preserves permissions, credentials and provider settings',async()=>{
  const deployment=await read('release/production/DEPLOYMENT.md');
  assert.match(deployment,/not replay installed Product phases,[^]*?grant or change permissions[^]*?generate or rotate\s+secrets/i);
  assert.match(deployment,/Preserve existing secrets,\s+bindings, rate limits, routes, Durable Object namespace/i);
  assert.doesNotMatch(deployment,/^\s*(?:npx\s+)?wrangler\s+secret\s+put\b/im);
});
