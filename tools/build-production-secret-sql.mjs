import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const key = process.env.SETUP_WORKER_KEY ?? '';
if (!/^[a-f0-9]{64}$/.test(key)) {
  throw new Error('SETUP_WORKER_KEY must be exactly 64 lowercase hexadecimal characters');
}

if (process.argv.length > 2) throw new Error('output arguments are not supported');
const output = resolve('.release-build/production-setup-worker.sql');
const digest = createHash('sha256').update(key).digest('hex');
const sql = `begin;

insert into uat_private.account_setup_worker(id, key_digest, employee_pin_enabled)
values (true, '${digest}', false)
on conflict (id) do update
set key_digest = excluded.key_digest,
    employee_pin_enabled = false;

commit;
`;

await mkdir(dirname(output), { recursive: true });
await writeFile(output, sql, { encoding: 'utf8', mode: 0o600 });
console.log(JSON.stringify({ output, containsSecret: false }));
