import test from 'node:test';
import assert from 'node:assert/strict';
import { inputRevisionTitle, taskModel, sendFiles } from '../public/workflow-task-inline.js';
import * as workflow from '../public/workflows.js';
import * as inline from '../public/workflow-task-inline.js';
import { randomUUID } from 'node:crypto';
const approved=(id, rev, body) => ({id, approved_revision_id:rev, submissions:[{id:rev,body},{id:'later',body:'Unapproved'}]});
test('inline editor sees exact approved inputs from all completed stages, not newer revisions',()=>{
 const detail={status:'active',runtime:{current_index:2,stages:[approved('plot','p1','approved plot'),approved('shoot','f1','approved files'),{id:'edit',status:'assigned'}]},plan:{stages:[{title:'Plot'},{title:'Shoot'},{id:'edit',title:'Edit'}]},capabilities:{submit:true}};
 const m=taskModel(detail,{kind:'work',stage_id:'edit'},'editor');
 assert.equal(m.mode,'submit'); assert.deepEqual(m.inputs.map(x=>x.revision.body),['approved plot','approved files']);
 assert.equal(taskModel(detail,{kind:'work',stage_id:'stale'},'editor'),null);
 assert.equal(taskModel({...detail,capabilities:{}},{kind:'work',stage_id:'edit'},'stranger'),null);
});
test('inline Editor labels a submit-through Footage input as direct rather than approved',()=>{
 const detail={status:'active',runtime:{current_index:1,stages:[approved('footage','f1','direct footage'),{id:'edit',status:'assigned'}]},
  plan:{stages:[{id:'footage',title:'Footage ready',completion_mode:'submit'},{id:'edit',title:'Editor'}]},capabilities:{submit:true}};
 const model=taskModel(detail,{kind:'work',stage_id:'edit'},'editor');
 assert.equal(model.inputs[0].completionMode,'submit');
 assert.equal(inputRevisionTitle(model.inputs[0]),'ฉบับส่งตรง: Footage ready');
 assert.doesNotMatch(inputRevisionTitle(model.inputs[0]),/อนุมัติ/);
});
test('interrupted second file keeps first receipt; only retries missing uploads',async()=>{
 const files=[{name:'clip1'},{name:'clip2'}], receipts=new Map(), attempts=[], states=[];
 const put=async f=>{attempts.push(f.name);if(f===files[1]&&attempts.length===2)throw Error('interrupted');return f.name+'-id';};
 await assert.rejects(sendFiles(files,receipts,put,(f,s)=>states.push([f.name,s])),/interrupted/);
 assert.deepEqual([...receipts.values()],['clip1-id']);
 assert.deepEqual(await sendFiles(files,receipts,put,()=>{}),['clip1-id','clip2-id']);
 assert.deepEqual(attempts,['clip1','clip2','clip2']);
 assert.deepEqual(states.at(-1),['clip2','error']);
});

test('video submissions attach only the committed LAN artifact to the exact nonprimary stage', async () => {
  const projectId = randomUUID();
  const stageId = randomUUID();
  const unrelatedStage = randomUUID();
  const video = new File(['content'], 'draft.mp4', {type:'video/mp4'});
  const requests = [];
  const request = async (path, method, body) => {
    requests.push({path, method, body});
    return {committed:true, artifact:{id:body.id, uploaded:true}};
  };
  const payload = await inline.prepareInlineSubmission({request, projectId,
    stage:{id:stageId, review_video:true}, reviewFile:video, attemptKey:unrelatedStage,
    videoUploads:new Map(), uploadSupportingFiles:async () => []});
  assert.deepEqual(requests.map(({path, body}) => [path, body.project_id, body.stage_id]),
    [['/review/media/reservations', projectId, stageId]]);
  assert.equal(payload.stage_id, stageId);
  assert.deepEqual(payload.artifact_ids, [payload.review_artifact_id]);
});

test('workflow task links select the exact active dependency stage and reviewer round and slot', () => {
  const [project, stageA, stageB, actor, round, slot, revision, artifact, stale] = Array.from({length:9}, randomUUID);
  const detail = {id:project,status:'active',plan:{stage_flow:'dependencies',stages:[{id:stageA},{id:stageB,review_video:true}]},
    runtime:{current_index:0,stages:[{id:stageA,status:'assigned'},{id:stageB,status:'review',rounds:[{id:round,status:'pending',
      revision_id:revision,slots:[{id:slot,reviewer_id:actor,status:'pending'}]}],
      submissions:[{id:revision,review_artifact_id:artifact,artifact_ids:[artifact]}]}]},
    stage_capabilities:{[stageB]:{review:true}}};
  const target = workflow.workflowTaskTarget(detail, stageB, 'workflow:review:'+round+':'+slot, actor);
  assert.equal(target.stage.id, stageB);
  assert.equal(target.reviewHref, '/review.html?project='+project+'&stage='+stageB+'&submission='+revision+'&artifact='+artifact);
  assert.equal(workflow.workflowTaskTarget(detail, stageB, 'workflow:review:'+round+':'+stale, actor), null);
  assert.equal(workflow.workflowTaskTarget(detail, stageA, 'workflow:review:'+round+':'+slot, actor), null);
  assert.equal(workflow.workflowTaskTarget(detail, stageB, 'workflow:review:'+round+':'+slot, stale), null);
});

test('workflow task links resolve exact completed work revisions and review slots without reopening actions',()=>{
  const [project,stage,actor,round,slot,revision,other]=Array.from({length:7},randomUUID);
  const submission={id:revision,revision:2,body:'Completed revision'};
  const detail={id:project,status:'closed',plan:{stages:[{id:stage,title:'Editor'}]},
    runtime:{current_index:0,stages:[{id:stage,status:'approved',submissions:[submission],rounds:[{
      id:round,revision_id:revision,status:'approved',slots:[{id:slot,reviewer_id:actor,status:'approved'}]
    }]}]},capabilities:{}};
  const work=workflow.workflowTaskTarget(detail,stage,`workflow:work:${project}:${stage}:${revision}`,actor);
  assert.equal(work.completed,true);
  assert.equal(work.submission,submission);
  const review=workflow.workflowTaskTarget(detail,stage,`workflow:review:${round}:${slot}`,actor);
  assert.equal(review.completed,true);
  assert.equal(review.round.id,round);
  assert.equal(review.slot.id,slot);
  assert.equal(workflow.workflowTaskTarget(detail,stage,`workflow:work:${project}:${stage}:${other}`,actor),null);
});

test('review audit links open only the matching original revision and root', () => {
  const [project, stage, revision, artifact, root, different] = Array.from({length:6}, randomUUID);
  const detail = {id:project,runtime:{stages:[{id:stage,submissions:[{id:revision,review_artifact_id:artifact,artifact_ids:[artifact]}]}]}};
  assert.equal(workflow.reviewThreadLink(detail,stage,revision,root),
    '/review.html?project='+project+'&stage='+stage+'&submission='+revision+'&artifact='+artifact+'&root='+root);
  assert.equal(workflow.reviewThreadLink(detail,stage,different,root),'');
});
