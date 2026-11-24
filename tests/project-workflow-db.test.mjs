import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createWorkflowFixture, configuration, users, calendar, setupKey } from './helpers/project-workflow-fixture.mjs';
let db, rpc, command, as;
before(async()=>{({db,rpc,command,as}=await createWorkflowFixture());});
after(()=>db?.close());
const forbidden = {code:'42501'};
const conflict = {code:'PT409'};
const invalid = e=>e.code==='22023' && !!JSON.parse(e.detail)[0].field;
const create = (config=configuration(),id=randomUUID())=>command(users.planner,id,0,'create',{config});
const run = (p,user,action,payload={},key)=>command(user,p.id,p.version,action,payload,key);
const start = async config=>run(await create(config),users.planner,'start');
const detail = (user,p)=>rpc(user,'detail',[p.id]);
const tasks = async (user,p)=>(await rpc(user,'list')).tasks.filter(t=>t.project_id===p.id);
const active = p=>p.runtime.stages[p.runtime.current_index];
const submit = (p,user,extra={})=>run(p,user,'submit',{stage_id:active(p).id,body:'Evidence '+randomUUID(),artifact_ids:[],...extra});
function votePayload(p,slotIndex,decision='approve',reason='') {
  const round=active(p).rounds.at(-1);
  return {stage_id:active(p).id,round_id:round.id,slot_id:round.slots[slotIndex].id,decision,reason};
}

test('planning scope, incomplete draft, session permissions and immutable legacy Work',async()=>{
  const legacy = await db.query('select version,state from public.uat_planner');
  const ctx=await rpc(users.planner,'context');
  assert.equal(ctx.can_create,true); assert.equal(ctx.can_settings,false);
  assert.equal(ctx.defaults.cutoff,'23:59'); assert.deepEqual(ctx.defaults.day_policy,calendar);
  assert.ok(!ctx.people.some(p=>p.user_id===users.noWork));
  await assert.rejects(rpc(users.noWork,'context'),forbidden);
  await assert.rejects(rpc(users.author,'preview',[configuration()]),forbidden);
  const config={title:'Unfinished',stages:[]};
  await assert.rejects(command(users.author,randomUUID(),0,'create',{config}),forbidden);
  const p=await create(config);
  await assert.rejects(detail(users.outsider,p),forbidden);
  await assert.rejects(run(p,users.outsider,'save_draft',{config}),forbidden);
  await assert.rejects(run(p,users.planner,'start'),invalid);
  assert.equal((await detail(users.planner,p)).version,p.version);
  await assert.rejects(run(p,users.planner,'save_draft',{config:{...p.config,cutoff:'12:00'}}),forbidden);
  assert.deepEqual((await db.query('select version,state from public.uat_planner')).rows,legacy.rows);
});

test('weighted schedule, invalid effective manual dates and working-day holidays',async()=>{
  const c=configuration();
  const preview=async config=>rpc(users.admin,'preview',[config]);
  const res=await preview(c); assert.deepEqual(res.errors,[]);
  assert.deepEqual(res.suggestions.flatMap(s=>[s.work_offset,s.review_offset]),[2,3,6,8,9,10]);
  assert.equal(res.suggestions.at(-1).review_due,c.delivery_on);
  c.stages[1].manual_work_due=true;c.stages[1].work_due=c.starts_on;
  const bad=await preview(c);assert.equal(bad.valid,false);assert.ok(bad.errors.some(e=>e.field==='stages.1.work_due'));
  assert.deepEqual(bad.suggestions,res.suggestions);
  const short=await preview({...c,delivery_on:c.starts_on});assert.equal(short.valid,false);
  const working=configuration();working.day_policy={mode:'working',weekdays:[1,2,3,4,5],holidays:['2026-11-02']};
  working.delivery_on='2026-11-16';
  const days=await preview(working);assert.equal(days.window_days,10);assert.equal(days.suggestions[0].work_due,'2026-11-04');
  c.stages[0].reviewers[0].reviewer_id=users.author;assert.equal((await preview(c)).valid,false);
  c.stages[0].reviewers[0].reviewer_id=users.reviewA;c.stages[0].reviewers[0].backup_id=users.backup;assert.equal((await preview(c)).valid,false);
});

