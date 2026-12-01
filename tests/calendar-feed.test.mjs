import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderCalendarFeed } from '../calendar-feed.mjs';

const plannerUrl = 'https://uat.example.test/';
const clip = { id: 'clip:internal-id', title: 'ตัดคลิป', source: 'clip', due_date: '2026-12-31' };
const unfold = (feed) => feed.replace(/\r\n[ \t]/g, '');
const eventLines = (feed) => [...unfold(feed).matchAll(/BEGIN:VEVENT\r\n([\s\S]*?)END:VEVENT\r\n/g)]
  .map(([, properties]) => properties.trimEnd().split('\r\n'));

test('feed uses the Bangkok calendar and an exclusive all-day end across year boundaries', async () => {
  const feed = await renderCalendarFeed([clip], plannerUrl);
  assert.ok(feed.startsWith('BEGIN:VCALENDAR\r\n'));
  assert.ok(feed.endsWith('END:VCALENDAR\r\n'));
  assert.match(feed, /(?:^|\r\n)VERSION:2\.0\r\n/);
  assert.match(feed, /\r\nX-WR-CALNAME:Hamhang – แพลนลงคลิป \(UAT\)\r\n/);
  assert.match(feed, /\r\nX-WR-TIMEZONE:Asia\/Bangkok\r\n/);
  const [event] = eventLines(feed);
  assert.ok(event.includes('DTSTART;VALUE=DATE:20261231'));
  assert.ok(event.includes('DTEND;VALUE=DATE:20270101'));
  assert.ok(event.includes('TRANSP:TRANSPARENT'));
  assert.ok(event.includes('CLASS:PRIVATE'));
  assert.ok(event.includes(`URL:${plannerUrl}`));
  assert.ok(event.includes('SUMMARY:ตัดคลิป'));
});

test('the same task has a distinct stable identity in the production calendar', async () => {
  const uat = unfold(await renderCalendarFeed([clip], plannerUrl));
  const prod = unfold(await renderCalendarFeed([clip], 'https://planner.example.test/', { environment: 'PROD' }));
  assert.match(uat, /\r\nPRODID:-\/\/Hamhang\/\/Planner Calendar UAT\/\/TH\r\n/);
  assert.match(prod, /\r\nPRODID:-\/\/Hamhang\/\/Planner Calendar PROD\/\/TH\r\n/);
  assert.match(prod, /\r\nX-WR-CALNAME:Hamhang – แพลนลงคลิป\r\n/);
  const uidHash = feed => feed.match(/\r\nUID:([0-9a-f]{64})@hamhang-(?:uat|prod)\.invalid\r\n/)[1];
  assert.notEqual(uidHash(uat), uidHash(prod));
  assert.equal(uidHash(prod), uidHash(unfold(await renderCalendarFeed(
    [{ ...clip, title: 'แก้ไขชื่อ' }], 'https://other-host.example.test/', { environment: 'PROD' }
  ))));
});

test('feed publishes only valid dated clip and work events and excludes other row fields', async () => {
  const feed = await renderCalendarFeed([
    { ...clip, description: 'Private notes', assigned_to: 'Employee name' },
    { id: 'work:internal-id', title: 'งานออกแบบ', source: 'work', due_date: '2024-02-29' },
    { ...clip, id: 'personal:one', source: 'personal', title: 'Personal title' },
    { ...clip, id: 'empty', due_date: null, title: 'Undated title' },
    { ...clip, id: 'invalid', due_date: '2026-02-29', title: 'Impossible date' }
  ], plannerUrl);
  const events = eventLines(feed);
  assert.equal(events.length, 2);
  assert.ok(events.some((event) => event.includes('DTEND;VALUE=DATE:20240301')));
  assert.doesNotMatch(feed, /Private notes|Employee name|Personal title|Undated title|Impossible date|internal-id|ATTENDEE:|ORGANIZER:|DESCRIPTION:/);
});

test('event identity survives title and date edits and modification timestamps advance its revision', async () => {
  const firstModified = '2026-11-15T22:00:00+07:00';
  const secondModified = new Date('2026-11-15T15:03:10Z');
  const before = await renderCalendarFeed([clip], plannerUrl, { modifiedAt: firstModified });
  const again = await renderCalendarFeed([clip], plannerUrl, { modifiedAt: firstModified });
  const after = await renderCalendarFeed([
    { ...clip, title: 'ตัดคลิปใหม่', due_date: '2026-12-30' },
    { ...clip, id: 'different-task', title: 'ตัดคลิปใหม่', due_date: '2026-12-30' }
  ], plannerUrl, { modifiedAt: secondModified });
  assert.equal(before, again);
  assert.match(unfold(before), /\r\nUID:[0-9a-f]{64}@hamhang-uat\.invalid\r\n/);
  const oldUID = unfold(before).match(/\r\nUID:(.+)\r\n/)[1];
  const newUIDs = [...unfold(after).matchAll(/\r\nUID:(.+)\r\n/g)].map((match) => match[1]);
  assert.ok(newUIDs.includes(oldUID));
  assert.equal(new Set(newUIDs).size, 2);
  assert.match(before, /\r\nDTSTAMP:20261115T150000Z\r\n/);
  assert.match(after, /\r\nLAST-MODIFIED:20261115T150310Z\r\n/);
  const sequence = (feed) => Number(feed.match(/\r\nSEQUENCE:(\d+)\r\n/)[1]);
  assert.ok(sequence(after) > sequence(before));
});

test('feed escapes line breaks and punctuation and folds Thai and emoji at UTF-8 boundaries', async () => {
  const prefix = 'แพลนคลิป🎬'.repeat(15);
  const feed = await renderCalendarFeed([{ ...clip, title: `${prefix}\\; ,\r\nATTENDEE:rogue@example.test\rบรรทัดใหม่` }], plannerUrl);
  for (const line of feed.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75);
  assert.doesNotMatch(feed.replace(/\r\n/g, ''), /[\r\n]/);
  assert.doesNotMatch(unfold(feed), /\r\nATTENDEE:/);
  const [event] = eventLines(feed);
  assert.ok(event.includes(`SUMMARY:${prefix}\\\\\\; \\,\\nATTENDEE:rogue@example.test\\nบรรทัดใหม่`));
});

test('an empty feed still contains a valid calendar component and no placeholder events', async () => {
  const feed = await renderCalendarFeed([], plannerUrl);
  assert.match(feed, /\r\nBEGIN:VTIMEZONE\r\nTZID:Asia\/Bangkok\r\n/);
  assert.match(feed, /\r\nEND:VTIMEZONE\r\nEND:VCALENDAR\r\n$/);
  assert.deepEqual(eventLines(feed), []);
});

