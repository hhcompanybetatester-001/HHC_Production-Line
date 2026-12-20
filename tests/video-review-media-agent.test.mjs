import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Writable } from 'node:stream';
import { signAgentMessage, signMediaTicket, verifyAgentMessage } from '../review-media-protocol.mjs';
import { createMediaAgent, pipeAgentResponse } from '../tools/review-media-agent.mjs';

const artifact = '20000000-0000-4000-8000-000000000001';
const project = '20000000-0000-4000-8000-000000000002';
const stage = '20000000-0000-4000-8000-000000000003';
const scope = '20000000-0000-4000-8000-000000000004';
const submission = '20000000-0000-4000-8000-000000000005';
const round = '20000000-0000-4000-8000-000000000006';
const env = {
  REVIEW_MEDIA_TICKET_KEY: 'media-ticket-fixture-'.repeat(3),
  REVIEW_AGENT_MESSAGE_KEY: 'agent-message-fixture-'.repeat(3),
};
const bytes = Buffer.from('hamhang-video-fixture');
const probe = {
  container: 'mp4', video_codec: 'h264', audio_codec: 'aac', width: 1920, height: 1080,
  fps_num: 30, fps_den: 1, constant_frame_rate: true, duration_ms: 12_000,
};
const now = 1_795_804_800;

async function uploadTicket(maxBytes = bytes.length, expires = now + 600) {
  return signMediaTicket(env, {
    action: 'upload', nonce: crypto.randomUUID(), artifact_id: artifact, project_id: project, stage_id: stage,
    scope_id: null, submission_id: null, round_id: null, revision_number: null, sha256: null,
    max_bytes: maxBytes, exp: expires,
  }, { now });
}

async function mediaTicket(action, record, scopeId = scope) {
  return signMediaTicket(env, {
    action, nonce: crypto.randomUUID(), artifact_id: artifact, project_id: project, stage_id: stage,
    scope_id: scopeId, submission_id: submission, round_id: round, revision_number: 1,
    sha256: record.sha256, max_bytes: record.byte_size, exp: now + 600,
  }, { now });
}

async function fixture(t, overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'hamhang-media-agent-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let commits = 0;
  const agent = await createMediaAgent({
    bindHost: '127.0.0.1', advertisedOrigin: 'https://media.uat.test:9443', dataDirectory: directory,
    workerOrigin: 'https://uat.hamhang.test', ticketSecret: env.REVIEW_MEDIA_TICKET_KEY,
    agentMessageSecret: env.REVIEW_AGENT_MESSAGE_KEY, now: () => now,
    probe: async () => probe,
    fetch: async (_url, options) => {
      commits++;
      const body = await verifyAgentMessage(env, JSON.parse(options.body), { now });
      return Response.json({ acknowledgement: await signAgentMessage(env, {
        kind: 'media_commit_ack', state: 'committed', artifact_id: body.artifact_id,
        commit_id: body.commit_id, committed_at: '2026-11-28T05:00:00Z',
      }) });
    },
    ...overrides,
  });
  t.after(() => agent.close());
  return { agent, directory, commits: () => commits };
}

function request(path, { method = 'GET', token, body, headers = {} } = {}) {
  return new Request('https://media.uat.test:9443' + path, {
    method,
    headers: { origin: 'https://uat.hamhang.test', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body,
    duplex: body ? 'half' : undefined,
  });
}

test('ticket-authorized upload streams to disk, hashes, probes, commits, and survives restart', async t => {
  const { agent, directory, commits } = await fixture(t);
  const chunked = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.subarray(0, 5));
      controller.enqueue(bytes.subarray(5, 13));
      controller.enqueue(bytes.subarray(13));
      controller.close();
    },
  });
  const response = await agent.handle(request(`/v1/media/${artifact}`, {
    method: 'PUT', token: await uploadTicket(), body: chunked,
  }));
  assert.equal(response.status, 201);
  const committed = await response.json();
  assert.equal(committed.state, 'committed');
  assert.equal(committed.byte_size, bytes.length);
  assert.match(committed.sha256, /^[a-f0-9]{64}$/);
  assert.equal(commits(), 1);
  assert.deepEqual(await readFile(join(directory, 'media', artifact + '.mp4')), bytes);

  await agent.close();
  const restarted = await createMediaAgent({
    bindHost: '127.0.0.1', advertisedOrigin: 'https://media.uat.test:9443', dataDirectory: directory,
    workerOrigin: 'https://uat.hamhang.test', ticketSecret: env.REVIEW_MEDIA_TICKET_KEY,
    agentMessageSecret: env.REVIEW_AGENT_MESSAGE_KEY, now: () => now, probe: async () => probe,
    fetch: async () => { throw new Error('committed records are not replayed'); },
  });
  t.after(() => restarted.close());
  assert.equal((await restarted.store.get(artifact)).state, 'committed');
});

