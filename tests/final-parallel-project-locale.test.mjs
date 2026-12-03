import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as workflows from '../public/workflows.js';
import {catalog} from '../public/locale-catalog.js';
import {createLocale} from '../public/locale.js';

test('project handoff, action and history mark only system labels for translation',()=>{
  assert.equal(typeof workflows.projectActions,'function');
  assert.equal(typeof workflows.publishedPlan,'function');
  assert.equal(typeof workflows.timeline,'function');
  const plot={id:'plot',title:'ชื่อ Plot จริง',assignee_id:'a',reviewers:[],depends_on:[],completion_mode:'review'},
    film={id:'film',title:'ฟุตเทจจริง',assignee_id:'b',reviewers:[],depends_on:['plot'],completion_mode:'submit'},
    edit={id:'edit',title:'ตัดต่อจริง',assignee_id:'c',reviewers:[],depends_on:['film'],completion_mode:'review'};
  const plan={workflow_kind:'planner_parallel_v1',stage_flow:'dependencies',stages:[plot,film,edit]},submission={id:'f1',revision:1,body:'  ข้อความผู้ใช้  '};
  const detail={id:'p',status:'active',config:{brief:'ข้อความโครงการ'},plan,baseline:plan,capabilities:{submit:true},
    stage_capabilities:{edit:{submit:true}},runtime:{current_index:2,extensions:[],stages:[
      {id:'plot',status:'approved',submissions:[],rounds:[]},{id:'film',status:'completed',approved_revision_id:'f1',submissions:[submission],rounds:[]},
      {id:'edit',status:'assigned',submissions:[],rounds:[]}]},
    history:[{seq:1,type:'handoff',actor_name:'ช่างภาพจริง',created_at:'2026-12-03T01:00:00Z',detail:{stage_id:'film',next_stage_id:'edit',assignee_id:'c'}}]};
  const who=id=>({a:'ผู้เขียนจริง',b:'ช่างภาพจริง',c:'ผู้ตัดต่อจริง'}[id]??id),title=id=>plan.stages.find(x=>x.id===id)?.title??id;
  const actions=workflows.projectActions(detail,who,'c','edit'),planHtml=workflows.publishedPlan(detail,title,who),history=workflows.timeline(detail,title,who);
  assert.match(actions,/data-i18n="submit"/);assert.match(actions,/data-i18n="assignee"/);
  assert.match(actions,/data-i18n="previousDirect"/);assert.match(actions,/  ข้อความผู้ใช้  /);
  assert.match(planHtml,/data-i18n="planHeading"/);assert.match(planHtml,/data-i18n="statusDirect"/);assert.match(planHtml,/ผู้ตัดต่อจริง/);
  assert.match(history,/data-i18n="eventHandoff"/);assert.match(history,/data-i18n="handedTo"/);assert.match(history,/ช่างภาพจริง/);
});

test('project navigation, list, completed review and uncertain result are translated without changing data',()=>{
  const storage={value:null,getItem(){return this.value;},setItem(_key,value){this.value=value;}};
  const lang=createLocale(storage); lang.setLanguage('en');
  assert.equal(createLocale(storage).language(),'en');
  const nav=workflows.projectNavLabels();
  assert.match(nav.allProjects,/data-i18n="projectList"/);
  assert.match(nav.reload,/data-i18n="reloadLatest"/);
  assert.match(nav.create,/data-i18n="createProjectAction"/);
  assert.match(nav.templates,/data-i18n="templates"/);
  assert.equal(lang.text('createProjectAction'),'+ Create project');
  assert.equal(lang.text('templates'),'Work patterns and assignments');
  const list=workflows.projectListMarkup([{id:'p',title:'  ตัวอย่างจริง  ',status:'active'}],{},['']);
  for(const key of ['projectListPage','startLabel','deliveryLabel','previous','next','perPage']) assert.match(list,new RegExp('data-i18n="'+key+'"'));
  assert.match(list,/  ตัวอย่างจริง  /);
  assert.match(workflows.projectListMarkup([],{},['']),/data-i18n="emptyProjectList"/);
  const completed=workflows.completedWorkflowTaskMarkup({stage:{id:'s',title:'  ชื่อจริง  '},submission:{revision:1},slot:{status:'approved',reviewer_id:'r',reason:'  เหตุผลจริง  '}},{id:'p'},id=>id);
  assert.match(completed,/data-i18n="taskHistory"/);assert.match(completed,/data-i18n="reviewResult"/);
  assert.match(completed,/  ชื่อจริง  /);assert.match(completed,/  เหตุผลจริง  /);
  const guidance=workflows.uncertainSubmitGuidance();
  assert.match(guidance,/data-i18n="submitUnconfirmed"/);assert.match(guidance,/data-wf="reload"/);
  assert.match(guidance,/data-i18n="reloadLatest"/);
  for(const key of ['projectListPage','emptyProjectList','submitUnconfirmed']) assert.ok(catalog[key][0]&&catalog[key][1]);
});

