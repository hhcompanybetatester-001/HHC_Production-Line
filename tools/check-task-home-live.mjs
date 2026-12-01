// Read-only UAT smoke check; credentials must be supplied through the environment.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const origin = 'https://hhc-production-line.hhcompanybetatester.workers.dev';
if (!process.env.UAT_ADMIN_PASSWORD) throw new Error('Set UAT_ADMIN_PASSWORD for the UAT smoke check.');
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', error => errors.push(error.message));
try {
  await page.goto(origin);
  await page.locator('#login [name=identifier]').fill('admin');
  await page.locator('#login [name=password]').fill(process.env.UAT_ADMIN_PASSWORD);
  await page.locator('#login button[type=submit]').click();
  await page.locator('#workspace').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector('#task-filters button')?.textContent.includes('('));
  for (const name of ['index.html', 'task-home.js', 'task-home.css', 'tokens.css', 'my-tasks.js', 'home.js']) {
    const response = await context.request.get(origin + '/' + name);
    assert.equal(response.status(), 200, name);
    const deployed = await response.text();
    const local = await readFile(new URL('../public/' + name, import.meta.url), 'utf8');
    assert.equal(deployed.replace(/\r\n/g, '\n'), local.replace(/\r\n/g, '\n'), `deployed ${name}`);
    assert.equal(deployed.includes('drive.google.com/drive/folders/'), false, `public URL disclosure in ${name}`);
  }
  assert.equal(await page.locator('.workspace-top .workspace-nav').isVisible(), true);
  assert.equal(await page.locator('.task-detail-main').count(), 1);
  assert.equal(await page.locator('.task-detail-side').count(), 1);
  const columns = await Promise.all(['#my-tasks', '.task-detail-main', '.task-detail-side'].map(selector => page.locator(selector).boundingBox()));
  assert(columns.every(Boolean) && columns[0].x + columns[0].width <= columns[1].x && columns[1].x + columns[1].width <= columns[2].x, 'three desktop columns on UAT');
  const brief = await context.request.get(origin + '/api/resources/briefs', { maxRedirects: 0 });
  assert.equal(brief.status(), 303);
  assert.equal(brief.headers()['cache-control'], 'no-store');
  assert.equal(brief.headers()['referrer-policy'], 'no-referrer');
  const destination = new URL(brief.headers().location);
  assert.equal(destination.hostname, 'drive.google.com');
  assert.match(destination.pathname, /^\/drive\/folders\/[A-Za-z0-9_-]+\/?$/);
  const anonymous = await browser.newContext();
  const denied = await anonymous.request.get(origin + '/api/resources/briefs', { maxRedirects: 0 });
  assert.equal(denied.status(), 401);
  assert.equal(denied.headers().location, undefined);
  const anonymousPage = await anonymous.newPage();
  await anonymousPage.goto(origin);
  await anonymousPage.locator('#login').waitFor({ state: 'visible' });
  assert.equal(await anonymousPage.locator('.workspace-nav').isVisible(), false, 'navigation hidden before login');
  await anonymous.close();
  await page.getByRole('button', { name: '+ เพิ่มงานส่วนตัว', exact: true }).click();
  assert.equal(await page.locator('#personal-task-form').isVisible(), true);
  await page.locator('#close-personal-task-form').click();
  await page.locator('#open-task-form').click();
  await page.locator('#task-form').waitFor({ state: 'visible' });
  await page.locator('#close-task-form').click();
  for (const filter of ['tomorrow', 'all', 'completed', 'today']) {
    await page.locator(`#task-filters [data-filter=${filter}]`).click();
    assert.equal(await page.locator(`#task-filters [data-filter=${filter}]`).getAttribute('aria-pressed'), 'true');
  }
  await page.screenshot({ path: '.wrangler/qa/task-home-live-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 375, height: 900 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: '.wrangler/qa/task-home-live-mobile.png', fullPage: true });
  const production = await context.request.get('https://hhc-production-line-prod.hhcompanybetatester.workers.dev/');
  const before = JSON.parse(await readFile('.wrangler/prod-before.json', 'utf8'));
  const prodHash = createHash('sha256').update(await production.text(), 'utf8').digest('hex').toUpperCase();
  assert.equal(prodHash, before.sha256, 'Production public homepage remains unchanged');
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ login: 'passed', deployedAssets: '6/6 exact match', desktopColumns: 3, briefAuthenticated: 303, briefAnonymous: 401, filters: 'passed', forms: 'opened without creating data', mobileOverflow: false, productionHomepageUnchanged: true, pageErrors: errors.length }));
} finally { await browser.close(); }
