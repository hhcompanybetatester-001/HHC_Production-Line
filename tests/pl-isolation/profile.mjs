// Offline gate for the development branch. No deployment client or network access.
import { isDeepStrictEqual as same } from 'node:util';
import { check } from './check.mjs';

const schema = 'node_modules/wrangler/config-schema.json';
const common = {
  $schema: schema,
  main: 'worker-entry.mjs',
  durable_objects: { bindings: [{ name: 'PLANNER_SYNC', class_name: 'PlannerSyncHub' }] },
  migrations: [{ tag: 'planner-sync-v1', new_sqlite_classes: ['PlannerSyncHub'] }],
  assets: { directory: './public', binding: 'ASSETS', run_worker_first: true }
};
const baseKeys = [...Object.keys(common), 'compatibility_date', 'account_id', 'name',
  'workers_dev', 'preview_urls', 'triggers', 'vars', 'ratelimits'];
const prodKeys = [...baseKeys, 'compatibility_flags', 'services', 'secrets', 'observability', 'upload_source_maps'];
const prodOrigins = ['SUPABASE_URL', 'REVIEW_MEDIA_AGENT_ORIGIN', 'HUB_SSO_SOURCE_ORIGIN', 'HUB_SSO_HUB_ORIGIN'];
const prodVars = [...prodOrigins, 'APP_ENV', 'APP_MODULES', 'BRIEF_DRIVE_FOLDER_URL', 'WORKFLOWS_ENABLED',
  'REVIEW_ENABLED', 'HUB_SOURCE_API_ENABLED', 'HUB_ENTRY_API_ENABLED', 'HUB_SSO_ENABLED', 'HUB_SSO_CLIENT_ID',
  'ACCESS_PROVISIONING_MANAGED', 'ACCOUNT_ACTIVATION_ENABLED'];
const destinations = ['SUPABASE_URL', 'REVIEW_MEDIA_AGENT_ORIGIN', 'GOOGLE_CALENDAR_ORIGIN'];
const rateNames = ['SETUP_RATE_LIMIT','LOGIN_RATE_LIMIT'];
const obj = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const only = (x, keys) => obj(x) && Object.keys(x).every(k => keys.includes(k));
const valid = (s, re) => typeof s === 'string' && re.test(s);
const account = s => valid(s, /^[0-9a-f]{32}$/);
const worker = s => valid(s, /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/);
function host(value, origin = true) {
  if (typeof value !== 'string') return null;
  try {
    const u = new URL(value);
    if (u.protocol !== 'https:' || u.username || u.password || u.hostname.endsWith('.') ||
        (origin && u.origin !== value)) return null;
    return u.hostname;
  } catch { return null; }
}
function rates(list) {
  if (!Array.isArray(list) || list.length !== rateNames.length) return null;
  const ids = {};
  for (const r of list) {
    if (!only(r, ['name', 'simple', 'namespace_id']) || !rateNames.includes(r.name) ||
        !same(r.simple, { limit: 30, period: 60 }) || !valid(r.namespace_id, /^[1-9][0-9]*$/)) return null;
    ids[r.name] = r.namespace_id;
  }
  return new Set(Object.values(ids)).size === rateNames.length ? ids : null;
}

// This narrower PL profile is mandatory at the entry point, even if the generic identity check passes.
export function inspectPlanner(u, p, approval) {
  if (![u, p, approval].every(obj)) return ['invalid_input'];
  const errors = new Set();
  const deny = reason => errors.add(reason);
  const prodRates = rates(p.ratelimits);
  const uatRates = rates(u.ratelimits);
  const reference = prodOrigins.map(k => host(p.vars?.[k]));
  reference.push(host(p.vars?.BRIEF_DRIVE_FOLDER_URL, false));
  if (!only(p, prodKeys) || !worker(p.name) || !account(p.account_id) ||
      !only(p.vars, prodVars) || p.vars.APP_ENV !== 'PROD' || p.vars.APP_MODULES !== 'planner' ||
      !prodRates || reference.includes(null) ||
      !Array.isArray(p.services) || p.services.length !== 1 ||
      !only(p.services[0], ['binding','service']) || p.services[0].binding !== 'HUB_SSO_SERVICE' ||
      !worker(p.services[0].service) || !only(p.secrets, ['required']) ||
      !Array.isArray(p.secrets.required) || !p.secrets.required.length ||
      !p.secrets.required.every(k => valid(k, /^[A-Z][A-Z0-9_]*$/))) deny('invalid_prod_reference');
  if (!only(u, baseKeys)) deny('unsupported_config_or_binding');
  if (!only(approval, ['enabled','account_id','name','destinations','rate_namespaces']) ||
      !only(approval.destinations, destinations) || !only(approval.rate_namespaces, rateNames))
    deny('approval_incomplete');
  if (!worker(u.name) || !account(u.account_id)) deny('explicit_identity_required');
  if (u.name === p.services?.[0]?.service) deny('service_name_collision');
  if (u.compatibility_date !== '2026-11-15') deny('unreviewed_compatibility');
  for (const [key, expected] of Object.entries(common)) {
    if (!same(u[key], expected) || !same(p[key], expected)) deny('unexpected_' + key);
  }
  if (u.triggers !== undefined && !same(u.triggers, { crons: [] })) deny('trigger_enabled');
  if (!only(u.vars, ['APP_ENV', 'APP_MODULES', ...destinations]) || u.vars.APP_MODULES !== 'planner')
    deny('unsupported_var_or_module');
  for (const key of destinations) {
    const v = u.vars?.[key];
    // A missing value on both sides cannot confirm an isolated destination.
    // A match checks configuration only. It never authorizes external sync.
    const h = host(v);
    if (!h || h !== host(approval.destinations?.[key]) || v !== approval.destinations?.[key] ||
        reference.includes(h) || h.startsWith(p.name + '.') || h.startsWith(p.services?.[0]?.service + '.'))
      deny('destination_unapproved:' + key);
  }
  if (!uatRates || !same(approval.rate_namespaces, uatRates)) deny('unapproved_rate_mapping');
  // Project fully validated records onto the generic identity / exposure / namespace checks.
  const identity = ({name, account_id, workers_dev, preview_urls, vars}, ids) => ({
    name, account_id, workers_dev, preview_urls, vars: { APP_ENV: vars?.APP_ENV },
    ratelimits: Object.values(ids ?? {}).map(namespace_id => ({namespace_id}))
  });
  for (const code of check(identity(u, uatRates), identity(p, prodRates), {
    ...approval, rate_namespaces: Object.values(approval.rate_namespaces ?? {})
  })) deny(code);
  return [...errors];
}

export function parseConfig(text) {
  // A canonical JSON token round trip catches duplicate keys, even with escaped names.
  const parsed = JSON.parse(text);
  const compact = text.replace(/"(?:\\.|[^"\\])*"|\s+/g, token => token.startsWith('"') ? token : '');
  if (JSON.stringify(parsed) !== compact) throw new Error('noncanonical_json');
  return parsed;
}
export async function preflight(args, load) {
  if (args.length && !same(args, ['--install'])) return ['unexpected_arguments'];
  const failures = [];
  try {
    const files = ['../../wrangler.planner-uat.jsonc', '../../wrangler.production.jsonc', './approval.example.json'];
    const data = await Promise.all(files.map(async f => parseConfig(await load(new URL(f, import.meta.url), 'utf8'))));
    failures.push(...inspectPlanner(...data));
  } catch { failures.push('configuration_unreadable'); }
  // A test manifest is never release authorization, including an edited example.
  if (args.length) failures.push('release_not_authorized');
  return failures;
}
