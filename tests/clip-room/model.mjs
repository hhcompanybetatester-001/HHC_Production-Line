// Development trial only. The fixture creates a fresh in-memory database with synthetic users.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {createWorkflowFixture, configuration, users as u, videoTemplateConfiguration} from '../helpers/project-workflow-fixture.mjs';
import {renderCalendarFeed} from '../../calendar-feed.mjs';
const title = 'เบื้องหลังหนึ่งวันในสตูดิโอ';
const people = {pod:u.author, editor:u.successor, lead:u.reviewA};
const note = 'ย่อช่วงเปิดเรื่องให้กระชับขึ้น';
const registry = db => db.query(`select m.user_id,m.active,m.deleted_at,m.planner_role,m.planner_person_id,
  m.system_role,m.planner_tabs,s.id from public.uat_members m full join auth.sessions s on s.user_id=m.user_id
  order by m.user_id,s.id`).then(r=>r.rows);

export class Refusal extends Error {
  constructor(status) { super('trial request refused'); this.status=status; }
}

export function matchClip(rows, day) {
  assert.equal(rows.length,1);
  const row = rows[0];
  assert.deepEqual(row, {id:'clip:sample:'+day+':1',source:'clip',title,due_date:day,
    done:false,assigned_by:'admin',editor:u.successor});
  return row;
}

