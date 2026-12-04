import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

// Static source guard only. Signed authority, SQL execution, RLS, ownership,
// concurrency and receipt reconciliation require separate native PG proof.
const sql=await readFile(new URL('../release/production/sql/20261204120000_workflow_planner_managed.sql',import.meta.url),'utf8');
const source=sql.slice(sql.indexOf('create function uat_private.pl_creator_signed_command('));
const position=(text)=>{const index=source.indexOf(text);assert.notEqual(index,-1,'missing source marker: '+text);return index;};

test('legacy five-argument command stays untouched and candidate entry is not granted to API roles',()=>{
  assert.match(sql,/begin isolation level read committed;/i);
  assert.match(sql,/current_setting\('transaction_isolation'\) is distinct from 'read committed'/i);
  assert(!/create\s+or\s+replace\s+function\s+public\.uat_access_provisioning_command\s*\(/i.test(sql));
  assert.match(source,/revoke all on function uat_private\.pl_creator_signed_command\(text,bigint,uuid,text,boolean,text,text\)\s+from public,anon,authenticated,service_role/i);
  assert.doesNotMatch(source,/grant\s+execute\s+on\s+function\s+uat_private\.pl_creator_signed_command/i);
});
test('signed central request check precedes native locks, replay and source version CAS',()=>{
  const advisory=position("pg_advisory_xact_lock(hashtextextended('uat_account_control',0))");
  const central=position('perform hhc_admin.pl_creator_native_request_check(');
  const native=position('select * into mapping from uat_private.access_provisioning_identity');
  const replay=position('select * into previous from uat_private.access_provisioning_receipt');
  const version=position('mapping.source_version::text is distinct from expected_version');
  assert(advisory<central&&central<native&&native<replay&&replay<version);
  assert.match(source,/target_subject,external_subject,adding,expected_version,idempotency_key\)/);
  assert.match(source,/mapping\.user_id is distinct from target_subject/);
  assert.match(source,/target\.system_role is distinct from 'user'/);
  assert.match(source,/target\.planner_role not in \('team','admin'\)/);
  assert.match(source,/p_key is distinct from p_request/);
  assert.match(source,/actor_subject:=auth\.uid\(\)/);
  assert.doesNotMatch(source,/access_require_token/);
});
test('receipt is immutable command outcome and central verifier remains a hard prerequisite',()=>{
  assert.match(sql,/central verified authority unavailable/);
  assert.match(sql,/approved PL function owner or schema privilege unavailable/);
  for(const table of ['access_provisioning_receipt','access_provisioning_audit']) {
    assert(sql.includes(`has_table_privilege(current_user,'uat_private.${table}','SELECT')`));
    assert(sql.includes(`has_any_column_privilege(current_user,'uat_private.${table}','UPDATE')`));
  }
  assert.match(source,/return previous\.result/);
  assert.match(source,/previous\.fingerprint is distinct from command_hash/);
  assert.match(source,/insert into uat_private\.access_provisioning_receipt/);
  assert.match(source,/insert into uat_private\.access_provisioning_audit/);
  assert.match(source,/create function hhc_admin\.pl_creator_source_receipt\(p_request text\)/);
  assert.match(source,/hhc_admin\.pl_creator_check_authority\('reconcile',p_request,null\)/);
  assert.match(source,/select \* into source from uat_private\.access_provisioning_receipt[\s\S]*?for share/);
  assert.match(source,/select \* into audit from uat_private\.access_provisioning_audit[\s\S]*?for share/);
  assert.match(source,/source\.fingerprint is distinct from fingerprint/);
  assert.match(source,/revoke all on function hhc_admin\.pl_creator_source_receipt\(text\) from public,anon,authenticated,service_role/);
  assert.doesNotMatch(source,/pl_creator_observe|pl_creator_observations/);
});
