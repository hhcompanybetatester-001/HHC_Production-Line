import {createWorkflowFixture,users} from '../helpers/project-workflow-fixture.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {matchClip,openRoom} from './model.mjs';

test('never link a missing, duplicate or mismatched calendar assignment',()=>{
  const day='2026-12-30', row={id:'clip:sample:'+day+':1',source:'clip',title:'เบื้องหลังหนึ่งวันในสตูดิโอ',
    due_date:day,done:false,assigned_by:'admin',editor:users.successor};
  assert.deepEqual(matchClip([row],day),row);
  for(const invalid of [[],[row,row],...[{done:true},{source:'work'},{editor:users.admin},
    {due_date:'2026-12-31'},{id:row.id+'0'}].map(o=>[{...row,...o}])])
    assert.throws(()=>matchClip(invalid,day));
});

test('one selected date, two tabs, inbox, corrections and approval of latest cut',async t=>{
  // Mask only the planner's first calendar read. Do not modify any role or grant.
  let hidden=true, creates=0, templates=0;
  const room=await openRoom(async()=>{
    const fixture=await createWorkflowFixture();
    return {...fixture, as:async(who,run)=>{
      const query=await fixture.as(who,run);
      if(hidden && who===users.planner) query.rows[0].result.state.t=[];
      return query;
    },rpc:(who,name,...args)=>{
      if(name==='template_write') templates++;
      return fixture.rpc(who,name,...args);
    },command:(who,id,v,action,...args)=>{
      if(action==='create') creates++;
      return fixture.command(who,id,v,action,...args);
    }};
  });
  let view=await room.state();
  const packet=(role,action,extra={})=>({role,action,session:view.session,version:view.version,...extra});
  async function reject(status,input) {
    await assert.rejects(room.act(input),{status});
    assert.deepEqual(await room.state(),view);
  }
  async function act(role,action,stage,revision) {
    assert.deepEqual([view.next.role,view.next.stage,view.next.revision],[role,stage,revision]);
    view=await room.act(packet(role,action));
    t.diagnostic([view.version,role,action,stage,revision].join(' '));
  }
  try {
    const day=view.days[2];
    assert.equal(view.days.length,7);
    await reject(400,packet('calendar','save',{day:'2001-09-01'}));
    await reject(400,packet('calendar','save',{day,editor:'pod'}));
    await reject(409,packet('calendar','save',{day,session:'previous room'}));
    view=await room.act(packet('calendar','save',{day}));
    assert.equal(view.day,day);
    await reject(403,packet('editor','assign'));
    await reject(403,packet('planner','assign'));
    assert.deepEqual([creates,templates],[0,0]);
    hidden=false;
    const assign=packet('planner','assign');
    const both=await Promise.allSettled([room.act(assign),room.act(assign)]);
    if(both[0].status==='rejected') throw both[0].reason;
    view=both[0].value;
    assert.equal(both[1].reason.status,409);
    assert.deepEqual([creates,templates],[1,2]);
    assert.equal(view.trail.filter(e=>e.action==='assign').length,1);
    await act('pod','submit','video_pod',1);
    await reject(403,packet('pod','approve'));
    await act('lead','approve','video_pod',1);
    await act('pod','submit','footage',1);
    await act('editor','submit','editor',1);
    await reject(403,packet('editor','approve'));
    const stale=packet('lead','approve');
    await act('lead','return','editor',1);
    assert.equal(view.next.feedback,'ย่อช่วงเปิดเรื่องให้กระชับขึ้น');
    await act('editor','submit','editor',2);
    await reject(409,stale);
    await act('lead','approve','editor',2);
    assert.deepEqual([view.approved,view.day,view.next.role,view.version],[2,day,null,9]);
    await reject(403,packet('lead','approve'));
    t.diagnostic('1 calendar clip retained, no active tasks, approved revision '+view.approved);
  } finally {
    assert.deepEqual(await room.close(),{closed:true,members:9});
    await assert.rejects(room.state(),{status:410});
    t.diagnostic('9 synthetic members and roles unchanged, memory database closed');
  }
});
