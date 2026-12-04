import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

const execute = promisify(execFile);

export const releaseSourcePathspecs = Object.freeze([
  '.gitattributes',
  'package.json',
  'package-lock.json',
  'wrangler.production.jsonc',
  'worker-entry.mjs',
  'worker.mjs',
  'hub-sso.mjs',
  'synthetic-local-context.mjs',
  'production-entry-native.mjs',
  'calendar-feed.mjs',
  'sync-notifications.mjs',
  'sync-hub.mjs',
  'google-calendar-sync.mjs',
  'workflow-api.mjs',
  'review-api.mjs',
  'review-media-protocol.mjs',
  'hub-source-api.mjs',
  'access-provisioning-api.mjs',
  'admin-document.mjs',
  'public',
  'supabase/migrations',
  'release/production/DEPLOYMENT.md',
  'release/production/secrets.example',
  'release/production/sql',
  'tools/build-production-release.mjs',
  'tools/export-production-worker.mjs',
  'tools/production-release-provenance.mjs',
  'tools/verify-production-release.mjs',
]);

async function git(root, args, { binary = false } = {}) {
  const result = await execute('git', args, {
    cwd: root,
    encoding: binary ? 'buffer' : 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return result.stdout;
}

export const sha256 = value => createHash('sha256').update(value).digest('hex');

export async function resolveProductionSource(root) {
  const sourceBaseline = (await git(root, [
    'log', '-1', '--format=%H', '--', ...releaseSourcePathspecs,
  ])).trim();
  if (!/^[0-9a-f]{40}$/.test(sourceBaseline)) throw new Error('production_source_baseline_unavailable');

  const dirty = await git(root, [
    'status', '--porcelain=v1', '--untracked-files=all', '--', ...releaseSourcePathspecs,
  ]);
  if (dirty.trim()) throw new Error('production_release_inputs_dirty');

  try {
    await git(root, ['diff', '--quiet', sourceBaseline, 'HEAD', '--', ...releaseSourcePathspecs]);
  } catch {
    throw new Error('production_source_baseline_stale');
  }
  const archive = await git(root, [
    'archive', '--format=tar', sourceBaseline, '--', ...releaseSourcePathspecs,
  ], { binary: true });
  return {
    sourceBaseline,
    sourceArchive: {
      format: 'git-tar',
      sha256: sha256(archive),
      paths: [...releaseSourcePathspecs],
    },
  };
}

export async function gitBlob(root, ref, path) {
  return git(root, ['show', `${ref}:${path}`], { binary: true });
}

export async function gitFiles(root, ref, directory) {
  const output = await git(root, ['ls-tree', '-r', '--name-only', ref, '--', directory]);
  return output.split(/\r?\n/).filter(Boolean).sort();
}

export async function sourceArchiveHash(root, ref, paths) {
  const archive = await git(root, ['archive', '--format=tar', ref, '--', ...paths], { binary: true });
  return sha256(archive);
}

export async function assertSourceBaseline(root, expected) {
  const dirty = await git(root, [
    'status', '--porcelain=v1', '--untracked-files=all', '--', ...releaseSourcePathspecs,
  ]);
  if (dirty.trim()) throw new Error('production_release_inputs_dirty');
  const actual = (await git(root, [
    'log', '-1', '--format=%H', '--', ...releaseSourcePathspecs,
  ])).trim();
  if (actual !== expected) throw new Error('production_source_baseline_stale');
  try {
    await git(root, ['merge-base', '--is-ancestor', expected, 'HEAD']);
  } catch {
    throw new Error('production_source_not_ancestor');
  }
}

