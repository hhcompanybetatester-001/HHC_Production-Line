import { isDeepStrictEqual } from 'node:util';
import { readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertSourceBaseline,
  gitBlob,
  gitFiles,
  releaseSourcePathspecs,
  sha256,
  sourceArchiveHash,
} from './production-release-provenance.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const generated = join(root, 'release', 'production', 'generated');
const manifest = JSON.parse(await readFile(join(generated, 'manifest.json'), 'utf8'));
const ownerName = '20261130080251_hhc_admin_owner_foundation.sql';
const ownerHash = '990d17fcec51ff1ea607a7ca149aff37b4dc0df6e4f4167e8b7ec6a5c0aa2e4a';
const phaseLockdownPath = 'release/production/sql/intermediate-auth-lockdowns.json';
const privilegeRewritesPath = 'release/production/sql/static-privilege-rewrites.json';
const overlayPaths = [
  'release/production/sql/20261130170000_shared_auth_safety.sql',
  'release/production/sql/20261201052000_production_authority_guard.sql',
];
const parallelOverlayPaths = [
  'release/production/sql/20261203110000_parallel_handoff_evidence.sql',
  'release/production/sql/20261203110100_parallel_engine_closed.sql',
  'release/production/sql/20261203110200_parallel_activation.sql',
];
const rollbackPath = 'release/production/sql/rollback/20261203110200_parallel_deactivation.sql';
const recoveryRunbookPath = 'release/production/sql/rollback/RECOVERY.md';
function phaseReceiptRangeUpgrade(order) {
  return Buffer.from(`

-- Production release: preserve installed receipts 2-${order - 1} and admit this append-only phase.
alter table uat_private.production_release_phase
  drop constraint production_release_phase_phase_order_check,
  add constraint production_release_phase_phase_order_check check (phase_order between 2 and ${order});
`, 'utf8');
}
const fixedWorkerInputs = [
  'wrangler.production.jsonc', 'worker-entry.mjs', 'worker.mjs', 'hub-sso.mjs', 'synthetic-local-context.mjs', 'production-entry-native.mjs', 'calendar-feed.mjs',
  'sync-notifications.mjs', 'sync-hub.mjs', 'google-calendar-sync.mjs', 'workflow-api.mjs',
  'review-api.mjs', 'review-media-protocol.mjs', 'hub-source-api.mjs', 'access-provisioning-api.mjs',
  'admin-document.mjs',
];

function addPhaseReceipt(content, target, order) {
  const contentSha256 = sha256(content);
  const phaseId = sha256(Buffer.from(`production-line\n${target}\n${contentSha256}\n`, 'utf8'));
  const initialize = order === 2 ? `

-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
create table uat_private.production_release_phase (
  phase_order smallint primary key check (phase_order between 2 and 43),
  phase_id text not null unique check (phase_id collate "C" ~ '^[0-9a-f]{64}$'),
  target text not null unique,
  content_sha256 text not null check (content_sha256 collate "C" ~ '^[0-9a-f]{64}$'),
  applied_at timestamptz not null default clock_timestamp()
);
revoke all on uat_private.production_release_phase from public, anon, authenticated, service_role;
` : `

-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
`;
  const receipt = Buffer.from(`${initialize}insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (${order},'${phaseId}','${target}','${contentSha256}');
`, 'utf8');
  const text = content.toString('utf8');
  const controls = [...text.matchAll(/^\s*(begin|commit|rollback)\s*;/gim)].map(match => match[1].toLowerCase());
  let output;
  if (controls.length === 0) {
    output = Buffer.concat([Buffer.from('begin;\n'), content, receipt, Buffer.from('commit;\n')]);
  } else if (controls.length === 2 && controls[0] === 'begin' && controls[1] === 'commit' &&
      /^[\s\S]*\bcommit\s*;\s*$/i.test(text)) {
    output = Buffer.from(text.replace(/\bcommit\s*;\s*$/i, `${receipt.toString('utf8')}commit;\n`), 'utf8');
  } else {
    throw new Error(`unsupported_migration_transaction:${target}`);
  }
  return { output, contentSha256, phaseId, receipt };
}

