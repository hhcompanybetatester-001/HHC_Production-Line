import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertSourceBaseline, gitBlob, gitFiles } from './production-release-provenance.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const output = join(root, '.release-build', 'production-source');
const manifest = JSON.parse(await readFile(join(root, 'release', 'production', 'generated', 'manifest.json'), 'utf8'));
if (!/^[0-9a-f]{40}$/.test(manifest.sourceBaseline ?? '')) throw new Error('manifest_source_baseline_invalid');
await assertSourceBaseline(root, manifest.sourceBaseline);

const paths = [
  'wrangler.production.jsonc', 'worker-entry.mjs', 'worker.mjs', 'hub-sso.mjs', 'synthetic-local-context.mjs', 'production-entry-native.mjs', 'calendar-feed.mjs',
  'sync-notifications.mjs', 'sync-hub.mjs', 'google-calendar-sync.mjs', 'workflow-api.mjs',
  'review-api.mjs', 'review-media-protocol.mjs', 'hub-source-api.mjs', 'access-provisioning-api.mjs',
  'admin-document.mjs',
  ...await gitFiles(root, manifest.sourceBaseline, 'public'),
];
await rm(output, { recursive: true, force: true });
for (const path of paths) {
  const target = join(output, ...path.split('/'));
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, await gitBlob(root, manifest.sourceBaseline, path));
}
console.log(JSON.stringify({ output, sourceBaseline: manifest.sourceBaseline, files: paths.length }));
