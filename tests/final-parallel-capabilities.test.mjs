import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as workflows from '../public/workflows.js';

test('parallel stages cannot replace only one project-wide reviewer',()=>{
  assert.equal(typeof workflows.stageCapabilities,'function');
  const a={id:'a'},b={id:'b'};
  const detail={plan:{workflow_kind:'planner_parallel_v1',stage_flow:'dependencies'},runtime:{current_index:0,stages:[a,b]},
    capabilities:{replace:true,submit:true,plan:true},stage_capabilities:{b:{replace:true,submit:true}}};
  assert.equal(workflows.stageCapabilities(detail,a).replace,false);
  assert.equal(workflows.stageCapabilities(detail,b).replace,false);
  assert.equal(workflows.stageCapabilities(detail,b).submit,true);
  detail.plan.workflow_kind='video_phase1';assert.equal(workflows.stageCapabilities(detail,a).replace,true);
});
