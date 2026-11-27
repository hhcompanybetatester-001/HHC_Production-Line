import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createReviewServer } from '../tools/serve-review-uat.mjs';

const reviewPath = '/api/review';
const mediaPath = `${reviewPath}/media`;
const commentsPath = `${reviewPath}/comments`;
const mediaBytes = '0123456789';
const mediaFilename = 'ตัวอย่าง.mp4';
const modified = '2026-11-27T08:00:00.000Z';

async function fixture(t) {
  const folder = await mkdtemp(join(tmpdir(), 'review-uat-'));
  const mediaPath = join(folder, mediaFilename);
  const databasePath = join(folder, 'comments.sqlite');
  await writeFile(mediaPath, mediaBytes);
  await utimes(mediaPath, new Date(modified), new Date(modified));

  const servers = [];
  t.after(async () => {
    await Promise.all(servers.map(server => server.close()));
    await rm(folder, { recursive: true, force: true });
  });

  return {
    folder,
    mediaPath,
    start: async (options = {}) => {
      const server = await createReviewServer({ mediaPath, databasePath, port: 0, seed: false, ...options });
      servers.push(server);
      return server;
    },
  };
}

function rawRequest(server, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(server.url, { path, method, headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function mutate(server, path, payload, options = {}) {
  return rawRequest(server, path, {
    method: 'POST',
    body: JSON.stringify(payload && typeof payload === 'object' && !Array.isArray(payload)
      ? { assetKey: server.asset.key, ...payload } : payload),
    ...options,
    headers: { 'content-type': 'application/json', origin: new URL(server.url).origin, ...options.headers },
  });
}

function json(response, status = 200) {
  assert.equal(response.status, status, response.body.toString());
  assert.match(response.headers['content-type'], /^application\/json\b/);
  assert.equal(response.headers['access-control-allow-origin'], undefined);
  return JSON.parse(response.body);
}

function assertError(response, status, code) {
  const result = json(response, status);
  assert.deepEqual(Object.keys(result), ['error']);
  assert.deepEqual(Object.keys(result.error).sort(), ['code', 'message']);
  assert.equal(result.error.code, code);
  assert.match(result.error.message, /\S/);
  return result.error.message;
}

function uuid(number) {
  return `10000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
}

function comment(number, overrides = {}) {
  return { id: uuid(number), atMs: 1250, body: ' ตรวจตัวอย่าง ', author: ' ผู้ทดสอบ ', ...overrides };
}

test('startup requires a readable non-empty media file', async t => {
  const { start, folder } = await fixture(t);
  const empty = join(folder, 'empty.mp4');
  await writeFile(empty, '');
  for (const mediaPath of [undefined, join(folder, 'missing.mp4'), folder, empty]) {
    await assert.rejects(start({ mediaPath }), /media file/i);
  }
});

test('startup rejects object-form and out-of-range ports before creating a database', async t => {
  const { start, folder } = await fixture(t);
  const databaseFolder = join(folder, 'invalid-port');
  const databasePath = join(databaseFolder, 'comments.sqlite');
  const invalidPorts = [{ port: 0, host: '127.0.0.1' }, '0', -1, 65536, 0.5, NaN, Infinity, null];
  for (const port of invalidPorts) {
    await assert.rejects(start({ port, databasePath }), /port must be an integer between 0 and 65535/i);
    await assert.rejects(access(databaseFolder), { code: 'ENOENT' });
  }
});

test('static routes select only their allowlisted review asset and report absent paths', async t => {
  const { start } = await fixture(t);
  const server = await start();
  for (const [path, filename, contentType] of [
    ['/', 'index.html', 'text/html'],
    ['/index.html', 'index.html', 'text/html'],
    ['/tokens.css', 'tokens.css', 'text/css'],
    ['/review.css', 'review.css', 'text/css'],
    ['/review-model.js', 'review-model.js', 'text/javascript'],
    ['/review.js', 'review.js', 'text/javascript'],
  ]) {
    const response = await rawRequest(server, path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers['content-type'].split(';')[0], contentType);
    assert.deepEqual(response.body, await readFile(new URL(`../review-uat/${filename}`, import.meta.url)));
  }
  for (const path of ['/package.json', '/review-uat/index.html', '/INDEX.HTML', '/%69ndex.html', '/x/../index.html', '/api/review/']) {
    assertError(await rawRequest(server, path), 404, 'not_found');
  }
});

test('the media error offers a retry and explains how to recover after replacing the proxy', async t => {
  const { start } = await fixture(t);
  const page = await rawRequest(await start(), '/');
  const notice = page.body.toString().match(/id="media-error"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? '';
  assert.match(notice, /restart the local review service/i);
  assert.match(notice, /reload (?:this|the) page/i);
  assert.match(notice, /<button[^>]*>Retry video<\/button>/i);
});

test('review metadata exposes the asset version and filename', async t => {
  const { start, mediaPath } = await fixture(t);
  const server = await start();
  assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const response = await rawRequest(server, reviewPath);
  const { asset, threads } = json(response);
  assert.match(asset.key, /^[a-f0-9]{64}$/);
  assert.deepEqual(asset, {
    key: asset.key,
    filename: mediaFilename,
    size: 10,
    mediaUrl: '/api/review/media',
    lastModified: modified,
  });
  assert.ok(!response.body.toString().includes(JSON.stringify(mediaPath).slice(1, -1)));
  assert.deepEqual(threads, []);
});

test('full media GET and HEAD return content headers and cache validators', async t => {
  const { start } = await fixture(t);
  const server = await start();
  const full = await rawRequest(server, mediaPath);
  const head = await rawRequest(server, mediaPath, { method: 'HEAD' });
  for (const response of [full, head]) {
    assert.equal(response.status, 200);
    assert.equal(response.headers['content-length'], '10');
    assert.equal(response.headers['content-type'], 'video/mp4');
    assert.equal(response.headers['accept-ranges'], 'bytes');
    assert.equal(response.headers['content-range'], undefined);
    assert.match(response.headers.etag, /^"[a-f0-9]{64}"$/);
    assert.equal(response.headers['last-modified'], 'Fri, 27 Nov 2026 08:00:00 GMT');
  }
  assert.equal(head.headers.etag, full.headers.etag);
  assert.equal(full.body.toString(), mediaBytes);
  assert.equal(head.body.length, 0);
});

test('closed, open-ended, and suffix ranges select exactly the requested bytes', async t => {
  const { start } = await fixture(t);
  const server = await start();
  for (const [range, contentRange, body] of [
    ['bytes=0-0', 'bytes 0-0/10', '0'],
    ['bytes=2-5', 'bytes 2-5/10', '2345'],
    ['bytes=7-', 'bytes 7-9/10', '789'],
    ['bytes=-4', 'bytes 6-9/10', '6789'],
    ['bytes=6-99', 'bytes 6-9/10', '6789'],
    ['bytes=-99', 'bytes 0-9/10', '0123456789'],
  ]) {
    for (const method of ['GET', 'HEAD']) {
      const response = await rawRequest(server, mediaPath, { method, headers: { range } });
      assert.equal(response.status, 206, range);
      assert.equal(response.headers['content-length'], String(body.length), range);
      assert.equal(response.headers['content-range'], contentRange, range);
      assert.equal(response.headers['accept-ranges'], 'bytes');
      assert.equal(response.headers['content-type'], 'video/mp4');
      assert.equal(response.body.toString(), method === 'HEAD' ? '' : body, range);
    }
  }
});

test('If-Range selects partial media only for a matching strong validator', async t => {
  const { start } = await fixture(t);
  const server = await start();
  const { etag } = (await rawRequest(server, mediaPath, { method: 'HEAD' })).headers;
  for (const method of ['GET', 'HEAD']) {
    for (const [validator, range, status, body] of [
      [etag, 'bytes=2-4', 206, '234'],
      ['"old"', 'bytes=2-4', 200, mediaBytes],
      [`W/${etag}`, 'bytes=2-4', 200, mediaBytes],
      ['invalid validator', 'bytes=999-', 200, mediaBytes],
    ]) {
      const res = await rawRequest(server, mediaPath, { method, headers: { range, 'if-range': validator } });
      assert.equal(res.status, status, validator);
      assert.equal(res.headers['content-length'], String(body.length));
      assert.equal(res.headers['content-range'], status === 206 ? 'bytes 2-4/10' : undefined);
      assert.equal(res.headers.etag, etag);
      assert.equal(res.body.toString(), method === 'HEAD' ? '' : body);
    }
  }
});

test('malformed, multiple, and unsatisfiable ranges include the total size', async t => {
  const { start } = await fixture(t);
  const server = await start();
  for (const range of ['bytes=bad', 'items=0-1', 'bytes=-', 'bytes=0-1,5-6', ['bytes=0-1', 'bytes=5-6'], 'bytes=10-', 'bytes=6-3', 'bytes=-0']) {
    const headers = { range };
    const get = await rawRequest(server, mediaPath, { headers });
    assertError(get, 416, 'invalid_range');
    assert.equal(get.headers['content-range'], 'bytes */10');
    const head = await rawRequest(server, mediaPath, { method: 'HEAD', headers });
    assert.equal(head.status, 416);
    for (const name of ['content-range', 'accept-ranges', 'content-type', 'content-length']) {
      assert.equal(head.headers[name], get.headers[name], `${range} ${name}`);
    }
    assert.equal(head.body.length, 0);
  }
});

test('only the listening Host can read and only the same Origin can mutate', async t => {
  const { start } = await fixture(t);
  const server = await start();
  const unexpectedHost = await rawRequest(server, reviewPath, { headers: { host: 'rebind.example' } });
  assertError(unexpectedHost, 403, 'invalid_host');
  assertError(await rawRequest(server, commentsPath, { method: 'POST' }), 403, 'invalid_origin');
  for (const origin of ['https://example.com', 'http://127.0.0.1:1']) {
    for (const [path, method] of [[commentsPath, 'POST'], [`${commentsPath}/${uuid(1)}/replies`, 'POST'], [`${commentsPath}/${uuid(1)}`, 'PATCH']]) {
      assertError(await mutate(server, path, comment(1), { method, headers: { origin } }), 403, 'invalid_origin');
    }
  }
  assert.deepEqual(json(await rawRequest(server, reviewPath)).threads, []);
});

test('mutations reject malformed, oversized, and unexpected JSON payloads', async t => {
  const { start } = await fixture(t);
  const server = await start();
  assertError(await mutate(server, commentsPath, null, { body: '{' }), 400, 'invalid_json');
  assertError(await mutate(server, commentsPath, null, { body: ' '.repeat(65536) }), 413, 'body_too_large');
  for (const payload of [null, [], { ...comment(1), extra: true }, { id: uuid(1), body: 'body', author: 'author' }]) {
    assertError(await mutate(server, commentsPath, payload), 400, 'invalid_input');
  }
  for (const overrides of [
    { id: 'invalid' }, { atMs: -1 }, { atMs: 0.5 }, { atMs: '1' }, { atMs: Number.MAX_SAFE_INTEGER + 1 },
    { body: ' \n ' }, { body: 1 }, { body: 'x'.repeat(2001) }, { author: ' ' }, { author: 'x'.repeat(81) },
  ]) {
    assertError(await mutate(server, commentsPath, comment(1, overrides)), 400, 'invalid_input');
  }
  const boundary = await mutate(server, commentsPath, comment(2, { atMs: 0, body: 'ก'.repeat(2000), author: 'ก'.repeat(80) }));
  assert.equal(boundary.status, 201);
});

test('malformed Unicode is rejected before a comment can be stored with altered text', async t => {
  const { start } = await fixture(t);
  const server = await start();
  for (const overrides of [{ body: '\ud800' }, { author: '\ud800' }]) {
    assertError(await mutate(server, commentsPath, comment(1, overrides)), 400, 'invalid_input');
  }
  assert.deepEqual(json(await rawRequest(server, reviewPath)).threads, []);
});

test('threads are trimmed, sorted by time, and safe to retry concurrently', async t => {
  const { start } = await fixture(t);
  const server = await start();
  const { asset } = json(await rawRequest(server, reviewPath));
  const responses = await Promise.all([mutate(server, commentsPath, comment(1)), mutate(server, commentsPath, comment(1))]);
  responses.sort((left, right) => right.status - left.status);
  const thread = json(responses[0], 201);
  assert.equal(new Date(thread.createdAt).toISOString(), thread.createdAt);
  assert.deepEqual(thread, {
    id: uuid(1), assetKey: asset.key, atMs: 1250, body: 'ตรวจตัวอย่าง', author: 'ผู้ทดสอบ',
    resolved: false, createdAt: thread.createdAt, replies: [],
  });
  assert.deepEqual(json(responses[1]), thread);
  assert.deepEqual(json(await mutate(server, commentsPath, comment(1, { body: 'ตรวจตัวอย่าง', author: 'ผู้ทดสอบ' }))), thread);
  assertError(await mutate(server, commentsPath, comment(1, { atMs: 1251 })), 409, 'id_conflict');
  assertError(await mutate(server, commentsPath, comment(1, { author: 'Someone else' })), 409, 'id_conflict');
  assert.equal((await mutate(server, commentsPath, comment(2, { atMs: 10 }))).status, 201);
  assert.equal((await mutate(server, commentsPath, comment(3, { atMs: 10 }))).status, 201);
  assert.deepEqual(json(await rawRequest(server, reviewPath)).threads.map(({ id }) => id), [uuid(2), uuid(3), uuid(1)]);
});

test('replies are idempotent and only top-level threads can be parents or resolve targets', async t => {
  const { start } = await fixture(t);
  const server = await start();
  const threadPath = `${commentsPath}/${uuid(1)}`;
  const repliesPath = `${threadPath}/replies`;
  const reply = { id: uuid(2), body: ' รับทราบ ', author: ' ทีมทดสอบ ' };
  assertError(await mutate(server, repliesPath, reply), 404, 'thread_not_found');
  assertError(await mutate(server, threadPath, { resolved: true }, { method: 'PATCH' }), 404, 'thread_not_found');
  assert.equal((await mutate(server, commentsPath, comment(1))).status, 201);
  assertError(await mutate(server, repliesPath, { ...reply, atMs: 12 }), 400, 'invalid_input');
  assertError(await mutate(server, repliesPath, { ...reply, id: uuid(1) }), 409, 'id_conflict');
  const saved = json(await mutate(server, repliesPath, reply), 201);
  assert.equal(new Date(saved.createdAt).toISOString(), saved.createdAt);
  assert.deepEqual(saved, { id: uuid(2), body: 'รับทราบ', author: 'ทีมทดสอบ', createdAt: saved.createdAt });
  assert.deepEqual(json(await mutate(server, repliesPath, reply)), saved);
  assertError(await mutate(server, repliesPath, { ...reply, body: 'Changed' }), 409, 'id_conflict');
  assertError(await mutate(server, `${commentsPath}/${uuid(2)}/replies`, reply), 404, 'thread_not_found');
  assertError(await mutate(server, `${commentsPath}/${uuid(2)}`, { resolved: true }, { method: 'PATCH' }), 404, 'thread_not_found');

  assertError(await mutate(server, threadPath, { resolved: 'true' }, { method: 'PATCH' }), 400, 'invalid_input');
  assertError(await mutate(server, threadPath, { resolved: true, id: uuid(1) }, { method: 'PATCH' }), 400, 'invalid_input');
  const resolved = json(await mutate(server, threadPath, { resolved: true }, { method: 'PATCH' }));
  assert.equal(resolved.resolved, true);
  assert.deepEqual(resolved.replies, [saved]);
  assert.deepEqual(json(await mutate(server, threadPath, { resolved: true }, { method: 'PATCH' })), resolved);
  const reopened = json(await mutate(server, threadPath, { resolved: false }, { method: 'PATCH' }));
  assert.deepEqual(reopened, { ...resolved, resolved: false });
  assert.deepEqual(json(await rawRequest(server, reviewPath)).threads, [reopened]);
});

test('data persists across shutdown and stays scoped to the media version', async t => {
  const { start, mediaPath, folder } = await fixture(t);
  const first = await start();
  const threadPath = `${commentsPath}/${uuid(1)}`;
  assert.equal((await mutate(first, commentsPath, comment(1))).status, 201);
  assert.equal((await mutate(first, `${threadPath}/replies`, { id: uuid(2), body: 'Reply', author: 'Tester' })).status, 201);
  assert.equal((await mutate(first, threadPath, { resolved: true }, { method: 'PATCH' })).status, 200);
  const original = json(await rawRequest(first, reviewPath));
  await first.close();

  const restarted = await start({ seed: true });
  assert.deepEqual(json(await rawRequest(restarted, reviewPath)), original);
  await restarted.close();

  const otherMedia = join(folder, 'other.mp4');
  await writeFile(otherMedia, mediaBytes);
  await utimes(otherMedia, new Date(modified), new Date(modified));
  const other = await start({ mediaPath: otherMedia });
  const separate = json(await rawRequest(other, reviewPath));
  assert.notEqual(separate.asset.key, original.asset.key);
  assert.deepEqual(separate.threads, []);
  assertError(await mutate(other, `${threadPath}/replies`, { id: uuid(2), body: 'Reply', author: 'Tester' }), 404, 'thread_not_found');
  assertError(await mutate(other, threadPath, { resolved: false }, { method: 'PATCH' }), 404, 'thread_not_found');
  await other.close();

  await utimes(mediaPath, new Date(), new Date('2026-11-27T08:01:00Z'));
  const changed = await start();
  const newVersion = json(await rawRequest(changed, reviewPath));
  assert.notEqual(newVersion.asset.key, original.asset.key);
  assert.deepEqual(newVersion.threads, []);
  assert.equal((await mutate(changed, commentsPath, comment(1, { body: 'New version' }))).status, 201);
  await changed.close();

  await utimes(mediaPath, new Date(modified), new Date(modified));
  const restored = await start();
  assert.deepEqual(json(await rawRequest(restored, reviewPath)), original);
});

test('only a tab loaded for the current asset can write after a same-origin restart', async t => {
  const { start, folder } = await fixture(t);
  const first = await start({ seed: true });
  const a = json(await rawRequest(first, reviewPath));
  const port = Number(new URL(first.url).port);
  const threadPath = `${commentsPath}/${a.threads[0].id}`;
  await first.close();

  const otherMedia = join(folder, 'second.mp4');
  await writeFile(otherMedia, 'another asset');
  const second = await start({ port, mediaPath: otherMedia, seed: true });
  assert.equal(second.url, first.url);
  const before = await rawRequest(second, reviewPath);
  const b = json(before);
  assert.notEqual(b.asset.key, a.asset.key);
  assert.equal(b.threads[0].id, a.threads[0].id);

  const writes = [
    [commentsPath, 'POST', comment(1)],
    [`${threadPath}/replies`, 'POST', { id: uuid(2), body: 'A reply', author: 'Tester' }],
    [threadPath, 'PATCH', { resolved: true }],
  ];
  for (const [path, method, data] of writes) {
    const stale = await mutate(second, path, { ...data, assetKey: a.asset.key }, { method });
    assert.match(assertError(stale, 409, 'asset_changed'), /reload/i);
    for (const assetKey of [undefined, null, 42]) {
      assertError(await mutate(second, path, { ...data, assetKey }, { method }), 400, 'invalid_input');
    }
    assert.deepEqual((await rawRequest(second, reviewPath)).body, before.body);
  }

  for (const [path, method, data] of writes) {
    const payload = { ...data, assetKey: b.asset.key };
    const saved = json(await mutate(second, path, payload, { method }), method === 'PATCH' ? 200 : 201);
    assert.deepEqual(json(await mutate(second, path, payload, { method })), saved);
  }
  await second.close();
  const back = await start({ port, seed: true });
  const loaded = json(await rawRequest(back, reviewPath));
  assert.deepEqual(loaded, a);
  json(await mutate(back, commentsPath, comment(1, { assetKey: loaded.asset.key })), 201);
});

test('seeding creates three deterministic synthetic Thai threads for an empty asset', async t => {
  const { start, folder } = await fixture(t);
  const server = await start({ seed: true });
  const seeded = json(await rawRequest(server, reviewPath));
  assert.equal(seeded.threads.length, 3);
  assert.equal(new Set(seeded.threads.map(({ id }) => id)).size, 3);
  for (const thread of seeded.threads) {
    assert.match(thread.body, /[\u0E00-\u0E7F]/u);
    assert.match(thread.author, /จำลอง/u);
    assert.equal(thread.assetKey, seeded.asset.key);
    assert.deepEqual(thread.replies, []);
  }
  await server.close();

  const restarted = await start({ seed: true });
  const freshDb = await start({ seed: true, databasePath: join(folder, 'fresh.sqlite') });
  assert.deepEqual(json(await rawRequest(restarted, reviewPath)), seeded);
  assert.deepEqual(json(await rawRequest(freshDb, reviewPath)), seeded);
});
