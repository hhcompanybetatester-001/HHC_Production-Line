import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { frozenPackage, useReleaseHistory } from './release-fixture.mjs';
useReleaseHistory();

const execute = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const read = path => readFile(new URL('../' + path, import.meta.url), 'utf8');

test('release inputs have an explicit LF policy with binary asset exclusions', async () => {
  const attributes = await read('.gitattributes').catch(() => '');
  assert.match(attributes, /^\* text=auto eol=lf$/m);
  for (const extension of ['png', 'ico', 'mp4', 'pdf', 'xlsx']) {
    assert.match(attributes, new RegExp(`^\\*\\.${extension} -text$`, 'm'));
  }
});

test('production builder derives provenance instead of retaining the pre-release baseline', async () => {
  const source = await read('tools/build-production-release.mjs');
  assert.doesNotMatch(source, /sourceBaseline:\s*['"][0-9a-f]{40}['"]/);
  assert.match(source, /production-release-provenance\.mjs/);
});

test('deploy provenance includes the dependency lock and verifier rejects dirty deploy inputs', async () => {
  const provenance = await read('tools/production-release-provenance.mjs');
  assert.match(provenance, /['"]package-lock\.json['"]/);
  const baselineFunction = provenance.slice(provenance.indexOf('export async function assertSourceBaseline'));
  assert.match(baselineFunction, /status[^]*--porcelain[^]*releaseSourcePathspecs/);
});

test('verifier independently reconstructs fixed targets, owner SQL, database order and Worker inputs', async () => {
  const verifier = await read('tools/verify-production-release.mjs');
  assert.match(verifier, /0898cd59640695ae6458cf3d2ce07f27/);
  assert.match(verifier, /https:\/\/hhc-production-line\.hhc-admin\.workers\.dev/);
  assert.match(verifier, /990d17fcec51ff1ea607a7ca149aff37b4dc0df6e4f4167e8b7ec6a5c0aa2e4a/);
  assert.match(verifier, /https:\/\/drive\.google\.com\/drive\/folders\/1hn6PfTfDfma8rE-5MYKCnSnRafjEgi06/);
  assert.match(verifier, /gitFiles\([^)]*supabase\/migrations/);
  assert.match(verifier, /expectedManifest/);
  assert.match(verifier, /isDeepStrictEqual|deepStrictEqual/);
  assert.match(verifier, /readdir/);
  assert.match(verifier, /generated_database_file_set_mismatch/);
});

test('Wrangler checks and bundles only the verified exported Git baseline', async () => {
  const pkg = JSON.parse(await read('package.json'));
  for (const name of ['release:production:dry-run', 'release:production:types']) {
    assert.match(pkg.scripts[name], /verify-production-release\.mjs/);
    assert.match(pkg.scripts[name], /export-production-worker\.mjs/);
    assert.match(pkg.scripts[name], /\.release-build\/production-source\/wrangler\.production\.jsonc/);
    assert.doesNotMatch(pkg.scripts[name], /--config wrangler\.production\.jsonc/);
  }
});

test('committed manifest identifies a deterministic Git source archive', async () => {
  const manifest = JSON.parse(await read('release/production/generated/manifest.json'));
  assert.match(manifest.sourceBaseline, /^[0-9a-f]{40}$/);
  assert.equal(manifest.sourceArchive?.format, 'git-tar');
  assert.match(manifest.sourceArchive?.sha256 ?? '', /^[0-9a-f]{64}$/);
  assert(Array.isArray(manifest.sourceArchive?.paths));
  assert(manifest.sourceArchive.paths.includes('tools/build-production-release.mjs'));
  assert(manifest.sourceArchive.paths.includes('.gitattributes'));
  assert(manifest.workerFiles.some(file => file.path === 'admin-document.mjs'));
  assert(!manifest.workerFiles.some(file => file.path === 'public/admin.html'));
  assert.equal(manifest.workerDeployment.entrypoint.path,'worker-entry.mjs');
  assert.match(manifest.workerDeployment.entrypoint.sha256,/^[0-9a-f]{64}$/);
  assert.equal(manifest.workerDeployment.assets.directory,'public');
  assert.match(manifest.workerDeployment.assets.sha256,/^[0-9a-f]{64}$/);
  assert(manifest.workerDeployment.assets.files.some(file=>file.path==='public/workflows.js'));
  assert.deepEqual(manifest.workerDeployment.bindingDelta,{added:[],removed:[],changed:{},closedFlags:{
    HUB_SOURCE_API_ENABLED:'false',REVIEW_ENABLED:'false',ACCOUNT_ACTIVATION_ENABLED:'false'
  }});

  const archived = await execute('git', [
    'archive', '--format=tar', manifest.sourceBaseline, '--', ...manifest.sourceArchive.paths,
  ], { cwd: root, encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 });
  assert.equal(createHash('sha256').update(archived.stdout).digest('hex'), manifest.sourceArchive.sha256);
});

test('shared-target ledger sidecar covers every non-owner migration with a concrete receipt query', async () => {
  const manifest = JSON.parse(await read('release/production/generated/manifest.json'));
  const ledger = JSON.parse(await read('release/production/generated/deployment-ledger.template.json'));
  assert.equal(ledger.schemaVersion, 1);
  assert.equal(ledger.supabaseProject, manifest.targets.supabaseProject);
  assert.equal(ledger.skippedExistingMigration, manifest.databaseFiles[0].target);
  assert([45, 48].includes(ledger.entries.length));
  assert.deepEqual(ledger.entries.map(entry => entry.target), manifest.databaseFiles.slice(1).map(file => file.target));
  assert.deepEqual(ledger.entries.slice(42, 45).map(entry=>entry.target),[
    'supabase/migrations/20261201090034_production_line_041.sql',
    'supabase/migrations/20261202090000_production_line_042.sql',
    'supabase/migrations/20261202090100_production_line_043.sql'
  ]);
  if (ledger.entries.length === 48) {
    assert.deepEqual(ledger.entries.slice(45).map(entry => entry.target), [
      'supabase/migrations/20261203110000_parallel_handoff_evidence.sql',
      'supabase/migrations/20261203110100_parallel_engine_closed.sql',
      'supabase/migrations/20261203110200_parallel_activation.sql',
    ]);
  }
  for (const [index, entry] of ledger.entries.entries()) {
    assert.equal(entry.sha256, manifest.databaseFiles[index + 1].sha256);
    assert.match(entry.phaseId, /^[0-9a-f]{64}$/);
    assert.match(entry.expectedLedgerVersion, /^\d{14}$/);
    assert.equal(entry.connectorLedgerVersion, null);
    assert.equal(entry.applyReceipt, null);
    assert.match(entry.postconditionSql, /^select phase_id, target, content_sha256, applied_at from uat_private\.production_release_phase where phase_id = '[0-9a-f]{64}';$/);
  }
});

test('installed production prefix keeps the frozen phase 1-44 identities', async () => {
  const manifest = JSON.parse(await read('release/production/generated/manifest.json'));
  const frozen = manifest.databaseFiles.slice(0, 44).map(
    ({ target, sha256, contentSha256, phaseReceiptSha256 }) =>
      ({ target, sha256, contentSha256, phaseReceiptSha256 }),
  );
  assert.equal(createHash('sha256').update(JSON.stringify(frozen)).digest('hex'),
    '5fc25c7827b35ddbb585a633c617df8437bcb208f15900677d293dc2402fe0ff');
});

test('read-only production verifier checks the committed package without rebuilding it', async () => {
  const root = await frozenPackage();
  const tool = join(root, 'tools/verify-production-release.mjs');
  await access(tool);
  const before = await execute('git', ['status', '--porcelain=v1'], { cwd: root });
  const result = await execute(process.execPath, [tool], { cwd: root, maxBuffer: 32 * 1024 * 1024 });
  const after = await execute('git', ['status', '--porcelain=v1'], { cwd: root });
  assert.equal(after.stdout, before.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  assert.match(report.sourceBaseline, /^[0-9a-f]{40}$/);
  assert.equal(report.sourceArchiveSha256.length, 64);
  assert.equal(report.migrations, 46);
  assert.equal(report.sourceBaseline, JSON.parse(await read('release/production/generated/manifest.json')).sourceBaseline);
});