test('Admin settings validate weekdays, deduplicate and preserve published snapshots',async()=>{
  const p=await start();const ctx=await rpc(users.admin,'context');const {version,...config}=ctx.defaults;
  const key=randomUUID();const args=[version,{...config,cutoff:'18:30'},key];
  await assert.rejects(rpc(users.planner,'settings_save',args),forbidden);
  await assert.rejects(rpc(users.admin,'settings_save',[version,{...config,day_policy:{mode:'working',weekdays:[],holidays:[]}},randomUUID()]),invalid);
  const saved=await rpc(users.admin,'settings_save',args);assert.equal(saved.cutoff,'18:30');
  assert.deepEqual(await rpc(users.admin,'settings_save',args),saved);
  await assert.rejects(rpc(users.admin,'settings_save',[version,{...config,cutoff:'19:00'},key]),conflict);
  assert.equal((await detail(users.admin,p)).baseline.cutoff,'23:59');
  await rpc(users.admin,'settings_save',[saved.version,config,randomUUID()]);
});

test('all-required votes, returned revision, pending slot replacement, conflicts and closeout',async()=>{
  let p=await create();const key=randomUUID();const draft=p;
  p=await run(draft,users.planner,'start',{},key);const stableWork=(await tasks(users.author,p))[0].id;
  assert.equal((await run(draft,users.planner,'start',{},key)).version,p.version);
  await assert.rejects(run(draft,users.planner,'blocker',{reason:'different'},key),conflict);
  p=await submit(p,users.author);
  const stale=votePayload(p,0);const v1=active(p).submissions[0].id;
  p=await run(p,users.reviewB,'decide',votePayload(p,1,'return','Needs audio'));
  assert.equal((await tasks(users.author,p))[0].id,stableWork);
  assert.deepEqual(await tasks(users.successor,p),[]);
  p=await submit(p,users.author);const v2=active(p).submissions[1].id;assert.notEqual(v1,v2);
  await assert.rejects(run(p,users.reviewA,'decide',stale),conflict);
  p=await run(p,users.reviewA,'decide',votePayload(p,0));assert.deepEqual(await tasks(users.successor,p),[]);
  const replace={...votePayload(p,1),substitute_id:users.backup,reason:'Covering leave'};
  await assert.rejects(run(p,users.author,'replace_reviewer',replace),forbidden);
  await assert.rejects(run(p,users.planner,'replace_reviewer',{...replace,substitute_id:users.reviewA}),invalid);
  p=await run(p,users.planner,'replace_reviewer',replace);
  assert.equal((await tasks(users.reviewB,p)).length,0);assert.equal((await tasks(users.backup,p)).length,1);
  await assert.rejects(run(p,users.reviewB,'decide',votePayload(p,1)),forbidden);
  const last={p,payload:votePayload(p,1),key:randomUUID()};
  p=await run(last.p,users.backup,'decide',last.payload,last.key);
  await run(last.p,users.backup,'decide',last.payload,last.key);
  assert.equal((await tasks(users.successor,p)).length,1);assert.equal(p.runtime.stages[0].approved_revision_id,v2);
  for(let i=1;i<3;i++){p=await submit(p,users.successor);p=await run(p,users.reviewA,'decide',votePayload(p,0));}
  assert.equal(p.status,'closed');assert.ok(p.delivered_at && p.closed_at);assert.deepEqual(await tasks(users.successor,p),[]);
  assert.equal(p.metrics.rework_rounds,1);assert.equal(p.metrics.reviewer_replacements,1);
  assert.deepEqual(p.history.map(e=>e.seq),[...p.history].sort((a,b)=>a.seq-b.seq).map(e=>e.seq));
  assert.deepEqual((await detail(users.planner,p)).history,p.history);
});

