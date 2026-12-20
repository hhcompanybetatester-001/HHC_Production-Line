import { copyFile, readFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

// Package the planner assets for either environment alongside the Worker handler.
const assetTypes = {
  'favicon.ico': 'image/x-icon',
  'favicon-48.png': 'image/png',
  'favicon-192.png': 'image/png',
  'apple-touch-icon.png': 'image/png',
  'index.html': 'text/html; charset=utf-8',
  'planner.html': 'text/html; charset=utf-8',
  'api.js': 'application/javascript; charset=utf-8',
  'locale.js': 'application/javascript; charset=utf-8',
  'locale-catalog.js': 'application/javascript; charset=utf-8',
  'auto-refresh.js': 'application/javascript; charset=utf-8',
  'home.js': 'application/javascript; charset=utf-8',
  'my-tasks.js': 'application/javascript; charset=utf-8',
  'workflows.html': 'text/html; charset=utf-8',
  'workflows.kpi.html': 'text/html; charset=utf-8',
  'workflows.kpi.js': 'application/javascript; charset=utf-8',
  'workflows.kpi-format.js': 'application/javascript; charset=utf-8',
  'workflows.js': 'application/javascript; charset=utf-8',
  'planner-parallel-launch.js': 'application/javascript; charset=utf-8',
  'workflows.css': 'text/css; charset=utf-8',
  'workflows-templates.html': 'text/html; charset=utf-8',
  'workflows-templates.js': 'application/javascript; charset=utf-8',
  'workflow-task-inline.js': 'application/javascript; charset=utf-8',
  'workflow-inbox.js': 'application/javascript; charset=utf-8',
  'review.html': 'text/html; charset=utf-8',
  'review.js': 'application/javascript; charset=utf-8',
  'review-model.js': 'application/javascript; charset=utf-8',
  'review-annotations.js': 'application/javascript; charset=utf-8',
  'review.css': 'text/css; charset=utf-8',
  'task-home.js': 'application/javascript; charset=utf-8',
  'tokens.css': 'text/css; charset=utf-8',
  'task-home.css': 'text/css; charset=utf-8',
  'calendar.js': 'application/javascript; charset=utf-8',
  'google-calendar-sync.js': 'application/javascript; charset=utf-8',
  'admin.js': 'application/javascript; charset=utf-8',
  'planner-connection.js': 'application/javascript; charset=utf-8',
  'planner-export.js': 'application/javascript; charset=utf-8',
  'planner-export.css': 'text/css; charset=utf-8',
  'vendor/exceljs-4.4.0.min.js': 'application/javascript; charset=utf-8',
  'vendor/exceljs-4.4.0.LICENSE.txt': 'text/plain; charset=utf-8',
  'planner-shell.js': 'application/javascript; charset=utf-8',
  'planner-shell.css': 'text/css; charset=utf-8',
  'uat.css': 'text/css; charset=utf-8'
};
const assets = Object.fromEntries(await Promise.all(Object.entries(assetTypes).map(async ([file, type]) => {
  const bytes = await readFile(new URL('../public/' + file, import.meta.url));
  const binary = type.startsWith('image/');
  return ['/' + file, { type, source: bytes.toString(binary ? 'base64' : 'utf8'), ...(binary ? { base64: true } : {}) }];
})));
const input = await readFile(new URL('../worker.mjs', import.meta.url), 'utf8');
if (!input.includes('export default {')) throw new Error('Worker entrypoint was not found.');
const handler = input.replace('export default {', 'const plannerWorker = {');
const archive = gzipSync(JSON.stringify(assets)).toString('base64');
const adapter = [
  'const assetArchive = ' + JSON.stringify(archive) + ';',
  'let assetFiles;',
  'async function serveBundledAsset(request) {',
  '  if (!assetFiles) {',
  '    const bytes = Uint8Array.from(atob(assetArchive), character => character.charCodeAt(0));',
  '    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));',
  '    assetFiles = await new Response(stream).json();',
  '  }',
  '  const path = new URL(request.url).pathname;',
  '  const name = path === "/" ? "/index.html" : path === "/planner" ? "/planner.html" : path;',
  '  const asset = Object.hasOwn(assetFiles, name) ? assetFiles[name] : null;',
  '  if (!asset) return new Response("Not found", { status: 404 });',
  '  if (!["GET", "HEAD"].includes(request.method)) return new Response(null, { status: 405 });',
  '  const body = asset.base64 ? Uint8Array.from(atob(asset.source), character => character.charCodeAt(0)) : asset.source;',
  '  return new Response(request.method === "HEAD" ? null : body, {',
  '    headers: { "content-type": asset.type, "cache-control": "no-cache" }',
  '  });',
  '}',
  'export { PlannerSyncHub } from "./sync-hub.mjs";',
  'export default {',
  '  scheduled(controller, env, ctx) {',
  '    return plannerWorker.scheduled(controller, env, ctx);',
  '  },',
  '  fetch(request, env, ctx) {',
  '    return plannerWorker.fetch(request, { ...env, ASSETS: { fetch: serveBundledAsset } }, ctx);',
  '  }',
  '};'
].join('\n');
const output = process.argv[2] ?? fileURLToPath(new URL('../.wrangler/connector-deploy/', import.meta.url));
await mkdir(output, { recursive: true });
await writeFile(join(output, 'worker.mjs'), handler + '\n' + adapter + '\n', 'utf8');
await copyFile(new URL('../calendar-feed.mjs', import.meta.url), join(output, 'calendar-feed.mjs'));
for (const file of ['hub-sso.mjs', 'production-entry-native.mjs', 'sync-notifications.mjs', 'sync-hub.mjs', 'google-calendar-sync.mjs', 'workflow-api.mjs',
  'review-api.mjs', 'review-media-protocol.mjs', 'review-prod-proxy.mjs', 'synthetic-local-context.mjs',
  'hub-source-api.mjs', 'access-provisioning-api.mjs',
  'admin-document.mjs']) {
  await copyFile(new URL('../' + file, import.meta.url), join(output, file));
}

