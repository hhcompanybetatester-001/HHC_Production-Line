import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { link, mkdtemp, readFile, rmdir, unlink } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { configureAccessProvisioning, configurePhaseOnePlanner, ensurePhaseOneTemplate, envPath, fixtureIdentities, hubBindingsEnv, localUat, phaseOneActorsHandoff, phaseOneActorsPath, phaseOneTemplateConfiguration, phaseOneTemplateId, phaseOneTemplateTitle, prepareAccessProvisioning, seedFixtureMembers, supabaseConfig, supabaseStartArgs, workerConfig, supabaseKeys } from '../tools/hub-local-uat.mjs';
import { assertLoopbackPublications, loopbackContainerRequest, publishedServices, withLocalDocker, withLoopbackDocker } from '../tools/hub-local-docker.mjs';
import { PGlite } from '@electric-sql/pglite';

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

test('isolated Supabase startup excludes Realtime and retains the application services', () => {
  const args = supabaseStartArgs('dedicated-loopback-network');
  const excludeIndex = args.indexOf('-x');
  assert.notEqual(excludeIndex, -1);
  const exclusions = args[excludeIndex + 1].split(',');
  assert.ok(exclusions.includes('realtime'), 'unused Supabase Realtime must be excluded');
  for (const required of ['gotrue', 'auth', 'postgrest', 'storage-api', 'storage', 'kong']) {
    assert.ok(!exclusions.includes(required), required + ' remains enabled');
  }
});

