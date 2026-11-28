import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { hubBindingsEnv, localUat, supabaseConfig, workerConfig, supabaseKeys } from '../tools/hub-local-uat.mjs';
import { assertLoopbackPublications, loopbackContainerRequest, withLocalDocker, withLoopbackDocker } from '../tools/hub-local-docker.mjs';

test('rejects a remote Docker host before running discovery or an operation', async () => {
  const commands = [];
  await assert.rejects(withLocalDocker({ DOCKER_HOST: 'tcp://docker.example.test:2376' },
    () => commands.push('context discovery'), () => commands.push('operation')), /local Docker socket/);
  assert.deepEqual(commands, []);
});

test('a remote Docker context permits only local metadata discovery before rejection', async () => {
  const commands = [];
  await assert.rejects(withLocalDocker(
    { DOCKER_CONTEXT: 'remote', DOCKER_HOST: 'unix:///var/run/docker.sock' },
    (context, env) => {
      assert.equal(context, 'remote');
      assert.equal(env.DOCKER_HOST, undefined);
      assert.equal(env.DOCKER_CONTEXT, undefined);
      commands.push('context discovery');
      return 'ssh://docker.example.test';
    }, () => commands.push('operation')), /local Docker socket/);
  assert.deepEqual(commands, ['context discovery']);
});

test('pins the resolved local socket and removes the Docker context override from subprocesses', async () => {
  const endpoint = 'npipe:////./pipe/dockerDesktopLinuxEngine';
  const result = await withLocalDocker({ DOCKER_CONTEXT: 'desktop', DOCKER_HOST: 'ssh://ignored.test' },
    context => {
      assert.equal(context, 'desktop');
      return endpoint + '\n';
    }, (host, environment) => ({ host, environment }));
  assert.deepEqual(result, { host: endpoint, environment: { DOCKER_HOST: endpoint } });
});

test('bootstrap stop refuses a remote host before reaching its Supabase command', () => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'DOCKER_CONTEXT'));
  const script = fileURLToPath(new URL('../tools/hub-local-uat.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, 'stop-db'], {
    env: { ...env, DOCKER_HOST: 'tcp://docker.example.test:2376', npm_execpath: '' }, encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /requires a local Docker socket/);
  assert.doesNotMatch(result.stderr, /Run a hub-local command through npm/);
});

test('Docker startup proxy closes both upgraded attach peers when startup returns', async t => {
  const windows = process.platform === 'win32';
  const directory = windows ? null : await mkdtemp(join(tmpdir(), 'hhc-docker-test-'));
  const pipe = 'hhc-docker-test-' + randomUUID();
  const enginePath = windows ? '\\\\.\\pipe\\' + pipe : join(directory, 'engine.sock');
  const endpoint = windows ? 'npipe:////./pipe/' + pipe : 'unix://' + enginePath;
  const engine = createServer();
  let enginePeer;
  let clientPeer;
  let proxyClosed = false;
  engine.on('upgrade', (_incoming, socket) => {
    enginePeer = socket;
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n');
    socket.once('end', () => socket.end());
    socket.resume();
  });
  engine.listen(enginePath);
  await once(engine, 'listening');
  t.after(async () => {
    for (const peer of [enginePeer, clientPeer]) peer?.destroy();
    await new Promise(resolve => engine.close(resolve));
    if (directory) await rmdir(directory);
  });

  const startup = withLoopbackDocker(localUat(), endpoint, async proxy => {
    const socketPath = windows ? '\\\\.\\pipe\\' + proxy.split('/').at(-1) : proxy.slice('unix://'.length);
    const client = request({ socketPath, path: '/v1.50/exec/mock/start', method: 'POST',
      headers: { Connection: 'Upgrade', Upgrade: 'tcp' } });
    client.end();
    const [, socket] = await once(client, 'upgrade');
    clientPeer = socket;
    socket.resume();
  });
  const teardown = startup.then(() => {
    proxyClosed = true;
    return Promise.all([clientPeer, enginePeer].map(peer => peer.closed ? undefined : once(peer, 'close')));
  });
  const timeout = setTimeout(1500, undefined, { ref: false }).then(() => {
    throw new Error('Docker proxy left an attach socket open. Proxy closed ' + proxyClosed +
      ', client closed ' + clientPeer?.closed + ', engine closed ' + enginePeer?.closed);
  });
  await Promise.race([teardown, timeout]);
});