if (!/^[0-9a-f]{40}$/.test(manifest.sourceBaseline ?? '')) throw new Error('manifest_source_baseline_invalid');
await assertSourceBaseline(root, manifest.sourceBaseline);
const archiveHash = await sourceArchiveHash(root, manifest.sourceBaseline, releaseSourcePathspecs);

const phaseLockdownBytes = await gitBlob(root, manifest.sourceBaseline, phaseLockdownPath);
const phaseLockdowns = JSON.parse(phaseLockdownBytes.toString('utf8'));
const privilegeRewritesBytes = await gitBlob(root, manifest.sourceBaseline, privilegeRewritesPath);
const privilegeRewrites = JSON.parse(privilegeRewritesBytes.toString('utf8'));
const expectedDatabaseFiles = [{
  target: `supabase/migrations/${ownerName}`,
  source: `hhcadmin/HHC_SQL-Database/supabase/migrations/${ownerName}`,
  sha256: ownerHash,
}];
const expectedDatabaseOutput = new Map();
const deploymentEntries = [];
const sourceMigrations = (await gitFiles(root, manifest.sourceBaseline, 'supabase/migrations'))
  .filter(path => /^supabase\/migrations\/\d{14}_.+\.sql$/.test(path));

async function addExpectedSourceMigration(path, index) {
  const name = path.slice('supabase/migrations/'.length);
  const source = await gitBlob(root, manifest.sourceBaseline, path);
  const rewrite = privilegeRewrites[name];
  let rewritten = source;
  let rewriteBytes = null;
  if (rewrite) {
    const sourceText = source.toString('utf8');
    const markerAt = sourceText.indexOf(rewrite.marker);
    if (markerAt < 0 || sourceText.indexOf(rewrite.marker, markerAt + 1) >= 0) {
      throw new Error(`static_privilege_marker_mismatch:${path}`);
    }
    rewriteBytes = await gitBlob(root, manifest.sourceBaseline, rewrite.replacement);
    rewritten = Buffer.concat([Buffer.from(sourceText.slice(0, markerAt)), rewriteBytes]);
  }
  const lockdownSql = phaseLockdowns[name];
  const lockdown = lockdownSql
    ? Buffer.from(`\n\n-- Production release: legacy Product-owned Auth mutation stays closed during ordered deployment.\n${lockdownSql}\n`)
    : null;
  const phaseOrder = expectedDatabaseFiles.length + 1;
  const releaseAddon = index >= 40 ? phaseReceiptRangeUpgrade(phaseOrder) : null;
  const content = Buffer.concat([rewritten, ...(lockdown ? [lockdown] : []), ...(releaseAddon ? [releaseAddon] : [])]);
  const targetName = index < 40
    ? `2026113010${String(index + 1).padStart(4, '0')}_production_line_${String(index + 1).padStart(3, '0')}.sql`
    : `${name.slice(0, 14)}_production_line_${String(index + 1).padStart(3, '0')}.sql`;
  const target = `supabase/migrations/${targetName}`;
  const phase = addPhaseReceipt(content, target, phaseOrder);
  expectedDatabaseOutput.set(target, phase.output);
  const databaseFile = {
    target,
    source: `HHC_Production-Line/supabase/migrations/${name}`,
    sha256: sha256(phase.output),
    contentSha256: phase.contentSha256,
    phaseReceiptSha256: sha256(phase.receipt),
    ...(lockdown || rewrite || releaseAddon ? { sourceSha256: sha256(source) } : {}),
    ...(lockdown ? { phaseLockdownSha256: sha256(lockdown) } : {}),
    ...(releaseAddon ? { phaseReceiptRangeUpgradeSha256: sha256(releaseAddon) } : {}),
    ...(rewrite ? {
      staticPrivilegeRewrite: {
        source: `HHC_Production-Line/${rewrite.replacement}`,
        sha256: sha256(rewriteBytes),
      },
    } : {}),
  };
  expectedDatabaseFiles.push(databaseFile);
  deploymentEntries.push({
    order: expectedDatabaseFiles.length,
    target,
    sha256: databaseFile.sha256,
    contentSha256: phase.contentSha256,
    phaseId: phase.phaseId,
    expectedLedgerVersion: targetName.slice(0, 14),
    connectorLedgerVersion: null,
    applyReceipt: null,
    postconditionSql: `select phase_id, target, content_sha256, applied_at from uat_private.production_release_phase where phase_id = '${phase.phaseId}';`,
  });
}

