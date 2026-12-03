import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';

const moduleUrl = new URL('../public/planner-parallel-launch.js', import.meta.url);
const moduleUnderTest = import(moduleUrl).catch(() => ({}));
const memory = () => { const m=new Map(); return {getItem:k=>m.get(k)??null,setItem:(k,v)=>m.set(k,String(v)),removeItem:k=>m.delete(k)}; };
function locks(){let queue=Promise.resolve();return {request:(_name,_options,fn)=>{const next=queue.then(fn);queue=next.catch(()=>{});return next;}};}
const actor='00000000-0000-4000-8000-000000000001',other='00000000-0000-4000-8000-000000000002';
const config={workflow_kind:'planner_parallel_v1',title:'Synthetic only'};
const params=()=>({actor,projectId:randomUUID(),configuration:structuredClone(config),makeId:randomUUID,storage:memory(),session:memory(),locks:locks()});

test('Planner builder assigns one reviewer and only Plot unlocks Filming and Editing',async()=>{
  const m=await moduleUnderTest;assert.equal(typeof m.createFinalPlannerLaunchDraft,'function');
  const selection={plot:randomUUID(),graphic:randomUUID(),filming:randomUUID(),editing:randomUUID(),reviewer:randomUUID()};
  const labels=Object.fromEntries(['plot','graphic','filming','editing'].map(k=>[k,{title:k,brief:k,deliverable:k}]));
  const draft=m.createFinalPlannerLaunchDraft({createDraft:()=>({}),createStage:()=>({id:randomUUID(),reviewers:[{id:randomUUID()}]}),selection,labels});
  assert.deepEqual(draft.stages.map(s=>s.stage_type),['plot','graphic','filming','editing']);
  assert.deepEqual(draft.stages.map(s=>s.reviewers.length),[1,1,0,1]);
  assert(draft.stages.filter(s=>s.reviewers.length).every(s=>s.reviewers[0].reviewer_id===selection.reviewer));
  assert.deepEqual(draft.stages.map(s=>s.depends_on),[[],[],[draft.stages[0].id],[draft.stages[2].id]]);
});

test('Plot and Graphic may share an assignee, but the Lead cannot review their own work',async()=>{
  const m=await moduleUnderTest,plot=randomUUID(),graphic=randomUUID(),lead=randomUUID();
  const labels=Object.fromEntries(['plot','graphic','filming','editing'].map(k=>[k,{title:k,brief:k,deliverable:k}]));
  const input=selection=>({createDraft:()=>({}),createStage:()=>({id:randomUUID(),reviewers:[{id:randomUUID()}]}),selection,labels});
  const selection={plot,graphic,filming:plot,editing:graphic,reviewer:lead};
  assert.equal(m.createFinalPlannerLaunchDraft(input(selection)).stages.length,4);
  assert.equal(m.createFinalPlannerLaunchDraft(input({...selection,graphic:plot})).stages.length,4);
  for(const reviewer of [plot,graphic]) assert.throws(()=>m.createFinalPlannerLaunchDraft(input({...selection,reviewer})),{code:'parallel_invalid_people'});
  assert.equal(m.createFinalPlannerLaunchDraft(input({...selection,graphic:''})).stages.length,3);
  assert.equal(m.createFinalPlannerLaunchDraft(input({...selection,plot:'',filming:'',editing:''})).stages.length,1);
});

test('two tabs serialize and an unresolved marker prevents a second create',async()=>{
  const m=await moduleUnderTest;assert.equal(typeof m.startParallelAttempt,'function');
  const a=params(),b={...a,projectId:randomUUID(),session:memory()};let calls=0,release;
  const gate=new Promise(resolve=>release=resolve);const request=async()=>{calls++;await gate;return {ok:true};};
  const first=m.startParallelAttempt({...a,request});const second=m.startParallelAttempt({...b,request});
  await new Promise(resolve=>setTimeout(resolve,0));assert.equal(calls,1);release();
  assert.equal((await first).state,'sent');assert.equal((await second).state,'unresolved');assert.equal(calls,1);
  const stored=JSON.stringify([...Array(a.storage.getItem('wf-final-parallel:'+actor))]);
  assert(!stored.includes(config.title));
});

