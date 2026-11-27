import assert from 'node:assert/strict';
import test from 'node:test';
import { formatTimecode, markerPercent, sortThreads, unresolvedThreads } from '../review-uat/review-model.js';

test('timecode keeps padded hours, minutes, seconds, and frames', () => {
  assert.equal(formatTimecode(0, 25), '00:00:00:00');
  assert.equal(formatTimecode(60_000, 25), '00:01:00:00');
  assert.equal(formatTimecode(3_600_000, 25), '01:00:00:00');
  assert.equal(formatTimecode(3_661_400, 25), '01:01:01:10');
});

test('nearest frame carries across a second and a minute', () => {
  assert.equal(formatTimecode(966, 30), '00:00:00:29');
  assert.equal(formatTimecode(990, 30), '00:00:01:00');
  assert.equal(formatTimecode(59_999, 24), '00:01:00:00');
});

const threads = [
  { id: 'later', atMs: 4000, createdAt: '2026-11-01T00:00:00.000Z', resolved: false },
  { id: 'tie-b', atMs: 1000, createdAt: '2026-11-05T00:00:00.000Z', resolved: true },
  { id: 'older', atMs: 1000, createdAt: '2026-11-02T00:00:00.000Z', resolved: false },
  { id: 'tie-a', atMs: 1000, createdAt: '2026-11-05T00:00:00.000Z', resolved: false },
];

test('thread ordering is chronological and stable without mutating input', () => {
  const sorted = sortThreads(Object.freeze([...threads]));
  assert.deepEqual(sorted.map(row => row.id), ['older', 'tie-b', 'tie-a', 'later']);
});

test('markers include only unresolved threads in timeline order', () => {
  assert.deepEqual(unresolvedThreads(threads).map(row => row.id), ['older', 'tie-a', 'later']);
  assert.deepEqual(unresolvedThreads([threads[1]]), []);
});

test('markers wait for a known positive duration', () => {
  for (const duration of [undefined, NaN, Infinity, 0, -10]) {
    assert.equal(markerPercent(1000, duration), null);
  }
});

test('marker positions use milliseconds and stay on the rail', () => {
  assert.equal(markerPercent(-200, 8000), 0);
  assert.equal(markerPercent(2000, 8000), 25);
  assert.equal(markerPercent(12_000, 8000), 100);
});
