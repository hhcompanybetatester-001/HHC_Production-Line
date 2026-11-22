// Optional browser verification: PLAYWRIGHT_MODULE may point to an existing Playwright installation.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { join, extname } from 'node:path';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const publicDir = new URL('../public/', import.meta.url);
const server = createServer(async (req, res) => {
  try {
    const path = new URL(req.url, 'http://localhost').pathname;
    const content = await readFile(new URL(path === '/' ? 'index.html' : '.' + path, publicDir));
    res.setHeader('Content-Type', ({ '.js': 'application/javascript', '.css': 'text/css', '.html': 'text/html' })[extname(path)] || 'text/html');
    res.end(content);
  } catch { res.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
const errors = [];
page.on('pageerror', error => errors.push(error.message));
const today = '2026-11-23';
const clip = { id: 'clip:t1:2026-11-23:1', source: 'clip', title: 'แฮมแฮงค์เข้า 7-11 ทั่วประเทศ', description: 'โปรโมทการวางจำหน่าย พร้อมข้อความ “มีขายแล้วทั่วประเทศ”\nคลิปสั้น 15–30 วินาที โทน Clean / น่าเชื่อถือ', assigned_by: 'Marketing', assigned_at: today + 'T09:00:00+07:00', due_at: today + 'T23:59:59+07:00', planned_on: today, my_checked: false };
let active = { today, tasks: [
  clip,
  { ...clip, id: 'general:late', source: 'general', title: 'สรุปบรีฟที่เลยกำหนด', due_at: '2026-11-22T18:00:00+07:00', planned_on: null },
  { id: 'personal:one', source: 'personal', title: 'อ่านบรีฟและเตรียมไฟล์', description: 'ตรวจข้อมูลก่อนเริ่มงาน', planned_on: today, my_checked: false },
  { ...clip, id: 'clip:t2:2026-11-24:1', title: 'คลิป UGC รีวิวหลังดื่ม', due_at: '2026-11-24T23:59:59+07:00', planned_on: '2026-11-24' },
  { id: 'personal:later', source: 'personal', title: 'ไอเดียคลิปสัปดาห์หน้า', my_checked: false }
] };
const profile = { user_id: 'actor', username: 'editor', full_name: 'ทีมตัดต่อ', system_role: 'user', planner_role: 'team', planner_person_id: 'p1', planner_tabs: ['tm'], can_assign_tasks: true, cash_role: 'none' };
let status = 'กำลังตัด', version = 7, completePage = 1, lastStatusBody;
const completedTask = { ...clip, id: 'general:completed', source: 'general', title: 'งานที่เสร็จแล้ว', completed_at: today + 'T09:00:00+07:00', can_reopen: true };
await page.route('**/api/**', async route => {
  const url = new URL(route.request().url());
  const method = route.request().method();
  const body = method === 'GET' ? null : route.request().postDataJSON();
  let result = {};
  if (url.pathname === '/api/me') result = profile;
  else if (url.pathname === '/api/tasks' && method === 'GET') result = active;
  else if (url.pathname === '/api/tasks/completed') { completePage = Number(url.searchParams.get('page')); result = { page: completePage, page_size: 50, total: 51, tasks: [{ ...completedTask, title: 'งานที่เสร็จแล้ว หน้า ' + completePage }] }; }
  else if (url.pathname === '/api/tasks/detail') result = { task: clip, status, version, statuses: ['กำลังตัด', 'ตัดเสร็จแล้ว'], channels: ['TikTok', 'Instagram', 'Facebook', 'YouTube Shorts'], assignees: ['ทีมตัดต่อ'], hours: 4, posting_on: today, edit_start: today };
  else if (url.pathname === '/api/tasks/status') { lastStatusBody = body; status = body.status; version++; result = { version }; }
  else if (url.pathname === '/api/tasks/plan') { active.tasks.find(t => t.id === body.id).planned_on = body.planned_on; }
  else if (url.pathname === '/api/tasks/check') { active.tasks = active.tasks.filter(t => t.id !== body.id); }
  else if (url.pathname === '/api/tasks/personal') { active.tasks.push({ id: 'personal:created', source: 'personal', ...body, my_checked: false }); }
  else if (url.pathname === '/api/tasks/assignees') result = [{ user_id: 'person1', full_name: 'ทีมทดสอบ' }];
  else if (url.pathname.includes('/calendar/')) result = { enabled: false, connected: false };
  await route.fulfill({ json: result });
});
try {
  await page.goto(origin);
  await page.locator('#workspace').waitFor({ state: 'visible' });
  await page.getByRole('button', { name: /วันนี้ \(3\)/ }).waitFor();
  assert.equal(await page.locator('.task-choice').count(), 3);
  await page.locator('.task-choice', { hasText: clip.title }).click();
  await page.locator('.task-status-current').waitFor();
  assert.equal(await page.locator('.task-drive-link').getAttribute('href'), '/api/resources/briefs');
  const date = page.locator('#task-detail input[type=date]');
  await date.fill('2026-11-22');
  await page.getByRole('button', { name: /ทั้งหมด \(/ }).click();
  assert.equal(await page.getByRole('button', { name: /วันนี้ \(3\)/ }).getAttribute('aria-pressed'), 'true');
  await page.getByRole('button', { name: 'คืนค่าวันที่ยังไม่บันทึก' }).click();
  await page.locator('.task-status-form select').selectOption('ตัดเสร็จแล้ว');
  await page.getByRole('button', { name: 'บันทึกสถานะ', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.task-status-current')?.textContent === 'ตัดเสร็จแล้ว');
  assert.equal(lastStatusBody.version, 7);
  assert.equal(lastStatusBody.id, clip.id);
  await page.getByRole('button', { name: /พรุ่งนี้ \(1\)/ }).click();
  assert.equal(await page.locator('.task-choice').count(), 1);
  await page.getByRole('button', { name: /ทั้งหมด \(5\)/ }).click();
  assert.equal(await page.locator('.task-choice').count(), 5);
  await page.getByRole('button', { name: /เสร็จแล้ว \(51\)/ }).click();
  await page.getByRole('button', { name: 'ถัดไป', exact: true }).click();
  await page.waitForFunction(() => document.getElementById('task-page-info').textContent.includes('หน้า 2'));
  assert.equal(completePage, 2);
  await page.getByRole('button', { name: /วันนี้ \(3\)/ }).click();
  await page.locator('.task-choice', { hasText: clip.title }).click();
  await page.locator('.task-status-current').waitFor();
  await mkdir('.wrangler/qa', { recursive: true });
  await page.screenshot({ path: '.wrangler/qa/task-home-desktop.png', fullPage: true });
  for (const width of [320, 375, 414, 768, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    // Clear mobile detail mode using the visible back control.
    if (width <= 760 && await page.locator('.task-detail-back').isVisible()) await page.locator('.task-detail-back').click();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `list overflow at ${width}`);
    await page.locator('.task-choice', { hasText: clip.title }).click();
    assert.equal(await page.locator('#task-detail').isVisible(), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `detail overflow at ${width}`);
    if (width === 375) await page.screenshot({ path: '.wrangler/qa/task-home-mobile.png', fullPage: true });
    if (width <= 760) {
      await page.locator('.task-detail-back').click();
      assert.equal(await page.locator('#my-tasks').isVisible(), true);
      assert.equal(await page.locator('.task-choice[aria-pressed=true]').count(), 1);
    }
  }
  assert.deepEqual(errors, []);
  console.log('PASS: filters, completed paging, draft guard, clip status, local resource link, mobile navigation and 5 viewport widths.');
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}
