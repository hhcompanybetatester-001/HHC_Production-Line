import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, readFileSync } from 'node:fs';
import { rename, rm, stat } from 'node:fs/promises';
import { createServer as createHttpsServer } from 'node:https';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createMediaAgentStore } from '../review-media-agent-store.mjs';
import { signAgentMessage, verifyAgentMessage, verifyMediaTicket } from '../review-media-protocol.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digest = /^[a-f0-9]{64}$/;
const maximumBytes = 2 * 1024 * 1024 * 1024;
const maximumPosterBytes = 1024 * 1024;

class AgentError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function fail(status, code) { throw new AgentError(status, code); }
function json(value, status = 200, headers = {}) {
  return Response.json(value, { status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers } });
}

function environment(options) {
  return {
    REVIEW_MEDIA_TICKET_KEY: options.ticketSecret,
    REVIEW_AGENT_MESSAGE_KEY: options.agentMessageSecret,
  };
}

function validateOptions(options) {
  let advertised;
  let worker;
  try { advertised = new URL(options.advertisedOrigin); worker = new URL(options.workerOrigin); } catch { throw new Error('media_agent_origin_invalid'); }
  if (advertised.protocol !== 'https:' || advertised.origin !== options.advertisedOrigin ||
      worker.protocol !== 'https:' || worker.origin !== options.workerOrigin) throw new Error('media_agent_origin_invalid');
  if (typeof options.bindHost !== 'string' || !options.bindHost || typeof options.dataDirectory !== 'string' ||
      Buffer.byteLength(options.ticketSecret ?? '') < 32 || Buffer.byteLength(options.agentMessageSecret ?? '') < 32 ||
      options.ticketSecret === options.agentMessageSecret) throw new Error('media_agent_configuration_invalid');
  return { advertised, worker };
}

function rational(value) {
  const match = /^(\d+)\/(\d+)$/.exec(value ?? '');
  if (!match || Number(match[2]) === 0) return null;
  return [Number(match[1]), Number(match[2])];
}

function normalizeProbe(raw) {
  if (raw?.container) return { ...raw };
  const streams = Array.isArray(raw?.streams) ? raw.streams : [];
  const videos = streams.filter(stream => stream.codec_type === 'video');
  const audios = streams.filter(stream => stream.codec_type === 'audio');
  const video = videos[0] ?? {};
  const fps = rational(video.avg_frame_rate);
  const nativeFps = rational(video.r_frame_rate);
  const seconds = Number(raw?.format?.duration);
  return {
    container: String(raw?.format?.format_name ?? '').split(',').includes('mp4') ? 'mp4' : String(raw?.format?.format_name ?? ''),
    video_codec: video.codec_name ?? null,
    audio_codec: audios[0]?.codec_name ?? null,
    video_streams: videos.length,
    audio_streams: audios.length,
    width: Number(video.width), height: Number(video.height),
    fps_num: fps?.[0], fps_den: fps?.[1],
    constant_frame_rate: Boolean(fps && nativeFps && fps[0] * nativeFps[1] === nativeFps[0] * fps[1]),
    duration_ms: Math.round(seconds * 1000),
  };
}

export function validateMediaProbe(value) {
  const probe = normalizeProbe(value);
  const fps = probe.fps_num / probe.fps_den;
  const dimensions = [probe.width, probe.height].sort((a, b) => a - b);
  if (probe.container !== 'mp4' || probe.video_codec !== 'h264' ||
      (probe.audio_codec !== null && probe.audio_codec !== 'aac') ||
      (probe.video_streams !== undefined && probe.video_streams !== 1) ||
      (probe.audio_streams !== undefined && probe.audio_streams > 1) ||
      !Number.isSafeInteger(probe.width) || !Number.isSafeInteger(probe.height) ||
      dimensions[0] < 1 || dimensions[0] > 2160 || dimensions[1] > 3840 ||
      !Number.isSafeInteger(probe.fps_num) || !Number.isSafeInteger(probe.fps_den) || probe.fps_den < 1 ||
      !Number.isFinite(fps) || fps <= 0 || fps > 120 || probe.constant_frame_rate !== true ||
      !Number.isSafeInteger(probe.duration_ms) || probe.duration_ms < 1 || probe.duration_ms > 4 * 60 * 60 * 1000) {
    fail(422, 'media_probe_rejected');
  }
  return {
    container: 'mp4', video_codec: 'h264', audio_codec: probe.audio_codec,
    width: probe.width, height: probe.height, fps_num: probe.fps_num, fps_den: probe.fps_den,
    constant_frame_rate: true, duration_ms: probe.duration_ms,
  };
}