test('isolated Supabase config disables Realtime while retaining Auth and Storage', () => {
  for (const local of [localUat(), localUat('56440'), localUat('56540', '56533')]) {
    const config = supabaseConfig(local);
    assert.match(config, /^\[realtime\]\nenabled = false$/m, 'Supabase Realtime must be disabled in TOML');
    assert.ok(config.includes(`[auth]\nsite_url = "${local.origin}"\nenable_signup = false`));
    assert.match(config, /^\[auth\.email\]\nenabled = true\nenable_confirmations = false$/m);
    const storage = config.split('\n\n').find(section => section.startsWith('[storage]\n'));
    assert.doesNotMatch(storage ?? '', /^enabled = false$/m);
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

test('the new access profile only permits the exact database and Worker tuple', () => {
  const local = localUat('56540', '56533');
  assert.equal(local.managedAccess, true);
  assert.equal(local.origin, 'http://127.0.0.1:56533');
  assert.equal(local.supabaseOrigin, 'http://127.0.0.1:56541');
  assert.equal(local.inspectorPort, 56544);
  assert.equal(workerConfig(local).vars.HUB_UI_ORIGIN, 'http://localhost:56531');
  assert.equal(local.projectId, 'hhc-production-line-hub-56540');
  assert.match(envPath(local, 'access-provisioning'), /[\\/]\.wrangler[\\/]hub-local-56540[\\/]access-provisioning\.env$/);
  assert.match(supabaseConfig(local), /\[db\]\nport = 56542\nshadow_port = 56543/);
  assert.deepEqual(publishedServices(local).map(service => service.hostPort), ['56541', '56542']);

  for (const base of ['56420', '56440']) {
    for (const worker of ['56420', '56440']) {
      const legacy = localUat(base, worker);
      assert.equal(legacy.managedAccess, false);
      assert.equal(legacy.inspectorPort, Number(worker) + 11);
      assert.equal(workerConfig(legacy).vars.ACCESS_PROVISIONING_MANAGED, undefined);
      assert.equal(workerConfig(legacy).vars.HUB_UI_ORIGIN, 'http://localhost:56419');
    }
  }
  for (const [base, worker] of [['56540', undefined], ['56540', '56420'], ['56540', '56534'],
    ['56540', '56542'], ['56440', '56533'], ['56533', '56533'], ['56540', 'localhost:56533']]) {
    assert.throws(() => localUat(base, worker), /port/i);
  }
});

test('phase one inspection has a dedicated 56940 stack and combined Hub return origin', () => {
  const local = localUat('56940');
  assert.equal(local.origin, 'http://127.0.0.1:56940');
  assert.equal(local.supabaseOrigin, 'http://127.0.0.1:56941');
  assert.equal(local.inspectorPort, 56951);
  assert.equal(local.projectId, 'hhc-production-line-hub-56940');
  assert.equal(local.managedAccess, false);
  assert.equal(workerConfig(local).vars.HUB_UI_ORIGIN, 'http://127.0.0.2:56960');
  assert.match(supabaseConfig(local), /\[db\]\nport = 56942\nshadow_port = 56943/);
  assert.deepEqual(publishedServices(local).map(service => service.hostPort), ['56941', '56942']);
  for (const worker of ['56420', '56440', '56533', '56941', '127.0.0.1:56940']) {
    assert.throws(() => localUat('56940', worker), /port/i);
  }
  assert.deepEqual(fixtureIdentities(local).map(identity=>[identity.prefix,identity.system_role]),[
    ['LEAD','user'],['POD','user'],['FOOTAGE','user'],['EDITOR','user'],['ADMIN','admin']
  ]);
  assert.deepEqual(fixtureIdentities(localUat()).map(identity=>identity.prefix),['A','B','ADMIN']);
});

test('phase one grants only the synthetic Lead a private local planner entitlement', async () => {
  const leadId=randomUUID();
  let captured;
  await configurePhaseOnePlanner(localUat('56940'),leadId,{execute:async(local,input,label)=>{
    captured={local,input,label};
  }});
  assert.equal(captured.local.projectId,'hhc-production-line-hub-56940');
  assert.equal(captured.label,'Local phase-one Lead entitlement');
  assert.match(captured.input,/insert into uat_private\.workflow_planner_entitlement/);
  assert.match(captured.input,/synthetic-local-inspection/);
  assert.match(captured.input,new RegExp(leadId));
  assert.match(captured.input,/on conflict \(user_id\) do nothing/);
  assert.doesNotMatch(captured.input,/do update|enabled\s*=\s*true[^)]/i);
  await assert.rejects(configurePhaseOnePlanner(localUat(),leadId,{execute:async()=>{}}),/phase-one profile/);
});

test('phase one handoff contains four distinct ordinary actors and excludes Admin',()=>{
  const local=localUat('56940');
  const saved={};
  for(const actor of ['LEAD','POD','FOOTAGE','EDITOR','ADMIN']){
    saved[`HUB_LOCAL_${actor}_EMAIL`]=actor.toLowerCase()+'@hamhang.test';
    saved[`HUB_LOCAL_${actor}_PASSWORD`]='private-'+actor;
    saved[`HUB_LOCAL_${actor}_ID`]=randomUUID();
  }
  const handoff=phaseOneActorsHandoff(local,saved);
  assert.equal(handoff.sourceOrigin,'http://127.0.0.1:56940');
  assert.deepEqual(Object.keys(handoff.actors),['lead','pod','footage','editor']);
  assert.equal(handoff.actors.editor.identifier,'editor@hamhang.test');
  assert.equal(handoff.actors.editor.password,'private-EDITOR');
  assert.match(handoff.actors.editor.subjectId,/^[a-f0-9-]{36}$/);
  assert.equal(JSON.stringify(handoff).includes('ADMIN'),false);
  assert.match(phaseOneActorsPath(local),/[\\\/]\.wrangler[\\\/]hub-local-56940[\\\/]phase-one-actors\.json$/);
  assert.throws(()=>phaseOneActorsHandoff(localUat(),saved),/phase-one profile/);
});

test('phase one local catalog publishes one four-actor video pattern through the Admin RPC',async()=>{
  const config=phaseOneTemplateConfiguration();
  assert.equal(phaseOneTemplateTitle,'Phase 1 UAT · Four Actor Video');
  assert.equal(config.name,phaseOneTemplateTitle);
  assert.equal(config.workflow_kind,'video_phase1');
  assert.deepEqual(config.stages.map(stage=>stage.assignee.role),['Pod','Footage','Editor']);
  assert.deepEqual(config.stages.map(stage=>stage.stage_type),['video_pod','footage','editor']);
  const calls=[];
  const rpc=async(name,body)=>{
    calls.push([name,body]);
    if(name==='uat_workflow_templates') return {templates:[]};
    if(body.operation==='save') return {id:phaseOneTemplateId,version:1,release:0};
    return {id:phaseOneTemplateId,version:2,release:1,archived:false,config};
  };
  const result=await ensurePhaseOneTemplate(rpc);
  assert.equal(result.release,1);
  assert.deepEqual(calls.map(([name,body])=>[name,body.operation,body.expected_version]),[
    ['uat_workflow_templates',undefined,undefined],
    ['uat_workflow_template_write','save',0],
    ['uat_workflow_template_write','publish',1]
  ]);
  assert.equal(calls[1][1].target_template,phaseOneTemplateId);
  assert.deepEqual(calls[1][1].configuration,config);
});

test('phase one local catalog preserves an existing exact published template',async()=>{
  const existing={id:phaseOneTemplateId,release:1,archived:false,config:phaseOneTemplateConfiguration()};
  const calls=[];
  const result=await ensurePhaseOneTemplate(async(name,body)=>{
    calls.push([name,body]);
    return {templates:[existing]};
  });
  assert.equal(result,existing);
  assert.equal(calls.length,1);
});

async function provisioningProfile(t) {
  const stateDir = await mkdtemp(join(tmpdir(), 'hhc-access-init-test-'));
  const local = { ...localUat('56540', '56533'), stateDir };
  t.after(async () => {
    for (const name of ['worker', 'access-provisioning']) {
      await unlink(envPath(local, name)).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
    await rmdir(stateDir);
  });
  return {
    local,
    accounts: { A: randomUUID(), B: randomUUID(), ADMIN: randomUUID() },
    worker: { SUPABASE_URL: local.supabaseOrigin },
    load: name => readFile(envPath(local, name), 'utf8').then(parseEnv),
  };
}

test('concurrent initializers publish one complete handoff and always write its token and DB digest', async t => {
  const { local, accounts, worker, load } = await provisioningProfile(t);
  const backendKey = 'HHC_PRODUCTION_ACCESS_PROVISIONING_TOKEN';
  const ready = Promise.withResolvers();
  const candidates = [];
  const digests = [];
  async function install(temp, destination) {
    assert.equal(destination, envPath(local, 'access-provisioning'));
    candidates.push(parseEnv(await readFile(temp, 'utf8'))[backendKey]);
    if (candidates.length === 2) ready.resolve();
    await ready.promise;
    await link(temp, destination);
  }
  const execute = (_settings, input) => { digests.push(input.split(/\n\\bind |\n\\g\n/)[1].split(' ')[2]); };
  await Promise.all([
    prepareAccessProvisioning(local, worker, accounts, { install, execute }),
    prepareAccessProvisioning(local, worker, accounts, { install, execute }),
  ]);
  const backend = await load('access-provisioning');
  const configured = await load('worker');
  const canonical = backend[backendKey];
  assert.deepEqual(Object.keys(backend).sort(), ['HHC_PRODUCTION_ACCESS_PROVISIONING_ORIGIN', backendKey]);
  assert.equal(backend.HHC_PRODUCTION_ACCESS_PROVISIONING_ORIGIN, local.origin);
  assert.equal(candidates.length, 2);
  assert.ok(candidates[0] !== candidates[1], 'both processes proposed a distinct candidate');
  assert.ok(/^[a-f\d]{64}$/.test(canonical) && candidates.includes(canonical), 'one complete valid candidate won');
  assert.equal(configured.ACCESS_PROVISIONING_MANAGED, 'true');
  assert.equal(configured.SUPABASE_URL, local.supabaseOrigin);
  assert.ok(configured.ACCESS_PROVISIONING_TOKEN === canonical, 'Worker uses the canonical credential');
  assert.equal(digests.length, 2);
  assert.ok(digests.every(digest => digest === createHash('sha256').update(canonical).digest('hex')),
    'both processes only use the canonical digest');
});

test('a concurrent initializer accepts a complete Worker env under a Windows read-sharing lock', {
  skip: process.platform !== 'win32',
}, async t => {
  const { local, accounts, worker, load } = await provisioningProfile(t);
  const published = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const first = prepareAccessProvisioning(local, worker, accounts, {
    execute: () => { published.resolve(); return finish.promise; },
  });
  const updated = { ...worker, SUPABASE_PUBLISHABLE_KEY: 'updated-fixture-key' };
  try {
    await Promise.race([published.promise, first]);
    // A Windows reader can allow reads while denying replacement of this path.
    const reader = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; $f=[IO.File]::Open($env:HHC_TEST_WORKER_ENV,'Open','Read','Read'); " +
      "try { [Console]::WriteLine('locked'); [void][Console]::ReadLine() } finally { $f.Dispose() }"],
    { env: { ...process.env, HHC_TEST_WORKER_ENV: envPath(local, 'worker') }, windowsHide: true });
    const exited = once(reader, 'exit');
    try {
      const [signal] = await Promise.race([once(reader.stdout, 'data'), exited]);
      assert.equal(String(signal).trim(), 'locked');
      await prepareAccessProvisioning(local, worker, accounts, { execute: () => {} });
      await assert.rejects(prepareAccessProvisioning(local, updated, accounts, {
        execute: () => assert.fail('a stale Worker env must not reach SQL setup'),
      }), { code: 'EPERM' });
    } finally {
      reader.stdin.end('\n');
      await exited;
    }
  } finally {
    finish.resolve();
    await first;
  }
  await prepareAccessProvisioning(local, updated, accounts, { execute: () => {} });
  const configured = await load('worker');
  const handoff = await load('access-provisioning');
  assert.equal(configured.SUPABASE_PUBLISHABLE_KEY, 'updated-fixture-key');
  assert.equal(configured.ACCESS_PROVISIONING_MANAGED, 'true');
  assert.ok(configured.ACCESS_PROVISIONING_TOKEN === handoff.HHC_PRODUCTION_ACCESS_PROVISIONING_TOKEN);
});

test('a retry after setup failure reuses the published handoff and a first run preserves a valid legacy Worker token', async t => {
  const { local, accounts, worker, load } = await provisioningProfile(t);
  const token = createHash('sha256').update(randomUUID()).digest('hex');
  await assert.rejects(prepareAccessProvisioning(local, { ...worker, ACCESS_PROVISIONING_TOKEN: token }, accounts, {
    execute: () => { throw new Error('fixture setup interrupted'); },
  }), /setup failed/i);
  const handoff = await load('access-provisioning');
  assert.ok(handoff.HHC_PRODUCTION_ACCESS_PROVISIONING_TOKEN === token, 'initialization preserves the previous Worker credential');
  const staleToken = createHash('sha256').update(randomUUID()).digest('hex');
  await prepareAccessProvisioning(local, { ...worker, ACCESS_PROVISIONING_TOKEN: staleToken }, accounts, {
    install: () => assert.fail('a retry must reuse the existing handoff'),
    execute: () => {},
  });
  assert.ok((await load('worker')).ACCESS_PROVISIONING_TOKEN === token, 'retry configures from the canonical handoff');
  await assert.rejects(prepareAccessProvisioning(localUat(), worker, accounts), /isolated/i);
});

test('managed routine seed skips member inserts once the source guard is active', async () => {
  const profiles = Array.from({ length: 3 }, () => ({ user_id: randomUUID() }));
  const existing = [...profiles];
  const requests = [];
  async function call(path, method, body) {
    requests.push({ path, method, body });
    return existing;
  }
  await seedFixtureMembers(localUat('56540', '56533'), profiles, call);
  assert.deepEqual(requests.map(request => request.method), ['GET']);
  assert.equal(requests[0].path, '/rest/v1/uat_members?select=user_id&user_id=in.(' +
    profiles.map(({ user_id }) => user_id).join(',') + ')');

  requests.length = 0;
  existing.pop();
  await seedFixtureMembers(localUat('56540', '56533'), profiles, call);
  assert.deepEqual(requests.map(request => request.method), ['GET', 'POST']);
  assert.deepEqual(requests[1].body, profiles.slice(-1));

  requests.length = 0;
  await seedFixtureMembers(localUat(), profiles, call);
  assert.deepEqual(requests.map(request => request.method), ['POST']);
  assert.deepEqual(requests[0].body, profiles);
});

test('private provisioning bootstrap preserves mappings and versions and fails safely on mismatch', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const local = localUat('56540', '56533');
  const token = createHash('sha256').update(randomUUID()).digest('hex');
  const digest = createHash('sha256').update(token).digest('hex');
  const accounts = { A: randomUUID(), B: randomUUID(), ADMIN: randomUUID() };
  await db.exec(`
    create schema uat_private;
    create table uat_private.access_provisioning_config(id boolean primary key, managed boolean, token_digest text);
    insert into uat_private.access_provisioning_config values(true, false, null);
    create table uat_private.access_provisioning_identity(
      external_subject text primary key, user_id uuid not null unique, source_version integer default 1);
  `);
  const statements = [];
  async function execute(settings, input) {
    assert.equal(settings.projectId, local.projectId);
    assert.ok(!input.includes(token), 'psql input must carry only the token digest');
    const [prelude, bind, end] = input.split(/\n\\bind |\n\\g\n/);
    const query = prelude.slice(prelude.lastIndexOf('\nselect ')).trim();
    assert.match(query, /\$1.*\$2.*\$3/);
    const values = bind.trim().split(' ');
    assert.ok(!values.includes(accounts.ADMIN), 'protected primary Admin UUID is never bound');
    statements.push(values);
    await db.transaction(async tx => {
      await tx.exec(prelude.slice(0, prelude.lastIndexOf('\nselect ')).replace(/^begin(?: read only)?;\n/, ''));
      await tx.query(query, values);
      await tx.exec('drop function pg_temp.bootstrap_access_provisioning(uuid, uuid, text, boolean)');
      assert.equal(end.trim(), 'commit;');
    });
  }

  await assert.rejects(configureAccessProvisioning(local, accounts, token, { execute, verifyOnly: true }), /readiness/i);
  await configureAccessProvisioning(local, accounts, token, { execute });
  const readMappings = () => db.query('select * from uat_private.access_provisioning_identity order by external_subject');
  assert.deepEqual((await readMappings()).rows, [
    { external_subject: 'creative', user_id: accounts.A, source_version: 1 },
    { external_subject: 'executive', user_id: accounts.B, source_version: 1 },
  ]);
  assert.deepEqual((await db.query('select managed, token_digest from uat_private.access_provisioning_config')).rows,
    [{ managed: true, token_digest: digest }]);
  assert.ok(statements.every(values => values.includes(digest)), 'binds the SHA-256 digest');
  await db.exec("update uat_private.access_provisioning_identity set source_version=17 where external_subject='creative'");
  await configureAccessProvisioning(local, accounts, token, { execute });
  await configureAccessProvisioning(local, accounts, token, { execute, verifyOnly: true });
  const before = await readMappings();
  assert.equal(before.rows[0].source_version, 17);

  await assert.rejects(configureAccessProvisioning(local, { ...accounts, A: randomUUID() }, token, { execute }), /mapping/i);
  assert.deepEqual(await readMappings(), before);
  const beforeAdmin = statements.length;
  await assert.rejects(configureAccessProvisioning(local, { ...accounts, A: accounts.ADMIN }, token, { execute }), /identity/i);
  assert.equal(statements.length, beforeAdmin);

  await assert.rejects(configureAccessProvisioning(local, accounts, token, {
    execute: () => { throw new Error(token + ' ' + digest); },
  }), error => {
    assert.ok(!String(error).includes(token) && !String(error).includes(digest) && !error.cause,
      'bootstrap failures never disclose the token, digest or psql details');
    return true;
  });
});
