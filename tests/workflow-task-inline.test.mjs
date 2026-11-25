import test from 'node:test';
import assert from 'node:assert/strict';
import { taskModel, sendFiles } from '../public/workflow-task-inline.js';
const approved=(id, rev, body) => ({id, approved_revision_id:rev, submissions:[{id:rev,body},{id:'later',body:'Unapproved'}]});
test('inline editor sees exact approved inputs from all completed stages, not newer revisions',()=>{
 const detail={status:'active',runtime:{current_index:2,stages:[approved('plot','p1','approved plot'),approved('shoot','f1','approved files'),{id:'edit',status:'assigned'}]},plan:{stages:[{title:'Plot'},{title:'Shoot'},{id:'edit',title:'Edit'}]},capabilities:{submit:true}};
 const m=taskModel(detail,{kind:'work',stage_id:'edit'},'editor');
 assert.equal(m.mode,'submit'); assert.deepEqual(m.inputs.map(x=>x.revision.body),['approved plot','approved files']);
 assert.equal(taskModel(detail,{kind:'work',stage_id:'stale'},'editor'),null);
 assert.equal(taskModel({...detail,capabilities:{}},{kind:'work',stage_id:'edit'},'stranger'),null);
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