async function ffprobe(path, executable = 'ffprobe') {
  const child = spawn(executable, ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', path], {
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let output = '';
  let error = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { if (output.length < 4 * 1024 * 1024) output += chunk; });
  child.stderr.on('data', chunk => { if (error.length < 8192) error += chunk; });
  const [code] = await once(child, 'close');
  if (code !== 0) throw new Error('ffprobe_failed:' + error.slice(0, 200));
  return JSON.parse(output);
}

async function makePoster(input, output, executable = 'ffmpeg') {
  const child = spawn(executable, ['-y', '-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe',
    '-i', input, '-map', '0:v:0', '-frames:v', '1', '-vf', 'scale=min(640\\,iw):min(640\\,ih):force_original_aspect_ratio=decrease',
    '-c:v', 'mjpeg', '-threads', '1', '-f', 'image2', '-update', '1', output], {
    stdio: 'ignore', windowsHide: true, timeout: 60_000,
  });
  const [code] = await once(child, 'close');
  if (code !== 0) throw new Error('media_poster_failed');
}

async function streamUpload(body, path, maximum) {
  if (!body) fail(400, 'media_body_required');
  const output = createWriteStream(path, { flags: 'wx', mode: 0o600 });
  const hash = createHash('sha256');
  let byteSize = 0;
  try {
    for await (const chunk of Readable.fromWeb(body)) {
      byteSize += chunk.length;
      if (byteSize > maximum || byteSize > maximumBytes) fail(413, 'media_too_large');
      hash.update(chunk);
      if (!output.write(chunk)) await once(output, 'drain');
    }
    output.end();
    await once(output, 'close');
  } catch (error) {
    output.destroy();
    await rm(path, { force: true });
    throw error;
  }
  if (byteSize !== maximum) {
    await rm(path, { force: true });
    fail(400, 'media_size_mismatch');
  }
  return { byteSize, sha256: hash.digest('hex') };
}

function parseRange(value, size) {
  if (!value) return null;
  if (value.includes(',')) return false;
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2])) return false;
  let start;
  let end;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix < 1) return false;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : size - 1;
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start) return false;
  return { start, end: Math.min(end, size - 1) };
}

function cors(options, request) {
  return request.headers.get('origin') === options.workerOrigin ? {
    'access-control-allow-origin': options.workerOrigin,
    vary: 'Origin',
  } : {};
}

