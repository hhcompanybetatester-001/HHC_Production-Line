import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = fileURLToPath(new URL('..', import.meta.url));
const paths = [
  'release/production/sql/20261203110000_parallel_handoff_evidence.sql',
  'release/production/sql/20261203110100_parallel_engine_closed.sql',
  'release/production/sql/20261203110200_parallel_activation.sql',
];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const run = (cwd, command, args, options = {}) => execFileSync(command, args, {
  cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options,
});

test('parallel release appends transactional receipts while preserving the installed SQL prefix', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'pl-release-packaging-'));
  t.after(() => rm(tmp, { recursive: true, force: true, maxRetries: 3 }));
  const clone = join(tmp, 'repo');
  run(tmp, 'git', ['clone', '--no-hardlinks', root, clone]);
  const generated = join(clone, 'release/production/generated');
  const migrations = join(generated, 'HHC_SQL-Database/supabase/migrations');
  const oldFiles = new Map(await Promise.all((await readdir(migrations)).map(async name => [name, await readFile(join(migrations, name))])));
  // Reuse the checked-in, builder-hash-verified owner foundation as an isolated
  // fixture; a release clone need not be next to the operator's database repo.
  const ownerRoot = join(tmp, 'owner');
  const ownerMigrations = join(ownerRoot, 'supabase/migrations');
  await mkdir(ownerMigrations, { recursive: true });
  await copyFile(join(migrations, '20261130080251_hhc_admin_owner_foundation.sql'),
    join(ownerMigrations, '20261130080251_hhc_admin_owner_foundation.sql'));
  for (const name of ['build-production-release.mjs', 'verify-production-release.mjs']) {
    await copyFile(join(root, 'tools', name), join(clone, 'tools', name));
  }
  for (const [index, path] of paths.entries()) {
    await mkdir(dirname(join(clone, path)), { recursive: true });
    if (process.env.PL_PACKAGING_ACTUAL_SQL === '1') {
      await copyFile(join(root, path), join(clone, path));
    } else {
      await writeFile(join(clone, path), `-- disposable source ${index}\nbegin;\nselect ${index};\ncommit;\n`);
    }
  }
  const rollback = 'release/production/sql/rollback/20261203110200_parallel_deactivation.sql';
  await mkdir(dirname(join(clone, rollback)), { recursive: true });
  if (process.env.PL_PACKAGING_ACTUAL_SQL === '1') {
    await copyFile(join(root, rollback), join(clone, rollback));
  } else {
    await writeFile(join(clone, rollback), '-- never auto-apply\nbegin;\nselect 99;\ncommit;\n');
  }
  const runbook = 'release/production/sql/rollback/RECOVERY.md';
  if (process.env.PL_PACKAGING_ACTUAL_SQL === '1') {
    await copyFile(join(root, runbook), join(clone, runbook));
  } else {
    await writeFile(join(clone, runbook), 'Synthetic recovery instructions.\n');
  }
  run(clone, 'git', ['add', '--', 'tools/build-production-release.mjs', 'tools/verify-production-release.mjs', ...paths, rollback, runbook]);
  if (run(clone, 'git', ['diff', '--cached', '--name-only']).trim()) {
    run(clone, 'git', ['-c', 'user.name=Packaging test', '-c', 'user.email=packaging-test@invalid', 'commit', '-m', 'Synthetic packaging inputs', '-m', 'Co-authored-by: OpenBot <335604065+openbotgit[bot]@users.noreply.github.com>']);
  }
  const env = { ...process.env, HHC_SQL_DATABASE_ROOT: ownerRoot };
  run(clone, process.execPath, ['tools/build-production-release.mjs'], { env });
  run(clone, process.execPath, ['tools/verify-production-release.mjs'], { env });
  for (const [name, bytes] of oldFiles) assert.deepEqual(await readFile(join(migrations, name)), bytes, name);
  const manifest = JSON.parse(await readFile(join(generated, 'manifest.json'), 'utf8'));
  const ledger = JSON.parse(await readFile(join(generated, 'deployment-ledger.template.json'), 'utf8'));
  assert.equal(manifest.databaseFiles.length, oldFiles.size + 3);
  for (const [index, path] of paths.entries()) {
    const file = manifest.databaseFiles[oldFiles.size + index];
    const order = oldFiles.size + index + 1;
    const source = await readFile(join(clone, path));
    const result = await readFile(join(generated, 'HHC_SQL-Database', file.target), 'utf8');
    assert.equal(file.source, `HHC_Production-Line/${path}`);
    assert.equal(file.sourceSha256, sha(source));
    assert.equal(ledger.entries[order - 2].order, order);
    assert.match(result, new RegExp(`phase_order between 2 and ${order}`));
    assert.match(result, new RegExp(`values \\(${order},`));
    const controls = [...result.matchAll(/^\s*(begin|commit|rollback)\s*;/gim)].map(match => match[1].toLowerCase());
    assert.deepEqual(controls, ['begin', 'commit']);
    assert.match(result, /alter table uat_private\.production_release_phase[\s\S]*insert into uat_private\.production_release_phase[\s\S]*commit;\s*$/);
  }
  assert(!manifest.databaseFiles.some(file => /deactivation/.test(file.target)));
  assert(!ledger.entries.some(entry => /deactivation/.test(entry.target)));
  assert.deepEqual(manifest.databaseRollback, {
    source: `HHC_Production-Line/${rollback}`,
    target: 'rollback/20261203110200_parallel_deactivation.sql',
    sha256: sha(await readFile(join(clone, rollback))),
    autoApply: false,
    purpose: 'disable_parallel_activation',
  });
  assert.deepEqual(await readFile(join(generated, manifest.databaseRollback.target)), await readFile(join(clone, rollback)));
  assert.deepEqual(manifest.databaseRecoveryRunbook, {
    source: `HHC_Production-Line/${runbook}`,
    target: 'rollback/RECOVERY.md',
    sha256: sha(await readFile(join(clone, runbook))),
  });
  assert.deepEqual(await readFile(join(generated, manifest.databaseRecoveryRunbook.target)), await readFile(join(clone, runbook)));
  await writeFile(join(generated, manifest.databaseRollback.target), 'tampered');
  assert.throws(() => run(clone, process.execPath, ['tools/verify-production-release.mjs'], { env }), /recovery_artifact_mismatch/);
});

test('the current verifier refuses local changes to deployment inputs', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'pl-release-dirty-'));
  t.after(() => rm(tmp, { recursive: true, force: true, maxRetries: 3 }));
  run(tmp, 'git', ['clone', '--shared', root, 'repo']);
  const clone = join(tmp, 'repo');
  await writeFile(join(clone, 'public/review.js'), '// modified test input');
  assert.throws(() => run(clone, process.execPath, ['tools/verify-production-release.mjs'],
    { stdio: 'pipe' }), /production_release_inputs_dirty/);
});