export async function openRoom(makeFixture=createWorkflowFixture) {
  const {db,as,rpc,command} = await makeFixture();
  let before, today, days;
  try {
    before = await registry(db);
    assert.equal(before.length,Object.keys(u).length);
    const dates = await db.query(`select d::text as today,(d+n)::text as day
      from (select (now() at time zone 'Asia/Bangkok')::date d) x,generate_series(7,13) n order by n`);
    today=dates.rows[0].today;
    days=dates.rows.map(r=>r.day);
  } catch (e) { await db.close(); throw e; }

  let item=null, project=null, task=null, approved=null, version=0, stopped=false, failed=false;
  const trail=[];
  const session=randomUUID();
  const queryAs = (who,sql,params) => as(who,tx=>tx.query(sql,params)).then(q=>q.rows[0].result);

  async function calendar(who,day) {
    const view=await queryAs(who,"select public.uat_planner_slice('c',$1::date,$1::date) as result",[day]);
    if(!view?.planner_tabs?.includes('c') || view.state?.t?.length!==1) throw new Refusal(403);
    assert.equal(view.version,1);
    const clip=view.state.t[0];
    assert.deepEqual([clip.id,clip.n,clip.dt,clip.ded,clip.chs],['sample',title,[day],['successor'],['short']]);
    return clip;
  }

  async function readClip(day) {
    const clip=await calendar(u.successor,day);
    const editors=before.filter(m=>m.planner_person_id===clip.ded[0] && m.active && !m.deleted_at);
    assert.deepEqual(editors.map(m=>m.user_id),[u.successor]);
    const rows=[];
    for(const who of Object.values(people)) {
      const {tasks}=await queryAs(who,"select public.uat_tasks_active() as result",[]);
      for(const {id,source,title,done,due_at,assigned_by} of tasks.filter(t=>t.source==='clip')) {
        const due_date=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Bangkok'}).format(new Date(due_at));
        rows.push({id,source,title,done,due_date,assigned_by,editor:who});
      }
    }
    const row=matchClip(rows,day);
    const ics=(await renderCalendarFeed([row],'https://planner.invalid/',{environment:'UAT'})).replaceAll('\r\n ','');
    assert.equal(ics.split('BEGIN:VEVENT').length,2);
    for(const line of ['CLASS:PRIVATE','SUMMARY:'+row.title,'DTSTART;VALUE=DATE:'+day.replaceAll('-','')])
      assert.ok(ics.split('\r\n').includes(line));
    return row;
  }

  async function save(day) {
    const upsert = value => ({upsert:[value],remove:[]});
    const patch = {ch:upsert({id:'short',on:true}),
      t:upsert({id:'sample',n:title,chs:['short'],ded:['successor'],dt:[day]})};
    const change=await queryAs(u.admin,"select public.uat_planner_patch(0,'c',$1) as result",[patch]);
    assert.equal(change.version,1);
    item=await readClip(day);
  }

  async function assign() {
    const row=await readClip(item.due_date);
    assert.deepEqual(row,item);
    const template=randomUUID();
    await rpc(u.admin,'template_write',[template,0,'save',videoTemplateConfiguration(),randomUUID()]);
    await rpc(u.admin,'template_write',[template,1,'publish',{},randomUUID()]);
    const applied=await rpc(u.planner,'template_apply',[template,1,{Pod:u.author,Editor:row.editor,Lead:u.reviewA}]);
    const config={...configuration(),title:row.title,brief:row.id,starts_on:today,delivery_on:row.due_date,
      stages:applied.stages,template_source:applied.template,workflow_kind:'video_phase1',required_window_days:7};
    assert.equal(config.stages[2].assignee_id,item.editor);
    const created=await command(u.planner,randomUUID(),0,'create',{config});
    project=await command(u.planner,created.id,created.version,'start');
  }

  const stage=()=>project.runtime.stages[project.runtime.current_index];
  async function queues() {
    assert.deepEqual([project.config.title,project.config.brief,project.plan.delivery_on],[item.title,item.id,item.due_date]);
    const pending=[];
    for (const [role,who] of Object.entries(people)) {
      const page=await rpc(who,'list');
      const mine=t=>t.project_id===project.id;
      const tasks=page.production_tasks_v2.active.filter(mine);
      const keys=list=>list.map(t=>[t.kind,t.stage_id]).sort();
      assert.deepEqual(keys(page.tasks.filter(mine)),keys(tasks));
      for(const t of tasks) pending.push({...t,role});
    }
    if(project.status==='closed') {
      assert.equal(pending.length,0);
      const final=project.runtime.stages[2];
      const last=final.submissions.at(-1);
      assert.equal(final.approved_revision_id,last.id);
      assert.equal(last.submitted_by,item.editor);
      assert.deepEqual(await readClip(item.due_date),item);
      approved=last.revision;
      return null;
    }
    assert.equal(pending.length,1);
    const [t]=pending, current=stage();
    assert.equal(t.stage_id,current.id);
    assert.equal(t.stage_type,['video_pod','footage','editor'][project.runtime.current_index]);
    if(t.kind==='review') {
      const round=current.rounds.at(-1),slot=round.slots[0];
      assert.equal(t.role,'lead');
      assert.deepEqual([t.round_id,t.slot_id,slot.reviewer_id],[round.id,slot.id,u.reviewA]);
      assert.notEqual(current.submissions.at(-1).submitted_by,u.reviewA);
    } else {
      assert.equal(t.kind,'work');
      assert.equal(t.role,t.stage_type==='editor'?'editor':'pod');
      assert.equal(t.responsibility_actor_id,people[t.role]);
      if(current.submissions.length) assert.equal(t.previous_submission_id,current.submissions.at(-1).id);
    }
    return t;
  }

  function next() {
    if(!item) return {role:'calendar',actions:['save']};
    if(!project) return {role:'planner',actions:['assign']};
    if(!task) return {role:null,actions:[]};
    const review=task.kind==='review', s=stage();
    const revision=s.submissions.length+(review?0:1);
    return {role:task.role,stage:task.stage_type,revision,
      actions:review?['return','approve']:['submit'],
      feedback:!review && revision>1 ? s.rounds.at(-1).slots[0].reason : null};
  }
  const snapshot=()=>({session,version,days:[...days],title,day:item?.due_date??null,approved,next:next(),trail:structuredClone(trail)});
  function assertOpen() { if(stopped || failed) throw new Refusal(410); }
  async function apply(input) {
    assertOpen();
    if(!input || typeof input!=='object' || Array.isArray(input)) throw new Refusal(400);
    const {action,role,day}=input;
    if(input.session!==session || input.version!==version) throw new Refusal(409);
    if(Object.keys(input).some(k=>!['action','role','session','version',...(action==='save'?['day']:[])].includes(k)))
      throw new Refusal(400);
    const step=next();
    if(!step.role || role!==step.role || !step.actions.includes(action)) throw new Refusal(403);
    if(action==='save' && !days.includes(day)) throw new Refusal(400);
    // Read using the assigning planner's own calendar rights before creating any template or project.
    if(action==='assign') await calendar(u.planner,item.due_date);
    try {
      if(action==='save') await save(day);
      else if(action==='assign') await assign();
      else {
        const work=action==='submit';
        const payload=work ? {stage_id:task.stage_id,artifact_ids:[],
          body:'ตัวอย่าง '+task.stage_type+' ฉบับ '+step.revision+(step.revision>1?' ปรับช่วงเปิดเรื่องแล้ว':'')} :
          {stage_id:task.stage_id,round_id:task.round_id,slot_id:task.slot_id,
            decision:action,reason:action==='return'?note:''};
        project=await command(people[role],project.id,project.version,work?'submit':'decide',payload);
      }
      if(project) task=await queues();
      trail.push({role,action,stage:step.stage,revision:step.revision});
      version++;
      return snapshot();
    } catch (e) { failed=true; throw e; }
  }

  // Serialize tabs, including shutdown. Never retry a partially executed command.
  let tail=Promise.resolve();
  const enqueue=fn=>{const result=tail.then(fn);tail=result.catch(()=>{});return result;};
  return {
    state:()=>enqueue(()=>{assertOpen();return snapshot();}),
    act:input=>enqueue(()=>apply(input)),
    close:()=>enqueue(async()=>{
      if(stopped) return;
      stopped=true;
      try { assert.deepEqual(await registry(db),before); }
      finally { await db.close(); }
      return {members:before.length,closed:true};
    })
  };
}