test('startup validation fails closed before binding or touching storage', async () => {
  await assert.rejects(createMediaAgent({
    bindHost: '0.0.0.0', advertisedOrigin: 'http://media.uat.test:9443', dataDirectory: '.',
    workerOrigin: 'https://uat.hamhang.test', ticketSecret: 'short', agentMessageSecret: 'short',
  }), /media_agent_origin_invalid|media_agent_configuration_invalid/);
});

test('a separate scoped poster ticket returns the real JPEG for an uploaded synthetic MP4', {
  skip: spawnSync('ffmpeg', ['-version'], { windowsHide:true }).status !== 0 && 'FFmpeg is required for the synthetic fixture',
}, async t => {
  const { agent, directory } = await fixture(t);
  const file = join(directory,'synthetic.mp4');
  execFileSync('ffmpeg', ['-y','-v','error','-f','lavfi','-i','color=c=purple:s=64x48:r=12:d=1',
    '-c:v','libx264','-pix_fmt','yuv420p','-movflags','+faststart',file], { windowsHide:true });
  const clip = await readFile(file);
  const upload = await agent.handle(request(`/v1/media/${artifact}`,
    {method:'PUT',token:await uploadTicket(clip.length),body:clip}));
  assert.equal(upload.status,201);
  const retained = await upload.json();
  const route = `/v1/artifacts/${artifact}/poster`;
  const stream = await mediaTicket('stream',retained);
  assert.equal((await agent.handle(request(route))).status,401);
  assert.equal((await agent.handle(request(route,{token:stream}))).status,403);
  const poster = await mediaTicket('poster',retained);
  assert.equal((await agent.handle(request(`/v1/media/${artifact}`,{token:poster}))).status,403);
  const result = await agent.handle(request(route,{token:poster}));
  assert.equal(result.status,200);
  assert.equal(result.headers.get('content-type'),'image/jpeg');
  assert.equal(result.headers.get('cache-control'),'private, no-store');
  const image = Buffer.from(await result.arrayBuffer());
  assert.deepEqual([...image.subarray(0,3)],[255,216,255]);
  const head = await agent.handle(request(route,{method:'HEAD',token:poster}));
  assert.equal(head.headers.get('content-length'),String(image.length));
  const anotherScope = await mediaTicket('poster',retained,crypto.randomUUID());
  assert.equal((await agent.handle(request(route,{token:anotherScope}))).status,403);
  const playback = await agent.handle(request(`/v1/media/${artifact}`,{token:stream,headers:{range:'bytes=0-15'}}));
  assert.equal(playback.status,206);
  assert.deepEqual(Buffer.from(await playback.arrayBuffer()),clip.subarray(0,16));
});

test('same-origin health probe exposes readiness without media or secret material', async t => {
  const { agent } = await fixture(t);
  const response = await agent.handle(request('/healthz'));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, service: 'hamhang-review-media-agent' });
  assert.equal((await agent.handle(new Request('https://media.uat.test:9443/healthz', { headers: { origin: 'https://other.test' } }))).status, 403);
});

test('HTTPS response piping honors backpressure and cancels the source after a disconnected client', async () => {
  let cancelled = false; let pulled = 0; const received = [];
  const body = new ReadableStream({
    pull(controller) { pulled++; controller.enqueue(new Uint8Array(1024)); if (pulled === 32) controller.close(); },
    cancel() { cancelled = true; },
  });
  const output = new Writable({ highWaterMark: 1, write(chunk, _encoding, callback) { received.push(chunk.length); setTimeout(callback, 1); } });
  output.writeHead = () => {};
  await pipeAgentResponse(output, new Response(body));
  assert.equal(received.length, 32);

  const endless = new ReadableStream({ pull(controller) { controller.enqueue(new Uint8Array(1024)); }, cancel() { cancelled = true; } });
  const disconnected = new Writable({ highWaterMark: 1, write(_chunk, _encoding, callback) { callback(new Error('client disconnected')); } });
  disconnected.writeHead = () => {};
  await assert.rejects(pipeAgentResponse(disconnected, new Response(endless)), /client disconnected/);
  assert.equal(cancelled, true);
});

