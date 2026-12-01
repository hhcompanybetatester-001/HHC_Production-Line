import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { copyFile, link, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';
import { assertLoopbackPublications, publishedServices, withLocalDocker, withLoopbackDocker } from './hub-local-docker.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const loopback = '127.0.0.1';
const cliVersion = '3.1.0';
const identities = [
  { prefix: 'A', username: 'hub-uat-a', full_name: 'Hub UAT User A', system_role: 'user', planner_role: 'team', planner_person_id: 'hub-uat-a' },
  { prefix: 'B', username: 'hub-uat-b', full_name: 'Hub UAT User B', system_role: 'user', planner_role: 'team', planner_person_id: 'hub-uat-b' },
  { prefix: 'ADMIN', username: 'admin', full_name: 'Hub UAT Admin', system_role: 'admin', planner_role: 'admin', planner_person_id: null },
];
const productionPhaseOneIdentities = [
  { prefix: 'LEAD', username: 'hub-uat-lead', full_name: 'Phase 1 Lead', system_role: 'user', planner_role: 'team', planner_person_id: 'hub-uat-lead' },
  { prefix: 'POD', username: 'hub-uat-pod', full_name: 'Phase 1 Pod', system_role: 'user', planner_role: 'team', planner_person_id: 'hub-uat-pod' },
  { prefix: 'FOOTAGE', username: 'hub-uat-footage', full_name: 'Phase 1 Footage', system_role: 'user', planner_role: 'team', planner_person_id: 'hub-uat-footage' },
  { prefix: 'EDITOR', username: 'hub-uat-editor', full_name: 'Phase 1 Editor', system_role: 'user', planner_role: 'team', planner_person_id: 'hub-uat-editor' },
  { prefix: 'ADMIN', username: 'admin', full_name: 'Hub UAT Admin', system_role: 'admin', planner_role: 'admin', planner_person_id: null },
];

export const phaseOneTemplateId = '56940000-0000-4000-8000-000000000001';
export const phaseOneTemplateTitle = 'Phase 1 UAT · Four Actor Video';

export function phaseOneTemplateConfiguration() {
  const role = name => ({ role: name });
  return {
    name: phaseOneTemplateTitle,
    job_type: 'video',
    workflow_kind: 'video_phase1',
    required_window_days: 7,
    stages: [
      {
        stage_key: 'video-pod', stage_type: 'video_pod', completion_mode: 'review', title: 'Video Pod',
        brief: 'Synthetic Pod package for isolated phase-one inspection', deliverable: 'Lead-approved synthetic package',
        submission_kind: 'text', work_weight: 1, review_weight: 1, min_work_days: 1, min_review_days: 1,
        assignee: role('Pod'), reviewers: [{ reviewer: role('Lead'), backup: null }],
      },
      {
        stage_key: 'footage-ready', stage_type: 'footage', completion_mode: 'submit', title: 'Footage ready',
        brief: 'Synthetic Footage handoff to Editor', deliverable: 'Synthetic Footage reference',
        submission_kind: 'text', work_weight: 1, review_weight: 0, min_work_days: 1, min_review_days: 0,
        assignee: role('Footage'), reviewers: [],
      },
      {
        stage_key: 'editor-final', stage_type: 'editor', completion_mode: 'review', title: 'Editor',
        brief: 'Synthetic edit for Lead review', deliverable: 'Lead-approved synthetic final',
        submission_kind: 'text', work_weight: 1, review_weight: 1, min_work_days: 1, min_review_days: 1,
        assignee: role('Editor'), reviewers: [{ reviewer: role('Lead'), backup: null }],
      },
    ],
  };
}

export const fixtureIdentities = local => local.productionPhase1 ? productionPhaseOneIdentities : identities;

export function localUat(port = '56420', workerPort = port) {
  const ports = ['56420', '56440'];
  const managedAccess = String(port) === '56540' && String(workerPort) === '56533';
  const productionPhase1 = String(port) === '56940' && String(workerPort) === '56940';
  if (!managedAccess && !productionPhase1 && (!ports.includes(String(port)) || !ports.includes(String(workerPort)))) {
    throw new Error('Use isolated ports 56420 or 56440, database base 56540 with Worker port 56533, or phase-one base 56940.');
  }
  const base = Number(port);
  const origin = `http://${loopback}:${workerPort}`;
  const stateDir = join(root, '.wrangler', `hub-local-${base}`);
  return { base, workerPort: Number(workerPort), inspectorPort: Number(workerPort) + 11, managedAccess,
    productionPhase1,
    origin, supabaseOrigin: `http://${loopback}:${base + 1}`, stateDir,
    projectId: `hhc-production-line-hub-${base}` };
}

export function supabaseConfig({ base, origin, projectId }) {
  return `project_id = "${projectId}"

[api]
port = ${base + 1}

[db]
port = ${base + 2}
shadow_port = ${base + 3}
major_version = 17

[db.seed]
enabled = false

[realtime]
enabled = false

[studio]
enabled = false

[local_smtp]
enabled = false

[analytics]
enabled = false

[edge_runtime]
enabled = false

[auth]
site_url = "${origin}"
enable_signup = false

[auth.email]
enabled = true
enable_confirmations = false
`;
}

export function workerConfig({ projectId, managedAccess, productionPhase1 }) {
  return {
    name: projectId, main: join(root, 'worker-entry.mjs'), compatibility_date: '2026-11-15',
    workers_dev: false, preview_urls: false,
    durable_objects: { bindings: [{ name: 'PLANNER_SYNC', class_name: 'PlannerSyncHub' }] },
    migrations: [{ tag: 'planner-sync-v1', new_sqlite_classes: ['PlannerSyncHub'] }],
    ratelimits: [
      { name: 'SETUP_RATE_LIMIT', namespace_id: '16700501', simple: { limit: 30, period: 60 } },
      { name: 'LOGIN_RATE_LIMIT', namespace_id: '16700503', simple: { limit: 30, period: 60 } },
    ],
    assets: { directory: join(root, 'public'), binding: 'ASSETS', run_worker_first: true },
    vars: {
      APP_ENV: 'UAT', APP_MODULES: 'planner', HUB_SOURCE_API_ENABLED: 'true',
      HUB_UI_ORIGIN: managedAccess ? 'http://localhost:56531' :
        (productionPhase1 ? 'http://127.0.0.2:56960' : 'http://localhost:56419'),
      ACCOUNT_ACTIVATION_ENABLED: 'false',
    },
  };
}

export function supabaseKeys(local, status) {
  if (status.API_URL !== local.supabaseOrigin) throw new Error('Supabase status did not match the isolated loopback API.');
  const publishable = status.PUBLISHABLE_KEY || status.ANON_KEY;
  const service = status.SERVICE_ROLE_KEY || status.SECRET_KEY;
  if (!publishable || !service) throw new Error('Supabase status did not contain the local credentials.');
  return { publishable, service };
}

export function hubBindingsEnv(local, { A, B }) {
  const token = /^[A-Za-z0-9_.-]+$/;
  if (typeof A !== 'string' || typeof B !== 'string' || !token.test(A) || !token.test(B) || A === B) {
    throw new Error('Hub bindings require two distinct local session tokens.');
  }
  const bindings = JSON.stringify({ creative: { token: A }, executive: { token: B } });
  return `HHC_PRODUCTION_ORIGIN=${local.origin}\nHHC_PRODUCTION_BINDINGS_JSON='${bindings}'\n`;
}

async function command(binary, args, { capture = false, env = process.env, label = binary, progress = false, input } = {}) {
  const child = spawn(binary, args, { cwd: root, env, windowsHide: true,
    stdio: capture ? [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] : 'inherit' });
  if (input !== undefined) {
    child.stdin.on('error', () => { /* Surface a failed command through its exit status. */ });
    child.stdin.end(input);
  }
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', bytes => { stdout += bytes; });
  child.stderr?.on('data', bytes => {
    stderr += bytes;
    if (progress) {
      for (const line of String(bytes).split(/\r?\n/)) {
        if (/Pulling from supabase\/|Downloaded newer image|Starting database|Applying migration|Starting containers|Waiting for health/.test(line)) console.log(line);
      }
    }
  });
  const exit = await new Promise((resolveExit, reject) => {
    child.once('error', reject);
    child.once('close', resolveExit);
  });
  if (exit !== 0) {
    const detail = stderr.replace(/(?:sb_(?:publishable|secret)_[\w-]+|eyJ[\w.-]+|[a-f0-9]{64}Aa7!)/g, '[redacted]').trim();
    throw new Error(`${label} exited with ${exit}${detail ? '\n' + detail : ''}`);
  }
  return stdout;
}

function docker(local, args, options) {
  return command('docker', ['--host', local.dockerHost, ...args], { ...options, env: local.dockerEnv });
}

function supabase(local, args, dockerHost = local.dockerHost) {
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error('Run a hub-local command through npm.');
  const env = { ...local.dockerEnv, DOCKER_HOST: dockerHost, SUPABASE_EXPERIMENTAL_STACK: '0' };
  return command(process.execPath, [join(dirname(npm), 'npx-cli.js'), '--yes', `supabase@${cliVersion}`, ...args, '--workdir', local.stateDir], {
    capture: true, label: 'Supabase ' + args[0], progress: args[0] === 'start', env,
  });
}

export function supabaseStartArgs(network) {
  return ['start', '--network-id', network, '-x',
    'imgproxy,mailpit,postgres-meta,studio,edge-runtime,logflare,vector,supavisor,realtime'];
}

async function verifyPublications(local) {
  const names = publishedServices(local).map(service => service.name);
  const data = await docker(local, ['inspect', '--format', '{{json .NetworkSettings.Ports}}', ...names], { capture: true });
  const publications = data.trim().split(/\r?\n/).map(line => JSON.parse(line));
  assertLoopbackPublications(local, publications);
}

async function stopDatabase(local) {
  await supabase(local, ['stop', '--project-id', local.projectId]);
}

async function dockerLoopbackNetwork(local) {
  const network = local.projectId + '-loopback';
  const networks = await docker(local, ['network', 'ls', '--format', '{{.Name}}'], { capture: true });
  const binding = 'com.docker.network.bridge.host_binding_ipv4';
  if (!networks.split(/\r?\n/).includes(network)) {
    await docker(local, ['network', 'create', '--driver', 'bridge', '--opt', binding + '=' + loopback, network], { capture: true });
  }
  const address = await docker(local, ['network', 'inspect', '--format', `{{index .Options "${binding}"}}`, network], { capture: true });
  if (address.trim() !== loopback) throw new Error('The isolated Docker network is missing its loopback default.');
  return network;
}

async function prepare(local) {
  const source = join(root, 'supabase', 'migrations');
  const target = join(local.stateDir, 'supabase', 'migrations');
  const files = (await readdir(source)).filter(name => name.endsWith('.sql')).sort();
  await mkdir(target, { recursive: true });
  const staleFiles = (await readdir(target)).filter(name => name.endsWith('.sql') && !files.includes(name));
  if (staleFiles.length) throw new Error('Isolated migration staging has stale files: ' + staleFiles.join(', '));
  await Promise.all(files.map(name => copyFile(join(source, name), join(target, name))));
  await writeFile(join(local.stateDir, 'supabase', 'config.toml'), supabaseConfig(local));
  await writeFile(join(local.stateDir, 'wrangler.json'), JSON.stringify(workerConfig(local), null, 2));
}

async function assertPortFree(port) {
  const listener = createServer();
  try {
    await new Promise((accept, reject) => {
      listener.once('error', reject);
      listener.listen(port, loopback, accept);
    });
  } catch (error) {
    throw new Error(`Cannot bind local port ${port}; choose the other Hub Local UAT port.`, { cause: error });
  } finally {
    listener.close();
  }
}

export const envPath = (local, filename) => join(local.stateDir, filename + '.env');
export const phaseOneActorsPath = local => join(local.stateDir, 'phase-one-actors.json');
export const readEnv = (filename, absent = {}) => readFile(filename, 'utf8').then(parseEnv).catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return absent;
});
const envText = values => Object.entries(values).map(([key, value]) => `${key}=${JSON.stringify(value)}\n`).join('');
const writeEnv = (filename, values) => writeFile(filename, envText(values), { mode: 0o600 });