test('non-Plot extensions preserve baseline, require explicit downstream changes and notify affected parties',async()=>{
  let p=await start();p=await submit(p,users.author);
  p=await run(p,users.reviewA,'decide',votePayload(p,0));p=await run(p,users.reviewB,'decide',votePayload(p,1));
  const [past,stage,final]=p.plan.stages;const baseline=p.baseline;
  const ask=()=>run(p,users.successor,'request_extension',{stage_id:stage.id,proposed_due_on:'2026-11-09',reason:'Recording postponed'});
  p=await run(p,users.successor,'blocker',{stage_id:stage.id,reason:'Microphone needs repair'});
  p=await ask();const request=p.runtime.extensions.at(-1);assert.equal(p.plan.stages[1].work_due,stage.work_due);
  const decide=(decision,changes=[],more={})=>({extension_id:p.runtime.extensions.at(-1).id,decision,reason:'Schedule reviewed',expected_schedule_version:p.schedule_version,changes,...more});
  await assert.rejects(run(p,users.reviewA,'decide_extension',decide('reject')),forbidden);
  p=await run(p,users.planner,'decide_extension',decide('reject'));assert.equal(p.metrics.extension_rejected,1);assert.deepEqual(p.baseline,baseline);
  assert.ok((await rpc(users.successor,'list')).notifications.some(n=>n.kind==='extension_rejected' && n.project_id===p.id));
  p=await ask();assert.notEqual(p.runtime.extensions.at(-1).id,request.id);
  const change=[{stage_id:stage.id,work_due:'2026-11-09',review_due:'2026-11-10'},{stage_id:final.id,work_due:'2026-11-11',review_due:'2026-11-12'}];
  await assert.rejects(run(p,users.planner,'decide_extension',decide('approve',[change[0]])),invalid);
  await assert.rejects(run(p,users.planner,'decide_extension',decide('approve',change,{delivery_on:'2026-11-12'})),invalid);
  const confirm={delivery_on:'2026-11-12',confirm_final_change:true};
  await assert.rejects(run(p,users.planner,'decide_extension',decide('approve',[{stage_id:past.id,work_due:'2026-11-02'},...change],confirm)),invalid);
  await assert.rejects(run(p,users.planner,'decide_extension',decide('approve',change,{...confirm,expected_schedule_version:0})),conflict);
  p=await run(p,users.planner,'decide_extension',decide('approve',change,confirm));
  assert.deepEqual(p.baseline,baseline);assert.equal(p.plan.delivery_on,confirm.delivery_on);assert.equal(p.metrics.approved_date_changes,4);
  assert.equal(p.metrics.extension_approved,1);assert.equal(p.metrics.extension_pending,0);assert.equal(p.runtime.blockers.length,1);
  assert.ok((await rpc(users.reviewA,'list')).notifications.some(n=>n.kind==='extension_approved'&&n.project_id===p.id));
  p=await run(p,users.successor,'request_extension',{stage_id:stage.id,proposed_due_on:'2026-11-10',reason:'New uncertainty'});
  p=await submit(p,users.successor);
  assert.equal(p.runtime.extensions.at(-1).status,'superseded');assert.equal(p.metrics.extension_superseded,1);
  assert.equal(active(p).submissions[0].due_on,'2026-11-09');assert.equal(active(p).submissions[0].baseline_due_on,stage.work_due);
  p=await run(p,users.reviewA,'decide',votePayload(p,0));assert.equal((await tasks(users.successor,p))[0].due_on,'2026-11-11');
});