test('upload rejects missing/tampered tickets, wrong size, limits, and failed inspection without retaining bytes', async t => {
  const { agent, directory } = await fixture(t, { probe: async () => ({ ...probe, video_codec: 'vp9' }) });
  assert.equal((await agent.handle(request(`/v1/media/${artifact}`, { method: 'PUT', body: bytes }))).status, 401);
  const ticket = await uploadTicket(bytes.length + 1);
  assert.equal((await agent.handle(request(`/v1/media/${artifact}`, { method: 'PUT', token: ticket, body: bytes }))).status, 400);
  const valid = await uploadTicket();
  assert.equal((await agent.handle(request(`/v1/media/${artifact}`, { method: 'PUT', token: valid.slice(1), body: bytes }))).status, 401);
  assert.equal((await agent.handle(request(`/v1/media/${artifact}`, { method: 'PUT', token: valid, body: bytes }))).status, 422);
  await assert.rejects(readFile(join(directory, 'media', artifact + '.mp4')));
});

test('lost acknowledgement remains commit_pending and restart recovery replays the exact signed commit', async t => {
  let attempts = 0;
  let firstEnvelope;
  const { agent, directory } = await fixture(t, {
    fetch: async (_url, options) => {
      attempts++;
      firstEnvelope ??= options.body;
      throw new Error('network lost after send');
    },
  });
  const response = await agent.handle(request(`/v1/media/${artifact}`, {
    method: 'PUT', token: await uploadTicket(), body: bytes,
  }));
  assert.equal(response.status, 202);
  assert.equal((await agent.store.get(artifact)).state, 'commit_pending');
  await agent.close();

  const restarted = await createMediaAgent({
    bindHost: '127.0.0.1', advertisedOrigin: 'https://media.uat.test:9443', dataDirectory: directory,
    workerOrigin: 'https://uat.hamhang.test', ticketSecret: env.REVIEW_MEDIA_TICKET_KEY,
    agentMessageSecret: env.REVIEW_AGENT_MESSAGE_KEY, now: () => now, probe: async () => probe,
    fetch: async (_url, options) => {
      attempts++;
      assert.equal(options.body, firstEnvelope);
      const body = await verifyAgentMessage(env, JSON.parse(options.body), { now });
      return Response.json({ acknowledgement: await signAgentMessage(env, {
        kind: 'media_commit_ack', state: 'committed', artifact_id: artifact,
        commit_id: body.commit_id, committed_at: '2026-11-28T05:10:00Z',
      }) });
    },
  });
  t.after(() => restarted.close());
  await restarted.retryPending();
  assert.equal(attempts, 2);
  assert.equal((await restarted.store.get(artifact)).state, 'committed');
});

test('startup recovery clears interrupted receiving and inspection records so the same reservation can resume', async t => {
  for (const interruptedState of ['receiving', 'inspecting']) {
    const { agent } = await fixture(t);
    await agent.store.create({
      artifact_id: artifact, state: interruptedState, project_id: project, stage_id: stage,
      scope: null, reserved_expires_at: now + 600, created_at: now,
      byte_size: interruptedState === 'inspecting' ? bytes.length : null,
      sha256: null, probe: null, commit_id: null, commit_envelope: null,
      acknowledgement: null, committed_at: null, deleted_at: null, failure: null,
    });
    await writeFile(interruptedState === 'receiving' ? agent.store.temporaryPath(artifact) : agent.store.mediaPath(artifact), bytes);
    await agent.retryPending({ recoverInterrupted: true });
    assert.equal((await agent.store.get(artifact)).state, 'deleted');
    const response = await agent.handle(request(`/v1/media/${artifact}`, { method: 'PUT', token: await uploadTicket(), body: bytes }));
    assert.equal(response.status, 201);
    assert.equal((await agent.store.get(artifact)).state, 'committed');
    await agent.close();
  }
});