async function publishEnv(filename, values, install) {
  const tmp = filename + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(tmp, envText(values), { mode: 0o600, flag: 'wx', flush: true });
    await install(tmp, filename);
  } finally {
    await unlink(tmp).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

async function installWorkerEnv(tmp, filename) {
  // Only one first-time writer installs the complete file. Its peers keep the same file.
  try {
    await link(tmp, filename);
    return;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const desired = await readFile(tmp);
  if (desired.equals(await readFile(filename))) return;
  try {
    await rename(tmp, filename);
  } catch (error) {
    // Windows can deny a competing replacement. Accept only a verified, complete repair.
    if (error.code !== 'EPERM' || !desired.equals(await readFile(filename))) throw error;
  }
}

const secret = () => randomBytes(32).toString('hex');
export const isAccessProvisioningToken = token => typeof token === 'string' && /^[a-f\d]{64}$/i.test(token);
const fixtureUuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function phaseOneActorsHandoff(local, saved) {
  if (!local.productionPhase1) throw new Error('Actor handoff requires the isolated phase-one profile.');
  const actors = {};
  for (const actor of ['LEAD', 'POD', 'FOOTAGE', 'EDITOR']) {
    const identifier = saved[`HUB_LOCAL_${actor}_EMAIL`];
    const password = saved[`HUB_LOCAL_${actor}_PASSWORD`];
    const subjectId = saved[`HUB_LOCAL_${actor}_ID`];
    if (typeof identifier !== 'string' || typeof password !== 'string' || !fixtureUuid.test(subjectId)) {
      throw new Error('Phase-one actor handoff is incomplete.');
    }
    actors[actor.toLowerCase()] = { identifier, password, subjectId };
  }
  return { sourceOrigin: local.origin, actors };
}

const canonicalJson = value => {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalJson(value[key])]));
  }
  return value;
};