for (const [index, path] of sourceMigrations.slice(0, 40).entries()) {
  await addExpectedSourceMigration(path, index);
}

for (const path of overlayPaths) {
  const content = await gitBlob(root, manifest.sourceBaseline, path);
  const targetName = basename(path);
  const target = `supabase/migrations/${targetName}`;
  const phase = addPhaseReceipt(content, target, expectedDatabaseFiles.length + 1);
  expectedDatabaseOutput.set(target, phase.output);
  const databaseFile = {
    target,
    source: `HHC_Production-Line/${path}`,
    sha256: sha256(phase.output),
    contentSha256: phase.contentSha256,
    phaseReceiptSha256: sha256(phase.receipt),
  };
  expectedDatabaseFiles.push(databaseFile);
  deploymentEntries.push({
    order: expectedDatabaseFiles.length,
    target,
    sha256: databaseFile.sha256,
    contentSha256: phase.contentSha256,
    phaseId: phase.phaseId,
    expectedLedgerVersion: targetName.slice(0, 14),
    connectorLedgerVersion: null,
    applyReceipt: null,
    postconditionSql: `select phase_id, target, content_sha256, applied_at from uat_private.production_release_phase where phase_id = '${phase.phaseId}';`,
  });
}

for (const [offset, path] of sourceMigrations.slice(40).entries()) {
  await addExpectedSourceMigration(path, 40 + offset);
}

const sourceOverlayFiles = new Set(await gitFiles(root, manifest.sourceBaseline, 'release/production/sql'));
const presentParallelOverlays = parallelOverlayPaths.filter(path => sourceOverlayFiles.has(path));
if (presentParallelOverlays.length !== 0 && presentParallelOverlays.length !== parallelOverlayPaths.length) {
  throw new Error('incomplete_parallel_release_overlays');
}
if (presentParallelOverlays.length && (!sourceOverlayFiles.has(rollbackPath) || !sourceOverlayFiles.has(recoveryRunbookPath))) {
  throw new Error('parallel_recovery_artifacts_missing');
}
for (const path of presentParallelOverlays) {
  const source = await gitBlob(root, manifest.sourceBaseline, path);
  const text = source.toString('utf8');
  const controls = [...text.matchAll(/^\s*(begin|commit|rollback)\s*;/gim)].map(match => match[1].toLowerCase());
  if (controls.length !== 2 || controls[0] !== 'begin' || controls[1] !== 'commit' || !/\bcommit\s*;\s*$/i.test(text)) {
    throw new Error(`unsupported_overlay_transaction:${path}`);
  }
  const order = expectedDatabaseFiles.length + 1;
  const addon = phaseReceiptRangeUpgrade(order);
  const content = Buffer.from(text.replace(/\bcommit\s*;\s*$/i, `${addon.toString('utf8')}commit;\n`), 'utf8');
  const targetName = basename(path);
  const target = `supabase/migrations/${targetName}`;
  const phase = addPhaseReceipt(content, target, order);
  expectedDatabaseOutput.set(target, phase.output);
  const databaseFile = {
    target, source: `HHC_Production-Line/${path}`, sha256: sha256(phase.output),
    contentSha256: phase.contentSha256, phaseReceiptSha256: sha256(phase.receipt),
    sourceSha256: sha256(source), phaseReceiptRangeUpgradeSha256: sha256(addon),
  };
  expectedDatabaseFiles.push(databaseFile);
  deploymentEntries.push({
    order, target, sha256: databaseFile.sha256, contentSha256: phase.contentSha256,
    phaseId: phase.phaseId, expectedLedgerVersion: targetName.slice(0, 14),
    connectorLedgerVersion: null, applyReceipt: null,
    postconditionSql: `select phase_id, target, content_sha256, applied_at from uat_private.production_release_phase where phase_id = '${phase.phaseId}';`,
  });
}

