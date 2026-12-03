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

test('the deployment bundle renders production and UAT pages and omits cash assets', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'hamhang-planner-bundle-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bundler = fileURLToPath(new URL('../tools/bundle-planner-deployment.mjs', import.meta.url));
  await execute(process.execPath, [bundler, directory]);

  const runtime = new Miniflare(convertV4MiniflareOptions({ workers: ['PROD', 'UAT', 'PROD_WORKFLOWS'].map(environment => ({
    name: environment,
    modulesRoot: directory,
    modules: ['worker.mjs', 'hub-sso.mjs', 'production-entry-native.mjs', 'calendar-feed.mjs', 'sync-notifications.mjs', 'sync-hub.mjs', 'google-calendar-sync.mjs', 'workflow-api.mjs',
      'review-api.mjs', 'review-media-protocol.mjs', 'hub-source-api.mjs', 'access-provisioning-api.mjs',
      'admin-document.mjs'].map(file => ({ type: 'ESModule', path: join(directory, file) })),
    durableObjects: { PLANNER_SYNC: { className: 'PlannerSyncHub', useSQLite: true } },
    compatibilityDate: '2026-11-15',
    bindings: {
      APP_ENV: environment === 'PROD_WORKFLOWS' ? 'PROD' : environment,
      APP_MODULES: 'planner',
      ...(environment === 'PROD_WORKFLOWS' ? { WORKFLOWS_ENABLED: 'true', REVIEW_ENABLED: 'false' } : {})
    }
  })) }));
  try {
    const production = await runtime.getWorker('PROD');
    const uat = await runtime.getWorker('UAT');
    const productionWorkflows = await runtime.getWorker('PROD_WORKFLOWS');
    const fetchPage = (worker, path, init) => worker.fetch('https://planner.example.test' + path, init);

    const prodHomeResponse = await fetchPage(production, '/');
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
      const home = await (await fetchPage(worker, '/')).text();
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

    for (const path of ['/cash', '/cash.html', '/cash.js', '/api/cash', '/api/cash/123/receipt']) {
      assert.equal((await fetchPage(production, path)).status, 404, path);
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
    const workflowHome = await (await fetchPage(productionWorkflows, '/')).text();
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
      assert.equal(response.headers.get('location'), 'https://planner.example.test/', path);
      assert.equal(response.headers.get('cache-control'), 'no-store', path);
    }
  } finally {
    await runtime.dispose();
  }
});