test('queued tab retains its draft when another tab clears a rejected attempt',async()=>{
  const m=await moduleUnderTest,p=params();let calls=0,release;
  const gate=new Promise(resolve=>release=resolve);
  const first=m.startParallelAttempt({...p,request:async attempt=>{calls++;await gate;return {outcome:'rejected',reason:'validation',sealed:true,request_id:attempt.request_id,project_id:attempt.projectId};}});
  await new Promise(resolve=>setTimeout(resolve,0));
  const second=m.startParallelAttempt({...p,session:memory(),projectId:randomUUID(),request:async()=>{calls++;return {ok:true};}});
  release();assert.equal((await first).state,'rejected');assert.equal((await second).state,'superseded');assert.equal(calls,1);
});

test('same tab retries exactly; a reopened tab cannot send a guessed payload',async()=>{
  const m=await moduleUnderTest;assert.equal(typeof m.startParallelAttempt,'function');const p=params();let seen=[];
  await assert.rejects(m.startParallelAttempt({...p,request:async value=>{seen.push(structuredClone(value));throw Error('lost acknowledgement');}}));
  const reopened=await m.startParallelAttempt({...p,projectId:randomUUID(),session:memory(),request:async()=>{throw Error('must not send');}});
  assert.equal(reopened.state,'unresolved');
  await m.startParallelAttempt({...p,configuration:{...config,title:'Changed'},request:async value=>{seen.push(structuredClone(value));return {ok:true};}});
  assert.deepEqual(seen[1],seen[0]);
});

test('definitive matching validation rollback restores draft; generic or mismatched failures do not clear marker',async()=>{
  const m=await moduleUnderTest;const p=params();
  const rejected=await m.startParallelAttempt({...p,request:async value=>({outcome:'rejected',reason:'validation',sealed:true,request_id:value.request_id,project_id:value.projectId})});
  assert.equal(rejected.state,'rejected');assert.deepEqual(rejected.configuration,p.configuration);
  assert.equal(p.storage.getItem('wf-final-parallel:'+actor),null);
  const changed={...p.configuration,title:'Corrected synthetic'};
  assert.equal((await m.startParallelAttempt({...p,projectId:randomUUID(),configuration:changed,request:async()=>({ok:true})})).state,'sent');
  const bad=params();
  await assert.rejects(m.startParallelAttempt({...bad,request:async()=>({outcome:'rejected',reason:'validation',request_id:randomUUID(),project_id:bad.projectId})}));
  assert.notEqual(bad.storage.getItem('wf-final-parallel:'+actor),null);
  const unsealed=params();
  await assert.rejects(m.startParallelAttempt({...unsealed,request:async x=>({outcome:'rejected',reason:'validation',request_id:x.request_id,project_id:x.projectId})}));
  assert.notEqual(unsealed.storage.getItem('wf-final-parallel:'+actor),null);
  const unknown=params();
  await assert.rejects(m.startParallelAttempt({...unknown,request:async()=>{throw Object.assign(Error('bad request'),{status:400});}}));
  assert.notEqual(unknown.storage.getItem('wf-final-parallel:'+actor),null);
});

test('recovery inspection distinguishes same-tab retry and reopened review without sending',async()=>{
  const m=await moduleUnderTest;assert.equal(typeof m.inspectParallelAttempt,'function');const p=params();
  assert.equal((await m.inspectParallelAttempt(p)).state,'none');
  await assert.rejects(m.startParallelAttempt({...p,request:async()=>{throw Error('unknown');}}));
  assert.equal((await m.inspectParallelAttempt(p)).state,'retryable');
  assert.equal((await m.inspectParallelAttempt({...p,session:memory()})).state,'unresolved');
});