const expectedDeploymentLedger = {
  schemaVersion: 1,
  supabaseProject: 'oxqbyzzojmkoytvkafsp',
  skippedExistingMigration: `supabase/migrations/${ownerName}`,
  entries: deploymentEntries,
};
const expectedDeploymentLedgerBytes = Buffer.from(JSON.stringify(expectedDeploymentLedger, null, 2) + '\n');

const expectedWorkerFiles = [];
for (const path of [...fixedWorkerInputs, ...await gitFiles(root, manifest.sourceBaseline, 'public')]) {
  const content = await gitBlob(root, manifest.sourceBaseline, path);
  expectedWorkerFiles.push({ path, bytes: content.byteLength, sha256: sha256(content) });
}
const expectedWorkerEntrypoint = expectedWorkerFiles.find(file => file.path === 'worker-entry.mjs');
const expectedWorkerAssetFiles = expectedWorkerFiles.filter(file => file.path.startsWith('public/'));
const expectedWorkerDeployment = {
  entrypoint: { path: expectedWorkerEntrypoint.path, sha256: expectedWorkerEntrypoint.sha256 },
  assets: {
    directory: 'public',
    binding: 'ASSETS',
    sha256: sha256(Buffer.from(JSON.stringify(expectedWorkerAssetFiles), 'utf8')),
    files: expectedWorkerAssetFiles,
  },
  bindingDelta: {
    added: [],
    removed: [],
    changed: {},
    closedFlags: {
      HUB_SOURCE_API_ENABLED: 'false',
      REVIEW_ENABLED: 'false',
      ACCOUNT_ACTIVATION_ENABLED: 'false',
    },
  },
};

const expectedManifest = {
  schemaVersion: 1,
  sourceBaseline: manifest.sourceBaseline,
  sourceArchive: { format: 'git-tar', sha256: archiveHash, paths: [...releaseSourcePathspecs] },
  targets: {
    git: 'hhcadmin/HHC_Production-Line',
    databaseGit: 'hhcadmin/HHC_SQL-Database',
    cloudflareAccountId: '0898cd59640695ae6458cf3d2ce07f27',
    worker: 'hhc-production-line',
    origin: 'https://hhc-production-line.hhc-admin.workers.dev',
    supabaseProject: 'oxqbyzzojmkoytvkafsp',
    supabaseUrl: 'https://oxqbyzzojmkoytvkafsp.supabase.co',
    briefDriveFolderUrl: 'https://drive.google.com/drive/folders/1hn6PfTfDfma8rE-5MYKCnSnRafjEgi06',
  },
  capabilities: {
    workflows: true,
    review: false,
    hubSource: false,
    managedProvisioning: false,
    managedAccessLock: true,
    accountActivation: false,
    briefDriveConfigured: true,
    briefDriveAccepted: false,
  },
  requiredWorkerBindings: ['SUPABASE_PUBLISHABLE_KEY', 'SETUP_WORKER_KEY'],
  databasePhaseLockdowns: {
    source: `HHC_Production-Line/${phaseLockdownPath}`,
    sha256: sha256(phaseLockdownBytes),
  },
  databaseStaticPrivilegeRewrites: {
    source: `HHC_Production-Line/${privilegeRewritesPath}`,
    sha256: sha256(privilegeRewritesBytes),
  },
  databaseDeploymentLedger: {
    target: 'deployment-ledger.template.json',
    sha256: sha256(expectedDeploymentLedgerBytes),
    entries: deploymentEntries.length,
  },
  databaseFiles: expectedDatabaseFiles,
  ...(presentParallelOverlays.length ? {
    databaseRollback: {
      source: `HHC_Production-Line/${rollbackPath}`,
      target: `rollback/${basename(rollbackPath)}`,
      sha256: sha256(await gitBlob(root, manifest.sourceBaseline, rollbackPath)),
      autoApply: false,
      purpose: 'disable_parallel_activation',
    },
    databaseRecoveryRunbook: {
      source: `HHC_Production-Line/${recoveryRunbookPath}`,
      target: `rollback/${basename(recoveryRunbookPath)}`,
      sha256: sha256(await gitBlob(root, manifest.sourceBaseline, recoveryRunbookPath)),
    },
  } : {}),
  workerFiles: expectedWorkerFiles,
  workerDeployment: expectedWorkerDeployment,
};

