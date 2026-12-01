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
    REVIEW_ENABLED: 'false',
    HUB_SOURCE_API_ENABLED: 'false',
    ACCESS_PROVISIONING_MANAGED: 'true',
    ACCOUNT_ACTIVATION_ENABLED: 'false',
  });
  assert.equal(JSON.stringify(config).includes('hhcompanybetatester'), false);
  assert.equal(JSON.stringify(config).includes('SUPABASE_PUBLISHABLE_KEY'), false);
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
  assert.doesNotMatch(releaseInputs, /hhcompanybetatester|\.uat\.|fixture|synthetic/i);
  assert.doesNotMatch(secrets, /=\S/);
  const scripts = JSON.parse(packageSource).scripts;
  assert.ok(scripts['release:production:build']);
  assert.ok(scripts['release:production:dry-run']);
  assert.equal(Object.keys(scripts).some(name => name === 'deploy:production' || name === 'deploy:prod'), false);
});

test('Production runbook recovers the claimed shared database without replaying its installed prefix', async () => {
  const deployment = await read('release/production/DEPLOYMENT.md');
  assert.match(deployment, /shared production database/i);
  assert.match(deployment, /owner is already claimed/i);
  assert.match(deployment, /do not reapply[^\n]*20261130080251_hhc_admin_owner_foundation\.sql/i);
  assert.match(deployment, /supabase_migrations\.schema_migrations/);
  assert.match(deployment, /manifest target filename and SHA-256/i);
  assert.match(deployment, /connector-generated ledger version/i);
  assert.match(deployment, /artifact contains 46 migrations/i);
  assert.match(deployment, /supabase db push --linked --include-all --dry-run/);
  assert.match(deployment, /supabase db push --linked --include-all(?:\r?\n|`)/);
  assert.match(deployment, /deployment-ledger\.template\.json/);
  assert.match(deployment, /Product phase receipts 2–44\s+are committed and verified/i);
  assert.match(deployment, /Do not replay or\s+rewrite phases 2–44/i);
  assert.match(deployment, /20261201052000_production_authority_guard\.sql/);
  assert.match(deployment, /20261201090034_production_line_041\.sql/);
  assert.match(deployment, /20261202090000_production_line_042\.sql/);
  assert.match(deployment, /20261202090100_production_line_043\.sql/);
  assert.match(deployment, /only\s+Product SQL files still to apply/i);
  assert.match(deployment, /dry run must list\s+exactly two files/i);
  assert.match(deployment, /never mutates `storage\.buckets`/i);
  assert.doesNotMatch(deployment, /apply\s+the 43 files/i);
  assert.doesNotMatch(deployment, /intended empty target|owner is not yet claimed/i);
});

test('Production handoff pins the approved Drive folder but keeps acceptance read-only and gated', async () => {
  const deployment = await read('release/production/DEPLOYMENT.md');
  assert.match(deployment, /Production Line_PROD/);
  assert.match(deployment, /https:\/\/drive\.google\.com\/drive\/folders\/1hn6PfTfDfma8rE-5MYKCnSnRafjEgi06/);
  assert.match(deployment, /read an existing project document/i);
  assert.match(deployment, /do not upload, edit, or change\s+sharing/i);
  assert.match(deployment, /not accepted until/i);
});

test('Production handoff uploads secrets only through private stdin to the verified same-account profile',async()=>{
  const deployment=await read('release/production/DEPLOYMENT.md');
  assert.match(deployment,/private stdin/i);
  assert.match(deployment,/wrangler secret put SUPABASE_PUBLISHABLE_KEY[^\n]*\.release-build\/production-source\/wrangler\.production\.jsonc/i);
  assert.match(deployment,/wrangler secret put SETUP_WORKER_KEY[^\n]*\.release-build\/production-source\/wrangler\.production\.jsonc/i);
  assert.match(deployment,/account `0898cd59640695ae6458cf3d2ce07f27`/i);
  assert.doesNotMatch(deployment,/echo\s+[^|]+\|\s*(?:npx\s+)?wrangler secret put/i);
});
