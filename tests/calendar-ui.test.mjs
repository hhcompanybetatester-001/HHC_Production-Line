import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const [source, html] = await Promise.all([
  readFile(new URL('../public/calendar.js', import.meta.url), 'utf8'),
  readFile(new URL('../public/index.html', import.meta.url), 'utf8')
]);
const origin = 'https://hamhang.example';
const apple = '/calendar/subscription';
const google = apple + '/google';
const googleFeed = `${origin}${google}/${'a'.repeat(64)}.ics`;
const appleFeed = `${origin}${apple}/${'b'.repeat(64)}.ics`;

function harness(respond) {
  const calls = [];
  const nodes = new Map();
  const windowEvents = new Map();
  for (const [, id] of html.matchAll(/\bid="(calendar(?:-[\w]+)+)"/g)) {
    const events = new Map();
    nodes.set(id, {
      dataset: {},
      classList: { toggle() {} },
      focus() {},
      addEventListener(name, listener) { events.set(name, listener); },
      click() { events.get('click')(); }
    });
  }
  const window = { addEventListener(name, listener) { windowEvents.set(name, listener); } };
  runInNewContext(source, {
    URL,
    document: { getElementById: id => nodes.get(id) },
    location: { origin },
    window,
    async uatRequest(path, method = 'GET') {
      calls.push([path, method]);
      return respond(path, method);
    }
  });
  return { get: id => nodes.get(id), calls, window, pagehide: () => windowEvents.get('pagehide')() };
}

test('Google can be issued and revoked independently of an existing Apple subscription', async () => {
  const h = harness((path, method) => {
    if (path === apple) return { active: true };
    if (method === 'POST') return { active: true, subscription_url: googleFeed };
    return { active: false };
  });
  await h.window.showCalendar();
  assert.equal(h.get('calendar-status').dataset.state, 'active');
  assert.equal(h.get('calendar-google-status').dataset.state, 'inactive');
  assert.equal(h.get('calendar-url').value, '');

  h.get('calendar-google-issue').click();
  await setImmediate();
  assert.equal(h.get('calendar-google-url').value, googleFeed);
  assert.equal(h.get('calendar-google-status').dataset.state, 'active');
  assert.equal(h.get('calendar-url').value, '');

  h.get('calendar-google-revoke').click();
  h.get('calendar-google-confirm').click();
  await setImmediate();
  assert.equal(h.get('calendar-google-status').dataset.state, 'inactive');
  assert.equal(h.get('calendar-google-url').value, '');
  assert.equal(h.get('calendar-status').dataset.state, 'active');
  assert.deepEqual(h.calls, [[google, 'GET'], [apple, 'GET'], [google, 'POST'], [google, 'DELETE']]);
});

test('Google rejects a returned Apple feed and page navigation clears newly issued URLs', async () => {
  const h = harness((path, method) => method === 'POST'
    ? { active: true, subscription_url: appleFeed }
    : { active: false });
  await h.window.showCalendar();
  h.get('calendar-google-issue').click();
  await setImmediate();
  assert.equal(h.get('calendar-google-url').value, '');
  assert.match(h.get('calendar-google-message').textContent, /แสดงลิงก์ใหม่ไม่ได้/u);

  h.get('calendar-issue').click();
  await setImmediate();
  assert.equal(h.get('calendar-url').value, appleFeed);
  h.pagehide();
  assert.equal(h.get('calendar-url').value, '');
  assert.equal(h.get('calendar-once').hidden, true);
});

