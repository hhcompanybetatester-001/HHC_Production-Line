import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const execute = promisify(execFile);
// These are the allowlisted origin labels. Requests stay in Miniflare.
const sourceOrigin = 'https://hhc-production-line.hhc-admin.workers.dev';
const hubOrigin = 'https://hhc-hamhang-hub.hhc-admin.workers.dev';

test('the deployment bundle renders production and UAT pages and omits cash assets', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'hamhang-planner-bundle-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bundler = fileURLToPath(new URL('../tools/bundle-planner-deployment.mjs', import.meta.url));
  await execute(process.execPath, [bundler, directory]);

  const runtime = new Miniflare(convertV4MiniflareOptions({ workers: ['PROD', 'UAT', 'PROD_WORKFLOWS', 'MISSING_HUB'].map(environment => ({
    name: environment,
    outboundService: () => new Response('offline', {status: 503}),
    modulesRoot: directory,
    modules: ['worker.mjs', 'hub-sso.mjs', 'production-entry-native.mjs', 'calendar-feed.mjs', 'sync-notifications.mjs', 'sync-hub.mjs', 'google-calendar-sync.mjs', 'workflow-api.mjs',
      'review-api.mjs', 'review-media-protocol.mjs', 'review-prod-proxy.mjs', 'synthetic-local-context.mjs',
      'hub-source-api.mjs', 'access-provisioning-api.mjs',
      'admin-document.mjs'].map(file => ({ type: 'ESModule', path: join(directory, file) })),
    durableObjects: { PLANNER_SYNC: { className: 'PlannerSyncHub', useSQLite: true } },
    compatibilityDate: '2026-11-15',
    bindings: {
      APP_ENV: environment === 'UAT' ? 'UAT' : 'PROD',
      APP_MODULES: 'planner',
      ...(environment.startsWith('PROD') ? {
        HUB_SSO_ENABLED: 'true', HUB_SSO_SOURCE_ORIGIN: sourceOrigin,
        HUB_SSO_HUB_ORIGIN: hubOrigin, HUB_SSO_CLIENT_ID: 'production',
        HUB_SSO_CLIENT_SECRET: 's'.repeat(48), SUPABASE_URL: 'https://db.example.test',
        SUPABASE_PUBLISHABLE_KEY: 'synthetic'
      } : {}),
      ...(environment === 'PROD_WORKFLOWS' ? { WORKFLOWS_ENABLED: 'true', REVIEW_ENABLED: 'false' } : {})
    }
  })) }));
  try {
    const production = await runtime.getWorker('PROD');
    const uat = await runtime.getWorker('UAT');
    const productionWorkflows = await runtime.getWorker('PROD_WORKFLOWS');
    const fetchPage = (worker, path, init) => worker.fetch(sourceOrigin + path, {redirect:'manual', ...init});

    await t.test('the local UAT bundle serves the current review player and a missing Hub configuration fails closed', async () => {
      const player = await fetchPage(uat, '/review.js');
      assert.equal(player.status, 200);
      assert.equal(await player.text(), await readFile(new URL('../public/review.js', import.meta.url), 'utf8'));
      const blocked = await fetchPage(await runtime.getWorker('MISSING_HUB'), '/');
      assert.equal(blocked.status, 503);
      assert.equal((await blocked.json()).error, 'sso_unavailable');
    });

    const entry = await fetchPage(production, '/', {redirect:'manual'});
    assert.equal(entry.status, 303);
    assert.equal(new URL(entry.headers.get('location')).origin, hubOrigin);
    const prodHomeResponse = await fetchPage(production, '/index.html');
    const prodHome = await prodHomeResponse.text();
    assert.match(prodHome, /<title[^>]*>Hamhang<\/title>/);
    assert.match(prodHome, /<html[^>]*data-app-env="PROD"/);
    assert.match(prodHome, /<h1\b[^>]*>เข้าสู่ระบบ<\/h1>/);
    assert.match(prodHome, /<script[^>]*type="module"[^>]*src="\/locale\.js"/);
    assert.match(prodHomeResponse.headers.get('content-security-policy'), /script-src 'self'/);
    for (const file of ['locale.js', 'locale-catalog.js']) {
      const response = await fetchPage(production, '/' + file);
      assert.equal(response.status, 200, file);
      assert.match(response.headers.get('content-type'), /^(?:application|text)\/javascript\b/);
      assert.equal(await response.text(), await readFile(new URL('../public/' + file, import.meta.url), 'utf8'), file + ' bytes');
    }
    assert.match(prodHome, /<b[^>]*>Hamhang – แพลนลงคลิป<\/b>/);
    assert.doesNotMatch(prodHome, />UAT<|\(UAT\)/);
    assert.match(prodHome, /<button[^>]*id="open-login-activation"[^>]*hidden/);
    assert.match(prodHome, /<form[^>]*id="login-activation"[^>]*hidden/);
    const uatHome = await (await fetchPage(uat, '/')).text();
    assert.match(uatHome, /<title[^>]*>Hamhang UAT<\/title>/);
    assert.match(uatHome, /<h1[^>]*>เข้าสู่ระบบทดสอบ<\/h1>/);
    assert.match(uatHome, />UAT<\/span>/);
    assert.match(uatHome, /Hamhang – แพลนลงคลิป \(UAT\)<\/b>/);

    for (const worker of [uat, production]) {
      const home = await (await fetchPage(worker, '/index.html')).text();
      assert.ok(/rel="icon"[^>]*href="\/favicon-48\.png\?v=20261123"/.test(home), 'homepage favicon link');
      for (const file of ['favicon.ico', 'favicon-48.png', 'favicon-192.png', 'apple-touch-icon.png']) {
        const response = await fetchPage(worker, '/' + file);
        assert.equal(response.status, 200, file);
        assert.match(response.headers.get('content-type'), /^image\//);
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(new URL('../public/' + file, import.meta.url)), file + ' bytes');
        const head = await fetchPage(worker, '/' + file, { method: 'HEAD' });
        assert.equal(head.status, 200);
        assert.equal((await head.arrayBuffer()).byteLength, 0);
      }
    }

    for (const path of ['/planner', '/planner.html']) {
      const prodPlanner = await fetchPage(production, path);
      assert.equal(prodPlanner.status, 200);
      assert.doesNotMatch(await prodPlanner.text(), />UAT<\/span>/);
      assert.match(await (await fetchPage(uat, path)).text(), />UAT<\/span>/);
    }

    for (const path of ['/cash', '/cash.html', '/cash.js']) {
      assert.equal((await fetchPage(production, path)).status, 404, path);
    }
    for (const path of ['/api/cash', '/api/cash/123/receipt']) {
      assert.equal((await fetchPage(production, path)).status, 401, path);
      assert.equal((await fetchPage(uat, path)).status, 404, path);
    }
    for (const file of ['workflows.html', 'workflows.css', 'workflows.js', 'workflow-inbox.js','planner-parallel-launch.js']) {
      const response = await fetchPage(uat, '/' + file);
      assert.equal(response.status, 200, file);
      assert.equal(await response.text(), await readFile(new URL('../public/' + file, import.meta.url), 'utf8'));
      assert.equal((await fetchPage(production, '/' + file)).status, 404, file);
    }
    for (const file of ['review.html', 'review.css', 'review.js', 'review-model.js', 'review-annotations.js']) {
      const response = await fetchPage(uat, '/' + file);
      assert.equal(response.status, 200, file);
      assert.equal(await response.text(), await readFile(new URL('../public/' + file, import.meta.url), 'utf8'));
      assert.equal((await fetchPage(production, '/' + file)).status, 404, file);
    }
    assert.equal((await fetchPage(production, '/api/workflows/context')).status, 404);
    assert.equal((await fetchPage(productionWorkflows, '/api/workflows/context')).status, 401);
    const workflowHome = await (await fetchPage(productionWorkflows, '/index.html')).text();
    assert.match(workflowHome, /id="workflow-inbox"/);
    assert.match(workflowHome, /src="\/workflow-inbox\.js"/);
    assert.doesNotMatch(workflowHome, />UAT<|\(UAT\)/);
    assert.equal((await fetchPage(productionWorkflows, '/workflows.html')).status, 200);
    assert.equal((await fetchPage(productionWorkflows, '/review.html')).status, 404);
    assert.equal((await fetchPage(uat, '/api/workflows/context')).status, 401);
    assert.equal((await fetchPage(production, '/api/planner')).status, 401);
    for (const path of ['/admin', '/admin.html', '/admin/', '/admin/index', '/admin/index.html']) {
      const response = await fetchPage(production, path, { redirect: 'manual' });
      assert.equal(response.status, 303, path);
      assert.equal(response.headers.get('location'), sourceOrigin + '/', path);
      assert.equal(response.headers.get('cache-control'), 'no-store', path);
    }
  } finally {
    await runtime.dispose();
  }
});

