import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createWorkflowFixture,configuration,users,setupKey,videoTemplateConfiguration } from './helpers/project-workflow-fixture.mjs';

test('hosted-shaped component uses one atomic action and preserves actor scope',async t=>{
  const f=await createWorkflowFixture();t.after(()=>f.db.close());
  // Phase 041 evidence already exists; install the tested handoff correction.
  await f.db.exec(await readFile(new URL('../release-candidates/phase041-parallel-handoff-evidence.sql',import.meta.url),'utf8'));
  const commandBefore=(await f.db.query(`select oid,proowner,proacl::text,prosrc from pg_proc
    where oid='public.uat_workflow_command(uuid,bigint,text,jsonb,uuid)'::regprocedure`)).rows[0];
  const gate=await readFile(new URL('../release-candidates/phase041-parallel-closed-gate.sql',import.meta.url),'utf8');
  const engine=await readFile(new URL('../release-candidates/hosted-parallel-engine-candidate-v2.sql',import.meta.url),'utf8');
  await f.db.exec(gate);await f.db.exec(engine);
  const commandAfter=(await f.db.query(`select oid,proowner,proacl::text,pg_get_functiondef(oid) definition from pg_proc
    where oid='public.uat_workflow_command(uuid,bigint,text,jsonb,uuid)'::regprocedure`)).rows[0];
  assert.equal(commandAfter.oid,commandBefore.oid);assert.equal(commandAfter.proowner,commandBefore.proowner);
  assert.equal(commandAfter.proacl,commandBefore.proacl);
  const fenceAuthority=(await f.db.query(`select c.relrowsecurity,
    has_table_privilege('anon',c.oid,'SELECT') anon_read,
    has_table_privilege('authenticated',c.oid,'SELECT') user_read,
    has_table_privilege('authenticated',c.oid,'INSERT') user_write,
    has_table_privilege('service_role',c.oid,'UPDATE') service_write
    from pg_class c where c.oid='uat_private.parallel_launch_resolution'::regclass`)).rows[0];
  assert.deepEqual(fenceAuthority,{relrowsecurity:true,anon_read:false,user_read:false,user_write:false,service_write:false});
  const base=configuration();base.delivery_on='2026-11-25';
  const stage=(kind,actor,dep,review)=>({...structuredClone(base.stages[0]),id:randomUUID(),stage_type:kind,
    title:kind,assignee_id:actor,depends_on:dep,completion_mode:review?'review':'submit',
    reviewers:review?[{id:randomUUID(),reviewer_id:users.reviewA,backup_id:null}]:[]});
  const plot=stage('plot',users.author,[],true),graphic=stage('graphic',users.backup,[],true);
  const filming=stage('filming',users.successor,[plot.id],false),editing=stage('editing',users.author,[filming.id],true);
  const config={...base,workflow_kind:'planner_parallel_v1',stage_flow:'dependencies',stages:[plot,graphic,filming,editing]};
  const id=randomUUID(),key=randomUUID();
  const input={config,expected_actor_id:users.planner};
  await assert.rejects(f.command(users.planner,id,0,'launch_parallel',input,key));
  assert.equal((await f.db.query('select count(*)::int n from uat_private.workflow_project where id=$1',[id])).rows[0].n,0);
  // Test-only activation in this isolated database: remove exactly the closed
  // gate from the actual candidate definition. This is not an authority proof
  // or an instruction to perform the change on the hosted database.
  const blocks=[
    [`  -- No API or runtime setting can activate this review-only gate.\n  if action in ('launch_parallel','resolve_parallel') or (action in ('create','save_draft') and payload#>>'{config,workflow_kind}'='planner_parallel_v1') then\n    perform uat_private.wf_forbidden();\n  end if;\n`,
     `  if action in ('create','save_draft') and payload#>>'{config,workflow_kind}'='planner_parallel_v1' then\n    perform uat_private.wf_forbidden();\n  end if;\n`],
    [`  if p.config->>'workflow_kind'='planner_parallel_v1' or p.plan->>'workflow_kind'='planner_parallel_v1' then\n    perform uat_private.wf_forbidden();\n  end if;\n`,
     `  if action='start' and (p.config->>'workflow_kind'='planner_parallel_v1' or p.plan->>'workflow_kind'='planner_parallel_v1') then\n    perform uat_private.wf_forbidden();\n  end if;\n`]
  ];
  let activated=commandAfter.definition;
  for(const [block,replacement] of blocks){assert.equal(activated.split(block).length,2);activated=activated.replace(block,replacement);}
  await f.db.exec(activated);
  // Resolving an uncommitted attempt must not disclose whether an unrelated,
  // inaccessible project already occupies the caller-supplied UUID.
  const otherProject=randomUUID(),missingProject=randomUUID();
  await f.command(users.admin,otherProject,0,'create',{config:configuration()});
  const otherBefore=(await f.db.query('select to_jsonb(p) v from uat_private.workflow_project p where id=$1',[otherProject])).rows[0].v;
  const canReadOther=(await f.db.query('select uat_private.wf_access(p,m) v from uat_private.workflow_project p,public.uat_members m where p.id=$1 and m.user_id=$2',[otherProject,users.planner])).rows[0].v;
  assert.equal(canReadOther,false);
  const existingKey=randomUUID(),missingKey=randomUUID(),resolutionPayload={expected_actor_id:users.planner};
  const existingResult=await f.command(users.planner,otherProject,0,'resolve_parallel',resolutionPayload,existingKey);
  const missingResult=await f.command(users.planner,missingProject,0,'resolve_parallel',resolutionPayload,missingKey);
  assert.equal(existingResult.outcome,'sealed');assert.equal(missingResult.outcome,'sealed');
  assert.deepEqual({...existingResult,project_id:'redacted',request_id:'redacted'},
    {...missingResult,project_id:'redacted',request_id:'redacted'});
  assert.deepEqual(await f.command(users.planner,otherProject,0,'resolve_parallel',resolutionPayload,existingKey),existingResult);
  await assert.rejects(f.command(users.planner,otherProject,0,'launch_parallel',{config,expected_actor_id:users.planner},existingKey));
  assert.deepEqual((await f.db.query('select to_jsonb(p) v from uat_private.workflow_project p where id=$1',[otherProject])).rows[0].v,otherBefore);
  // An abandoned launch is fenced by the authenticated actor, request and
  // project together. Retrying the fence is safe; a delayed original launch
  // may no longer create anything, while unrelated native actions still work.
  const abandonedId=randomUUID(),abandonedKey=randomUUID(),resolve={expected_actor_id:users.planner};
  assert.deepEqual(await f.command(users.planner,abandonedId,0,'resolve_parallel',resolve,abandonedKey),
    {outcome:'sealed',request_id:abandonedKey,project_id:abandonedId});
  await assert.rejects(f.command(users.planner,randomUUID(),0,'resolve_parallel',resolve,abandonedKey));
  assert.deepEqual(await f.command(users.planner,abandonedId,0,'resolve_parallel',resolve,abandonedKey),
    {outcome:'sealed',request_id:abandonedKey,project_id:abandonedId});
  await assert.rejects(f.command(users.planner,abandonedId,0,'launch_parallel',input,abandonedKey));
  assert.equal((await f.db.query('select count(*)::int n from uat_private.workflow_project where id=$1',[abandonedId])).rows[0].n,0);
  const unrelatedId=randomUUID();
  assert.equal((await f.command(users.planner,unrelatedId,0,'create',{config:configuration()},abandonedKey)).id,unrelatedId);
  assert.deepEqual(await f.command(users.planner,abandonedId,0,'resolve_parallel',resolve,abandonedKey),
    {outcome:'sealed',request_id:abandonedKey,project_id:abandonedId});
  // The current page may reuse its still-unused project UUID with a fresh key.
  const freshKey=randomUUID();
  assert.equal((await f.command(users.planner,abandonedId,0,'launch_parallel',input,freshKey)).status,'active');
  assert.deepEqual(await f.command(users.planner,abandonedId,0,'resolve_parallel',resolve,abandonedKey),
    {outcome:'sealed',request_id:abandonedKey,project_id:abandonedId});
  await assert.rejects(f.command(users.planner,abandonedId,0,'launch_parallel',input,abandonedKey));
  await assert.rejects(f.command(users.outsider,randomUUID(),0,'resolve_parallel',resolve,randomUUID()));
  await assert.rejects(f.command(users.planner,randomUUID(),0,'resolve_parallel',{...resolve,unexpected:true},randomUUID()));
  const forgedId=randomUUID(),forgedKey=randomUUID();
  await f.db.query(`insert into uat_private.workflow_receipt(actor_id,request_id,fingerprint,settings_result)
    values($1,$2,'unrelated',jsonb_build_object('operation','launch_parallel','project_id',$3::uuid))`,[users.planner,forgedKey,forgedId]);
  await assert.rejects(f.command(users.planner,forgedId,0,'resolve_parallel',resolve,forgedKey));
  assert.equal((await f.db.query('select count(*)::int n from uat_private.parallel_launch_resolution where actor_id=$1 and request_id=$2',[users.planner,forgedKey])).rows[0].n,0);
  await assert.rejects(f.db.transaction(async tx=>{
    await tx.exec('set transaction isolation level repeatable read');
    await tx.exec('set local role authenticated');
    await tx.query("select set_config('request.jwt.claim.sub',$1,true)",[users.planner]);
    return tx.query('select public.uat_workflow_command($1,0,$2,$3,$4)',[randomUUID(),'resolve_parallel',resolve,randomUUID()]);
  }),error=>error?.message?.includes('parallel_recovery_isolation_required'));
  const directId=randomUUID();await assert.rejects(f.command(users.planner,directId,0,'create',{config}));
  assert.equal((await f.db.query('select count(*)::int n from uat_private.workflow_project where id=$1',[directId])).rows[0].n,0);
  const strandedId=randomUUID();let stranded=await f.command(users.planner,strandedId,0,'create',{config:configuration()});
  // Synthetic pre-existing draft only: no source API allows conversion.
  await f.db.query("update uat_private.workflow_project set config=config||jsonb_build_object('workflow_kind','planner_parallel_v1') where id=$1",[strandedId]);
  await assert.rejects(f.command(users.planner,strandedId,stranded.version,'start',{}));
  assert.equal((await f.db.query('select version from uat_private.workflow_project where id=$1',[strandedId])).rows[0].version,stranded.version);
  const wrongActorId=randomUUID(),wrongActorKey=randomUUID();
  await assert.rejects(f.command(users.outsider,wrongActorId,0,'launch_parallel',input,wrongActorKey));
  assert.equal((await f.db.query('select count(*)::int n from uat_private.workflow_receipt where actor_id=$1 and request_id=$2',[users.outsider,wrongActorKey])).rows[0].n,0);
  assert.equal((await f.db.query('select count(*)::int n from uat_private.workflow_project where id=$1',[wrongActorId])).rows[0].n,0);
  const invalidId=randomUUID(),invalidKey=randomUUID(),invalid=structuredClone(config);invalid.title='';
  assert.deepEqual(await f.command(users.planner,invalidId,0,'launch_parallel',{config:invalid,expected_actor_id:users.planner},invalidKey),
    {outcome:'rejected',reason:'validation',sealed:true,request_id:invalidKey,project_id:invalidId});
  assert.equal((await f.db.query('select count(*)::int n from uat_private.workflow_project where id=$1',[invalidId])).rows[0].n,0);
  assert.equal((await f.db.query('select count(*)::int n from uat_private.workflow_receipt where actor_id=$1 and request_id=$2',[users.planner,invalidKey])).rows[0].n,0);
  // A preview/start validation error occurs after draft/event creation inside
  // the action; the exception subtransaction must roll all of it back.
  const invalidStart=structuredClone(config);invalidStart.brief='';
  const startId=randomUUID(),startKey=randomUUID();
  const startRejected=await f.command(users.planner,startId,0,'launch_parallel',{config:invalidStart,expected_actor_id:users.planner},startKey);
  assert.equal(startRejected.outcome,'rejected');assert.equal(startRejected.reason,'validation');
  assert.equal((await f.db.query('select count(*)::int n from uat_private.workflow_project where id=$1',[startId])).rows[0].n,0);
  assert.equal((await f.db.query('select count(*)::int n from uat_private.workflow_event where project_id=$1',[startId])).rows[0].n,0);
  assert.equal((await f.db.query('select count(*)::int n from uat_private.workflow_receipt where actor_id=$1 and request_id=$2',[users.planner,startKey])).rows[0].n,0);
  // A validation result is terminal for this exact request even if the reason
  // disappears before a delayed copy of the original request arrives.
  const terminalId=randomUUID(),terminalKey=randomUUID(),terminalInput=structuredClone(input);
  await f.db.query('update public.uat_members set active=false where user_id=$1',[users.author]);
  const terminal=await f.command(users.planner,terminalId,0,'launch_parallel',terminalInput,terminalKey);
  assert.deepEqual(terminal,{outcome:'rejected',reason:'validation',sealed:true,request_id:terminalKey,project_id:terminalId});
  assert.equal((await f.db.query('select count(*)::int n from uat_private.workflow_project where id=$1',[terminalId])).rows[0].n,0);
  assert.equal((await f.db.query('select count(*)::int n from uat_private.workflow_event where project_id=$1',[terminalId])).rows[0].n,0);
  assert.equal((await f.db.query('select count(*)::int n from uat_private.workflow_receipt where actor_id=$1 and request_id=$2',[users.planner,terminalKey])).rows[0].n,0);
  await f.db.query('update public.uat_members set active=true where user_id=$1',[users.author]);
  await assert.rejects(f.command(users.planner,terminalId,0,'launch_parallel',terminalInput,terminalKey));
  assert.deepEqual(await f.command(users.planner,terminalId,0,'resolve_parallel',resolve,terminalKey),
    {outcome:'sealed',request_id:terminalKey,project_id:terminalId});
  assert.equal((await f.db.query('select count(*)::int n from uat_private.workflow_project where id=$1',[terminalId])).rows[0].n,0);
  assert.equal((await f.db.query('select count(*)::int n from uat_private.workflow_event where project_id=$1',[terminalId])).rows[0].n,0);
  assert.equal((await f.command(users.planner,terminalId,0,'launch_parallel',terminalInput,randomUUID())).status,'active');
  // If the fence cannot be stored, the caller must not receive a definitive
  // rejection that would let it discard the recovery marker.
  const fenceFailId=randomUUID(),fenceFailKey=randomUUID();
  await f.db.exec(`alter table uat_private.parallel_launch_resolution add constraint reject_test_fence check(project_id <> '${fenceFailId}'::uuid)`);
  await f.db.query('update public.uat_members set active=false where user_id=$1',[users.author]);
  await assert.rejects(f.command(users.planner,fenceFailId,0,'launch_parallel',terminalInput,fenceFailKey));
  await f.db.query('update public.uat_members set active=true where user_id=$1',[users.author]);
  await f.db.exec('alter table uat_private.parallel_launch_resolution drop constraint reject_test_fence');
  for(const [table,filter,args] of [
    ['workflow_project','id=$1',[fenceFailId]],['workflow_event','project_id=$1',[fenceFailId]],
    ['workflow_receipt','actor_id=$1 and request_id=$2',[users.planner,fenceFailKey]],
    ['parallel_launch_resolution','actor_id=$1 and request_id=$2',[users.planner,fenceFailKey]]]) {
    assert.equal((await f.db.query(`select count(*)::int n from uat_private.${table} where ${filter}`,args)).rows[0].n,0);
  }
  const bad=structuredClone(config);bad.stages[1].reviewers[0].reviewer_id=users.reviewB;
  const badId=randomUUID();
  await assert.rejects(f.command(users.planner,badId,0,'create',{config:bad}));
  assert.equal((await f.db.query('select count(*)::int n from uat_private.workflow_project where id=$1',[badId])).rows[0].n,0);
  const sameAssignee=structuredClone(config);sameAssignee.stages[1].assignee_id=users.author;
  const sameLead=structuredClone(config);for(const s of sameLead.stages)if(s.reviewers.length)s.reviewers[0].reviewer_id=users.author;
  const sameAssigneeId=randomUUID();assert.equal((await f.command(users.planner,sameAssigneeId,0,'launch_parallel',{config:sameAssignee,expected_actor_id:users.planner})).status,'active');
  for(const malformed of [sameLead]){
    const malformedId=randomUUID();await assert.rejects(f.command(users.planner,malformedId,0,'create',{config:malformed}));
    assert.equal((await f.db.query('select count(*)::int n from uat_private.workflow_project where id=$1',[malformedId])).rows[0].n,0);
  }
  for(const reviewer of [users.author,users.backup,users.successor]){
    const overlap=structuredClone(config);overlap.stages[3].assignee_id=users.successor;
    for(const s of overlap.stages)if(s.reviewers.length)s.reviewers[0].reviewer_id=reviewer;
    const overlapId=randomUUID(),overlapKey=randomUUID();
    const result=await f.command(users.planner,overlapId,0,'launch_parallel',{config:overlap,expected_actor_id:users.planner},overlapKey);
    assert.equal(result.outcome,'rejected');assert.equal(result.reason,'validation');
    assert.equal((await f.db.query('select count(*)::int n from uat_private.workflow_project where id=$1',[overlapId])).rows[0].n,0);
    assert.equal((await f.db.query('select count(*)::int n from uat_private.workflow_receipt where actor_id=$1 and request_id=$2',[users.planner,overlapKey])).rows[0].n,0);
  }
  for(const value of [true,'true',{},[]]){
    const malformed=structuredClone(config);malformed.stages[0].review_video=value;
    const malformedId=randomUUID();const rejected=await f.command(users.planner,malformedId,0,'launch_parallel',{config:malformed,expected_actor_id:users.planner});
    assert.equal(rejected.outcome,'rejected');assert.equal(rejected.reason,'validation');
    assert.equal((await f.db.query('select count(*)::int n from uat_private.workflow_project where id=$1',[malformedId])).rows[0].n,0);
  }
  for(const value of [false,null,undefined]){
    const permitted=structuredClone(config);
    if(value===undefined)delete permitted.stages[0].review_video;else permitted.stages[0].review_video=value;
    assert.deepEqual((await f.db.query('select uat_private.wf_final_parallel_errors($1::jsonb) v',[JSON.stringify(permitted)])).rows[0].v,[]);
  }
  const legacyId=randomUUID(),legacy=await f.command(users.planner,legacyId,0,'create',{config:configuration()});
  const legacyEvents=(await f.db.query('select count(*)::int n from uat_private.workflow_event where project_id=$1',[legacyId])).rows[0].n;
  await assert.rejects(f.command(users.planner,legacyId,legacy.version,'save_draft',{config}));
  assert.equal((await f.db.query('select version from uat_private.workflow_project where id=$1',[legacyId])).rows[0].version,legacy.version);
  assert.equal((await f.db.query('select count(*)::int n from uat_private.workflow_event where project_id=$1',[legacyId])).rows[0].n,legacyEvents);
  let legacyActive=await f.command(users.planner,legacyId,legacy.version,'start',{});
  const legacyStage=legacyActive.plan.stages[0];
  legacyActive=await f.command(users.author,legacyId,legacyActive.version,'submit',{stage_id:legacyStage.id,body:'Synthetic legacy',artifact_ids:[]});
  let legacyRound=legacyActive.runtime.stages[0].rounds.at(-1);
  legacyActive=await f.command(users.reviewA,legacyId,legacyActive.version,'decide',{stage_id:legacyStage.id,round_id:legacyRound.id,slot_id:legacyRound.slots[0].id,decision:'approve',reason:'  Legacy feedback  '});
  legacyRound=legacyActive.runtime.stages[0].rounds.at(-1);
  assert.equal(legacyRound.slots[0].reason,'Legacy feedback');
  legacyActive=await f.command(users.reviewB,legacyId,legacyActive.version,'decide',{stage_id:legacyStage.id,round_id:legacyRound.id,slot_id:legacyRound.slots[1].id,decision:'approve'});
  assert.equal(legacyActive.runtime.stages[1].status,'assigned');

  const templateId=randomUUID();
  await f.rpc(users.admin,'template_write',[templateId,0,'save',videoTemplateConfiguration(),randomUUID()]);
  await f.rpc(users.admin,'template_write',[templateId,1,'publish',{},randomUUID()]);
  const applied=await f.rpc(users.planner,'template_apply',[templateId,1,{Pod:users.author,Editor:users.successor,Lead:users.reviewA}]);
  const video={...configuration(),delivery_on:'2026-11-25',stages:applied.stages,
    template_source:applied.template,workflow_kind:'video_phase1',required_window_days:7};
  const videoId=randomUUID();let vp=await f.command(users.planner,videoId,0,'create',{config:video});
  vp=await f.command(users.planner,videoId,vp.version,'start',{});
  const pod=vp.plan.stages[0];vp=await f.command(users.author,videoId,vp.version,'submit',{stage_id:pod.id,body:'Synthetic video',artifact_ids:[]});
  const videoRound=vp.runtime.stages[0].rounds.at(-1);
  vp=await f.command(users.reviewA,videoId,vp.version,'decide',{stage_id:pod.id,round_id:videoRound.id,slot_id:videoRound.slots[0].id,decision:'approve'});
  assert.equal(vp.runtime.stages[1].status,'assigned');

  // Future T is a separate synthetic project. After checking pre-T denial,
  // the fixture advances its stored available_at to emulate T having arrived;
  // this does not claim a real wall-clock transition or hosted proof.
  const dates=(await f.db.query(`select to_char((statement_timestamp() at time zone 'Asia/Bangkok')::date+1,'YYYY-MM-DD') start_on,
    to_char((statement_timestamp() at time zone 'Asia/Bangkok')::date+25,'YYYY-MM-DD') delivery_on`)).rows[0];
  const future=structuredClone(config);future.starts_on=dates.start_on;future.delivery_on=dates.delivery_on;
  const futureId=randomUUID();let fp=await f.command(users.planner,futureId,0,'launch_parallel',{config:future,expected_actor_id:users.planner});
  const list=await f.rpc(users.author,'list');
  assert.equal(list.tasks.filter(x=>x.project_id===futureId).length,0);
  assert.equal(list.production_tasks_v2.active.filter(x=>x.project_id===futureId).length,0);
  let fd=await f.rpc(users.author,'detail',[futureId]);
  assert.equal(fd.capabilities.submit,false);assert.equal(fd.capabilities.extend,false);
  assert.equal(fd.stage_capabilities[plot.id].submit,false);
  const otherDetail=await f.rpc(users.backup,'detail',[futureId]);
  assert.equal(otherDetail.stage_capabilities[graphic.id].submit,false);
  await assert.rejects(f.command(users.author,futureId,fp.version,'submit',{stage_id:plot.id,body:'too early',artifact_ids:[]}));
  await assert.rejects(f.command(users.author,futureId,fp.version,'request_extension',{stage_id:plot.id,reason:'early'}));
  await assert.rejects(f.rpc(users.author,'stage_draft_read',[futureId,plot.id]));
  await assert.rejects(f.rpc(users.author,'stage_draft_save',[futureId,plot.id,0,'early']));
  const artifact=randomUUID();
  await assert.rejects(f.rpc(users.author,'artifact_reserve',[futureId,plot.id,artifact,'evidence.pdf','application/pdf',8,'a'.repeat(64)]));
  await f.db.query(`update uat_private.workflow_project set runtime=jsonb_set(jsonb_set(runtime,'{stages,0,available_at}',to_jsonb(statement_timestamp()-interval '1 second')),'{stages,1,available_at}',to_jsonb(statement_timestamp()-interval '1 second')) where id=$1`,[futureId]);
  const due=await f.rpc(users.author,'list');assert.equal(due.tasks.filter(x=>x.project_id===futureId).length,1);
  assert.equal(due.production_tasks_v2.active.filter(x=>x.project_id===futureId).length,1);
  fd=await f.rpc(users.author,'detail',[futureId]);assert.equal(fd.capabilities.submit,true);assert.equal(fd.stage_capabilities[plot.id].submit,true);
  assert.equal((await f.rpc(users.author,'stage_draft_save',[futureId,plot.id,0,'due'])).version,1);
  const reserved=await f.rpc(users.author,'artifact_reserve',[futureId,plot.id,artifact,'evidence.pdf','application/pdf',8,'a'.repeat(64)]);
  assert.equal(reserved.id,artifact);
  await f.db.query(`update uat_private.workflow_project set runtime=jsonb_set(runtime,'{stages,0,available_at}',to_jsonb(statement_timestamp()+interval '1 day')) where id=$1`,[futureId]);
  const storageAllowed=await f.as(users.author,async tx=>(await tx.query("select public.uat_workflow_storage_allowed('uat-workflow-artifacts',$1,'insert') v",[reserved.path])).rows[0].v);
  assert.equal(storageAllowed,false);
  const storageRead=await f.as(users.author,async tx=>(await tx.query("select public.uat_workflow_storage_allowed('uat-workflow-artifacts',$1,'select') v",[reserved.path])).rows[0].v);
  assert.equal(storageRead,false);
  await assert.rejects(f.rpc(users.author,'artifact_read',[artifact]));

  let p=await f.command(users.planner,id,0,'launch_parallel',input,key);
  assert.equal(p.status,'active');assert.equal(p.version,2);
  assert.deepEqual(await f.command(users.planner,id,0,'resolve_parallel',resolve,key),
    {outcome:'committed',request_id:key,project_id:id});
  await assert.rejects(f.command(users.planner,randomUUID(),0,'resolve_parallel',resolve,key));
  const beforeNull=(await f.db.query("select runtime->'stages'->0->'available_at' value from uat_private.workflow_project where id=$1",[id])).rows[0].value;
  await f.db.query("update uat_private.workflow_project set runtime=jsonb_set(runtime,'{stages,0,available_at}','null'::jsonb) where id=$1",[id]);
  await assert.rejects(f.command(users.author,id,p.version,'submit',{stage_id:plot.id,body:'null time',artifact_ids:[]}),error=>error.code==='PT409');
  await assert.rejects(f.command(users.author,id,p.version,'request_extension',{stage_id:plot.id,reason:'null time'}),error=>error.code==='PT409');
  await f.db.query("update uat_private.workflow_project set runtime=jsonb_set(runtime,'{stages,0,available_at}',$2::jsonb) where id=$1",[id,JSON.stringify(beforeNull)]);
  const eventCount=()=>f.db.query('select count(*)::int n from uat_private.workflow_event where project_id=$1',[id]).then(r=>r.rows[0].n);
  const count=await eventCount();assert.equal((await f.command(users.planner,id,0,'launch_parallel',input,key)).version,2);
  assert.equal(await eventCount(),count);
  // Local synthetic fixture role mutation exercises fresh native can-plan on
  // retry; it is not a claim about hosted central grants or signed sessions.
  await f.db.query("update public.uat_members set system_role='user' where user_id=$1",[users.planner]);
  await assert.rejects(f.command(users.planner,id,0,'launch_parallel',input,key));
  await assert.rejects(f.command(users.planner,id,0,'resolve_parallel',resolve,key));
  await f.db.query("update public.uat_members set system_role='co_admin' where user_id=$1",[users.planner]);
  assert.equal(await eventCount(),count);
  const detailDefinition=(await f.db.query("select pg_get_functiondef('public.uat_workflow_detail(uuid)'::regprocedure) v")).rows[0].v;
  try {
    await f.db.exec(`create or replace function public.uat_workflow_detail(target_project uuid) returns jsonb
      language plpgsql stable security definer set search_path='' set timezone='UTC' as $$
      begin perform uat_private.wf_invalid('test','Synthetic committed-read failure');return '{}'::jsonb; end $$;`);
    await assert.rejects(f.command(users.planner,id,0,'launch_parallel',input,key),error=>error.code==='22023');
  } finally {await f.db.exec(detailDefinition);}
  assert.equal(await eventCount(),count);
  const changed=structuredClone(config);changed.title='Different synthetic title';
  await assert.rejects(f.command(users.planner,id,0,'launch_parallel',{config:changed,expected_actor_id:users.planner},key));
  await assert.rejects(f.command(users.outsider,id,0,'launch_parallel',input,key));
  const status=s=>p.runtime.stages.find(x=>x.id===s.id).status;
  const send=async(user,action,payload)=>{p=await f.command(user,id,p.version,action,payload);};
  const submit=(s,user)=>send(user,'submit',{stage_id:s.id,body:'Synthetic '+s.title,artifact_ids:[]});
  const approve=async s=>{const state=p.runtime.stages.find(x=>x.id===s.id),round=state.rounds.at(-1);
    await send(users.reviewA,'decide',{stage_id:s.id,round_id:round.id,slot_id:round.slots[0].id,decision:'approve'});};
  assert.equal(status(plot),'assigned');assert.equal(status(graphic),'assigned');assert.equal(status(filming),'waiting');
  for(const [actor,expected] of [[users.author,plot.id],[users.backup,graphic.id]]){
    const personal=await f.rpc(actor,'list');
    assert.deepEqual(personal.tasks.filter(x=>x.project_id===id).map(x=>x.stage_id),[expected]);
    assert.deepEqual(personal.production_tasks_v2.active.filter(x=>x.project_id===id).map(x=>x.stage_id),[expected]);
  }
  const waitingActor=await f.rpc(users.successor,'list');
  assert.deepEqual(waitingActor.tasks.filter(x=>x.project_id===id),[]);
  assert.deepEqual(waitingActor.production_tasks_v2.active.filter(x=>x.project_id===id),[]);
  await assert.rejects(f.rpc(users.noWork,'list'));
  await assert.rejects(f.command(users.successor,id,p.version,'submit',{stage_id:filming.id,body:'early',artifact_ids:[]}));
  await submit(graphic,users.backup);await submit(plot,users.author);
  let plotRound=p.runtime.stages.find(x=>x.id===plot.id).rounds.at(-1);
  await assert.rejects(f.command(users.reviewA,id,p.version,'decide',{stage_id:plot.id,round_id:plotRound.id,slot_id:plotRound.slots[0].id,decision:'return',reason:'   \n'}));
  const rawReason='  Synthetic reason \n';
  await send(users.reviewA,'decide',{stage_id:plot.id,round_id:plotRound.id,slot_id:plotRound.slots[0].id,decision:'return',reason:rawReason});
  plotRound=p.runtime.stages.find(x=>x.id===plot.id).rounds.at(-1);assert.equal(plotRound.slots[0].reason,rawReason);
  const returned=(await f.db.query("select detail->>'reason' reason from uat_private.workflow_event where project_id=$1 and type='returned' order by seq desc limit 1",[id])).rows[0];
  assert.equal(returned.reason,rawReason);
  await submit(plot,users.author);await approve(plot);
  assert.equal(status(filming),'assigned');assert.equal(status(editing),'waiting');
  // Synthetic artifact metadata and storage row only: no file or upload.
  const footageId=randomUUID(),hash='b'.repeat(64);
  const footage=await f.rpc(users.successor,'artifact_reserve',[id,filming.id,footageId,'synthetic-footage.mp4','video/mp4',8,hash]);
  await f.db.query("insert into storage.objects(bucket_id,name) values('uat-workflow-artifacts',$1)",[footage.path]);
  await f.rpc(users.successor,'artifact_complete',[footageId,hash,8],{'x-workflow-storage-key':setupKey});
  await assert.rejects(f.rpc(users.author,'artifact_read',[footageId]));
  await send(users.successor,'submit',{stage_id:filming.id,body:'Synthetic filming',artifact_ids:[footageId]});
  assert.equal(status(filming),'completed');assert.equal(status(editing),'assigned');
  assert.equal(p.runtime.stages.find(x=>x.id===filming.id).rounds.length,0);
  const editorFootage=await f.rpc(users.author,'artifact_read',[footageId]);
  assert.equal(editorFootage.id,footageId);assert.equal(editorFootage.sha256_hex,hash);
  await assert.rejects(f.rpc(users.backup,'artifact_read',[footageId]));
  const evidence=(await f.db.query(`select e.actor_workflow_role,e.recipient_id from uat_private.workflow_evidence_event e
    join uat_private.workflow_event w on w.id=e.source_event_id where w.project_id=$1 and w.type='handoff' and w.detail->>'stage_id'=$2`,[id,filming.id])).rows;
  assert.deepEqual(evidence,[{actor_workflow_role:'contributor',recipient_id:users.author}]);
  await submit(editing,users.author);await approve(editing);assert.equal(p.status,'active');
  await approve(graphic);assert.equal(p.status,'closed');
});
