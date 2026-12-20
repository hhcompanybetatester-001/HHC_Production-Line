import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const generated = 'release/production/generated';
const db = 'HHC_SQL-Database';
const frozen = '1ccfd41d1d38a9ee13bb5e54a782d6fb93792f33';

// The split app repository may not carry the pre-split release history.
// Read Git objects only in this test process and its children.
export function useReleaseHistory() {
  const objects = process.env.PL_RELEASE_OBJECTS ||
    resolve(root, '../../Production Line/HHC_Production-Line-release.git/objects');
  if (existsSync(objects)) {
    process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES = [
      process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES, objects,
    ].filter(Boolean).join(delimiter);
  }
}

// Keep files through every test, including reads after the before hook.
const fixtures = [];
after(async () => {
  for (const dir of fixtures) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

async function checkout(ref) {
  const dir = await mkdtemp(join(tmpdir(), 'hhc-pl-test-'));
  fixtures.push(dir);
  await execute('git', ['clone', '--shared', '--no-checkout', root, dir], { cwd: root });
  await execute('git', ['checkout', '--detach', ref], { cwd: dir });
  return dir;
}

async function compareFiles(relative, dir) {
  const actual = join(root, relative);
  const copy = join(dir, relative);
  const names = (await readdir(actual, { recursive: true })).sort();
  assert.deepEqual(names, (await readdir(copy, { recursive: true })).sort());
  for (const entry of await readdir(actual, { withFileTypes: true, recursive: true })) {
    if (entry.isDirectory()) continue;
    assert.ok(entry.isFile());
    const path = join(entry.parentPath, entry.name);
    assert.ok((await readFile(path)).equals(await readFile(join(dir, path.slice(root.length)))), path);
  }
}

export async function frozenPackage() {
  const dir = await checkout(frozen);
  await compareFiles(generated, dir);
  return dir;
}

// The frozen package has 46 phases. Exercise the three later overlays with
// the actual builder, separately from the historical release and live files.
export async function buildDatabaseFixture() {
  const dir = await checkout('HEAD');
  await compareFiles('release/production/sql', dir);
  await compareFiles('supabase/migrations', dir);
  for (const name of ['build-production-release.mjs', 'verify-production-release.mjs', 'production-release-provenance.mjs']) {
    const path = join('tools', name);
    assert.ok((await readFile(join(root, path))).equals(await readFile(join(dir, path))), name);
  }
  const env = { ...process.env, HHC_SQL_DATABASE_ROOT: join(root, generated, db) };
  await execute(process.execPath, ['tools/build-production-release.mjs'], { cwd: dir, env });
  const { stdout } = await execute(process.execPath, ['tools/verify-production-release.mjs'], { cwd: dir, env });
  const report = JSON.parse(stdout);
  assert.equal(report.ok, true);
  assert.equal(report.migrations, 49);
  const migrations = join(generated, db, 'supabase/migrations');
  const prior = (await readdir(join(root, migrations))).sort();
  assert.equal(prior.length, 46);
  assert.deepEqual((await readdir(join(dir, migrations))).sort().slice(0, 46), prior);
  for (const name of prior) {
    const relative = join(migrations, name);
    assert.ok((await readFile(join(root, relative))).equals(await readFile(join(dir, relative))), name);
  }
  return pathToFileURL(join(dir, generated) + '/');
}
