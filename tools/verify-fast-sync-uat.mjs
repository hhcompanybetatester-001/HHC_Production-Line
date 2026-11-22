// Live UAT-only verification. Uses the existing dedicated UAT test credentials;
// never accepts an arbitrary target URL or prints session cookies/passwords.
import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import WebSocket from 'ws';

if (process.argv[2] !== '--run') throw new Error('Explicit --run is required for the disposable UAT test.');
const origin = 'https://hhc-production-line.hhcompanybetatester.workers.dev';
const accounts = (await readFile(new URL('../uat-accounts.online.local.txt', import.meta.url), 'utf8'))
  .trim().split(/\r?\n/).map(line => line.split('\t'));
const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(new Date());
const windowPath = '/api/planner?' + new URLSearchParams({ tab: 'w', from: day, to: day });
const sampleId = 'qa-fast-' + Date.now().toString(36);
const result = { environment: 'UAT', tested_at: new Date().toISOString(), sampleId, timings: [] };
const clients = [], sockets = [];

async function login([identifier, password]) {
  const response = await fetch(origin + '/api/login', { method: 'POST',
    headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ identifier, password }) });
  assert.equal(response.status, 200, 'UAT test account login must succeed');
  const profile = await response.json();
  const cookie = response.headers.get('set-cookie').split(';')[0];
  const client = {
    profile, cookie,
    async request(path, method = 'GET', body) {
      const response = await fetch(origin + path, { method, headers: { origin, cookie, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const data = await response.json();
      assert.ok(response.ok, `${method} ${path}: ${response.status} ${data.error || ''}`);
      return data;
    },
  };
  clients.push(client); return client;
}

async function socket(client) {
  const ws = new WebSocket(origin.replace('https:', 'wss:') + '/api/sync', { origin, headers: { cookie: client.cookie } });
  sockets.push(ws);
  await once(ws, 'open', { signal: AbortSignal.timeout(10000) });
  const ready = once(ws, 'message', { signal: AbortSignal.timeout(10000) });
  ws.send('ping');
  assert.equal((await ready)[0].toString(), 'pong');
  return ws;
}

let admin, team, baseline, work;
try {
  admin = await login(accounts[0]); team = await login(accounts[1]);
  assert.equal(admin.profile.username, 'admin');
  assert.equal(team.profile.username, 'team-uat');
  assert.ok(team.profile.planner_person_id);
  baseline = await admin.request(windowPath);
  const teamBefore = await team.request('/api/tasks?active=1');
  const ws = await socket(team);
  work = { id: sampleId, n: 'QA-FAST-SYNC งานตัวอย่าง UAT', note: 'Disposable sync test',
    s: day, e: day, h: 0.25, c: '#7c3aed', a: [team.profile.planner_person_id], done: 0 };
  async function measure(label) {
    const version = (await admin.request(windowPath)).version;
    const notice = once(ws, 'message', { signal: AbortSignal.timeout(10000) });
    const started = performance.now();
    await admin.request('/api/planner', 'PUT', { tab: 'w', version, changes: { w: { upsert: [work], remove: [] } } });
    const [raw] = await notice;
    const notifiedMs = Math.round(performance.now() - started);
    assert.deepEqual(JSON.parse(raw.toString()), { type: 'invalidate', areas: ['planner', 'tasks'] });
    const [planner, tasks] = await Promise.all([team.request(windowPath), team.request('/api/tasks?active=1')]);
    assert.equal(planner.state.w.find(row => row.id === sampleId)?.n, work.n);
    assert.ok(tasks.tasks.some(row => row.id === 'work:' + sampleId && row.title === work.n));
    result.timings.push({ action: label, notifiedMs, authorizedDataVisibleMs: Math.round(performance.now() - started) });
  }
  await measure('assign');
  work.n = 'QA-FAST-SYNC ชื่อใหม่ UAT';
  await measure('rename');
  const closed = once(ws, 'close', { signal: AbortSignal.timeout(10000) });
  await team.request('/api/logout', 'POST');
  const [closeCode] = await closed;
  result.revokedSocketCloseCode = closeCode;
  assert.equal(closeCode, 4003);
  result.taskCountBefore = teamBefore.tasks.length;
  result.passed = true;
} catch (error) {
  result.passed = false; result.error = error.message;
  process.exitCode = 1;
} finally {
  if (admin && baseline) {
    const latest = await admin.request(windowPath);
    if (latest.state.w.some(row => row.id === sampleId)) {
      await admin.request('/api/planner', 'PUT', { tab: 'w', version: latest.version,
        changes: { w: { upsert: [], remove: [sampleId] } } });
    }
    const cleaned = await admin.request(windowPath);
    result.sampleRemoved = !cleaned.state.w.some(row => row.id === sampleId);
    result.originalWindowUnchanged = JSON.stringify(cleaned.state) === JSON.stringify(baseline.state);
    if (!result.sampleRemoved || !result.originalWindowUnchanged) { result.passed = false; process.exitCode = 1; }
  }
  for (const ws of sockets) ws.close();
  for (const client of clients) await client.request('/api/logout', 'POST').catch(() => {});
  const directory = new URL('../../output/fast-sync-20261116/', import.meta.url);
  await mkdir(directory, { recursive: true });
  await writeFile(new URL('uat-transport-results.json', directory), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
}