const sameJson = (left, right) => JSON.stringify(canonicalJson(left)) === JSON.stringify(canonicalJson(right));

export async function ensurePhaseOneTemplate(rpc) {
  const configuration = phaseOneTemplateConfiguration();
  const catalog = await rpc('uat_workflow_templates', {});
  const templates = Array.isArray(catalog?.templates) ? catalog.templates : [];
  let template = templates.find(item => item.id === phaseOneTemplateId) || templates.find(item =>
    item.config?.name === phaseOneTemplateTitle || item.draft?.name === phaseOneTemplateTitle);
  if (template) {
    const existing = template.release > 0 ? template.config : template.draft;
    if (template.id !== phaseOneTemplateId || !sameJson(existing, configuration)) {
      throw new Error('The isolated phase-one template identity or configuration was changed; refusing to overwrite it.');
    }
    if (template.release > 0) {
      if (template.archived) throw new Error('The isolated phase-one template is archived; refusing to reactivate it.');
      return template;
    }
  } else {
    template = await rpc('uat_workflow_template_write', {
      target_template: phaseOneTemplateId,
      expected_version: 0,
      operation: 'save',
      configuration,
      request_id: randomUUID(),
    });
  }
  return rpc('uat_workflow_template_write', {
    target_template: phaseOneTemplateId,
    expected_version: template.version,
    operation: 'publish',
    configuration: {},
    request_id: randomUUID(),
  });
}

