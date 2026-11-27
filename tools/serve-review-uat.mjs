import { createHash } from 'node:crypto';
import { mkdir, open, readFile, realpath, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const host = '127.0.0.1';
const mediaUrl = '/api/review/media';
const defaultDatabase = fileURLToPath(new URL('../.wrangler/review-uat/comments.sqlite', import.meta.url));
const staticRoot = new URL('../review-uat/', import.meta.url);
const staticRoutes = new Map([
  ['/', ['index.html', 'text/html']],
  ['/index.html', ['index.html', 'text/html']],
  ['/tokens.css', ['tokens.css', 'text/css']],
  ['/review.css', ['review.css', 'text/css']],
  ['/review-model.js', ['review-model.js', 'text/javascript']],
  ['/review.js', ['review.js', 'text/javascript']],
]);
const bodyLimit = 32 * 1024;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class ReviewError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function sendJson(res, status, data, headers = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(body);
}

async function readReviewWrite(req, assetKey, fields) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > bodyLimit) {
      req.resume();
      throw new ReviewError(413, 'body_too_large', 'The JSON request body is too large.');
    }
    chunks.push(chunk);
  }

  let value;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new ReviewError(400, 'invalid_json', 'The request body must be valid JSON.');
  }
  const expectedKeys = ['assetKey', ...fields];
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== expectedKeys.length || !expectedKeys.every(key => Object.hasOwn(value, key))) {
    throw new ReviewError(400, 'invalid_input', `Send exactly these fields: ${expectedKeys.join(', ')}.`);
  }
  if (typeof value.assetKey !== 'string') {
    throw new ReviewError(400, 'invalid_input', 'The asset key must be a string.');
  }
  if (value.assetKey !== assetKey) {
    throw new ReviewError(409, 'asset_changed', 'The review asset changed. Reload the page to review the current video.');
  }
  return value;
}

function validateComment(input) {
  if (typeof input.id !== 'string' || !uuidPattern.test(input.id)) {
    throw new ReviewError(400, 'invalid_input', 'The comment ID must be a UUID.');
  }
  const body = typeof input.body === 'string' ? input.body.trim() : '';
  const author = typeof input.author === 'string' ? input.author.trim() : '';
  if (!body.isWellFormed() || !author.isWellFormed()) {
    throw new ReviewError(400, 'invalid_input', 'The comment and display name must contain valid Unicode text.');
  }
  if (!body || [...body].length > 2000) {
    throw new ReviewError(400, 'invalid_input', 'Enter a comment of 1 to 2,000 characters.');
  }
  if (!author || [...author].length > 80) {
    throw new ReviewError(400, 'invalid_input', 'Enter a display name of 1 to 80 characters.');
  }
  return { ...input, id: input.id.toLowerCase(), body, author };
}

