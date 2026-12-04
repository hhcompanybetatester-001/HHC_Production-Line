import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitBlob, gitFiles, resolveProductionSource } from './production-release-provenance.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
if (process.argv.length > 2) throw new Error('output arguments are not supported');
const output = resolve(join(root, 'release', 'production', 'generated'));
const databaseOutput = join(output, 'HHC_SQL-Database', 'supabase', 'migrations');
const ownerRoot = resolve(process.env.HHC_SQL_DATABASE_ROOT ?? join(root, '..', '..', 'HHC_SQL-Database'));
const ownerName = '20261130080251_hhc_admin_owner_foundation.sql';
const ownerSource = join(ownerRoot, 'supabase', 'migrations', ownerName);
const sharedAuthSafetyPath = 'release/production/sql/20261130170000_shared_auth_safety.sql';
const guardPath = 'release/production/sql/20261201052000_production_authority_guard.sql';
const parallelOverlayPaths = [
  'release/production/sql/20261203110000_parallel_handoff_evidence.sql',
  'release/production/sql/20261203110100_parallel_engine_closed.sql',
  'release/production/sql/20261203110200_parallel_activation.sql',
];
const rollbackPath = 'release/production/sql/rollback/20261203110200_parallel_deactivation.sql';
const recoveryRunbookPath = 'release/production/sql/rollback/RECOVERY.md';
const phaseLockdownPath = 'release/production/sql/intermediate-auth-lockdowns.json';
const privilegeRewritesPath = 'release/production/sql/static-privilege-rewrites.json';
const expectedOwnerHash = '990d17fcec51ff1ea607a7ca149aff37b4dc0df6e4f4167e8b7ec6a5c0aa2e4a';
function phaseReceiptRangeUpgrade(order) {
  return Buffer.from(`

-- Production release: preserve installed receipts 2-${order - 1} and admit this append-only phase.
alter table uat_private.production_release_phase
  drop constraint production_release_phase_phase_order_check,
  add constraint production_release_phase_phase_order_check check (phase_order between 2 and ${order});
`, 'utf8');
}

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const bytes = path => readFile(path);