test('file ownership, private Storage INSERT and immutable worker-attested delivery',async()=>{
  const c=configuration();c.stages[0].submission_kind='link';let p=await start(c);const stage=c.stages[0].id;
  const artifact=randomUUID(); const digest='a'.repeat(64);const args=[p.id,stage,artifact,'proof.pdf','application/pdf',13,digest];
  const meta=await rpc(users.author,'artifact_reserve',args);const bucket='uat-workflow-artifacts';
  assert.equal(meta.path,p.id+'/'+artifact);assert.equal(meta.uploaded,false);assert.equal(meta.can_upload,true);
  assert.deepEqual(await rpc(users.author,'artifact_reserve',args),meta);
  await assert.rejects(rpc(users.author,'artifact_reserve',[...args.slice(0,3),'other.pdf',...args.slice(4)]),conflict);
  await assert.rejects(rpc(users.successor,'artifact_read',[artifact]),forbidden);
  await assert.rejects(as(users.successor,tx=>tx.query('insert into storage.objects values($1,$2)',[bucket,meta.path])),forbidden);
  await as(users.author,tx=>tx.query('insert into storage.objects values($1,$2)',[bucket,meta.path]));
  assert.equal((await as(users.author,tx=>tx.query('update storage.objects set name=name where name=$1 returning name',[meta.path]))).rows.length,0);
  await assert.rejects(rpc(users.author,'artifact_complete',[artifact,digest,13]),forbidden);
  await assert.rejects(submit(p,users.author,{artifact_ids:[artifact],link:'https://example.test/proof'}),invalid);
  const attest=(sha,size)=>as(users.author,async tx=>{
    await tx.query("select set_config('request.headers',$1,true)",[JSON.stringify({'x-workflow-storage-key':setupKey})]);
    return (await tx.query('select public.uat_workflow_artifact_complete($1,$2,$3) as value',[artifact,sha,size])).rows[0].value;
  });
  await assert.rejects(attest('b'.repeat(64),13),invalid);assert.equal((await attest(digest,13)).uploaded,true);
  await assert.rejects(submit(p,users.author,{artifact_ids:[artifact],link:'javascript:alert(1)'}),invalid);
  p=await submit(p,users.author,{artifact_ids:[artifact],link:'https://example.test/proof'});
  assert.equal((await rpc(users.author,'artifact_read',[artifact])).can_upload,false);
  assert.equal((await rpc(users.successor,'artifact_read',[artifact])).sha256_hex,digest);
  assert.equal((await as(users.successor,tx=>tx.query('select name from storage.objects where name=$1',[meta.path]))).rows.length,1);
  await assert.rejects(rpc(users.outsider,'artifact_read',[artifact]),forbidden);
  assert.equal((await as(users.outsider,tx=>tx.query('select name from storage.objects where name=$1',[meta.path]))).rows.length,0);
});

test('Bangkok inclusive cutoff, delayed review, escalation and original availability survive a clock advance',async t=>{
  const at=Date.parse('2026-11-03T23:59:59.900+07:00');t.mock.timers.enable({apis:['Date'],now:at});
  let p=await start();p=await submit(p,users.author);const first=active(p).submissions[0];assert.equal(first.approved_on_time,true);
  t.mock.timers.tick(2*86400000);const waiting=await detail(users.planner,p);
  assert.equal(active(waiting).rounds[0].status,'pending');assert.equal(active(waiting).submissions[0].submitted_at,first.submitted_at);
  assert.equal(waiting.metrics.stages[0].review_seconds,172800);
  assert.ok((await rpc(users.planner,'list')).notifications.some(n=>n.project_id===p.id && n.kind==='overdue_review'));
  p=await run(p,users.reviewA,'decide',votePayload(p,0));p=await run(p,users.reviewB,'decide',votePayload(p,1));
  assert.equal(p.metrics.stages[0].approved_on_time,true);assert.ok(p.metrics.stages[1].upstream_wait_seconds>0);
  assert.deepEqual(p.plan,p.baseline);
});

