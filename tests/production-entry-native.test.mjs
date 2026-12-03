import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readNativeEntry, NativeEntryError } from '../production-entry-native.mjs';
import { createWorkflowFixture, users } from './helpers/project-workflow-fixture.mjs';

const token = 'synthetic.user.token';
const subject = 'abcdef01-abcd-4000-8000-000000000107';

test('native seam returns only the canonical caller subject and never derives authority', async () => {
  let calls = 0;
  const result = await readNativeEntry({ token, rpc: async (received, name) => {
    calls++;
    assert.equal(received, token);
    assert.equal(name, 'profile');
    return { user_id: subject.toUpperCase(), planner_role: 'none', planner_tabs: [], email: 'not-returned@example.test' };
  }});
  assert.deepEqual(result, { subjectId: subject });
  assert.equal(calls, 1);
});

test('invalid bearer fails without calling the native service', async () => {
  for (const bad of ['', 'x y', 'a'.repeat(8193), null]) {
    let calls = 0;
    await assert.rejects(readNativeEntry({token:bad, rpc:async()=>{calls++;}}), e => e instanceof NativeEntryError && e.status === 401);
    assert.equal(calls, 0);
  }
});

test('native denial and outages stay distinct and never include upstream details', async () => {
  for (const [input, status] of [[401,401],[403,403],[404,503],[500,503],[undefined,503]]) {
    const secret = 'synthetic-sensitive-upstream-detail';
    await assert.rejects(readNativeEntry({token,rpc:async()=>{throw Object.assign(new Error(secret), {status:input});}}), e => {
      assert(e instanceof NativeEntryError);assert.equal(e.status,status);assert.equal(e.message.includes(secret),false);return true;
    });
  }
  for (const value of [null,{}, {user_id:'not-a-uuid'}, {user_id:subject+'x'}]) {
    await assert.rejects(readNativeEntry({token,rpc:async()=>value}), e => e instanceof NativeEntryError && e.status === 503);
  }
});

// Actual native PL SQL in disposable PGlite. The caller claims and RPC transport
// are synthetic; this is not signed-issuer or hosted-authority evidence.
test('native member without workflow tab can enter, revoked member and session cannot', {timeout:180000}, async t => {
  const fixture = await createWorkflowFixture();
  t.after(() => fixture.db.close());
  let actor = users.noWork;
  const rpc = async (received,name) => {
    assert.equal(received,token);assert.equal(name,'profile');
    try {return (await fixture.as(actor, tx => tx.query('select public.uat_profile() as value'))).rows[0].value;}
    catch (error) {throw Object.assign(new Error('synthetic native denial'), {status:error.code === 'PT401' ? 401 : error.code === '42501' ? 403 : 503});}
  };
  assert.deepEqual(await readNativeEntry({token,rpc}),{subjectId:actor});
  await fixture.db.query('update public.uat_members set active=false where user_id=$1',[actor]);
  await assert.rejects(readNativeEntry({token,rpc}),e=>e instanceof NativeEntryError && e.status===403);
  actor=users.author;
  assert.deepEqual(await readNativeEntry({token,rpc}),{subjectId:actor});
  await fixture.db.query('delete from auth.sessions where user_id=$1',[actor]);
  await assert.rejects(readNativeEntry({token,rpc}),e=>e instanceof NativeEntryError && e.status===401);
});
