// Add icons to a downloaded deployment without replacing that environment's app version.
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';

const [input, output] = process.argv.slice(2);
if (!input || !output) throw new Error('Usage: node tools/patch-bundled-site-icons.mjs downloaded-modules.json output-directory');
const modules = JSON.parse(await readFile(input, 'utf8'));
const previous = modules['worker.mjs'];
const archivePattern = /const assetArchive = ("[A-Za-z0-9+/=]+");/;
const archive = archivePattern.exec(previous);
assert(archive, 'Expected bundled deployment assets');
const assets = JSON.parse(gunzipSync(Buffer.from(JSON.parse(archive[1]), 'base64')));
const originalAssets = structuredClone(assets);
const index = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const links = index.match(/  <link rel="(?:icon|apple-touch-icon)"[^>]+>/g)?.join('\n');
assert(links?.includes('/favicon-48.png?v=20261123'), 'Expected approved icon links');
for (const [path, asset] of Object.entries(assets)) {
  if (!asset.type.startsWith('text/html')) continue;
  assert(!/<link[^>]+rel="(?:icon|apple-touch-icon)"/.test(asset.source), 'Unexpected existing icon: ' + path);
  assert(asset.source.includes('<head>'), 'Missing HTML head: ' + path);
  asset.source = asset.source.replace('<head>', '<head>\n' + links);
  assert.equal(asset.source.replace('\n' + links, ''), originalAssets[path].source, 'Only icon links may change: ' + path);
}
const iconFiles = ['favicon.ico','favicon-48.png','favicon-192.png','apple-touch-icon.png'];
const hashes = {};
for (const file of iconFiles) {
  assert(!assets['/' + file], 'Unexpected existing icon asset: ' + file);
  const bytes = await readFile(new URL('../public/' + file, import.meta.url));
  assets['/' + file] = {type:file.endsWith('.ico')?'image/x-icon':'image/png',source:bytes.toString('base64'),base64:true};
  hashes[file] = createHash('sha256').update(bytes).digest('hex');
}
const oldBody = 'return new Response(request.method === "HEAD" ? null : asset.source, {';
const newBody = 'const body = asset.base64 ? Uint8Array.from(atob(asset.source), character => character.charCodeAt(0)) : asset.source;\n  return new Response(request.method === "HEAD" ? null : body, {';
assert.equal(previous.split(oldBody).length, 2, 'Expected one asset response adapter');
const updated = previous.replace(archivePattern, 'const assetArchive = ' + JSON.stringify(gzipSync(JSON.stringify(assets)).toString('base64')) + ';').replace(oldBody, newBody);
assert.equal(updated.replace(archivePattern, 'const assetArchive = "";').replace(newBody, oldBody), previous.replace(archivePattern, 'const assetArchive = "";'), 'Application code must remain unchanged');
modules['worker.mjs'] = updated;
await mkdir(output, {recursive:true});
for (const [file, source] of Object.entries(modules)) {
  assert(/^[a-zA-Z0-9_-]+\.mjs$/.test(file), 'Unexpected module name');
  await writeFile(join(output, file), source);
}
const changedAssets = Object.keys(assets).filter(key=>JSON.stringify(assets[key])!==JSON.stringify(originalAssets[key]));
const manifest = {applicationCodeUnchanged:true,modules:Object.keys(modules),changedAssets,iconHashes:hashes};
await writeFile(join(output,'icon-release-manifest.json'),JSON.stringify(manifest,null,2));
console.log(JSON.stringify(manifest));