test('only an exact authoritative committed or sealed outcome clears the marker',async()=>{
  const m=await moduleUnderTest;assert.equal(typeof m.resolveParallelAttempt,'function');const p=params();
  await m.startParallelAttempt({...p,request:async()=>({ok:true})});
  const marker=await m.inspectParallelAttempt(p), reopened={...p,session:memory(),expectedProjectId:marker.projectId,expectedRequestId:marker.requestId};
  await assert.rejects(m.resolveParallelAttempt({...reopened,resolveRequest:async()=>{throw Error('pending or denied');}}));
  await assert.rejects(m.resolveParallelAttempt({...reopened,resolveRequest:async x=>({outcome:'sealed',project_id:x.projectId,request_id:randomUUID()})}));
  assert.notEqual(p.storage.getItem('wf-final-parallel:'+actor),null);
  assert.equal((await m.resolveParallelAttempt({...reopened,resolveRequest:async x=>({outcome:'committed',project_id:x.projectId,request_id:x.requestId})})).state,'resolved');
  assert.equal(p.storage.getItem('wf-final-parallel:'+actor),null);
  const q=params();await assert.rejects(m.startParallelAttempt({...q,request:async()=>{throw Error('lost');}}));
  const qm=await m.inspectParallelAttempt(q);
  const result=await m.resolveParallelAttempt({...q,session:memory(),expectedProjectId:qm.projectId,expectedRequestId:qm.requestId,resolveRequest:async x=>({outcome:'sealed',project_id:x.projectId,request_id:x.requestId})});
  assert.equal(result.state,'sealed');assert.equal(q.storage.getItem('wf-final-parallel:'+actor),null);
  const retained=params();await assert.rejects(m.startParallelAttempt({...retained,request:async()=>{throw Error('lost');}}));
  const rm=await m.inspectParallelAttempt(retained);
  const stopped=await m.resolveParallelAttempt({...retained,expectedProjectId:rm.projectId,expectedRequestId:rm.requestId,resolveRequest:async x=>({outcome:'sealed',project_id:x.projectId,request_id:x.requestId})});
  assert.deepEqual(stopped.configuration,retained.configuration);
});

test('storage/locks failure is closed and actor attempts remain separate',async()=>{
  const m=await moduleUnderTest;assert.equal(typeof m.startParallelAttempt,'function');const p=params();let sent=0;
  await assert.rejects(m.startParallelAttempt({...p,locks:null,request:async()=>{sent++;}}));
  await assert.rejects(m.startParallelAttempt({...p,storage:{getItem(){throw Error('disabled');}},request:async()=>{sent++;}}));
  assert.equal(sent,0);
  await m.startParallelAttempt({...p,request:async()=>({ok:true})});
  assert.equal((await m.startParallelAttempt({...p,actor:other,projectId:randomUUID(),session:memory(),request:async()=>({ok:true})})).state,'sent');
});

test('a hung browser request releases the lock while preserving the pending marker for a fenced check',async()=>{
  const m=await moduleUnderTest,p=params();let aborted=false;
  await assert.rejects(m.startParallelAttempt({...p,timeoutMs:15,request:async (_attempt,signal)=>{
    signal.addEventListener('abort',()=>{aborted=true;});return new Promise(()=>{});
  }}),{code:'parallel_recovery_timeout'});
  assert.equal(aborted,true);assert.notEqual(p.storage.getItem('wf-final-parallel:'+actor),null);
  const marker=await m.inspectParallelAttempt(p);
  const next=await m.resolveParallelAttempt({...p,session:memory(),expectedProjectId:marker.projectId,expectedRequestId:marker.requestId,timeoutMs:1000,
    resolveRequest:async x=>({outcome:'sealed',project_id:x.projectId,request_id:x.requestId})});
  assert.equal(next.state,'sealed');assert.equal(p.storage.getItem('wf-final-parallel:'+actor),null);
});

test('a stale tab cannot stop a newer request for the same project',async()=>{
  const m=await moduleUnderTest,p=params();
  await assert.rejects(m.startParallelAttempt({...p,request:async()=>{throw Error('lost');}}));
  const old=await m.inspectParallelAttempt(p);
  await m.resolveParallelAttempt({...p,expectedProjectId:old.projectId,expectedRequestId:old.requestId,
    resolveRequest:async x=>({outcome:'sealed',project_id:x.projectId,request_id:x.requestId})});
  await assert.rejects(m.startParallelAttempt({...p,request:async()=>{throw Error('lost again');}}));
  const current=await m.inspectParallelAttempt(p);assert.notEqual(current.requestId,old.requestId);let calls=0;
  const result=await m.resolveParallelAttempt({...p,expectedProjectId:old.projectId,expectedRequestId:old.requestId,resolveRequest:async()=>{calls++;}});
  assert.equal(result.state,'superseded');assert.equal(calls,0);assert.deepEqual(await m.inspectParallelAttempt(p),current);
});

