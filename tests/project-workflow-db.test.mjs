import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createWorkflowFixture, configuration, users, calendar, setupKey, videoTemplateConfiguration } from './helpers/project-workflow-fixture.mjs';
let db, rpc, command, as;
before(async()=>{({db,rpc,command,as}=await createWorkflowFixture());});
after(()=>db?.close());
const forbidden = {code:'42501'};
const conflict = {code:'PT409'};
const capacityError = e=>e.code==='22023' && e.message==='workflow_invalid' && JSON.parse(e.detail).some(f=>f.field==='project_capacity');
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

test('a private workflow planner entitlement grants own-project authority and revokes live',async()=>{
  assert.equal((await rpc(users.author,'context')).can_create,false);
  await assert.rejects(rpc(users.author,'preview',[configuration()]),forbidden);
  await assert.rejects(rpc(users.author,'templates'),forbidden);
  await db.query(`insert into uat_private.workflow_planner_entitlement(user_id,enabled,source)
    values($1,true,'synthetic-local-inspection')`,[users.author]);
  const context=await rpc(users.author,'context');
  assert.equal(context.can_create,true);
  assert.equal(context.can_settings,false);
  assert.ok(context.people.some(person=>person.user_id===users.author));
  assert.equal((await rpc(users.author,'preview',[configuration()])).valid,true);

  const templateId=randomUUID();
  await rpc(users.admin,'template_write',[templateId,0,'save',videoTemplateConfiguration(),randomUUID()]);
  await rpc(users.admin,'template_write',[templateId,1,'publish',{},randomUUID()]);
  const draftOnlyId=randomUUID();
  await rpc(users.admin,'template_write',[draftOnlyId,0,'save',videoTemplateConfiguration(),randomUUID()]);
  const visibleTemplates=await rpc(users.author,'templates');
  assert.deepEqual(visibleTemplates.templates.map(template=>template.id),[templateId]);
  assert.equal(visibleTemplates.templates[0].draft,undefined);
  const applied=await rpc(users.author,'template_apply',[templateId,1,{
    Pod:users.successor,Editor:users.backup,Lead:users.reviewA
  }]);
  assert.equal(applied.template.workflow_kind,'video_phase1');
  const projectId=randomUUID();
  const owned=await command(users.author,projectId,0,'create',{config:configuration()});
  assert.equal(owned.planner_id,users.author);
  await assert.rejects(command(users.author,randomUUID(),0,'create',{
    planner_id:users.planner,config:configuration()
  }),forbidden);
  await assert.rejects(as(users.author,tx=>tx.query('select * from uat_private.workflow_planner_entitlement')),forbidden);

  await db.query('update uat_private.workflow_planner_entitlement set enabled=false where user_id=$1',[users.author]);
  assert.equal((await rpc(users.author,'context')).can_create,false);
  await assert.rejects(rpc(users.author,'templates'),forbidden);
  await assert.rejects(detail(users.author,owned),forbidden);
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
  const selfReview=configuration();selfReview.stages[0].reviewers[0].reviewer_id=users.author;
  assert.ok((await preview(selfReview)).errors.some(e=>e.field==='stages.0.reviewers.0.reviewer_id'));
  const selfBackup=configuration();selfBackup.stages[0].reviewers[0].backup_id=users.author;
  assert.ok((await preview(selfBackup)).errors.some(e=>e.field==='stages.0.reviewers.0.backup_id'));
});