const generatedMigrations = join(generated, 'HHC_SQL-Database', 'supabase', 'migrations');
const generatedEntries = await readdir(generatedMigrations, { withFileTypes: true });
const actualGeneratedNames = generatedEntries.filter(entry => entry.isFile()).map(entry => entry.name).sort();
const expectedGeneratedNames = expectedDatabaseFiles.map(file => basename(file.target)).sort();
if (generatedEntries.length !== actualGeneratedNames.length ||
    !isDeepStrictEqual(actualGeneratedNames, expectedGeneratedNames)) {
  throw new Error('generated_database_file_set_mismatch');
}

if (!isDeepStrictEqual(manifest, expectedManifest)) throw new Error('manifest_model_mismatch');
if (!isDeepStrictEqual(
  JSON.parse(await readFile(join(generated, 'deployment-ledger.template.json'), 'utf8')),
  expectedDeploymentLedger,
)) throw new Error('deployment_ledger_mismatch');

for (const file of expectedWorkerFiles) {
  const content = await gitBlob(root, manifest.sourceBaseline, file.path);
  if (content.byteLength !== file.bytes || sha256(content) !== file.sha256) {
    throw new Error(`worker_source_mismatch:${file.path}`);
  }
}
for (const file of expectedDatabaseFiles) {
  const output = await readFile(join(generated, 'HHC_SQL-Database', file.target));
  if (sha256(output) !== file.sha256) throw new Error(`database_output_mismatch:${file.target}`);
  const expected = expectedDatabaseOutput.get(file.target);
  if (expected && !output.equals(expected)) throw new Error(`database_composition_mismatch:${file.target}`);
}
if (presentParallelOverlays.length) {
  const names = (await readdir(join(generated, 'rollback'))).sort();
  if (!isDeepStrictEqual(names, [basename(rollbackPath), basename(recoveryRunbookPath)].sort())) {
    throw new Error('recovery_artifact_set_mismatch');
  }
  for (const item of [expectedManifest.databaseRollback, expectedManifest.databaseRecoveryRunbook]) {
    const output = await readFile(join(generated, item.target));
    const source = await gitBlob(root, manifest.sourceBaseline, item.source.slice('HHC_Production-Line/'.length));
    if (!output.equals(source) || sha256(output) !== item.sha256) throw new Error(`recovery_artifact_mismatch:${item.target}`);
  }
}

const deployment = await gitBlob(root, manifest.sourceBaseline, 'release/production/DEPLOYMENT.md');
if (sha256(deployment) !== sha256(await readFile(join(generated, 'DEPLOYMENT.md')))) {
  throw new Error('deployment_output_mismatch');
}

console.log(JSON.stringify({
  ok: true,
  sourceBaseline: manifest.sourceBaseline,
  sourceArchiveSha256: archiveHash,
  migrations: expectedDatabaseFiles.length,
  workerFiles: expectedWorkerFiles.length,
}));
