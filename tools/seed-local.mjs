import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { mergeEnvFile } from './dev-vars.mjs';

const origin = process.env.UAT_LOCAL_URL || 'http://127.0.0.1:55321';
const key = process.env.UAT_LOCAL_SERVICE_ROLE;
if (origin !== 'http://127.0.0.1:55321' || !key || !process.env.UAT_LOCAL_PUBLISHABLE_KEY) {
  throw new Error('Use the Hamhang local Supabase keys on port 55321.');
}
const credentials = new URL('../uat-accounts.local.txt', import.meta.url);
const accounts = [
  { email: 'planner-admin@hamhang.test', username: 'admin', system_role: 'admin', full_name: 'ผู้ดูแลแพลน UAT', department: 'Production', planner_role: 'admin' },
  { email: 'purchase@hamhang.test', username: 'team-uat', full_name: 'ทีมงาน UAT / จัดซื้อ', department: 'จัดซื้อ', planner_role: 'team', planner_person_id: 'team-uat', cash_role: 'requester' },
  { email: 'hr@hamhang.test', username: 'hr', full_name: 'ผู้ตรวจ UAT', department: 'HR', cash_role: 'reviewer' },
  { email: 'accounting@hamhang.test', username: 'accounting', full_name: 'ผู้จ่าย UAT', department: 'บัญชี', cash_role: 'accounting' }
];

async function call(path, method = 'GET', data, prefer = '') {
  const response = await fetch(origin + path, {
    method,
    headers: { apikey: key, authorization: 'Bearer ' + key, 'content-type': 'application/json', prefer },
    body: data === undefined ? undefined : JSON.stringify(data)
  });
  if (!response.ok) throw new Error(path + ' ' + response.status + ' ' + (await response.text()).slice(0, 240));
  return response.status === 204 || response.headers.get('content-length') === '0' ? null : response.json();
}

const prior = await readFile(credentials, 'utf8').catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return '';
});
const oldPasswords = new Map(prior.split(/\r?\n/).map(line => line.split('\t')));
const { users } = await call('/auth/v1/admin/users?per_page=100');
const profiles = [];
const records = [];

for (const { email, ...profile } of accounts) {
  const password = oldPasswords.get(email) || randomBytes(16).toString('base64url') + 'Aa7!';
  const existing = users.find(candidate => candidate.email === email);
  const account = existing
    ? await call('/auth/v1/admin/users/' + existing.id, 'PUT', { password, email_confirm: true })
    : await call('/auth/v1/admin/users', 'POST', { email, password, email_confirm: true });
  profiles.push({ user_id: account.id, system_role: 'user', planner_role: 'none', planner_person_id: null, cash_role: 'none', ...profile });
  records.push([email, password, profile.department].join('\t'));
}

await call('/rest/v1/uat_members?on_conflict=user_id', 'POST', profiles, 'resolution=merge-duplicates,return=minimal');
const [planner] = await call('/rest/v1/uat_planner?select=version,state');
if (planner.version === 0 && !planner.state.t.length) {
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Bangkok', dateStyle: 'short' }).format(new Date());
  const state = {
    ...planner.state,
    pp: [{ id: 'team-uat', n: 'ทีมงาน UAT', c: '#7c3aed' }],
    t: [{
      id: 'sample-clip', n: 'คลิปตัวอย่าง UAT', c: '#7c3aed', st: 'วางแผน',
      chs: ['yt'], d: [], dt: [today], note: 'ข้อมูลสมมติ', from: today, to: '',
      f: 'w', md: [], done: 0, tags: ['ทดสอบ'], eh: 2, ded: ['team-uat']
    }]
  };
  await call('/rest/v1/uat_planner?id=eq.true&version=eq.0', 'PATCH', { state }, 'return=minimal');
}
await writeFile(credentials, records.join('\n') + '\n', { mode: 0o600 });
const devVars = new URL('../.dev.vars', import.meta.url);
const currentDevVars = await readFile(devVars, 'utf8').catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return '';
});
await writeFile(devVars, mergeEnvFile(currentDevVars, {
  SUPABASE_URL: origin,
  SUPABASE_PUBLISHABLE_KEY: process.env.UAT_LOCAL_PUBLISHABLE_KEY,
}), { mode: 0o600 });
console.log('Created or refreshed four local test accounts. See uat-accounts.local.txt.');