test('video phase 1 snapshots Bangkok T, warns at six days, and keeps a future queue closed',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-02T09:00:00+07:00')});
  const templateId=randomUUID();
  const writeTemplate=(version,operation,config={})=>rpc(users.admin,'template_write',[templateId,version,operation,config,randomUUID()]);
  await writeTemplate(0,'save',videoTemplateConfiguration());
  await writeTemplate(1,'publish');
  const applied=await rpc(users.planner,'template_apply',[templateId,1,{Pod:users.author,Editor:users.successor,Lead:users.reviewA}]);
  const makeConfig=(delivery='2026-12-17')=>({
    ...configuration(), title:'Synthetic clip A', starts_on:'2026-12-10', delivery_on:delivery,
    stages:structuredClone(applied.stages), template_source:applied.template,
    workflow_kind:applied.template.workflow_kind, required_window_days:applied.template.required_window_days
  });
  const short=makeConfig('2026-12-16');
  const warning=await rpc(users.planner,'preview',[short]);
  assert.equal(warning.valid,true);
  assert.deepEqual(warning.schedule_warning,{code:'short_window',required_window_days:7,window_days:6});
  const shortDraft=await create(short);
  await assert.rejects(run(shortDraft,users.planner,'start'),error=>
    error.code==='22023' && JSON.parse(error.detail).some(item=>item.field==='short_window_resolution'));
  short.short_window_resolution={mode:'manual_due_dates'};
  const due=[['2026-12-11','2026-12-12'],['2026-12-14',null],['2026-12-15','2026-12-16']];
  short.stages.forEach((stage,index)=>Object.assign(stage,{
    manual_work_due:true,work_due:due[index][0],manual_review_due:stage.completion_mode==='review',review_due:due[index][1]
  }));
  const manualPreview=await rpc(users.planner,'preview',[short]);
  assert.equal(manualPreview.valid,true);
  assert.equal(manualPreview.schedule_warning.code,'short_window');
  const missingManualFlag=structuredClone(short);
  delete missingManualFlag.stages[0].manual_review_due;
  const missingFlagDraft=await create(missingManualFlag);
  await assert.rejects(run(missingFlagDraft,users.planner,'start'),error=>
    error.code==='22023' && JSON.parse(error.detail).some(item=>item.field==='short_window_resolution'));
  const manuallyStarted=await run(await create(short),users.planner,'start');
  assert.equal(manuallyStarted.baseline.short_window_resolution.mode,'manual_due_dates');
  assert.notEqual(manuallyStarted.baseline.stages[0].work_due,manuallyStarted.baseline.stages[0].review_due);

  const c=makeConfig();
  let p=await run(await create(c),users.planner,'start');
  assert.equal(Date.parse(p.baseline.scheduled_start_at),Date.parse('2026-12-10T00:00:00+07:00'));
  assert.equal(p.baseline.template_source.id,templateId);
  assert.equal(p.runtime.stages[0].available_at,p.baseline.scheduled_start_at);
  assert.equal(Date.parse(p.runtime.stages[0].queue_created_at),Date.parse(p.started_at));
  const assignedEvent=p.history.find(event=>event.type==='assigned'&&event.detail.stage_id===p.runtime.stages[0].id);
  assert.equal(assignedEvent.detail.queue_at,p.runtime.stages[0].available_at);
  assert.equal(Date.parse(assignedEvent.created_at),Date.parse(p.started_at));
  assert.deepEqual(await tasks(users.author,p),[]);
  const earlyDetail=await detail(users.author,p);
  assert.equal(earlyDetail.capabilities.submit,false);
  assert.equal(earlyDetail.capabilities.extend,false);
  const legacyDetailPrivilege=await db.query(`select has_function_privilege(
    'authenticated','public.uat_workflow_detail_pre_video_phase1(uuid)','EXECUTE') as allowed`);
  assert.equal(legacyDetailPrivilege.rows[0].allowed,false);
  await assert.rejects(run(p,users.author,'request_extension',{
    stage_id:active(p).id,reason:'Cannot start before T',proposed_due_on:'2026-12-15'
  }),conflict);
  await assert.rejects(submit(p,users.author),conflict);
  const swapped=makeConfig();
  [swapped.stages[0].pattern_stage_key,swapped.stages[1].pattern_stage_key]=
    [swapped.stages[1].pattern_stage_key,swapped.stages[0].pattern_stage_key];
  const swappedDraft=await create(swapped);
  await assert.rejects(run(swappedDraft,users.planner,'start'),error=>
    error.code==='22023' && JSON.parse(error.detail).some(item=>item.field==='template_source'));
  const late=makeConfig('2026-12-08');
  late.starts_on='2026-12-01';
  const lateProject=await run(await create(late),users.planner,'start');
  assert.equal(Date.parse(lateProject.baseline.scheduled_start_at),Date.parse('2026-12-01T00:00:00+07:00'));
  assert.equal(Date.parse(lateProject.runtime.stages[0].queue_created_at),Date.parse(lateProject.started_at));
  assert.equal(Date.parse(lateProject.runtime.stages[0].available_at),Date.parse(lateProject.started_at));
  t.mock.timers.tick(8*86400000);
  p=await detail(users.planner,p);
  assert.equal((await tasks(users.author,p)).length,1);
  const availableDetail=await detail(users.author,p);
  assert.equal(availableDetail.capabilities.submit,true);
  assert.equal(availableDetail.capabilities.extend,true);
  assert.equal((await submit(p,users.author)).runtime.stages[0].status,'review');
});

