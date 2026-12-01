import assert from 'node:assert/strict';
import {test} from 'node:test';
import {templateRoleKeys, publishedTemplates, videoPhaseOneTemplateDraft} from '../public/workflows-templates.js';
import {acceptShortWindow, applyTemplateDraft} from '../public/workflows.js';
test('reuse role labels per project and never offer archived or draft-only templates',()=>{
  const config={ stages:[
    {assignee:{role:'Author'},reviewers:[{reviewer:{role:'Lead'},backup:null}]},
    {assignee:{person_id:'existing-person'},reviewers:[{reviewer:{role:'Lead'},backup:{role:'OnCall'}}]}
  ] };
  assert.deepEqual(templateRoleKeys(config),['Author','Lead','OnCall']);
  const active={config,release:3,archived:false};
  assert.deepEqual(publishedTemplates([{draft:config,release:0},{config,release:3,archived:true},active]),[active]);
});
test('copy uses current draft scheduling defaults and independent stage arrays',()=>{
  const applied={template:{id:'template',name:'Draft from V3',release:3,workflow_kind:'video_phase1',required_window_days:7},
    stages:[{id:'fresh',assignee_id:'person',completion_mode:'review'}]};
  const defaults={timezone:'Asia/Bangkok',cutoff:'17:00',day_policy:{mode:'calendar'}};
  const draft=applyTemplateDraft(defaults,applied);
  assert.equal(draft.cutoff,'17:00');
  assert.equal(draft.title,'Draft from V3');
  assert.equal(draft.starts_on,'');
  assert.deepEqual(draft.template_source,applied.template);
  assert.equal(draft.workflow_kind,'video_phase1');
  assert.equal(draft.required_window_days,7);
  draft.stages[0].id='change';
  assert.equal(applied.stages[0].id,'fresh');
});

test('normal template UI creates the fixed Pod Footage Editor pattern without a Footage reviewer',()=>{
  const template=videoPhaseOneTemplateDraft();
  assert.equal(template.workflow_kind,'video_phase1');
  assert.equal(template.required_window_days,7);
  assert.deepEqual(template.stages.map(stage=>[stage.stage_type,stage.completion_mode,stage.reviewers.length]),[
    ['video_pod','review',1],['footage','submit',0],['editor','review',1]
  ]);
  assert.deepEqual(templateRoleKeys(template),['Editor','Lead','Pod']);
});

test('six-day manual resolution freezes every applicable suggested deadline per job',()=>{
  const draft={workflow_kind:'video_phase1',stages:[
    {id:'pod',completion_mode:'review',work_due:'',review_due:'',manual_work_due:false,manual_review_due:false},
    {id:'footage',completion_mode:'submit',work_due:'',review_due:null,manual_work_due:false,manual_review_due:false},
    {id:'editor',completion_mode:'review',work_due:'',review_due:'',manual_work_due:false,manual_review_due:false}
  ]};
  const preview={schedule_warning:{code:'short_window',required_window_days:7,window_days:6},suggestions:[
    {stage_id:'pod',work_due:'2026-12-05',review_due:'2026-12-06'},
    {stage_id:'footage',work_due:'2026-12-07'},
    {stage_id:'editor',work_due:'2026-12-08',review_due:'2026-12-09'}
  ]};
  assert.equal(acceptShortWindow(draft,preview),true);
  assert.deepEqual(draft.short_window_resolution,{mode:'manual_due_dates'});
  assert.deepEqual(draft.stages.map(stage=>[stage.work_due,stage.manual_work_due,stage.review_due,stage.manual_review_due]),[
    ['2026-12-05',true,'2026-12-06',true],
    ['2026-12-07',true,null,false],
    ['2026-12-08',true,'2026-12-09',true]
  ]);
});