function openComments(database, assetKey, seed) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS comments (
      asset_key TEXT NOT NULL,
      id TEXT NOT NULL,
      parent_id TEXT,
      at_ms INTEGER,
      body TEXT NOT NULL,
      author TEXT NOT NULL,
      created_at TEXT NOT NULL,
      resolved INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (asset_key, id),
      FOREIGN KEY (asset_key, parent_id) REFERENCES comments (asset_key, id)
    ) STRICT;
  `);
  const insert = database.prepare(`
    INSERT INTO comments (asset_key, id, parent_id, at_ms, body, author, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (asset_key, id) DO NOTHING
  `);
  const find = database.prepare('SELECT * FROM comments WHERE asset_key = ? AND id = ?');
  const list = database.prepare(`
    SELECT * FROM comments WHERE asset_key = ? AND parent_id IS NULL ORDER BY at_ms, created_at, rowid
  `);
  const replies = database.prepare(`
    SELECT * FROM comments WHERE asset_key = ? AND parent_id = ? ORDER BY created_at, rowid
  `);
  const update = database.prepare(`
    UPDATE comments SET resolved = ? WHERE asset_key = ? AND id = ? AND parent_id IS NULL RETURNING *
  `);

  if (seed) {
    database.exec('BEGIN IMMEDIATE');
    if (!list.get(assetKey)) {
      const samples = [
        [1000, 'ตัวอย่าง: ช่วยตรวจจังหวะเปิดเรื่อง'],
        [5000, 'ตัวอย่าง: ขอลองฟังความดังของเสียงบรรยายช่วงนี้'],
        [12000, 'ตัวอย่าง: ช่วยเช็กว่าข้อความบนจออ่านทันไหม'],
      ];
      for (const [index, [atMs, body]] of samples.entries()) {
        const id = `20000000-0000-4000-8000-00000000000${index + 1}`;
        insert.run(assetKey, id, null, atMs, body, 'ทีมรีวิวจำลอง', '2026-11-27T00:00:00.000Z');
      }
    }
    database.exec('COMMIT');
  }

  function toReply(row) {
    return { id: row.id, body: row.body, author: row.author, createdAt: row.created_at };
  }

  function toThread(row) {
    return {
      ...toReply(row), assetKey, atMs: row.at_ms, resolved: Boolean(row.resolved),
      replies: replies.all(assetKey, row.id).map(toReply),
    };
  }

  function missingThread() {
    return new ReviewError(404, 'thread_not_found', 'The review thread was not found.');
  }

  return {
    list: () => list.all(assetKey).map(toThread),
    create(input, parentId = null) {
      if (parentId && find.get(assetKey, parentId)?.parent_id !== null) throw missingThread();
      const { id, body, author, atMs = null } = validateComment(input);
      const { changes } = insert.run(assetKey, id, parentId, atMs, body, author, new Date().toISOString());
      const row = find.get(assetKey, id);
      if (!changes && (row.parent_id !== parentId || row.at_ms !== atMs || row.body !== body || row.author !== author)) {
        throw new ReviewError(409, 'id_conflict', 'This comment ID is already in use for different content.');
      }
      return [changes ? 201 : 200, parentId ? toReply(row) : toThread(row)];
    },
    resolve(id, resolved) {
      const row = update.get(Number(resolved), assetKey, id);
      if (!row) throw missingThread();
      return toThread(row);
    },
  };
}

function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2])) return null;
  if (!match[1]) {
    const suffix = Number(match[2]);
    return suffix ? [Math.max(0, size - suffix), size - 1] : null;
  }
  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start <= end ? [start, end] : null;
}

async function serveMedia(req, res, asset, mediaFile, modifiedMs) {
  const etag = `"${asset.key}"`;
  const ifRange = req.headers['if-range'];
  const range = ifRange === undefined || ifRange === etag ? req.headers.range : undefined;
  const selected = range === undefined ? [0, asset.size - 1] : parseRange(range, asset.size);
  const headers = { 'Accept-Ranges': 'bytes' };
  if (!selected) {
    sendJson(res, 416, { error: { code: 'invalid_range', message: 'Request a single satisfiable byte range.' } }, {
      ...headers, 'Content-Range': `bytes */${asset.size}`,
    });
    return;
  }

  const file = await open(mediaFile, 'r');
  try {
    const current = await file.stat();
    if (!current.isFile() || current.size !== asset.size || current.mtimeMs !== modifiedMs) {
      throw new ReviewError(409, 'media_changed', 'The proxy changed. Restart the local review service and reload the page.');
    }
    if (res.destroyed) return;

    const [start, end] = selected;
    const partial = range !== undefined;
    res.writeHead(partial ? 206 : 200, {
      ...headers,
      'Content-Type': 'video/mp4',
      'Content-Length': end - start + 1,
      'Cache-Control': 'no-cache',
      'ETag': etag,
      'Last-Modified': new Date(asset.lastModified).toUTCString(),
      ...(partial ? { 'Content-Range': `bytes ${start}-${end}/${asset.size}` } : {}),
    });
    if (req.method === 'HEAD') res.end();
    else await pipeline(file.createReadStream({ start, end }), res);
  } finally {
    await file.close();
  }
}

async function serveStatic(req, res, [filename, contentType]) {
  const body = await readFile(new URL(filename, staticRoot)).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    throw new ReviewError(404, 'not_found', 'The review workbench file was not found.');
  });
  res.writeHead(200, { 'Content-Type': `${contentType}; charset=utf-8`, 'Content-Length': body.length });
  res.end(req.method === 'HEAD' ? undefined : body);
}

export async function createReviewServer({ mediaPath, databasePath = defaultDatabase, port = 8788, seed = true } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RangeError('The review port must be an integer between 0 and 65535.');
  }
  let mediaFile;
  let mediaStat;
  try {
    mediaFile = await realpath(mediaPath);
    if (!(await stat(mediaFile)).isFile()) throw new Error();
    const file = await open(mediaFile, 'r');
    try {
      mediaStat = await file.stat();
    } finally {
      await file.close();
    }
    if (!mediaStat.isFile() || mediaStat.size === 0) throw new Error();
  } catch {
    throw new Error('Provide a readable, non-empty media file.');
  }

  const { size, mtimeMs } = mediaStat;
  const key = createHash('sha256').update(JSON.stringify([mediaFile, size, mtimeMs])).digest('hex');
  const asset = { key, filename: basename(mediaFile), size, mediaUrl, lastModified: mediaStat.mtime.toISOString() };
  await mkdir(dirname(databasePath), { recursive: true });
  const database = new DatabaseSync(databasePath, { timeout: 5000 });
  const pending = new Set();
  let comments;
  let origin;
  let authority;

  async function handle(req, res) {
    const hosts = req.headersDistinct.host;
    if (hosts?.length !== 1 || hosts[0] !== authority) {
      throw new ReviewError(403, 'invalid_host', 'Use the loopback address printed by the review server.');
    }

    const path = req.url.split('?', 1)[0];
    const method = req.method;
    if (method === 'GET' && path === '/api/review') {
      sendJson(res, 200, { asset, threads: comments.list() });
      return;
    }
    if (method === 'GET' || method === 'HEAD') {
      if (path === mediaUrl) return serveMedia(req, res, asset, mediaFile, mtimeMs);
      if (staticRoutes.has(path)) return serveStatic(req, res, staticRoutes.get(path));
    }

    const threadRoute = /^\/api\/review\/comments\/([^/]+)(\/replies)?$/.exec(path);
    const create = method === 'POST' && path === '/api/review/comments';
    const reply = method === 'POST' && threadRoute?.[2];
    const resolve = method === 'PATCH' && threadRoute && !threadRoute[2];
    if (!create && !reply && !resolve) throw new ReviewError(404, 'not_found', 'The review route was not found.');

    const origins = req.headersDistinct.origin;
    if (origins?.length !== 1 || origins[0] !== origin) {
      throw new ReviewError(403, 'invalid_origin', 'Open the local review workbench to change comments.');
    }
    if (create) {
      const input = await readReviewWrite(req, key, ['id', 'atMs', 'body', 'author']);
      if (!Number.isSafeInteger(input.atMs) || input.atMs < 0) {
        throw new ReviewError(400, 'invalid_input', 'The timecode must be a non-negative integer in milliseconds.');
      }
      sendJson(res, ...comments.create(input));
      return;
    }
    const threadId = threadRoute[1].toLowerCase();
    if (reply) {
      const input = await readReviewWrite(req, key, ['id', 'body', 'author']);
      sendJson(res, ...comments.create(input, threadId));
      return;
    }
    const { resolved } = await readReviewWrite(req, key, ['resolved']);
    if (typeof resolved !== 'boolean') {
      throw new ReviewError(400, 'invalid_input', 'The resolved field must be a boolean.');
    }
    sendJson(res, 200, comments.resolve(threadId, resolved));
  }

  const server = createServer({ requireHostHeader: false }, (req, res) => {
    const task = handle(req, res).catch(error => {
      if (res.destroyed) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const failure = error instanceof ReviewError ? error : new ReviewError(500, 'internal_error', 'The review server could not complete the request.');
      sendJson(res, failure.status, { error: { code: failure.code, message: failure.message } });
    });
    pending.add(task);
    void task.finally(() => pending.delete(task));
  });

  try {
    comments = openComments(database, key, seed);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ port, host }, () => {
        server.removeListener('error', reject);
        authority = `${host}:${server.address().port}`;
        origin = `http://${authority}`;
        resolve();
      });
    });
  } catch (error) {
    database.close();
    throw error;
  }

  let closing;
  return {
    url: origin,
    asset,
    close() {
      closing ??= (async () => {
        const stopped = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        server.closeAllConnections();
        await stopped;
        await Promise.allSettled(pending);
        database.close();
      })();
      return closing;
    },
  };
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 3) throw new Error('Usage: npm run dev:review -- "<media-file>"');
    const server = await createReviewServer({ mediaPath: process.argv[2] });
    process.once('SIGINT', () => {
      server.close().catch(error => {
        console.error(error.message);
        process.exitCode = 1;
      });
    });
    console.log(`Review workbench: ${server.url}/`);
    console.log(`Media: ${server.asset.filename}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
