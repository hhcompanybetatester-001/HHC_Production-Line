import {createWorkflowFixture,configuration,users} from './helpers/project-workflow-fixture.mjs';
import {readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
const f=await createWorkflowFixture(),id=randomUUID();
try{
await f.db.exec(await readFile('tools/review-uat-schema.sql','utf8'));
await f.db.exec(await readFile('../AdminConsole/supabase/migrations/20261218123400_pl_draft_reviewers.sql','utf8'));
const config=configuration();Object.assign(config.stages[0],{submission_kind:'file',review_video:true});
await f.command(users.planner,id,0,'create',{config});
const panel=(actor,body={})=>f.as(actor,async tx=>(await tx.query('select public.hhc_pl_reviewers_v1($1) as data',[body])).rows[0].data);
const {drafts,people}=await panel(users.admin);
assert.equal(drafts.length,1);assert(!people.some(x=>x.id===users.noWork||x.id===users.admin));
const {project,stage,version}=drafts[0];
const change={project,stage,version,slots:[{reviewer_id:users.reviewA},{reviewer_id:users.successor,backup_id:users.backup}]};
await assert.rejects(panel(users.reviewA,change),{code:'42501'});
for(const person of [users.author,users.noWork,users.admin,users.reviewA,users.backup,null]){
 await assert.rejects(panel(users.admin,{...change,slots:[{reviewer_id:person},{reviewer_id:users.reviewA,backup_id:users.backup}]}),{code:'22023'});
}
await assert.rejects(panel(users.admin,{...change,slots:[{reviewer_id:users.reviewA,backup_id:users.admin}]}),{code:'22023'});
const updated=await panel(users.admin,change);
assert.equal(updated.drafts[0].slots[1].reviewer_id,users.successor);
await assert.rejects(panel(users.admin,change),{code:'40001'});
const after=await panel(users.admin,{...change,version:version+1,slots:change.slots.slice(1)});
assert.equal(after.drafts[0].slots.length,1);
const p=await f.command(users.planner,id,version+2,'start',{});
assert.equal(p.plan.stages[0].reviewers[0].reviewer_id,users.successor);
assert.equal((await panel(users.admin)).drafts.length,0);
await assert.rejects(panel(users.admin,{...change,version:p.version}),{code:'40001'});
assert.equal((await f.db.query('select * from hhc_admin.pl_draft_reviewer_audit')).rows.length,2);
console.log('PASS admin only, eligibility, conflict, self, duplicate, backup, add/remove, activation, history');
}finally{await f.db.close()}
