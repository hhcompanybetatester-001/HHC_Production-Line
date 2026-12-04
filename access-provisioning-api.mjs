const prefix = '/api/access-provisioning';
const identityPrefix = prefix + '/identities/';
const maximumCommandBytes = 64 * 1024;
const maximumSourceBytes = 64 * 1024;
const commandFields = ['type', 'externalSubject', 'role', 'expectedVersion'];
const versionPattern = /^[\x20-\x7e]{1,80}$/;
const idempotencyPattern = /^[A-Za-z0-9._:-]{16,128}$/;
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const catalog = {
  applicationId: 'production',
  assignmentModel: 'multi_entitlement',
  capabilities: ['read_actual', 'assign_role', 'revoke_role', 'managed_mode_enforced'],
  entitlements: [
    { key: 'access', label: 'เข้าใช้ Production Line', risk: 'sensitive' },
    { key: 'co_admin', label: 'ผู้ดูแลร่วม Production Line', risk: 'privileged' },
    { key: 'planner_access', label: 'เข้าใช้ Planner', risk: 'sensitive' },
    { key: 'workflow_planner', label: 'สร้าง Workflow ผ่านคำขอ Creator', risk: 'sensitive' },
    { key: 'planner_admin', label: 'ผู้ดูแล Planner', risk: 'privileged' },
    { key: 'assign_tasks', label: 'มอบหมายงานทั่วไป', risk: 'sensitive' },
    { key: 'planner_tab_l', label: 'Planner · รายการ', risk: 'standard' },
    { key: 'planner_tab_c', label: 'Planner · ปฏิทิน', risk: 'standard' },
    { key: 'planner_tab_s', label: 'Planner · สรุปรายเดือน', risk: 'standard' },
    { key: 'planner_tab_d', label: 'Planner · เสร็จแล้ว', risk: 'standard' },
    { key: 'planner_tab_w', label: 'Planner · วางแผนงาน / Workflow / Review', risk: 'sensitive' },
    { key: 'planner_tab_e', label: 'Planner · แพลนงานตัด', risk: 'sensitive' },
    { key: 'planner_tab_ec', label: 'Planner · แพลนงานตัด (ปฏิทิน)', risk: 'sensitive' },
    { key: 'planner_tab_k', label: 'Planner · KPI ทีมงาน', risk: 'sensitive' },
    { key: 'planner_tab_tm', label: 'Planner · ทีมงานทั้งหมด', risk: 'sensitive' },
  ],
};
const roles = new Set(catalog.entitlements.map(({ key }) => key));
// Creator writes require the separate signed approval path; the existing
// token-only five-argument connector may observe but never mutate this role.
const commandRoles = new Set([...roles].filter(role => role !== 'workflow_planner'));

class ProvisioningFailure extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
  }
}

function json(value, status = 200, extras = {}) {
  return Response.json(value, {
    status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extras },
  });
}

function unavailable() {
  return new ProvisioningFailure(503, 'access_provisioning_unavailable');
}

async function secretsMatch(provided, expected) {
  const encoder = new TextEncoder();
  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(provided)),
    crypto.subtle.digest('SHA-256', encoder.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(providedHash, expectedHash);
}

function validSubject(subject) {
  return typeof subject === 'string' && subject.length > 0 && subject.length <= 320 && subject !== '.' && subject !== '..' &&
    [...subject].length <= 160 && subject.isWellFormed() && subject.trim() === subject && !/[\/\p{Cc}]/u.test(subject);
}

function decodeSubject(segment) {
  try {
    const subject = decodeURIComponent(segment);
    if (validSubject(subject) && encodeURIComponent(subject) === segment) return subject;
  } catch { /* Malformed percent-encoding has the same response as a noncanonical subject. */ }
  throw new ProvisioningFailure(422, 'invalid_external_subject');
}

function validVersion(version) {
  return typeof version === 'string' && versionPattern.test(version);
}

async function readUtf8(message, maximum, readBody) {
  const bytes = await readBody(message, maximum);
  return new TextDecoder('utf-8', { fatal: true }).decode(await bytes.arrayBuffer());
}

async function parseCommand(request, readBody) {
  let input;
  let source;
  try {
    source = await readUtf8(request, maximumCommandBytes, readBody);
    input = JSON.parse(source);
  } catch (error) {
    if (error?.status === 413) throw new ProvisioningFailure(413, 'body_too_large');
    throw new ProvisioningFailure(422, 'invalid_command');
  }
  if (!input || typeof input !== 'object' || Object.keys(input).length !== commandFields.length ||
      !commandFields.every(field => Object.hasOwn(input, field)) ||
      !['assign_role', 'revoke_role'].includes(input.type) || !validSubject(input.externalSubject) ||
      !commandRoles.has(input.role) || !validVersion(input.expectedVersion)) {
    throw new ProvisioningFailure(422, 'invalid_command');
  }
  // JSON.parse collapses duplicate keys. Count the keys in the original command, including escaped names.
  const properties = [...source.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/g)].filter(match => match[1]);
  if (properties.length !== commandFields.length) throw new ProvisioningFailure(422, 'invalid_command');
  return input;
}