function addPhaseReceipt(content, target, order) {
  const contentSha256 = hash(content);
  const phaseId = hash(Buffer.from(`production-line\n${target}\n${contentSha256}\n`, 'utf8'));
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

function rejectUnsafeReleaseText(path, content) {
  const checks = [
    ['former_tenant', new RegExp(['hhcompany', 'betatester'].join(''), 'i')],
    ['test_identity', /(?:fixture|synthetic)[-_a-z0-9.]*@/i],
    ['embedded_secret', /\b(?:service_role|secret)[-_ ]?(?:key|token)?\s*[:=]\s*['"][^'"\s]{12,}/i],
  ];
  for (const [reason, pattern] of checks) {
    if (pattern.test(content)) throw new Error(`${reason}:${path}`);
  }
}

const { sourceBaseline, sourceArchive } = await resolveProductionSource(root);
await rm(output, { recursive: true, force: true });
await mkdir(databaseOutput, { recursive: true });
await mkdir(join(root, '.release-build'), { recursive: true });

const ownerBytes = await bytes(ownerSource);
if (hash(ownerBytes) !== expectedOwnerHash) throw new Error('central_owner_migration_mismatch');
await writeFile(join(databaseOutput, ownerName), ownerBytes);

const migrations = (await gitFiles(root, sourceBaseline, 'supabase/migrations'))
  .filter(path => /^supabase\/migrations\/\d{14}_.+\.sql$/.test(path));
const phaseLockdownBytes = await gitBlob(root, sourceBaseline, phaseLockdownPath);
const phaseLockdowns = JSON.parse(phaseLockdownBytes.toString('utf8'));
const privilegeRewritesBytes = await gitBlob(root, sourceBaseline, privilegeRewritesPath);
const privilegeRewrites = JSON.parse(privilegeRewritesBytes.toString('utf8'));
const databaseFiles = [{
  target: `supabase/migrations/${ownerName}`,
  source: `hhcadmin/HHC_SQL-Database/supabase/migrations/${ownerName}`,
  sha256: hash(ownerBytes),
}];
const deploymentEntries = [];

async function emitSourceMigration(path, index) {
  const name = path.slice('supabase/migrations/'.length);
  const sourceContent = await gitBlob(root, sourceBaseline, path);
  rejectUnsafeReleaseText(path, sourceContent.toString('utf8'));
  const rewrite = privilegeRewrites[name];
  let rewrittenContent = sourceContent;
  let rewriteBytes = null;
  if (rewrite) {
    const sourceText = sourceContent.toString('utf8');
    const markerAt = sourceText.indexOf(rewrite.marker);
    if (markerAt < 0 || sourceText.indexOf(rewrite.marker, markerAt + 1) >= 0) {
      throw new Error(`static_privilege_marker_mismatch:${path}`);
    }
    rewriteBytes = await gitBlob(root, sourceBaseline, rewrite.replacement);
    rejectUnsafeReleaseText(rewrite.replacement, rewriteBytes.toString('utf8'));
    rewrittenContent = Buffer.concat([Buffer.from(sourceText.slice(0, markerAt)), rewriteBytes]);
  }
  const lockdownSql = phaseLockdowns[name];
  const lockdown = lockdownSql
    ? Buffer.from(`\n\n-- Production release: legacy Product-owned Auth mutation stays closed during ordered deployment.\n${lockdownSql}\n`)
    : null;
  const phaseOrder = databaseFiles.length + 1;
  const releaseAddon = index >= 40 ? phaseReceiptRangeUpgrade(phaseOrder) : null;
  const content = Buffer.concat([rewrittenContent, ...(lockdown ? [lockdown] : []), ...(releaseAddon ? [releaseAddon] : [])]);
  const targetName = index < 40
    ? `2026113010${String(index + 1).padStart(4, '0')}_production_line_${String(index + 1).padStart(3, '0')}.sql`
    : `${name.slice(0, 14)}_production_line_${String(index + 1).padStart(3, '0')}.sql`;
  const target = `supabase/migrations/${targetName}`;
  const phase = addPhaseReceipt(content, target, phaseOrder);
  await writeFile(join(databaseOutput, targetName), phase.output);
  const databaseFile = {
    target,
    source: `HHC_Production-Line/supabase/migrations/${name}`,
    sha256: hash(phase.output),
    contentSha256: phase.contentSha256,
    phaseReceiptSha256: hash(phase.receipt),
    ...(lockdown || rewrite || releaseAddon ? {
      sourceSha256: hash(sourceContent),
    } : {}),
    ...(lockdown ? { phaseLockdownSha256: hash(lockdown) } : {}),
    ...(releaseAddon ? { phaseReceiptRangeUpgradeSha256: hash(releaseAddon) } : {}),
    ...(rewrite ? {
      staticPrivilegeRewrite: {
        source: `HHC_Production-Line/${rewrite.replacement}`,
        sha256: hash(rewriteBytes),
      },
    } : {}),
  };
  databaseFiles.push(databaseFile);
  deploymentEntries.push({
    order: databaseFiles.length,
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

for (const [index, path] of migrations.slice(0, 40).entries()) {
  await emitSourceMigration(path, index);
}

for (const overlayPath of [sharedAuthSafetyPath, guardPath]) {
  const overlayBytes = await gitBlob(root, sourceBaseline, overlayPath);
  rejectUnsafeReleaseText(overlayPath, overlayBytes.toString('utf8'));
  const targetName = basename(overlayPath);
  const target = `supabase/migrations/${targetName}`;
  const phase = addPhaseReceipt(overlayBytes, target, databaseFiles.length + 1);
  await writeFile(join(databaseOutput, targetName), phase.output);
  const databaseFile = {
    target,
    source: 'HHC_Production-Line/' + overlayPath,
    sha256: hash(phase.output),
    contentSha256: phase.contentSha256,
    phaseReceiptSha256: hash(phase.receipt),
  };
  databaseFiles.push(databaseFile);
  deploymentEntries.push({
    order: databaseFiles.length,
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

for (const [offset, path] of migrations.slice(40).entries()) {
  await emitSourceMigration(path, 40 + offset);
}

// These reviewed overlays are intentionally outside the ordinary migration scan.
// Widen the receipt constraint inside each source transaction before its receipt.
for (const path of parallelOverlayPaths) {
  const source = await gitBlob(root, sourceBaseline, path);
  rejectUnsafeReleaseText(path, source.toString('utf8'));
  const text = source.toString('utf8');
  const controls = [...text.matchAll(/^\s*(begin|commit|rollback)\s*;/gim)].map(match => match[1].toLowerCase());
  if (controls.length !== 2 || controls[0] !== 'begin' || controls[1] !== 'commit' || !/\bcommit\s*;\s*$/i.test(text)) {
    throw new Error(`unsupported_overlay_transaction:${path}`);
  }
  const order = databaseFiles.length + 1;
  const addon = phaseReceiptRangeUpgrade(order);
  const content = Buffer.from(text.replace(/\bcommit\s*;\s*$/i, `${addon.toString('utf8')}commit;\n`), 'utf8');
  const targetName = basename(path);
  const target = `supabase/migrations/${targetName}`;
  const phase = addPhaseReceipt(content, target, order);
  await writeFile(join(databaseOutput, targetName), phase.output);
  const databaseFile = {
    target, source: `HHC_Production-Line/${path}`, sha256: hash(phase.output),
    contentSha256: phase.contentSha256, phaseReceiptSha256: hash(phase.receipt),
    sourceSha256: hash(source), phaseReceiptRangeUpgradeSha256: hash(addon),
  };
  databaseFiles.push(databaseFile);
  deploymentEntries.push({
    order, target, sha256: databaseFile.sha256, contentSha256: phase.contentSha256,
    phaseId: phase.phaseId, expectedLedgerVersion: targetName.slice(0, 14),
    connectorLedgerVersion: null, applyReceipt: null,
    postconditionSql: `select phase_id, target, content_sha256, applied_at from uat_private.production_release_phase where phase_id = '${phase.phaseId}';`,
  });
}

const rollbackBytes = await gitBlob(root, sourceBaseline, rollbackPath);
const recoveryRunbookBytes = await gitBlob(root, sourceBaseline, recoveryRunbookPath);
rejectUnsafeReleaseText(rollbackPath, rollbackBytes.toString('utf8'));
await mkdir(join(output, 'rollback'), { recursive: true });
await writeFile(join(output, 'rollback', basename(rollbackPath)), rollbackBytes);
await writeFile(join(output, 'rollback', basename(recoveryRunbookPath)), recoveryRunbookBytes);

const deploymentLedger = {
  schemaVersion: 1,
  supabaseProject: 'oxqbyzzojmkoytvkafsp',
  skippedExistingMigration: `supabase/migrations/${ownerName}`,
  entries: deploymentEntries,
};
const deploymentLedgerBytes = Buffer.from(JSON.stringify(deploymentLedger, null, 2) + '\n');
await writeFile(join(output, 'deployment-ledger.template.json'), deploymentLedgerBytes);

const workerInputs = [
  'wrangler.production.jsonc', 'worker-entry.mjs', 'worker.mjs', 'hub-sso.mjs', 'synthetic-local-context.mjs', 'production-entry-native.mjs', 'calendar-feed.mjs',
  'sync-notifications.mjs', 'sync-hub.mjs', 'google-calendar-sync.mjs', 'workflow-api.mjs',
  'review-api.mjs', 'review-media-protocol.mjs', 'hub-source-api.mjs', 'access-provisioning-api.mjs',
  'admin-document.mjs',
  ...await gitFiles(root, sourceBaseline, 'public'),
];
const workerFiles = [];
for (const path of workerInputs) {
  const content = await gitBlob(root, sourceBaseline, path);
  if (!/\.(?:png|ico)$/i.test(path)) rejectUnsafeReleaseText(path, content.toString('utf8'));
  workerFiles.push({ path, bytes: content.byteLength, sha256: hash(content) });
}
const workerEntrypoint = workerFiles.find(file => file.path === 'worker-entry.mjs');
const workerAssetFiles = workerFiles.filter(file => file.path.startsWith('public/'));
const workerDeployment = {
  entrypoint: { path: workerEntrypoint.path, sha256: workerEntrypoint.sha256 },
  assets: {
    directory: 'public',
    binding: 'ASSETS',
    sha256: hash(Buffer.from(JSON.stringify(workerAssetFiles), 'utf8')),
    files: workerAssetFiles,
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

const manifest = {
  schemaVersion: 1,
  sourceBaseline,
  sourceArchive,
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
    sha256: hash(phaseLockdownBytes),
  },
  databaseStaticPrivilegeRewrites: {
    source: `HHC_Production-Line/${privilegeRewritesPath}`,
    sha256: hash(privilegeRewritesBytes),
  },
  databaseDeploymentLedger: {
    target: 'deployment-ledger.template.json',
    sha256: hash(deploymentLedgerBytes),
    entries: deploymentEntries.length,
  },
  databaseFiles,
  databaseRollback: {
    source: `HHC_Production-Line/${rollbackPath}`,
    target: `rollback/${basename(rollbackPath)}`,
    sha256: hash(rollbackBytes),
    autoApply: false,
    purpose: 'disable_parallel_activation',
  },
  databaseRecoveryRunbook: {
    source: `HHC_Production-Line/${recoveryRunbookPath}`,
    target: `rollback/${basename(recoveryRunbookPath)}`,
    sha256: hash(recoveryRunbookBytes),
  },
  workerFiles,
  workerDeployment,
};
await mkdir(dirname(join(output, 'manifest.json')), { recursive: true });
await writeFile(join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
await writeFile(join(output, 'DEPLOYMENT.md'),
  await gitBlob(root, sourceBaseline, 'release/production/DEPLOYMENT.md'));
console.log(JSON.stringify({ output, migrations: databaseFiles.length, workerFiles: workerFiles.length }));