test('a valid stale tab payload is ignored for the newer shared marker',async()=>{
  const m=await moduleUnderTest,p=params(),oldSession=p.session;
  await assert.rejects(m.startParallelAttempt({...p,request:async()=>{throw Error('lost');}}));
  const old=await m.inspectParallelAttempt(p),newSession=memory();
  await m.resolveParallelAttempt({...p,session:memory(),expectedProjectId:old.projectId,expectedRequestId:old.requestId,
    resolveRequest:async x=>({outcome:'sealed',project_id:x.projectId,request_id:x.requestId})});
  await assert.rejects(m.startParallelAttempt({...p,session:newSession,request:async()=>{throw Error('lost again');}}));
  const current=await m.inspectParallelAttempt({...p,session:oldSession});assert.equal(current.state,'unresolved');
  assert.notEqual(current.requestId,old.requestId);
});

test('a frozen lock owner cannot leave another tab waiting indefinitely or clear its marker',async()=>{
  const m=await moduleUnderTest,p=params();await assert.rejects(m.startParallelAttempt({...p,request:async()=>{throw Error('lost');}}));
  const marker=await m.inspectParallelAttempt(p);let apiCalls=0,aborted=false;
  const blocked={request:(_name,options,_fn)=>{options.signal.addEventListener('abort',()=>{aborted=true;});return new Promise(()=>{});}};
  await assert.rejects(m.resolveParallelAttempt({...p,locks:blocked,lockTimeoutMs:15,expectedProjectId:marker.projectId,expectedRequestId:marker.requestId,resolveRequest:async()=>{apiCalls++;}}),{code:'parallel_recovery_lock_timeout'});
  assert.equal(aborted,true);assert.equal(apiCalls,0);assert.notEqual(p.storage.getItem('wf-final-parallel:'+actor),null);
});

test('failed marker cleanup preserves both the marker and available draft',async()=>{
  const m=await moduleUnderTest,p=params();await assert.rejects(m.startParallelAttempt({...p,request:async()=>{throw Error('lost');}}));
  const marker=await m.inspectParallelAttempt(p),badStorage={getItem:p.storage.getItem,removeItem(){throw Error('storage unavailable');}};
  await assert.rejects(m.resolveParallelAttempt({...p,storage:badStorage,expectedProjectId:marker.projectId,expectedRequestId:marker.requestId,
    resolveRequest:async x=>({outcome:'sealed',project_id:x.projectId,request_id:x.requestId})}));
  assert.notEqual(p.storage.getItem('wf-final-parallel:'+actor),null);
  assert.notEqual(p.session.getItem('wf-final-parallel-payload:'+actor),null);
});

test('a session cleanup failure cannot hide an authoritative committed result',async()=>{
  const m=await moduleUnderTest,p=params();await assert.rejects(m.startParallelAttempt({...p,request:async()=>{throw Error('lost');}}));
  const marker=await m.inspectParallelAttempt(p),badSession={getItem:p.session.getItem,removeItem(){throw Error('storage unavailable');}};
  const result=await m.resolveParallelAttempt({...p,session:badSession,expectedProjectId:marker.projectId,expectedRequestId:marker.requestId,
    resolveRequest:async x=>({outcome:'committed',project_id:x.projectId,request_id:x.requestId})});
  assert.equal(result.state,'resolved');assert.equal(p.storage.getItem('wf-final-parallel:'+actor),null);
});

test('validation rollback preserves the draft if marker cleanup fails',async()=>{
  const m=await moduleUnderTest,p=params(),original=p.storage;
  const failing={getItem:original.getItem,setItem:original.setItem,removeItem(){throw Error('storage unavailable');}};
  await assert.rejects(m.startParallelAttempt({...p,storage:failing,request:async x=>({outcome:'rejected',reason:'validation',sealed:true,request_id:x.request_id,project_id:x.projectId})}));
  assert.notEqual(original.getItem('wf-final-parallel:'+actor),null);
  assert.notEqual(p.session.getItem('wf-final-parallel-payload:'+actor),null);
});
