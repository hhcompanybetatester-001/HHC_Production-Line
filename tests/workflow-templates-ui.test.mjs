import assert from 'node:assert/strict';
import {test} from 'node:test';
import {templateRoleKeys, publishedTemplates} from '../public/workflows-templates.js';
import {applyTemplateDraft} from '../public/workflows.js';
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
  const applied={template:{id:'template',name:'Draft from V3',release:3},stages:[{id:'fresh',assignee_id:'person'}]};
  const defaults={timezone:'Asia/Bangkok',cutoff:'17:00',day_policy:{mode:'calendar'}};
  const draft=applyTemplateDraft(defaults,applied);
  assert.equal(draft.cutoff,'17:00');
  assert.equal(draft.title,'Draft from V3');
  assert.equal(draft.starts_on,'');
  assert.deepEqual(draft.template_source,applied.template);
  draft.stages[0].id='change';
  assert.equal(applied.stages[0].id,'fresh');
});