test('direct permissions, malformed fields, and genuine substitute access are enforced at every command',async()=>{
  await assert.rejects(as(users.author,tx=>tx.query('select * from uat_private.workflow_project')),forbidden);
  await assert.rejects(db.transaction(async tx=>{
    await tx.exec('set local role anon');await tx.query('select public.uat_workflow_context()');
  }),forbidden);
  let c=configuration();
  c.stages[0].manual_work_due='false';c.stages[0].assignee_id='not-a-person-id';
  await assert.rejects(create(c),invalid);
  c=configuration();c.stages[0].work_weight='wrong';
  const malformed=await rpc(users.planner,'preview',[c]);assert.equal(malformed.valid,false);assert.ok(malformed.errors.some(e=>e.field==='stages.0.work_weight'));
  c=configuration();c.stages[0].reviewers[0].backup_id=c.stages[0].reviewers[1].reviewer_id;
  const bad=await create(c);await assert.rejects(run(bad,users.planner,'start'),invalid);
  c=configuration();let p=await start(c);p=await submit(p,users.author);
  await assert.rejects(detail(users.outsider,p),forbidden);
  const oldVote=votePayload(p,1);p=await run(p,users.planner,'replace_reviewer',{...oldVote,substitute_id:users.outsider,reason:'Available substitute'});
  assert.equal((await detail(users.outsider,p)).capabilities.review,true);
  assert.equal((await tasks(users.outsider,p))[0].slot_id,oldVote.slot_id);
  const previous=p;const key=randomUUID();const returned=votePayload(p,1,'return','Needs credits');
  p=await run(p,users.outsider,'decide',returned,key);
  assert.equal(p.runtime.stages[0].status,'assigned');
  assert.equal((await tasks(users.author,p)).length,1);
  await db.query("update public.uat_members set planner_tabs=array['c'] where user_id=$1",[users.outsider]);
  try { await assert.rejects(run(previous,users.outsider,'decide',returned,key),forbidden); }
  finally { await db.query("update public.uat_members set planner_tabs=array['w'] where user_id=$1",[users.outsider]); }
});

test('competing terminal votes and a replacement from one snapshot produce one handoff',async()=>{
  let p=await start();p=await submit(p,users.author);
  const first=await Promise.allSettled([run(p,users.reviewA,'decide',votePayload(p,0)),run(p,users.reviewB,'decide',votePayload(p,1))]);
  assert.equal(first.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(first.find(r=>r.status==='rejected').reason.code,'PT409');
  p=await detail(users.planner,p);const pending=active(p).rounds.at(-1).slots.findIndex(s=>s.status==='pending');
  const who=active(p).rounds.at(-1).slots[pending].reviewer_id;const last=votePayload(p,pending);
  const race=await Promise.allSettled([run(p,who,'decide',last),run(p,users.planner,'replace_reviewer',{...last,substitute_id:users.backup,reason:'Coverage'})]);
  assert.equal(race.filter(r=>r.status==='fulfilled').length,1);assert.equal(race.find(r=>r.status==='rejected').reason.code,'PT409');
  p=await detail(users.planner,p);
  if (p.runtime.current_index===0) p=await run(p,users.backup,'decide',last);
  assert.equal(p.history.filter(e=>e.type==='handoff').length,1);assert.equal((await tasks(users.successor,p)).length,1);
});

test('each extension history entry preserves old and new work and review dates for the affected stage',async()=>{
  let p=await start();
  const s=p.plan.stages[0];const proposed='2026-11-04';
  p=await run(p,users.author,'request_extension',{stage_id:s.id,reason:'Need source footage',proposed_due_on:proposed});
  p=await run(p,users.planner,'decide_extension',{extension_id:p.runtime.extensions[0].id,decision:'approve',reason:'Reviewed dates',
    expected_schedule_version:p.schedule_version,changes:[{stage_id:s.id,work_due:proposed,review_due:'2026-11-05'}]});
  const change=p.history.find(e=>e.type==='extension_approved').detail.changes[0];
  assert.deepEqual(change,{stage_id:s.id,old_work_due:s.work_due,new_work_due:proposed,old_review_due:s.review_due,new_review_due:'2026-11-05'});
  assert.equal(p.metrics.approved_date_changes,2);
});

test('blank reasons and submission text include tabs/newlines, and final accepted delivery uses the approved revision only',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-11-01T03:00:00Z')});
  const c=configuration();c.stages=c.stages.slice(0,1);c.stages[0].reviewers=c.stages[0].reviewers.slice(0,1);
  let p=await start(c);
  await assert.rejects(run(p,users.author,'blocker',{stage_id:active(p).id,reason:'\t\n'}),invalid);
  await assert.rejects(run(p,users.author,'request_extension',{stage_id:active(p).id,reason:{note:'not text'},proposed_due_on:'2026-11-10'}),invalid);
  await assert.rejects(submit(p,users.author,{body:'\t\n'}),invalid);
  p=await submit(p,users.author);assert.equal(p.delivered_at,null);const v1=active(p).submissions[0];
  await assert.rejects(run(p,users.reviewA,'decide',votePayload(p,0,'return','\t')),invalid);
  p=await run(p,users.reviewA,'decide',votePayload(p,0,'return','Rework required'));assert.equal(p.delivered_at,null);
  t.mock.timers.tick(86400000);p=await submit(p,users.author);const accepted=active(p).submissions[1];
  t.mock.timers.tick(3600000);p=await run(p,users.reviewA,'decide',votePayload(p,0));assert.equal(p.status,'closed');
  assert.notEqual(p.delivered_at,v1.submitted_at);assert.equal(p.delivered_at,accepted.submitted_at);assert.ok(Date.parse(p.closed_at)>Date.parse(p.delivered_at));
});

