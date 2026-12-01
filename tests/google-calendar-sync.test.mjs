import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

test('moving a clip and renumbering the next clip preserves their independent identities', async () => {
  const source = await readFile(new URL('../public/planner.html', import.meta.url), 'utf8');
  const move = source.slice(source.indexOf('const recAt='), source.indexOf('function wideM'));
  const S = {
    t: [{ id: 'clip', dt: ['2030-06-15'], d: [], md: [] }],
    o: [{ tid: 'clip', k: '2030-06-15', n: 2, note: 'second' }]
  };
  await runInNewContext(move + '\nmoveO("clip", "2030-06-15", "2030-06-16", 1)', {
    S, pd: value => new Date(value + 'T12:00:00'), hasD: row => Boolean(row.note || row.calendar_origin),
    preparePlannerMove: async () => true, sv() {}, closeM() {}, rv() {}
  });
  assert.equal(S.o.find(row => row.k === '2030-06-16')?.calendar_origin, '2030-06-15:1');
  assert.equal(S.o.find(row => row.k === '2030-06-15')?.calendar_origin, '2030-06-15:2');
});

test('a retried insert and a date move update the same all-day Google event', async t => {
  const { writePlannerEvent } = await import('../google-calendar-sync.mjs');
  const events = new Map();
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(new URL(url).origin, 'https://www.googleapis.com');
    const body = JSON.parse(options.body);
    assert.match(body.id, /^[a-v0-9]{5,1024}$/);
    if (options.method === 'POST' && events.has(body.id)) return Response.json({}, { status: 409 });
    events.set(body.id, body);
    return Response.json(body);
  });
  const event = { id: 'work:qa', title: 'Calendar QA', due_date: '2030-06-15' };
  await writePlannerEvent('fixture', 'qa@group.calendar.google.com', event, false);
  await writePlannerEvent('fixture', 'qa@group.calendar.google.com', event, false);
  await writePlannerEvent('fixture', 'qa@group.calendar.google.com', { ...event, due_date: '2030-06-16' }, true);
  assert.equal(events.size, 1);
  const [saved] = events.values();
  assert.deepEqual(saved.start, { date: '2030-06-16' });
  assert.deepEqual(saved.end, { date: '2030-06-17' });
});