export async function createMediaAgent(options) {
  validateOptions(options);
  const store = await createMediaAgentStore(options.dataDirectory);
  const protocolEnv = environment(options);
  const clock = options.now ?? (() => Math.floor(Date.now() / 1000));
  const fetcher = options.fetch ?? fetch;
  const inspect = options.probe ?? (path => ffprobe(path, options.ffprobePath));
  const playbackSessions = new Map();
  let generatingPoster = false;
  let server;
  let listeningReady = false;

  async function authenticate(request, artifactId, expectedAction) {
    const value = request.headers.get('authorization');
    if (!value?.startsWith('Bearer ')) fail(401, 'media_ticket_required');
    let claims;
    try {
      claims = await verifyMediaTicket(protocolEnv, value.slice(7), { now: clock(), artifact_id: artifactId });
    } catch { fail(401, 'media_ticket_invalid'); }
    if (expectedAction && claims.action !== expectedAction) fail(403, 'media_action_forbidden');
    return claims;
  }

  async function applyAcknowledgement(record, acknowledgement) {
    let body;
    try { body = await verifyAgentMessage(protocolEnv, acknowledgement, { now: clock() }); }
    catch { throw new Error('media_ack_invalid'); }
    if (body.kind !== 'media_commit_ack' || body.artifact_id !== record.artifact_id || body.commit_id !== record.commit_id ||
        !['committed', 'expired'].includes(body.state)) throw new Error('media_ack_invalid');
    if (body.state === 'expired') {
      await store.update(record.artifact_id, { state: 'expired', acknowledgement });
      await store.update(record.artifact_id, { state: 'deleting' });
      await store.removeBytes(record.artifact_id);
      return store.update(record.artifact_id, { state: 'deleted' });
    }
    return store.update(record.artifact_id, { state: 'committed', acknowledgement, committed_at: body.committed_at });
  }

  async function commit(record) {
    const response = await fetcher(new URL('/api/internal/review-media/commit', options.workerOrigin), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(record.commit_envelope),
    });
    if (!response.ok) throw new Error('media_commit_' + response.status);
    const text = await response.text();
    if (Buffer.byteLength(text) > 64 * 1024) throw new Error('media_ack_too_large');
    const value = JSON.parse(text);
    return applyAcknowledgement(record, value.acknowledgement);
  }

  async function upload(request, artifactId) {
    const claims = await authenticate(request, artifactId, 'upload');
    const length = request.headers.get('content-length');
    if (length !== null && Number(length) !== claims.max_bytes) fail(400, 'media_size_mismatch');
    return store.exclusive(artifactId, async () => {
      const existing = await store.get(artifactId);
      if (existing && (existing.state !== 'deleted' || existing.project_id !== claims.project_id || existing.stage_id !== claims.stage_id)) {
        fail(409, 'media_exists');
      }
      const temporaryPath = store.temporaryPath(artifactId);
      const receiving = {
        artifact_id: artifactId, state: 'receiving', project_id: claims.project_id, stage_id: claims.stage_id,
        scope: null, reserved_expires_at: claims.exp, created_at: clock(),
        byte_size: null, sha256: null, probe: null, commit_id: null, commit_envelope: null,
        acknowledgement: null, committed_at: null, deleted_at: null, failure: null,
      };
      if (existing) await store.update(artifactId, receiving);
      else await store.create(receiving);
      try {
        const streamed = await streamUpload(request.body, temporaryPath, claims.max_bytes);
        await store.update(artifactId, { state: 'inspecting', byte_size: streamed.byteSize, sha256: streamed.sha256 });
        const mediaPath = store.mediaPath(artifactId);
        await rename(temporaryPath, mediaPath);
        const inspected = validateMediaProbe(await inspect(mediaPath));
        const issuedAt = clock();
        const record = await store.get(artifactId);
        const commitId = crypto.randomUUID();
        const commitEnvelope = await signAgentMessage(protocolEnv, {
          kind: 'media_inspection', artifact_id: artifactId, commit_id: commitId,
          sha256: streamed.sha256, byte_size: streamed.byteSize, probe: inspected,
          issued_at: issuedAt, expires_at: Math.max(issuedAt + 15 * 60, claims.exp),
        });
        const pending = await store.update(artifactId, {
          state: 'commit_pending', probe: inspected, commit_id: commitId, commit_envelope: commitEnvelope,
        });
        try {
          const completed = await commit(pending);
          return json({ artifact_id: artifactId, state: completed.state, byte_size: completed.byte_size, sha256: completed.sha256 }, 201, cors(options, request));
        } catch {
          return json({ artifact_id: artifactId, state: 'commit_pending', byte_size: record.byte_size, sha256: record.sha256 }, 202, cors(options, request));
        }
      } catch (error) {
        await rm(temporaryPath, { force: true });
        await store.removeBytes(artifactId);
        await store.update(artifactId, { state: 'deleted', failure: error.code ?? 'media_inspection_failed' });
        throw error;
      }
    });
  }

  async function authorizedMedia(artifactId, claims) {
    let record = await store.get(artifactId);
    if (!record || record.state !== 'committed' || record.sha256 !== claims.sha256 || record.byte_size !== claims.max_bytes ||
        record.project_id !== claims.project_id || record.stage_id !== claims.stage_id) fail(404, 'media_not_found');
    const suppliedScope = {
      scope_id: claims.scope_id, submission_id: claims.submission_id, round_id: claims.round_id,
      revision_number: claims.revision_number,
    };
    if (record.scope === null) record = await store.update(artifactId, { scope: suppliedScope });
    else if (JSON.stringify(record.scope) !== JSON.stringify(suppliedScope)) fail(403, 'media_scope_forbidden');
    return record;
  }

  async function readPoster(request, artifactId) {
    const claims = await authenticate(request, artifactId, 'poster');
    return store.exclusive(artifactId, async () => {
      await authorizedMedia(artifactId, claims);
      const path = store.posterPath(artifactId);
      let size;
      try { size = (await stat(path)).size; }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        if (generatingPoster) fail(503, 'media_poster_busy');
        generatingPoster = true;
        const temporary = store.temporaryPath(artifactId) + '.poster.part';
        try {
          await makePoster(store.mediaPath(artifactId), temporary, options.ffmpegPath);
          size = (await stat(temporary)).size;
          if (!size || size > maximumPosterBytes) fail(422, 'media_poster_size');
          await rename(temporary, path);
        } finally {
          generatingPoster = false;
          await rm(temporary, { force: true });
        }
      }
      if (!size || size > maximumPosterBytes) fail(422, 'media_poster_size');
      return new Response(request.method === 'HEAD' ? null : Readable.toWeb(createReadStream(path)), { headers: {
        'content-type': 'image/jpeg', 'content-length': String(size), 'cache-control': 'private, no-store',
        'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff', ...cors(options, request),
      } });
    });
  }

  async function read(request, artifactId) {
    const claims = await authenticate(request, artifactId);
    if (!['stream', 'download'].includes(claims.action)) fail(403, 'media_action_forbidden');
    const record = await authorizedMedia(artifactId, claims);
    const etag = `"${record.sha256}"`;
    let range = request.headers.get('if-range') && request.headers.get('if-range') !== etag ? null : parseRange(request.headers.get('range'), record.byte_size);
    if (range === false) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${record.byte_size}`, ...cors(options, request) } });
    const start = range?.start ?? 0;
    const end = range?.end ?? record.byte_size - 1;
    const headers = {
      'accept-ranges': 'bytes', 'content-type': 'video/mp4', etag,
      'content-length': String(end - start + 1),
      'content-disposition': `${claims.action === 'download' ? 'attachment' : 'inline'}; filename="${artifactId}.mp4"`,
      'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      ...cors(options, request),
    };
    if (range) headers['content-range'] = `bytes ${start}-${end}/${record.byte_size}`;
    const status = range ? 206 : 200;
    if (request.method === 'HEAD') return new Response(null, { status, headers });
    return new Response(Readable.toWeb(createReadStream(store.mediaPath(artifactId), { start, end })), { status, headers });
  }

  async function remove(request, artifactId) {
    const claims = await authenticate(request, artifactId, 'delete');
    return store.exclusive(artifactId, async () => {
      const record = await store.get(artifactId);
      if (!record || record.state === 'deleted') return new Response(null, { status: 204, headers: cors(options, request) });
      if (record.state !== 'committed' || record.sha256 !== claims.sha256 || record.project_id !== claims.project_id || record.stage_id !== claims.stage_id) {
        fail(403, 'media_delete_forbidden');
      }
      await store.update(artifactId, { state: 'deleting' });
      await store.removeBytes(artifactId);
      await store.update(artifactId, { state: 'deleted', deleted_at: clock() });
      return new Response(null, { status: 204, headers: cors(options, request) });
    });
  }

  async function handle(request) {
    try {
      if (request.headers.get('origin') && request.headers.get('origin') !== options.workerOrigin) fail(403, 'media_origin_forbidden');
      const url = new URL(request.url);
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: {
        ...cors(options, request), 'access-control-allow-methods': 'GET, HEAD, POST, PUT, DELETE, OPTIONS',
        'access-control-allow-headers': 'Authorization, Content-Type, Range, If-Range',
        'access-control-max-age': '600',
      } });
      if (url.pathname === '/healthz' && ['GET', 'HEAD'].includes(request.method)) {
        return request.method === 'HEAD'
          ? new Response(null, { status: 200, headers: { 'cache-control': 'no-store', ...cors(options, request) } })
          : json({ ok: true, service: 'hamhang-review-media-agent' }, 200, cors(options, request));
      }
      const playback = /^\/v1\/playback\/([A-Za-z0-9_-]{43})$/.exec(url.pathname);
      if (playback && ['GET', 'HEAD'].includes(request.method)) {
        const session = playbackSessions.get(playback[1]);
        if (!session || clock() > session.expires_at) {
          playbackSessions.delete(playback[1]);
          fail(401, 'media_session_expired');
        }
        const headers = new Headers({ authorization: `Bearer ${session.ticket}`, origin: options.workerOrigin });
        for (const name of ['range', 'if-range']) if (request.headers.has(name)) headers.set(name, request.headers.get(name));
        return read(new Request(options.advertisedOrigin + '/v1/media/' + session.artifact_id, {
          method: request.method, headers,
        }), session.artifact_id);
      }
      const exchange = /^\/v1\/media\/([^/]+)\/session$/.exec(url.pathname);
      if (exchange && request.method === 'POST' && uuid.test(exchange[1])) {
        const artifactId = exchange[1];
        const authorization = request.headers.get('authorization');
        const head = await read(new Request(options.advertisedOrigin + '/v1/media/' + artifactId, {
          method: 'HEAD', headers: { authorization, origin: options.workerOrigin },
        }), artifactId);
        if (!head.ok) return head;
        const claims = await authenticate(request, artifactId);
        for (const [key, value] of playbackSessions) if (clock() > value.expires_at) playbackSessions.delete(key);
        if (playbackSessions.size >= 2048) fail(503, 'media_sessions_busy');
        const opaque = randomBytes(32).toString('base64url');
        const expiresAt = Math.min(claims.exp, clock() + 5 * 60);
        playbackSessions.set(opaque, { artifact_id: artifactId, ticket: authorization.slice(7), expires_at: expiresAt });
        return json({ url: options.advertisedOrigin + '/v1/playback/' + opaque, expires_at: expiresAt }, 201, cors(options, request));
      }
      const poster = /^\/v1\/artifacts\/([^/]+)\/poster$/.exec(url.pathname);
      if (poster && uuid.test(poster[1])) {
        if (!['GET', 'HEAD'].includes(request.method)) fail(405, 'media_method_not_allowed');
        return await readPoster(request, poster[1]);
      }
      const match = /^\/v1\/media\/([^/]+)$/.exec(url.pathname);
      if (!match || !uuid.test(match[1])) fail(404, 'media_not_found');
      const artifactId = match[1];
      if (request.method === 'PUT') return await upload(request, artifactId);
      if (request.method === 'GET' || request.method === 'HEAD') return await read(request, artifactId);
      if (request.method === 'DELETE') return await remove(request, artifactId);
      fail(405, 'media_method_not_allowed');
    } catch (error) {
      const status = error instanceof AgentError ? error.status : 500;
      return json({ error: error instanceof AgentError ? error.code : 'media_unavailable' }, status, cors(options, request));
    }
  }

  async function retryPending({ recoverInterrupted = false } = {}) {
    const records = await store.list();
    const results = [];
    for (const record of recoverInterrupted ? records.filter(item => ['receiving', 'inspecting', 'deleting', 'expired'].includes(item.state)) : []) {
      try {
        results.push(await store.exclusive(record.artifact_id, async () => {
          const current = await store.get(record.artifact_id);
          if (!current || !['receiving', 'inspecting', 'deleting', 'expired'].includes(current.state)) return current;
          if (current.state !== 'deleting') await store.update(record.artifact_id, {
            state: 'deleting', failure: ['receiving', 'inspecting'].includes(current.state) ? 'media_agent_interrupted' : current.failure,
          });
          await Promise.all([store.removeTemporary(record.artifact_id), store.removeBytes(record.artifact_id)]);
          return store.update(record.artifact_id, { state: 'deleted' });
        }));
      } catch { results.push(null); }
    }
    for (const record of records.filter(item => item.state === 'commit_pending')) {
      try { results.push(await store.exclusive(record.artifact_id, async () => commit(await store.get(record.artifact_id)))); }
      catch { results.push(null); }
    }
    return results;
  }

  async function close() {
    if (!server) return;
    await new Promise(resolve => server.close(resolve));
    server = undefined;
  }

  function listener(incoming, outgoing) {
    if (!listeningReady) { outgoing.writeHead(503, { 'cache-control': 'no-store' }); outgoing.end(); return; }
    const request = new Request(options.advertisedOrigin + incoming.url, {
      method: incoming.method, headers: incoming.headers,
      body: ['GET', 'HEAD'].includes(incoming.method) ? undefined : Readable.toWeb(incoming),
      duplex: ['GET', 'HEAD'].includes(incoming.method) ? undefined : 'half',
    });
    handle(request).then(response => pipeAgentResponse(outgoing, response)).catch(() => {
      if (!outgoing.headersSent) { outgoing.writeHead(500); outgoing.end(); }
      else outgoing.destroy();
    });
  }

  function listen(tls) {
    if (!tls?.key || !tls?.cert) throw new Error('media_agent_tls_required');
    server = createHttpsServer(tls, listener);
    server.requestTimeout = 4 * 60 * 60 * 1000;
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(options.port ?? 9443, options.bindHost, async () => {
        try {
          await retryPending({ recoverInterrupted: true });
          listeningReady = true;
          resolve(server.address());
        } catch (error) {
          server.close(() => reject(error));
        }
      });
    });
  }

  return { store, handle, retryPending, listen, close };
}

export async function pipeAgentResponse(outgoing, response) {
  outgoing.writeHead(response.status, Object.fromEntries(response.headers));
  if (!response.body) { outgoing.end(); return; }
  await pipeline(Readable.fromWeb(response.body), outgoing);
}

async function main() {
  const required = ['REVIEW_MEDIA_AGENT_ORIGIN', 'REVIEW_WORKER_ORIGIN', 'REVIEW_MEDIA_DATA_DIR',
    'REVIEW_MEDIA_TICKET_KEY', 'REVIEW_AGENT_MESSAGE_KEY', 'REVIEW_MEDIA_TLS_KEY', 'REVIEW_MEDIA_TLS_CERT'];
  for (const name of required) if (!process.env[name]) throw new Error(`missing_${name.toLowerCase()}`);
  const origin = new URL(process.env.REVIEW_MEDIA_AGENT_ORIGIN);
  const agent = await createMediaAgent({
    bindHost: process.env.REVIEW_MEDIA_BIND_HOST ?? '0.0.0.0', port: Number(origin.port || 443),
    advertisedOrigin: origin.origin, dataDirectory: process.env.REVIEW_MEDIA_DATA_DIR,
    workerOrigin: new URL(process.env.REVIEW_WORKER_ORIGIN).origin,
    ticketSecret: process.env.REVIEW_MEDIA_TICKET_KEY, agentMessageSecret: process.env.REVIEW_AGENT_MESSAGE_KEY,
    ffprobePath: process.env.FFPROBE_PATH ?? 'ffprobe',
    ffmpegPath: process.env.FFMPEG_PATH ?? 'ffmpeg',
  });
  await agent.listen({ key: readFileSync(process.env.REVIEW_MEDIA_TLS_KEY), cert: readFileSync(process.env.REVIEW_MEDIA_TLS_CERT) });
  setInterval(() => { agent.retryPending().catch(() => {}); }, 5000).unref();
  process.stdout.write(`Hamhang LAN Media Agent listening at ${origin.origin}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch(error => { process.stderr.write(`Media Agent startup failed: ${error.message}\n`); process.exitCode = 1; });
}