async function rejectGetBody(request, readBody) {
  if (!request.body && !(Number(request.headers.get('content-length')) > 0)) return;
  try {
    await readBody(request, 0);
  } catch {
    throw new ProvisioningFailure(422, 'unexpected_body');
  }
}

export function isAccessProvisioningApi(pathname) {
  return pathname === prefix || pathname.startsWith(prefix + '/');
}

export function accessProvisioningDatabase(call, readBody) {
  if (!call) return null;
  async function rpc(operation, payload, token) {
    const upstream = await call('access_provisioning_' + operation, payload, token);
    const result = JSON.parse(await readUtf8(upstream, maximumSourceBytes, readBody));
    if (upstream.ok) return result;
    if (operation === 'status') throw unavailable();
    // Only registered database failures can set the public status or error code.
    if (result?.code === 'PT404') throw new ProvisioningFailure(404, 'identity_not_found');
    if (result?.code === 'PT403') throw new ProvisioningFailure(403, 'identity_forbidden');
    if (result?.code === 'PT409') throw new ProvisioningFailure(409, 'access_provisioning_conflict');
    if (result?.code === 'PT422') {
      const error = result.message === 'entitlement_inherited' ? 'entitlement_inherited' : 'command_rejected';
      throw new ProvisioningFailure(422, error);
    }
    throw unavailable();
  }
  return {
    status: token => rpc('status', {}, token),
    identity: (token, subject) => rpc('identity', { external_subject: subject }, token),
    command: (token, input, idempotencyKey) => rpc('command', {
      command_type: input.type, external_subject: input.externalSubject, entitlement_key: input.role,
      expected_version: input.expectedVersion, idempotency_key: idempotencyKey,
    }, token),
  };
}

export async function accessProvisioningApi(request, env, { pathname, database, readBody, disconnect }) {
  try {
    const expected = env.ACCESS_PROVISIONING_TOKEN;
    if (env.ACCESS_PROVISIONING_MANAGED !== 'true' || typeof expected !== 'string' || !expected) throw unavailable();
    const token = /^Bearer ([A-Za-z\d._~+\/-]+=*)$/i.exec(request.headers.get('authorization') || '')?.[1];
    if (!token || !(await secretsMatch(token, expected))) {
      return json({ error: 'access_provisioning_unauthorized' }, 401, { 'www-authenticate': 'Bearer' });
    }
    if (!database) throw unavailable();

    const isCatalog = pathname === prefix + '/catalog';
    const isIdentity = pathname === prefix + '/identities' || pathname.startsWith(identityPrefix);
    const isCommand = pathname === prefix + '/commands';
    if (!isCatalog && !isIdentity && !isCommand) return json({ error: 'not_found' }, 404);
    const allowed = isCommand ? 'POST' : 'GET';
    if (request.method !== allowed) return json({ error: 'method_not_allowed' }, 405, { allow: allowed });

    if (isCommand) {
      const idempotencyKey = request.headers.get('idempotency-key') || '';
      if (!idempotencyPattern.test(idempotencyKey)) throw new ProvisioningFailure(422, 'invalid_idempotency_key');
      const input = await parseCommand(request, readBody);
      const result = await database.command(token, input, idempotencyKey);
      if (!['applied', 'already_applied'].includes(result?.outcome) || typeof result.receiptId !== 'string' ||
          !uuid.test(result.receiptId) || !validVersion(result.sourceVersion)) throw unavailable();
      const { outcome, receiptId, sourceVersion, changed, disconnectUserId } = result;
      if (changed === true && typeof disconnectUserId === 'string' && uuid.test(disconnectUserId)) {
        await disconnect(disconnectUserId);
      }
      return json({ outcome, receiptId, sourceVersion });
    }

    await rejectGetBody(request, readBody);
    if (isCatalog) {
      const result = await database.status(token);
      if (result?.managed !== true) throw unavailable();
      return json(catalog);
    }
    const subject = decodeSubject(pathname.slice(identityPrefix.length));
    const result = await database.identity(token, subject);
    const entitlements = result?.entitlements;
    if (result?.outcome !== 'applied' || !Array.isArray(entitlements) || entitlements.length > roles.size ||
        new Set(entitlements).size !== entitlements.length || !entitlements.every(role => roles.has(role)) ||
        !validVersion(result.sourceVersion)) throw unavailable();
    return json({ outcome: 'applied', entitlements, sourceVersion: result.sourceVersion });
  } catch (error) {
    const failure = error instanceof ProvisioningFailure ? error : unavailable();
    return json({ error: failure.message }, failure.status);
  }
}