test('Supabase host publication is validated against actual Docker IPv4 and IPv6 bindings', () => {
  const local = localUat();
  const good = [
    { '8000/tcp': [{ HostIp: '127.0.0.1', HostPort: '56421' }] },
    { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '56422' }] },
  ];
  assert.doesNotThrow(() => assertLoopbackPublications(local, good));
  for (const address of ['0.0.0.0', '::', '', '192.0.2.5']) {
    const bad = [{ '8000/tcp': [...good[0]['8000/tcp'], { HostIp: address, HostPort: '56421' }] }, good[1]];
    assert.throws(() => assertLoopbackPublications(local, bad), /loopback/);
  }
});

test('Docker create only rewrites the expected dedicated Supabase publications', () => {
  const request = { HostConfig: { NetworkMode: 'isolated', PortBindings: { '5432/tcp': [{ HostIp: '', HostPort: '56422' }] } } };
  const dbName = 'supabase_db_hhc-production-line-hub-56420';
  const rewritten = loopbackContainerRequest(localUat(), dbName, request);
  assert.equal(rewritten.HostConfig.PortBindings['5432/tcp'][0].HostIp, '127.0.0.1');
  assert.equal(rewritten.HostConfig.NetworkMode, 'isolated');
  assert.throws(() => loopbackContainerRequest(localUat(), 'another-project', request), /publication/);
  assert.throws(() => loopbackContainerRequest(localUat(), dbName, {
    HostConfig: { PortBindings: { '5432/tcp': [{ HostIp: '', HostPort: '55322' }] } },
  }), /publication/);
});

test('Hub Local UAT has its own Supabase project and rejects the existing shared ports', () => {
  const local = localUat();
  assert.equal(local.origin, 'http://127.0.0.1:56420');
  assert.equal(local.supabaseOrigin, 'http://127.0.0.1:56421');
  assert.match(supabaseConfig(local), /^project_id = "hhc-production-line-hub-56420"$/m);
  assert.match(supabaseConfig(local), /\[db\]\nport = 56422/);
  assert.equal(localUat('56440').supabaseOrigin, 'http://127.0.0.1:56441');
  for (const bad of ['55321', '56321', '56421', 'https://localhost:56420', '65535']) {
    assert.throws(() => localUat(bad), /port/);
  }
});

test('Hub Local UAT runs the real Worker entry with the Planner Durable Object and source feature enabled', () => {
  const config = workerConfig(localUat());
  assert.match(config.main, /[/\\]worker-entry\.mjs$/);
  assert.match(config.assets.directory, /[/\\]public$/);
  assert.deepEqual(config.durable_objects.bindings, [{ name: 'PLANNER_SYNC', class_name: 'PlannerSyncHub' }]);
  assert.deepEqual(config.ratelimits?.map(binding => binding.name), ['SETUP_RATE_LIMIT', 'LOGIN_RATE_LIMIT']);
  assert.deepEqual(config.vars, {
    APP_ENV: 'UAT', APP_MODULES: 'planner', HUB_SOURCE_API_ENABLED: 'true', HUB_UI_ORIGIN: 'http://localhost:56419',
    ACCOUNT_ACTIVATION_ENABLED: 'false',
  });
  assert.equal(config.workers_dev, false);
});

test('the real Worker can avoid an occupied app port while retaining the isolated database', () => {
  const local = localUat('56420', '56440');
  assert.equal(local.origin, 'http://127.0.0.1:56440');
  assert.equal(local.supabaseOrigin, 'http://127.0.0.1:56421');
  assert.equal(local.stateDir, localUat().stateDir);
  assert.throws(() => localUat('56420', '55321'), /port/);
});

test('Hub Local UAT accepts credentials only for its own local Supabase API', () => {
  const payload = { API_URL: 'http://127.0.0.1:56421', PUBLISHABLE_KEY: 'sb_publishable_fake', SECRET_KEY: 'sb_secret_fake' };
  assert.deepEqual(supabaseKeys(localUat(), payload), { publishable: payload.PUBLISHABLE_KEY, service: payload.SECRET_KEY });
  assert.throws(() => supabaseKeys(localUat(), { ...payload, API_URL: 'http://127.0.0.1:55321' }), /isolated/);
  assert.throws(() => supabaseKeys(localUat(), { ...payload, SECRET_KEY: '' }), /credentials/);
});

test('local Hub bindings preserve separate per-user tokens when loaded by a Hub process', () => {
  const saved = parseEnv(hubBindingsEnv(localUat(), { A: 'a.synthetic.token', B: 'b.synthetic.token' }));
  assert.equal(saved.HHC_PRODUCTION_ORIGIN, 'http://127.0.0.1:56420');
  assert.deepEqual(JSON.parse(saved.HHC_PRODUCTION_BINDINGS_JSON), {
    creative: { token: 'a.synthetic.token' }, executive: { token: 'b.synthetic.token' },
  });
  assert.throws(() => hubBindingsEnv(localUat(), { A: 'a.synthetic.token', B: 'a.synthetic.token' }), /distinct/);
});