test('unavailable task and history links expose translatable labels without altering user text',()=>{
  const panel=workflows.linkedTaskPanel(null);
  assert.match(panel,/data-i18n="linkedTaskUnavailable"/);
  assert.match(panel,/data-i18n="linkedTaskNotInQueue"/);
  const stage=workflows.linkedTaskPanel({stage:{title:'  ชื่องานจริง  '}});
  assert.match(stage,/  ชื่องานจริง  /);
  const plan={stages:[]};
  const detail={id:'p',plan,runtime:{extensions:[]},capabilities:{report:true},history:[
    {seq:1,type:'extension_requested',detail:{stage_id:'s',proposed_due_on:'2026-12-04',reason:'  ข้อความจริง  '}}
  ]};
  const html=workflows.timeline(detail,id=>id,id=>id);
  assert.match(html,/data-i18n="proposedDate"/);
  assert.match(html,/data-i18n="downloadPrintReport"/);
  assert.match(html,/  ข้อความจริง  /);
  const extensionPlan={stages:[]};
  const extensionHtml=workflows.publishedPlan({id:'p',status:'active',config:{brief:''},plan:extensionPlan,
    baseline:extensionPlan,runtime:{extensions:[{stage_id:'s',status:'pending',proposed_due_on:'2026-12-04',
      requester_id:'a',reason:'  เหตุผลจริง  ',decided_at:'2026-12-03T00:00:00Z',decision_by:'b'}]}},id=>id,id=>id);
  assert.match(extensionHtml,/data-i18n="extensionRequests"/);
  assert.match(extensionHtml,/data-i18n="extensionDecidedAt"/);
  assert.match(extensionHtml,/  เหตุผลจริง  /);
  for(const key of ['linkedTaskUnavailable','linkedTaskNotInQueue','proposedDate','downloadPrintReport',
    'openReturnedComment','extensionRequests','extensionDecidedAt','extensionPendingNotice']) {
    assert.equal(catalog[key].length,2);assert.ok(catalog[key][0]);assert.ok(catalog[key][1]);
    assert.notEqual(catalog[key][0],catalog[key][1]);
  }
});

test('parallel source validation preserves exact English and provides Thai translations',()=>{
  const messages=[
    'Select the supported Planner launch stages',
    'Select the same single review lead for each reviewed stage',
    'Select a review lead other than each assignee'
  ];
  const lang=createLocale(null);
  for(const message of messages) {
    const html=workflows.validationMessageMarkup(message);
    const match=html.match(/data-i18n="([^"]+)"/);
    assert.ok(match,message);assert.notEqual(lang.text(match[1]),message);
    lang.setLanguage('en');assert.equal(lang.text(match[1]),message);lang.setLanguage('th');
  }
  assert.equal(workflows.validationMessageMarkup('<unrecognized>'),'&lt;unrecognized&gt;');
});

test('nested validation field labels switch languages while indexes and unknown fields stay safe',()=>{
  const markup=workflows.validationFieldMarkup('stages.0.reviewers.1.reviewer_id');
  assert.match(markup,/data-i18n="stage"/);
  assert.match(markup,/data-i18n="validationReviewers"/);
  assert.match(markup,/data-i18n="validationReviewer"/);
  assert.match(markup,/<\/span> 1 <span/);assert.match(markup,/<\/span> 2 <span/);
  const lang=createLocale(null);
  assert.equal(lang.text('stage'),'ขั้นตอน');assert.equal(lang.text('validationReviewers'),'ลำดับผู้ตรวจ');
  lang.setLanguage('en');assert.equal(lang.text('stage'),'Stage');assert.equal(lang.text('validationReviewers'),'Reviewers');
  assert.equal(lang.text('validationReviewer'),'Reviewer');
  assert.match(workflows.validationFieldMarkup('stages.0.<script>'),/&lt;script&gt;/);
});

test('parallel launch and recovery errors use safe translated status messages',()=>{
  for(const [error,options,key] of [
    [{status:401,message:'backend secret'}, {}, 'session_expired'],
    [{status:403,message:'backend secret'}, {}, 'action_denied'],
    [{status:409,message:'backend secret'}, {pending:true}, 'conflict'],
    [{status:400,message:'backend secret'}, {}, 'invalid_request'],
    [{status:400,message:'backend secret'}, {pending:true}, 'service_unavailable'],
    [{status:502,message:'backend secret'}, {pending:true}, 'service_unavailable'],
    [{status:502,message:'backend secret'}, {}, 'workflow_unavailable'],
    [{code:'parallel_recovery_timeout'}, {pending:true}, 'service_unavailable'],
    [{code:'parallel_recovery_timeout'}, {recovering:true}, 'recovery_unconfirmed'],
    [{code:'parallel_recovery_lock_timeout'}, {recovering:true}, 'recovery_lock_timeout'],
    [{message:'backend secret'}, {recovering:true}, 'recovery_unconfirmed'],
    [{code:'parallel_recovery_unavailable'}, {}, 'recovery_storage']
  ]) {
    assert.equal(workflows.parallelLaunchErrorKey(error,options),key);
    const locale=createLocale(null);assert.notEqual(locale.text('parallel_'+key),'parallel_'+key);
    locale.setLanguage('en');assert.notEqual(locale.text('parallel_'+key),'parallel_'+key);
    assert.doesNotMatch(locale.text('parallel_'+key),/backend secret/);
  }
  const safe=workflows.parallelPreviewErrors([
    {field:'stages.0.reviewers',message:'Select a review lead other than each assignee'},
    {field:'stages.0.<secret>',message:'Select a review lead other than each assignee'},
    {field:'stages.0',message:'backend secret'}]);
  assert.equal(safe.length,1);assert.equal(safe[0].field,'stages.0.reviewers');
});
