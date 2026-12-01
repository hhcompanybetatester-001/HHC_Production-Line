import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import worker from '../worker.mjs';

const env={APP_ENV:'UAT',SUPABASE_URL:'https://example.invalid',SUPABASE_PUBLISHABLE_KEY:'synthetic',ASSETS:{fetch:req=>new Response('asset:'+new URL(req.url).pathname)}};
test('KPI Workflow link and Worker route use existing auth, UAT guard and caller-scoped RPC',async t=>{
  const html=await readFile(new URL('../public/workflows.html',import.meta.url),'utf8');
  const link=html.match(/href="([^"]+)" id="wf-kpi-link"/)?.[1];
  assert.ok(link);
  const web=await worker.fetch(new Request('https://uat.test'+link),env);
  assert.ok([200,302,303].includes(web.status));
  assert.equal((await worker.fetch(new Request('https://uat.test'+link),{...env,APP_ENV:'PROD'})).status,404);
  const url='https://uat.test/api/workflows/kpi?start=2026-11-01&end=2026-11-24&role=reviewer';
  const publicResult=await worker.fetch(new Request(url),env);
  assert.equal(publicResult.status,401);
  const orig=globalThis.fetch;
  t.after(()=>{globalThis.fetch=orig;});
  let calls=0;
  globalThis.fetch=async(input,options)=>{
    calls++;
    assert.match(String(input),/\/rest\/v1\/rpc\/uat_workflow_kpi$/);
    const h=new Headers(options.headers);
    assert.equal(h.get('authorization'),'Bearer synthetic-session');
    const b=JSON.parse(options.body);
    assert.equal(b.role_filter,'reviewer'); assert.equal(b.starts_on,'2026-11-01');
    return Response.json({rows:[],starts_on:b.starts_on,ends_on:b.ends_on,timezone:'Asia/Bangkok'});
  };
  const session={headers:{cookie:'__Host-hamhang_session=synthetic-session'}};
  const result=await worker.fetch(new Request(url,session),env);
  assert.equal(result.status,200);
  assert.equal(result.headers.get('cache-control'),'no-store');
  assert.deepEqual((await result.json()).rows,[]);
  assert.equal((await worker.fetch(new Request(url.replace('11-01','02-31'),session),env)).status,400);
  assert.equal(calls,1);
});