test('video phase 1 requires Pod review, hands Footage straight to Editor, and preserves Editor rework',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-10T09:00:00+07:00')});
  const templateId=randomUUID();
  await rpc(users.admin,'template_write',[templateId,0,'save',videoTemplateConfiguration(),randomUUID()]);
  await rpc(users.admin,'template_write',[templateId,1,'publish',{},randomUUID()]);
  const applied=await rpc(users.planner,'template_apply',[templateId,1,{Pod:users.author,Editor:users.successor,Lead:users.reviewA}]);
  const config={...configuration(),title:'Synthetic clip transition',starts_on:'2026-12-10',delivery_on:'2026-12-17',
    stages:applied.stages,template_source:applied.template,workflow_kind:'video_phase1',required_window_days:7};
  let p=await run(await create(config),users.planner,'start');
  const [pod,footage,editor]=p.runtime.stages;
  const projectId=p.id;
  const taskPage=async(user,view)=>{
    const page=await rpc(user,'list');
    const contract=page.production_tasks_v2;
    return {contract_version:contract.contract_version,tasks:contract[view].filter(task=>task.project_id===projectId)};
  };
  const firstQueue=await taskPage(users.author,'active');
  assert.equal(firstQueue.contract_version,'production_tasks_v2');
  assert.equal((await db.query("select to_regprocedure('public.uat_workflow_tasks_v2(text,text,integer)') is null as closed")).rows[0].closed,true);
  assert.deepEqual(firstQueue.tasks.map(task=>[task.kind,task.stage_type,task.responsibility_actor_id]),
    [['work','video_pod',users.author]]);
  assert.equal(firstQueue.tasks[0].queue_at,p.runtime.stages[0].available_at);
  assert.equal(firstQueue.tasks[0].original_due_on,p.baseline.stages[0].work_due);
  const podKey=randomUUID(), podInput={stage_id:pod.id,body:'Pod package ready',artifact_ids:[]};
  const beforePod=p;
  p=await run(beforePod,users.author,'submit',podInput,podKey);
  assert.equal(p.runtime.stages[0].status,'review');
  assert.equal(p.runtime.stages[0].rounds.length,1);
  assert.deepEqual((await tasks(users.reviewA,p)).map(task=>task.kind),['review']);
  assert.deepEqual(await tasks(users.successor,p),[]);
  assert.deepEqual((await taskPage(users.reviewA,'active')).tasks.map(task=>[task.kind,task.round_id,task.slot_id]),
    [['review',active(p).rounds[0].id,active(p).rounds[0].slots[0].id]]);
  assert.equal((await run(beforePod,users.author,'submit',podInput,podKey)).version,p.version);
  await assert.rejects(run(beforePod,users.author,'submit',podInput),conflict);

  p=await run(p,users.reviewA,'decide',votePayload(p,0));
  assert.equal(active(p).id,footage.id);
  assert.equal(active(p).status,'assigned');
  assert.equal(active(p).queue_created_at,active(p).available_at);
  assert.equal((await tasks(users.author,p))[0].stage_id,footage.id);
  const beforeFootage=p, footageKey=randomUUID();
  const footageInput={stage_id:footage.id,body:'Footage is ready for Editor',artifact_ids:[]};
  p=await run(beforeFootage,users.author,'submit',footageInput,footageKey);
  assert.equal(p.runtime.stages[1].status,'completed');
  assert.equal(p.runtime.stages[1].rounds.length,0);
  assert.equal(p.runtime.stages[1].completed_submission_id,p.runtime.stages[1].submissions[0].id);
  assert.equal(p.runtime.stages[1].submissions[0].submitted_by,users.author);
  assert.equal(active(p).id,editor.id);
  assert.equal(active(p).status,'assigned');
  assert.equal((await tasks(users.successor,p))[0].stage_id,editor.id);
  assert.deepEqual(await tasks(users.reviewA,p),[]);
  assert.equal((await run(beforeFootage,users.author,'submit',footageInput,footageKey)).version,p.version);
  assert.equal(p.history.filter(event=>event.type==='review_approved'&&event.detail.stage_id===footage.id).length,0);
  const footageHandoff=p.history.find(event=>event.type==='handoff'&&event.detail.stage_id===footage.id);
  assert.equal(footageHandoff.detail.next_stage_id,editor.id);
  assert.equal(footageHandoff.actor_id,users.author);
  assert.deepEqual((await taskPage(users.reviewA,'active')).tasks,[]);
  assert.deepEqual((await taskPage(users.successor,'active')).tasks.map(task=>[task.kind,task.stage_type]),[['work','editor']]);

  p=await submit(p,users.successor);
  assert.equal(active(p).submissions[0].submitted_by,users.successor);
  const firstEditorReviewDue=p.plan.stages[2].review_due;
  p=await run(p,users.reviewA,'decide',votePayload(p,0,'return','Tighten the final cut'));
  assert.equal(active(p).status,'assigned');
  assert.equal(active(p).rounds[0].status,'returned');
  assert.equal(active(p).rounds[0].slots[0].reason,'Tighten the final cut');
  const returnedAt=active(p).returned_at;
  const returnedQueue=(await taskPage(users.successor,'active')).tasks[0];
  assert.equal(returnedQueue.queue_at,returnedAt);
  assert.equal(returnedQueue.previous_submission_id,active(p).submissions[0].id);
  assert.equal(returnedQueue.previous_round_id,active(p).rounds[0].id);
  p=await run(p,users.successor,'request_extension',{
    stage_id:editor.id,proposed_due_on:'2026-12-17',reason:'Synthetic edit adjustment'
  });
  p=await run(p,users.planner,'decide_extension',{
    extension_id:p.runtime.extensions.at(-1).id,decision:'approve',reason:'Synthetic schedule approval',
    expected_schedule_version:p.schedule_version,
    changes:[{stage_id:editor.id,work_due:'2026-12-17',review_due:'2026-12-18'}],
    delivery_on:'2026-12-18',confirm_final_change:true
  });
  const beforeRevision=p, revisionKey=randomUUID();
  const revisionInput={stage_id:active(p).id,body:'Editor revision two',artifact_ids:[]};
  p=await run(beforeRevision,users.successor,'submit',revisionInput,revisionKey);
  assert.equal(active(p).submissions.at(-1).revision,2);
  assert.equal((await run(beforeRevision,users.successor,'submit',revisionInput,revisionKey)).version,p.version);
  p=await run(p,users.reviewA,'decide',votePayload(p,0));
  assert.equal(p.status,'closed');
  assert.equal(p.runtime.stages[2].approved_revision_id,p.runtime.stages[2].submissions[1].id);
  assert.equal(p.history.filter(event=>event.type==='returned').at(-1).actor_id,users.reviewA);
  const podHistory=await taskPage(users.author,'completed');
  assert.deepEqual(podHistory.tasks.map(task=>[task.kind,task.stage_type,task.submission_id,task.completed_at]),[
    ['work','video_pod',p.runtime.stages[0].submissions[0].id,p.runtime.stages[0].submissions[0].submitted_at],
    ['work','footage',p.runtime.stages[1].submissions[0].id,p.runtime.stages[1].submissions[0].submitted_at]
  ]);
  const editorHistory=await taskPage(users.successor,'completed');
  assert.deepEqual(editorHistory.tasks.map(task=>[task.revision,task.submission_id]),[
    [1,p.runtime.stages[2].submissions[0].id],[2,p.runtime.stages[2].submissions[1].id]
  ]);
  const leadHistory=await taskPage(users.reviewA,'completed');
  assert.equal(leadHistory.tasks.filter(task=>task.kind==='review').length,3);
  assert(leadHistory.tasks.every(task=>task.responsibility_actor_id===users.reviewA));
  const editorReviews=leadHistory.tasks.filter(task=>task.kind==='review'&&task.stage_type==='editor');
  assert.deepEqual(editorReviews.map(task=>[task.revision,task.original_due_on,task.revised_due_on]),[
    [1,p.baseline.stages[2].review_due,firstEditorReviewDue===p.baseline.stages[2].review_due?null:firstEditorReviewDue],
    [2,p.baseline.stages[2].review_due,'2026-12-18']
  ]);
  assert.equal(editorReviews[1].previous_submission_id,p.runtime.stages[2].submissions[0].id);
  assert.equal(editorReviews[1].previous_round_id,p.runtime.stages[2].rounds[0].id);
});