test('startup recovery finishes interrupted deletion and expired acknowledgement cleanup', async t => {
  for (const interruptedState of ['deleting', 'expired']) {
    const { agent, directory } = await fixture(t);
    await agent.store.create({
      artifact_id: artifact, state: interruptedState, project_id: project, stage_id: stage,
      scope: null, reserved_expires_at: now, created_at: now, byte_size: bytes.length,
      sha256: 'a'.repeat(64), probe, commit_id: null, commit_envelope: null,
      acknowledgement: null, committed_at: null, deleted_at: null, failure: null,
    });
    await writeFile(agent.store.mediaPath(artifact), bytes);
    await agent.retryPending({ recoverInterrupted: true });
    assert.equal((await agent.store.get(artifact)).state, 'deleted');
    await assert.rejects(readFile(join(directory, 'media', artifact + '.mp4')));
    await agent.close();
  }
});

test('committed media supports HEAD, a single byte range, If-Range, download disposition, and 416', async t => {
  const { agent } = await fixture(t);
  await agent.handle(request(`/v1/media/${artifact}`, { method: 'PUT', token: await uploadTicket(), body: bytes }));
  const record = await agent.store.get(artifact);
  const stream = await mediaTicket('stream', record);
  const download = await mediaTicket('download', record);

  const head = await agent.handle(request(`/v1/media/${artifact}`, { method: 'HEAD', token: stream }));
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String(bytes.length));
  assert.equal(await head.text(), '');

  const partial = await agent.handle(request(`/v1/media/${artifact}`, {
    token: stream, headers: { range: 'bytes=2-7' },
  }));
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('content-range'), `bytes 2-7/${bytes.length}`);
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()), bytes.subarray(2, 8));

  const ignoredRange = await agent.handle(request(`/v1/media/${artifact}`, {
    token: stream, headers: { range: 'bytes=2-7', 'if-range': '"different"' },
  }));
  assert.equal(ignoredRange.status, 200);
  assert.deepEqual(Buffer.from(await ignoredRange.arrayBuffer()), bytes);
  const attachment = await agent.handle(request(`/v1/media/${artifact}`, { token: download }));
  assert.match(attachment.headers.get('content-disposition'), /^attachment;/);
  assert.equal((await agent.handle(request(`/v1/media/${artifact}`, {
    token: stream, headers: { range: 'bytes=0-1,4-5' },
  }))).status, 416);
});

test('a header-authenticated ticket exchanges for an opaque native-video session without exposing the ticket in the URL', async t => {
  const { agent } = await fixture(t);
  await agent.handle(request(`/v1/media/${artifact}`, { method: 'PUT', token: await uploadTicket(), body: bytes }));
  const record = await agent.store.get(artifact);
  const ticket = await mediaTicket('stream', record);
  const exchanged = await agent.handle(request(`/v1/media/${artifact}/session`, { method: 'POST', token: ticket }));
  assert.equal(exchanged.status, 201);
  const session = await exchanged.json();
  assert.match(session.url, /^https:\/\/media\.uat\.test:9443\/v1\/playback\/[A-Za-z0-9_-]{43}$/);
  assert.equal(session.url.includes(ticket), false);
  const playback = await agent.handle(new Request(session.url, {
    headers: { origin: 'https://uat.hamhang.test', range: 'bytes=1-4' },
  }));
  assert.equal(playback.status, 206);
  assert.deepEqual(Buffer.from(await playback.arrayBuffer()), bytes.subarray(1, 5));
});

test('only a verified expired acknowledgement or scoped delete ticket can remove durable media', async t => {
  const { agent, directory } = await fixture(t);
  await agent.handle(request(`/v1/media/${artifact}`, { method: 'PUT', token: await uploadTicket(), body: bytes }));
  const record = await agent.store.get(artifact);
  const badDelete = await uploadTicket();
  assert.equal((await agent.handle(request(`/v1/media/${artifact}`, { method: 'DELETE', token: badDelete }))).status, 403);
  const deleteTicket = await mediaTicket('delete', record);
  assert.equal((await agent.handle(request(`/v1/media/${artifact}`, { method: 'DELETE', token: deleteTicket }))).status, 204);
  assert.equal((await agent.store.get(artifact)).state, 'deleted');
  await assert.rejects(readFile(join(directory, 'media', artifact + '.mp4')));
});