async function phaseOneAdminRpc(local, saved, keys) {
  const response = await fetch(local.supabaseOrigin + '/auth/v1/token?grant_type=password', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { apikey: keys.publishable, 'content-type': 'application/json' },
    body: JSON.stringify({ email: saved.HUB_LOCAL_ADMIN_EMAIL, password: saved.HUB_LOCAL_ADMIN_PASSWORD }),
  });
  if (!response.ok) throw new Error(`Synthetic Admin sign-in returned ${response.status}.`);
  const accessToken = (await response.json()).access_token;
  if (typeof accessToken !== 'string' || !accessToken) throw new Error('Synthetic Admin sign-in did not return a session.');
  return async (name, body) => {
    if (!/^uat_workflow_(?:templates|template_write)$/.test(name)) throw new Error('Unsupported synthetic fixture RPC.');
    const rpcResponse = await fetch(local.supabaseOrigin + '/rest/v1/rpc/' + name, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { apikey: keys.publishable, authorization: 'Bearer ' + accessToken, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!rpcResponse.ok) throw new Error(`Synthetic Admin ${name} returned ${rpcResponse.status}.`);
    return rpcResponse.json();
  };
}

async function canonicalAccessToken(local) {
  const backend = await readEnv(envPath(local, 'access-provisioning'), null);
  if (!backend) return null;
  const token = backend.HHC_PRODUCTION_ACCESS_PROVISIONING_TOKEN;
  if (backend.HHC_PRODUCTION_ACCESS_PROVISIONING_ORIGIN !== local.origin || !isAccessProvisioningToken(token)) {
    throw new Error('The isolated access provisioning handoff is invalid.');
  }
  return token;
}