test('workflow list retains its existing non-video task row beside the additive v2 contract',async()=>{
  const p=await start();
  const page=await rpc(users.author,'list');
  const task=page.tasks.find(item=>item.project_id===p.id);
  assert.equal(task.kind,'work');
  assert.equal(task.stage_id,p.plan.stages[0].id);
  assert.deepEqual(page.production_tasks_v2.active.filter(item=>item.project_id===p.id),[]);
});

test('a shared on-call backup can cover either slot, with two distinct required votes',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-11-06T12:00:00+07:00')});
  const c=configuration();
  for (const slot of c.stages[0].reviewers) slot.backup_id=users.backup;
  const preview=await rpc(users.planner,'preview',[c]);
  assert.deepEqual(preview.errors,[]);assert.equal(preview.valid,true);
  let p=await start(c);p=await submit(p,users.author);
  const replace=(index,person)=>run(p,users.planner,'replace_reviewer',{...votePayload(p,index),substitute_id:person,reason:'On-call coverage'});
  p=await replace(0,users.backup);
  await assert.rejects(replace(1,users.backup),invalid);
  assert.equal(active(p).rounds[0].slots.length,2);
  assert.equal(active(p).rounds[0].status,'pending');
  const second=active(p).rounds[0].slots[1];
  const alerts=(await rpc(users.planner,'list')).notifications;
  assert.ok(alerts.some(n=>n.project_id===p.id && n.kind==='overdue_review' && n.id.endsWith(':'+second.id)));
  p=await replace(1,users.outsider);
  p=await run(p,users.backup,'decide',votePayload(p,0));
  assert.equal(p.runtime.current_index,0);assert.deepEqual(await tasks(users.successor,p),[]);
  p=await run(p,users.outsider,'decide',votePayload(p,1));
  assert.deepEqual(p.runtime.stages[0].rounds[0].slots.map(s=>[s.reviewer_id,s.status]),[[users.backup,'approved'],[users.outsider,'approved']]);
  assert.equal((await tasks(users.successor,p)).length,1);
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

test('large history growth is rejected before commit and reserved capacity permits delivery and closeout',async()=>{
  const c=configuration();c.stages=c.stages.slice(0,1);c.stages[0].reviewers=c.stages[0].reviewers.slice(0,1);
  let p=await start(c);
  // Each Thai character occupies three UTF-8 bytes. Blockers persist both runtime and event evidence.
  const reason='ผ'.repeat(94000);
  for(let i=0;i<7;i++) p=await run(p,users.author,'blocker',{stage_id:active(p).id,reason});
  const before=await detail(users.planner,p);
  const key=randomUUID();
  await assert.rejects(run(p,users.author,'blocker',{stage_id:active(p).id,reason},key),capacityError);
  const after=await detail(users.planner,p);
  assert.equal(after.version,before.version);assert.deepEqual(after.history,before.history);
  assert.deepEqual(after.runtime.blockers,before.runtime.blockers);
  assert.equal(after.capacity_limit_bytes,6*1024*1024);
  assert.ok(after.capacity_bytes>3.5*1024*1024 && after.capacity_bytes<4*1024*1024);
  assert.ok(Buffer.byteLength(JSON.stringify(after))<=after.capacity_bytes);
  // A failed command leaves no durable receipt; an arbitrarily shortened real input may use the same key.
  p=await run(p,users.author,'blocker',{stage_id:active(p).id,reason:'File attached to submission'},key);
  // Fill the remaining soft-limit space using one additional real request just below the threshold.
  const space=4*1024*1024-p.capacity_bytes;
  p=await run(p,users.author,'blocker',{stage_id:active(p).id,reason:'x'.repeat(Math.floor((space-1600)/2))});
  p=await submit(p,users.author,{body:'x'.repeat(6000)});
  assert.ok(p.capacity_bytes>4*1024*1024 && p.capacity_bytes<6*1024*1024);
  p=await run(p,users.reviewA,'decide',votePayload(p,0));
  const reportData=await detail(users.planner,p);
  assert.equal(reportData.status,'closed');assert.deepEqual(reportData.history,p.history);
  assert.equal(reportData.runtime.blockers.length,9);assert.equal(reportData.metrics.rework_rounds,0);
});

test('hard capacity rejects even a small command without changing the already readable project',async()=>{
  let p=await start();
  // Materialize a near-full historical timeline directly to avoid hundreds of multi-MiB test ACKs.
  const fill=6*1024*1024-Buffer.byteLength(JSON.stringify(p))-4000;
  await db.query(`insert into uat_private.workflow_event(project_id,actor_id,actor_name,type,detail)
    values ($1,$2,'Synthetic author','blocker',jsonb_build_object('reason',repeat('x',$3)))`,[p.id,users.author,fill]);
  p=await detail(users.author,p);
  await assert.rejects(run(p,users.author,'blocker',{stage_id:active(p).id,reason:'x'.repeat(4096)}),capacityError);
  assert.ok(p.capacity_bytes>6*1024*1024-5000 && p.capacity_bytes<6*1024*1024);
  const after=await detail(users.planner,p);assert.equal(after.version,p.version);assert.deepEqual(after.history,p.history);
  assert.ok(after.capacity_bytes<=after.capacity_limit_bytes);
});

test('detail size and identity scope remain stable across directory changes between project commands',async()=>{
  const c=configuration();c.stages[0].assignee_id=users.noWork;
  const draft=await create(c);
  assert.ok(!draft.people.some(person=>person.user_id===users.noWork));
  const p=await start();const before=await detail(users.planner,p);
  assert.ok(!before.people.some(person=>person.user_id===users.outsider));
  await db.query('update public.uat_members set full_name=$1 where user_id=$2',['Renamed QA reviewer',users.reviewA]);
  try {
    const after=await detail(users.planner,p);assert.deepEqual(after.people,before.people);assert.equal(after.capacity_bytes,before.capacity_bytes);
    assert.equal((await rpc(users.planner,'context')).people.find(person=>person.user_id===users.reviewA).full_name,'Renamed QA reviewer');
  } finally {
    await db.query("update public.uat_members set full_name='reviewA' where user_id=$1",[users.reviewA]);
  }
});

test('replacement history retains the name of a revoked reviewer who never voted',async()=>{
  for (const revoke of ["active=false","planner_tabs=array['c']"]) {
    let p=await start();p=await submit(p,users.author);
    const bName=p.people.find(person=>person.user_id===users.reviewB).full_name;
    assert.ok(!p.people.some(person=>person.user_id===users.outsider));
    assert.ok(!p.history.some(event=>event.actor_id===users.reviewB));
    const vote=votePayload(p,1);
    const prior=(await db.query('select planner_tabs,active from public.uat_members where user_id=$1',[users.reviewB])).rows[0];
    await db.query('update public.uat_members set '+revoke+' where user_id=$1',[users.reviewB]);
    try {
      p=await run(p,users.planner,'replace_reviewer',{...vote,substitute_id:users.outsider,reason:'Coverage after access revocation'});
      const fresh=await detail(users.planner,p);
      const event=fresh.history.find(e=>e.type==='reviewer_replaced');
      const names=new Map(fresh.people.map(person=>[person.user_id,person.full_name]));
      assert.equal(names.get(event.detail.old_reviewer_id),bName);
      assert.equal(names.get(event.detail.substitute_id),'outsider');
      assert.ok(!(await rpc(users.planner,'context')).people.some(person=>person.user_id===users.reviewB));
      assert.equal((await tasks(users.outsider,p)).length,1);
      await assert.rejects(run(p,users.reviewB,'decide',vote),forbidden);
    } finally {
      await db.query('update public.uat_members set planner_tabs=$2,active=$3 where user_id=$1',[users.reviewB,prior.planner_tabs,prior.active]);
    }
  }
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

test('inbox keeps the newest twenty decisions and outstanding overdue alerts while history retains full reasons',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-11-08T12:00:00+07:00')});
  const c=configuration();c.stages[0].assignee_id=users.planner;
  let p=await start(c);const stage=p.plan.stages[0].id;
  for(let i=1;i<=22;i++){
    p=await run(p,users.planner,'request_extension',{stage_id:stage,proposed_due_on:'2026-11-04',reason:'Scheduling conflict'});
    p=await run(p,users.planner,'decide_extension',{extension_id:p.runtime.extensions.at(-1).id,decision:'reject',
      reason:'Decision '+i+' '+('x'.repeat(600)),expected_schedule_version:p.schedule_version,changes:[]});
  }
  p=await submit(p,users.planner);
  const inbox=await rpc(users.planner,'list');
  const notices=inbox.notifications.filter(n=>n.project_id===p.id);
  const decisions=notices.filter(n=>n.kind==='extension_rejected');
  assert.equal(decisions.length,20);
  const events=p.history.filter(e=>e.type==='extension_rejected');
  assert.equal(events.length,22);assert.ok(events[0].detail.reason.length>600);
  assert.deepEqual(new Set(decisions.map(n=>n.id)),new Set(events.slice(-20).map(e=>e.id)));
  assert.ok(decisions.every(n=>n.message.length===512 && n.message_truncated));
  assert.ok(notices.some(n=>n.kind==='overdue_review'));assert.equal(active(p).rounds[0].status,'pending');
});

test('a large valid project portfolio remains navigable with scoped keyset pages and bounded task previews',async()=>{
  const visibleUser=users.noWork;
  await db.query("update public.uat_members set planner_tabs=array['w'] where user_id=$1",[visibleUser]);
  try {
    const ids=[];
    for(let i=0;i<34;i++){
      const c=configuration();c.stages[0].brief='b'.repeat(245*1024);c.stages[0].deliverable='d'.repeat(2048);
      c.stages[0].assignee_id=visibleUser;
      const p=await start(c);ids.push(p.id);assert.ok(p.capacity_bytes<2*1024*1024);
    }
    ids.sort();
    const secret=await create({title:'Other project',stages:[]});
    const defaultPage=await rpc(visibleUser,'list');
    assert.ok(Buffer.byteLength(JSON.stringify(defaultPage))<512*1024);
    assert.equal(defaultPage.total_projects,34);assert.equal(defaultPage.has_more,false);assert.equal(defaultPage.next_cursor,null);
    assert.ok(defaultPage.tasks.every(t=>t.brief.length===1024 && t.brief_truncated && t.deliverable.length===1024 && t.deliverable_truncated));
    let cursor=null;const seen=[];
    do {
      const page=await rpc(visibleUser,'list',[cursor,7]);const pageIds=page.projects.map(p=>p.id);
      assert.ok(pageIds.length<=7);assert.equal(page.total_projects,34);assert.deepEqual(pageIds,[...pageIds].sort());
      assert.ok(page.tasks.every(task=>pageIds.includes(task.project_id)));assert.ok(!pageIds.includes(secret.id));seen.push(...pageIds);
      assert.equal(page.has_more,seen.length<34);assert.equal(page.next_cursor,page.has_more ? pageIds.at(-1) : null);
      cursor=page.next_cursor;
    } while(cursor);
    assert.deepEqual(seen,ids);
    const fresh=await rpc(visibleUser,'detail',[ids[0]]);assert.equal(fresh.config.stages[0].brief.length,245*1024);
    await assert.rejects(rpc(visibleUser,'detail',[secret.id]),forbidden);
    await assert.rejects(rpc(visibleUser,'list',[null,51]),invalid);
    const empty=await rpc(visibleUser,'list',[ids.at(-1),7]);assert.equal(empty.total_projects,34);assert.deepEqual(empty.tasks,[]);
  } finally {
    await db.query("update public.uat_members set planner_tabs=array['c'] where user_id=$1",[visibleUser]);
  }
});
