import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const loopback = '127.0.0.1';
const cliVersion = '3.1.0';
const identities = [
  { prefix: 'A', username: 'hub-uat-a', full_name: 'Hub UAT User A', system_role: 'user', planner_role: 'team', planner_person_id: 'hub-uat-a' },
  { prefix: 'B', username: 'hub-uat-b', full_name: 'Hub UAT User B', system_role: 'user', planner_role: 'team', planner_person_id: 'hub-uat-b' },
  { prefix: 'ADMIN', username: 'admin', full_name: 'Hub UAT Admin', system_role: 'admin', planner_role: 'admin', planner_person_id: null },
];

export function localUat(port = '56420', workerPort = port) {
  const ports = ['56420', '56440'];
  if (!ports.includes(String(port)) || !ports.includes(String(workerPort))) {
    throw new Error('Use the isolated ports 56420 or 56440.');
  }
  const base = Number(port);
  const origin = `http://${loopback}:${workerPort}`;
  const stateDir = join(root, '.wrangler', `hub-local-${base}`);
  return { base, workerPort: Number(workerPort), origin, supabaseOrigin: `http://${loopback}:${base + 1}`, stateDir,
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

export function workerConfig({ projectId }) {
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
      APP_ENV: 'UAT', APP_MODULES: 'planner', HUB_SOURCE_API_ENABLED: 'true', HUB_UI_ORIGIN: 'http://localhost:56419',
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

async function command(binary, args, { capture = false, env = process.env, label = binary, progress = false } = {}) {
  const child = spawn(binary, args, { cwd: root, env, windowsHide: true, stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit' });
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
    const detail = stderr.replace(/(?:sb_(?:publishable|secret)_[\w-]+|eyJ[\w.-]+)/g, '[redacted]').trim();
    throw new Error(`${label} exited with ${exit}${detail ? '\n' + detail : ''}`);
  }
  return stdout;
}

function supabase(local, args) {
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error('Run a hub-local command through npm.');
  return command(process.execPath, [join(dirname(npm), 'npx-cli.js'), '--yes', `supabase@${cliVersion}`, ...args, '--workdir', local.stateDir], {
    capture: true, label: 'Supabase ' + args[0], progress: args[0] === 'start',
  });
}

async function dockerLoopbackNetwork(local) {
  const network = local.projectId + '-loopback';
  const networks = await command('docker', ['network', 'ls', '--format', '{{.Name}}'], { capture: true });
  const binding = 'com.docker.network.bridge.host_binding_ipv4';
  if (!networks.split(/\r?\n/).includes(network)) {
    await command('docker', ['network', 'create', '--driver', 'bridge', '--opt', binding + '=' + loopback, network], { capture: true });
  }
  const address = await command('docker', ['network', 'inspect', '--format', `{{index .Options "${binding}"}}`, network], { capture: true });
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
const readEnv = filename => readFile(filename, 'utf8').then(parseEnv).catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return {};
});
const writeEnv = (filename, values) => writeFile(filename, Object.entries(values).map(([key, value]) => `${key}=${JSON.stringify(value)}\n`).join(''), { mode: 0o600 });
const secret = () => randomBytes(32).toString('hex');

async function seed(local, keys, resetPasswords) {
  async function call(path, method, data) {
    const response = await fetch(local.supabaseOrigin + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { apikey: keys.service, authorization: 'Bearer ' + keys.service, 'content-type': 'application/json',
        prefer: 'resolution=merge-duplicates,return=minimal' },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    if (!response.ok) throw new Error(`Synthetic fixture ${method} ${path.split('?')[0]} returned ${response.status}: ${(await response.text()).slice(0, 250)}`);
    const text = await response.text();
    return text ? JSON.parse(text) : undefined;
  }

  const accountsFile = envPath(local, 'identities');
  const saved = await readEnv(accountsFile);
  const workerFile = envPath(local, 'worker');
  const worker = await readEnv(workerFile);
  const { users } = await call('/auth/v1/admin/users?per_page=100', 'GET');
  const profiles = [];
  for (const { prefix, ...profile } of identities) {
    const email = 'hub-uat-' + prefix.toLowerCase() + '@hamhang.test';
    const account = users.find(user => user.email === email);
    const passwordKey = `HUB_LOCAL_${prefix}_PASSWORD`;
    const idKey = `HUB_LOCAL_${prefix}_ID`;
    const password = (resetPasswords ? '' : saved[passwordKey]) || secret() + 'Aa7!';
    const body = { email, password, email_confirm: true };
    let user = account;
    if (!account) user = await call('/auth/v1/admin/users', 'POST', body);
    else if (resetPasswords || !saved[passwordKey] || saved[idKey] !== account.id) {
      user = await call('/auth/v1/admin/users/' + account.id, 'PUT', body);
    }
    Object.assign(saved, { [passwordKey]: password, [`HUB_LOCAL_${prefix}_EMAIL`]: email, [idKey]: user.id });
    await writeEnv(accountsFile, saved);
    const tabs = profile.system_role === 'admin' ? ['l', 'c', 's', 'd', 'w', 'e', 'ec', 'k', 'tm'] : ['w', 'c', 'd'];
    profiles.push({ user_id: user.id, department: 'Production Local UAT', planner_tabs: tabs, ...profile });
  }
  await call('/rest/v1/uat_members?on_conflict=user_id', 'POST', profiles);
  await writeEnv(workerFile, { ...worker, SUPABASE_URL: local.supabaseOrigin, SUPABASE_PUBLISHABLE_KEY: keys.publishable });
  console.log((resetPasswords ? 'Reset all three synthetic account passwords. ' : '') +
    'Synthetic email accounts and Worker credentials are in ' + local.stateDir);
}

async function database(local, resetPasswords = false) {
  let status;
  try {
    status = await supabase(local, ['status', '-o', 'json']);
  } catch {
    await Promise.all([local.base + 1, local.base + 2].map(assertPortFree));
    console.log('Starting isolated Supabase ' + local.projectId + ' at ' + local.supabaseOrigin);
    const network = await dockerLoopbackNetwork(local);
    await supabase(local, ['start', '--network-id', network, '-x', 'imgproxy,mailpit,postgres-meta,studio,edge-runtime,logflare,vector,supavisor']);
    status = await supabase(local, ['status', '-o', 'json']);
  }
  const keys = supabaseKeys(local, JSON.parse(status));
  await supabase(local, ['db', 'push', '--include-all', '--skip-vault']);
  await seed(local, keys, resetPasswords);
}

async function serve(local) {
  await Promise.all([local.workerPort, local.workerPort + 11].map(assertPortFree));
  const credentials = await readEnv(envPath(local, 'worker'));
  if (credentials.SUPABASE_URL !== local.supabaseOrigin || !credentials.SUPABASE_PUBLISHABLE_KEY) {
    throw new Error('Run hub-local:db before starting the Worker.');
  }
  const wrangler = join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  await command(process.execPath, [wrangler, 'dev', '--config', join(local.stateDir, 'wrangler.json'), '--local',
    '--ip', loopback, '--port', String(local.workerPort), '--inspector-port', String(local.workerPort + 11),
    '--env-file', envPath(local, 'worker'), '--persist-to', join(local.stateDir, 'worker-state')],
  { env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const local = localUat(process.env.HHC_HUB_LOCAL_PORT, process.env.HHC_HUB_LOCAL_WORKER_PORT);
  const action = process.argv[2] ?? 'start';
  if (!['prepare', 'db', 'worker', 'start', 'stop-db', 'reset-passwords'].includes(action)) throw new Error('Invalid Hub Local UAT command.');
  if (action === 'start') await assertPortFree(local.workerPort);
  if (action !== 'stop-db') await prepare(local);
  if (action === 'stop-db') await supabase(local, ['stop', '--project-id', local.projectId]);
  if (['db', 'start', 'reset-passwords'].includes(action)) await database(local, action === 'reset-passwords');
  if (['worker', 'start'].includes(action)) await serve(local);
}