test('a signed expired commit acknowledgement is deletion authority after a lost reservation window', async t => {
  const { agent, directory } = await fixture(t, {
    fetch: async (_url, options) => {
      const body = await verifyAgentMessage(env, JSON.parse(options.body), { now });
      return Response.json({ acknowledgement: await signAgentMessage(env, {
        kind: 'media_commit_ack', state: 'expired', artifact_id: artifact, commit_id: body.commit_id,
      }) });
    },
  });
  const response = await agent.handle(request(`/v1/media/${artifact}`, {
    method: 'PUT', token: await uploadTicket(), body: bytes,
  }));
  assert.equal(response.status, 201);
  assert.equal((await response.json()).state, 'deleted');
  assert.equal((await agent.store.get(artifact)).state, 'deleted');
  await assert.rejects(readFile(join(directory, 'media', artifact + '.mp4')));
});

test('preview playback uses separate ranges, original download and scoped deletion', {
  skip: spawnSync('ffmpeg',['-version'],{windowsHide:true}).status !== 0 && 'FFmpeg is required',
},async t=>{
  const {agent,directory}=await fixture(t,{fastPreview:true,probe:undefined});
  const input=join(directory,'original.mp4');
  execFileSync('ffmpeg',['-nostdin','-loglevel','error','-f','lavfi','-i','testsrc2=size=1280x720:rate=25:duration=2',
    '-threads','2','-c:v','libx264','-preset','ultrafast','-crf','12','-pix_fmt','yuv420p',input],{windowsHide:true});
  const body=await readFile(input);
  const path='/v1/media/'+artifact;
  const response=await agent.handle(request(path,{method:'PUT',token:await uploadTicket(body.length),body}));
  assert.equal(response.status,201);
  const record=await response.json();
  const session=async (action,query='')=>{
    const res=await agent.handle(request(path+'/session'+query,{method:'POST',token:await mediaTicket(action,record)}));
    assert.equal(res.status,201);
    return new URL((await res.json()).url).pathname;
  };
  const early=await session('stream','?quality=original');
  await agent.previewsReady();
  const lite=await session('stream');
  const reduced=await readFile(agent.store.previewPath(artifact));
  assert.ok(reduced.length < body.length);
  assert.ok(reduced.indexOf('moov') > 0 && reduced.indexOf('moov')<reduced.indexOf('mdat'));
  for(const [url,content] of [[early,body],[lite,reduced],[await session('download'),body]]){
    const range=await agent.handle(request(url,{headers:{range:'bytes=502-610'}}));
    assert.equal(range.status,206);
    assert.equal(range.headers.get('content-range'),'bytes 502-610/'+content.length);
    assert.deepEqual(Buffer.from(await range.arrayBuffer()),content.subarray(502,611));
  }
  assert.equal((await agent.handle(request(path,{method:'DELETE',token:await mediaTicket('delete',record)}))).status,204);
  await assert.rejects(readFile(agent.store.previewPath(artifact)),{code:'ENOENT'});
  assert.equal((await agent.handle(request(lite))).status,404);
});

test('Drive mirror verifies both versions, signed playback streams only allowed ranges',async t=>{
 const objects=new Map();
 const {agent,directory}=await fixture(t,{fastPreview:true,probe:undefined,driveReadThrough:true,drive:{
  async save({path,kind,size}){const bytes=await readFile(path);assert.equal(bytes.length,size);objects.set(kind,bytes);return {kind,size};},
  async read(ref,start,end){return objects.get(ref.kind).subarray(start,end+1);}
 }});
 const file=join(directory,'sample.mp4');
 execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','testsrc2=size=960x540:rate=24:duration=2',
  '-c:v','libx264','-threads','2','-preset','ultrafast','-crf','10',file],{windowsHide:true});
 const body=await readFile(file);const path='/v1/media/'+artifact;
 const res=await agent.handle(request(path,{method:'PUT',token:await uploadTicket(body.length),body}));
 const record=await res.json();assert.equal(res.status,201);
 await agent.previewsReady();await agent.retryPending();await agent.driveReady();
 assert.equal(objects.size,2);
 for(const [action,kind] of [['download','source'],['stream','preview']]){
  const session=await agent.handle(request(path+'/session',{method:'POST',token:await mediaTicket(action,record)}));
  const play=new URL((await session.json()).url);
  const response=await agent.handle(request(play.pathname,{headers:{range:'bytes=100-350'}}));
  assert.equal(response.status,206);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()),objects.get(kind).subarray(100,351));
 }
 assert.equal((await agent.handle(request(path,{method:'DELETE',token:await mediaTicket('delete',record)}))).status,409);
});