test('valid longer windows remain bounded in cost and working dates exclude holidays on otherwise eligible weekdays',async()=>{
  const c=configuration();c.starts_on='2020-01-01';c.delivery_on='2040-01-01';
  let plan=await rpc(users.admin,'preview',[c]);assert.equal(plan.valid,true);
  assert.equal(plan.window_days,(Date.parse(c.delivery_on)-Date.parse(c.starts_on))/86400000);assert.equal(plan.suggestions.at(-1).review_due,c.delivery_on);
  c.day_policy={mode:'working',weekdays:[1,3,5],holidays:['2026-11-02','2026-11-02','2026-11-03']};c.starts_on='2026-11-01';c.delivery_on='2026-11-30';
  plan=await rpc(users.admin,'preview',[c]);assert.equal(plan.window_days,12);assert.equal(plan.suggestions[0].work_due,'2026-11-06');
});

test('a draft can begin with a title before stages, dates or reviewer assignments exist',async()=>{
  let p=await create({title:'Sketch'});assert.deepEqual(p.config.stages,[]);
  const stage={id:randomUUID(),title:'Rough cut'};
  p=await run(p,users.planner,'save_draft',{config:{title:'Sketch',stages:[stage]}});assert.deepEqual(p.config.stages[0].reviewers,[]);
  await assert.rejects(run(p,users.planner,'start'),invalid);
});

test('an exact older revision remains accessible after another file is uploaded and retained',async()=>{
  const c=configuration();c.stages[0].submission_kind='file';let p=await start(c);const bucket='uat-workflow-artifacts';const stage=active(p).id;
  const upload=async file=>{
    const id=randomUUID();const digest=file.repeat(64);
    const meta=await rpc(users.author,'artifact_reserve',[p.id,stage,id,'same-name.pdf','application/pdf',16,digest]);
    await as(users.author,tx=>tx.query('insert into storage.objects values($1,$2)',[bucket,meta.path]));
    const saved=await rpc(users.author,'artifact_complete',[id,digest,16],{'x-workflow-storage-key':setupKey});
    assert.equal(saved.can_upload,true);assert.equal(saved.uploaded,true);
    return saved;
  };
  const v1=await upload('a');p=await submit(p,users.author,{artifact_ids:[v1.id]});
  p=await run(p,users.reviewB,'decide',votePayload(p,1,'return','Use corrected layout'));
  const v2=await upload('b');const extra=await upload('c');
  p=await submit(p,users.author,{artifact_ids:[v2.id]});
  p=await run(p,users.reviewA,'decide',votePayload(p,0));p=await run(p,users.reviewB,'decide',votePayload(p,1));
  const successorTask=(await tasks(users.successor,p))[0];const exact=p.runtime.stages[0].submissions.find(sub=>sub.id===successorTask.revision_id);
  assert.deepEqual(exact.artifact_ids,[v2.id]);assert.equal((await rpc(users.successor,'artifact_read',[v2.id])).path,v2.path);
  assert.equal((await rpc(users.successor,'artifact_read',[v1.id])).path,v1.path);
  await assert.rejects(rpc(users.successor,'artifact_read',[extra.id]),forbidden);
  assert.notEqual(v1.path,v2.path);
});