export async function prepareAccessProvisioning(local, worker, accounts, { install = link, execute } = {}) {
  if (!local.managedAccess) throw new Error('Access provisioning requires the isolated 56540/56533 profile.');
  let token = await canonicalAccessToken(local);
  if (!token) {
    const candidate = isAccessProvisioningToken(worker.ACCESS_PROVISIONING_TOKEN) ? worker.ACCESS_PROVISIONING_TOKEN : secret();
    try {
      // A hard link installs only the complete file and cannot replace another initializer's choice.
      await publishEnv(envPath(local, 'access-provisioning'), {
        HHC_PRODUCTION_ACCESS_PROVISIONING_ORIGIN: local.origin,
        HHC_PRODUCTION_ACCESS_PROVISIONING_TOKEN: candidate,
      }, install);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    token = await canonicalAccessToken(local);
    if (!token) throw new Error('The isolated access provisioning handoff was not installed.');
  }
  await publishEnv(envPath(local, 'worker'), {
    ...worker, ACCESS_PROVISIONING_MANAGED: 'true', ACCESS_PROVISIONING_TOKEN: token,
  }, installWorkerEnv);
  await configureAccessProvisioning(local, accounts, token, { execute });
}

function localPsql(local, input, label) {
  const db = publishedServices(local)[1].name;
  return docker(local, ['exec', '-i', db, 'psql', '-X', '-U', 'supabase_admin', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'],
    { capture: true, input, label });
}

export async function configurePhaseOnePlanner(local, leadId, { execute = localPsql } = {}) {
  if (!local.productionPhase1) throw new Error('Workflow Lead entitlement requires the isolated phase-one profile.');
  if (!fixtureUuid.test(leadId)) throw new Error('Invalid local phase-one Lead identity.');
  const input = `begin;
insert into uat_private.workflow_planner_entitlement(user_id,enabled,source)
values ('${leadId}'::uuid,true,'synthetic-local-inspection')
on conflict (user_id) do nothing;
commit;`;
  await execute(local, input, 'Local phase-one Lead entitlement');
}

export async function configureAccessProvisioning(local, { A, B, ADMIN }, token, { execute = localPsql, verifyOnly = false } = {}) {
  if (!local.managedAccess || !isAccessProvisioningToken(token)) {
    throw new Error('Access provisioning requires isolated state and a valid connector credential.');
  }
  if (![A, B, ADMIN].every(id => fixtureUuid.test(id)) || new Set([A, B, ADMIN]).size !== 3) {
    throw new Error('Invalid local fixture identity for access provisioning.');
  }
  const digest = createHash('sha256').update(token).digest('hex');
  const input = `begin;
set local log_parameter_max_length = 0;
set local log_parameter_max_length_on_error = 0;
create function pg_temp.bootstrap_access_provisioning(creative_id uuid, executive_id uuid, credential_digest text, apply_setup boolean)
returns void language plpgsql set search_path = '' as $provision$
begin
  if apply_setup then
    perform pg_advisory_xact_lock(hashtextextended('uat_account_control',0));
    insert into uat_private.access_provisioning_identity(external_subject, user_id)
      values ('creative', creative_id), ('executive', executive_id)
      on conflict (external_subject) do nothing;
    update uat_private.access_provisioning_config set managed = true, token_digest = credential_digest
      where id and (managed is distinct from true or token_digest is distinct from credential_digest);
  end if;
  if not exists (select 1 from uat_private.access_provisioning_identity where external_subject = 'creative' and user_id = creative_id)
     or not exists (select 1 from uat_private.access_provisioning_identity where external_subject = 'executive' and user_id = executive_id) then
    raise exception 'Local access provisioning fixture mapping mismatch';
  end if;
  if not exists (select 1 from uat_private.access_provisioning_config where id and managed and token_digest = credential_digest) then
    raise exception 'Local access provisioning config is missing or invalid';
  end if;
end;
$provision$;
select pg_temp.bootstrap_access_provisioning($1::uuid, $2::uuid, $3::text, $4::boolean)
\\bind ${A} ${B} ${digest} ${!verifyOnly}
\\g
commit;`;
  try {
    await execute(local, input, 'Local access provisioning');
  } catch {
    throw new Error(verifyOnly
      ? 'Local access provisioning readiness failed. Run hub-local:db for profile 56540/56533 before starting the Worker.'
      : 'Local access provisioning setup failed. Check the isolated migration, fixture mappings and database configuration.');
  }
}

const fixtureAccountIds = saved => ({ A: saved.HUB_LOCAL_A_ID, B: saved.HUB_LOCAL_B_ID, ADMIN: saved.HUB_LOCAL_ADMIN_ID });

async function rotateFixturePasswords(local, accounts) {
  if (!accounts.length) return;
  const credentialCalls = accounts.map(({ id, email, password }) => {
    if (!fixtureUuid.test(id) ||
        !/^hub-uat-(?:a|b|admin|lead|pod|footage|editor)@hamhang\.test$/.test(email) || !/^[a-f0-9]{64}Aa7!$/.test(password)) {
      throw new Error('Refusing to rotate a non-fixture credential.');
    }
    return ['select pg_temp.rotate_fixture_password($1::uuid, $2::text, $3::text)',
      '\\bind ' + [id, email, password].join(' '), '\\g'].join('\n');
  });
  const input = `begin;
set local log_parameter_max_length = 0;
set local log_parameter_max_length_on_error = 0;
create function pg_temp.rotate_fixture_password(account_id uuid, login_email text, new_password text) returns void
language plpgsql set search_path = '' as $rotate$
begin
  perform 1 from auth.users u
  join public.uat_members m on m.user_id = u.id
  where u.id = account_id and u.email = login_email and u.deleted_at is null
  for update of m, u;
  if not found then raise exception 'Local fixture account is missing'; end if;
  insert into uat_private.account_credential(user_id) values (account_id) on conflict do nothing;
  perform uat_private.write_account_password(account_id, new_password);
  update uat_private.account_credential set activation_digest = null, activation_expires_at = null
  where user_id = account_id;
end;
$rotate$;
${credentialCalls.join('\n')}
commit;`;
  await localPsql(local, input, 'Managed fixture password rotation');
}

export async function seedFixtureMembers(local, profiles, call) {
  const path = '/rest/v1/uat_members';
  if (local.managedAccess) {
    const ids = profiles.map(({ user_id }) => user_id);
    if (!ids.every(id => fixtureUuid.test(id))) throw new Error('Invalid local fixture member identity.');
    // The managed member guard runs before PostgreSQL can ignore an insert conflict.
    const existing = await call(path + '?select=user_id&user_id=in.(' + ids.join(',') + ')', 'GET');
    const existingIds = new Set(existing.map(({ user_id }) => user_id));
    profiles = profiles.filter(({ user_id }) => !existingIds.has(user_id));
  }
  if (profiles.length) await call(path + '?on_conflict=user_id', 'POST', profiles, 'resolution=ignore-duplicates,return=minimal');
}

async function seed(local, keys, resetPasswords) {
  async function call(path, method, data, prefer = '') {
    const response = await fetch(local.supabaseOrigin + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { apikey: keys.service, authorization: 'Bearer ' + keys.service, 'content-type': 'application/json',
        prefer },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    if (!response.ok) throw new Error(`Synthetic fixture ${method} ${path.split('?')[0]} returned ${response.status}.`);
    const text = await response.text();
    return text ? JSON.parse(text) : undefined;
  }

  const accountsFile = envPath(local, 'identities');
  const saved = await readEnv(accountsFile);
  const workerFile = envPath(local, 'worker');
  const worker = { ...await readEnv(workerFile), SUPABASE_URL: local.supabaseOrigin, SUPABASE_PUBLISHABLE_KEY: keys.publishable };
  const { users } = await call('/auth/v1/admin/users?per_page=100', 'GET');
  const profiles = [];
  const rotations = [];
  const localIdentities = fixtureIdentities(local);
  for (const { prefix, ...profile } of localIdentities) {
    const email = 'hub-uat-' + prefix.toLowerCase() + '@hamhang.test';
    const account = users.find(user => user.email === email);
    const passwordKey = `HUB_LOCAL_${prefix}_PASSWORD`;
    const idKey = `HUB_LOCAL_${prefix}_ID`;
    const rotate = resetPasswords || !saved[passwordKey] || saved[idKey] !== account?.id;
    const password = rotate ? secret() + 'Aa7!' : saved[passwordKey];
    const body = { email, password, email_confirm: true };
    let user = account;
    if (!account) user = await call('/auth/v1/admin/users', 'POST', body);
    else if (rotate) rotations.push({ id: user.id, email, password });
    Object.assign(saved, { [passwordKey]: password, [`HUB_LOCAL_${prefix}_EMAIL`]: email, [idKey]: user.id });
    const tabs = profile.system_role === 'admin' ? ['l', 'c', 's', 'd', 'w', 'e', 'ec', 'k', 'tm'] : ['w', 'c', 'd'];
    profiles.push({ user_id: user.id, department: 'Production Local UAT', planner_tabs: tabs, ...profile });
  }
  await seedFixtureMembers(local, profiles, call);
  await rotateFixturePasswords(local, rotations);
  if (local.productionPhase1) {
    await configurePhaseOnePlanner(local, profiles.find(profile => profile.username === 'hub-uat-lead').user_id);
    await ensurePhaseOneTemplate(await phaseOneAdminRpc(local, saved, keys));
  }
  await writeEnv(accountsFile, saved);
  if (local.productionPhase1) {
    await writeFile(phaseOneActorsPath(local), JSON.stringify(phaseOneActorsHandoff(local, saved), null, 2) + '\n', { mode: 0o600 });
  }
  if (local.managedAccess) {
    await prepareAccessProvisioning(local, worker, fixtureAccountIds(saved));
  } else {
    await writeEnv(workerFile, worker);
  }
  console.log((resetPasswords ? `Reset all ${localIdentities.length} synthetic account passwords. ` : '') +
    'Synthetic email accounts and Worker credentials are in ' + local.stateDir);
}

async function database(local, resetPasswords = false) {
  let status;
  try {
    status = await supabase(local, ['status', '-o', 'json']);
  } catch { /* Start this project when the CLI reports it stopped. */ }
  if (status) {
    try {
      await verifyPublications(local);
    } catch {
      console.log('Recreating isolated Supabase containers with explicit loopback ports; volumes are preserved.');
      await stopDatabase(local);
      status = null;
    }
  }
  if (!status) {
    await Promise.all([local.base + 1, local.base + 2].map(assertPortFree));
    console.log('Starting isolated Supabase ' + local.projectId + ' at ' + local.supabaseOrigin);
    const network = await dockerLoopbackNetwork(local);
    try {
      await withLoopbackDocker(local, local.dockerHost, host => supabase(local, supabaseStartArgs(network), host));
      await verifyPublications(local);
    } catch (error) {
      await stopDatabase(local);
      throw error;
    }
    status = await supabase(local, ['status', '-o', 'json']);
  }
  const keys = supabaseKeys(local, JSON.parse(status));
  await supabase(local, ['db', 'push', '--include-all', '--skip-vault']);
  await seed(local, keys, resetPasswords);
}

async function serve(local) {
  await Promise.all([local.workerPort, local.inspectorPort].map(assertPortFree));
  await verifyPublications(local);
  const credentials = await readEnv(envPath(local, 'worker'));
  if (credentials.SUPABASE_URL !== local.supabaseOrigin || !credentials.SUPABASE_PUBLISHABLE_KEY) {
    throw new Error('Run hub-local:db before starting the Worker.');
  }
  if (local.managedAccess) {
    const token = await canonicalAccessToken(local);
    if (!token || credentials.ACCESS_PROVISIONING_MANAGED !== 'true' || credentials.ACCESS_PROVISIONING_TOKEN !== token) {
      throw new Error('Run hub-local:db to configure managed access provisioning before starting the Worker.');
    }
    await configureAccessProvisioning(local, fixtureAccountIds(await readEnv(envPath(local, 'identities'))), token, { verifyOnly: true });
  } else if (credentials.ACCESS_PROVISIONING_MANAGED === 'true') {
    throw new Error('Managed access provisioning requires the isolated 56540/56533 profile.');
  }
  const env = { ...local.dockerEnv, WRANGLER_SEND_METRICS: 'false' };
  if (local.managedAccess) {
    env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV = 'true';
    env.CLOUDFLARE_INCLUDE_PROCESS_ENV = 'false';
  }
  const wrangler = join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  await command(process.execPath, [wrangler, 'dev', '--config', join(local.stateDir, 'wrangler.json'), '--local',
    '--ip', loopback, '--port', String(local.workerPort), '--inspector-port', String(local.inspectorPort),
    '--env-file', envPath(local, 'worker'), '--persist-to', join(local.stateDir, 'worker-state')], { env });
}

function inspectDockerContext(context, env) {
  const args = ['context', 'inspect', '--format', '{{(index .Endpoints "docker").Host}}'];
  if (context) args.push('--', context);
  return command('docker', args, { capture: true, env });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const settings = localUat(process.env.HHC_HUB_LOCAL_PORT, process.env.HHC_HUB_LOCAL_WORKER_PORT);
  const action = process.argv[2] ?? 'start';
  if (!['prepare', 'db', 'worker', 'start', 'stop-db', 'reset-passwords'].includes(action)) throw new Error('Invalid Hub Local UAT command.');
  if (action === 'prepare') await prepare(settings);
  else await withLocalDocker(process.env, inspectDockerContext, async (dockerHost, dockerEnv) => {
    const local = { ...settings, dockerHost, dockerEnv };
    if (action === 'start') await assertPortFree(local.workerPort);
    if (action !== 'stop-db') await prepare(local);
    if (action === 'stop-db') await stopDatabase(local);
    if (['db', 'start', 'reset-passwords'].includes(action)) await database(local, action === 'reset-passwords');
    if (['worker', 'start'].includes(action)) await serve(local);
  });
}
