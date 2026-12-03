const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const validId = value => typeof value === 'string' && idPattern.test(value);
const markerKey = actor => 'wf-final-parallel:' + actor;
const payloadKey = actor => 'wf-final-parallel-payload:' + actor;

function unavailable(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function withActorLock(actor, locks, fn) {
  if (!validId(actor) || !locks || typeof locks.request !== 'function') throw unavailable('parallel_recovery_unavailable');
  return locks.request(markerKey(actor), fn);
}

function readMarker(storage, actor) {
  const raw = storage.getItem(markerKey(actor));
  if (raw === null) return null;
  const marker = JSON.parse(raw);
  if (!marker || marker.actor !== actor || !validId(marker.projectId) || !validId(marker.requestId)) {
    throw unavailable('parallel_recovery_invalid');
  }
  return marker;
}

function readPayload(session,actor,marker) {
  const raw=session.getItem(payloadKey(actor));
  if(raw===null) return null;
  const payload=JSON.parse(raw);
  if(!payload || payload.actor!==actor || payload.projectId!==marker.projectId ||
     payload.requestId!==marker.requestId || payload.configuration?.workflow_kind!=='planner_parallel_v1') {
    throw unavailable('parallel_recovery_invalid');
  }
  return payload;
}

export function createFinalPlannerLaunchDraft({createDraft,createStage,defaults,selection,labels}) {
  if (typeof createDraft !== 'function' || typeof createStage !== 'function' || !selection ||
      (!selection.plot && !selection.graphic) || !validId(selection.reviewer) ||
      ['plot','graphic','filming','editing'].some(k => selection[k] && !validId(selection[k])) ||
      (selection.plot && (!selection.filming || !selection.editing)) ||
      ['plot','graphic','editing'].some(k => selection[k] && selection[k] === selection.reviewer) ||
      !labels || ['plot','graphic','filming','editing'].some(k => !labels[k] ||
        ['title','brief','deliverable'].some(field => typeof labels[k][field] !== 'string'))) {
    throw unavailable('parallel_invalid_people');
  }
  const draft = createDraft(defaults);
  draft.workflow_kind='planner_parallel_v1'; draft.stage_flow='dependencies'; draft.stages=[];
  const add=(kind,assignee,dependencies,completion='review')=>{
    const stage=createStage();
    if (!validId(stage.id) || (completion==='review' && (!Array.isArray(stage.reviewers) || stage.reviewers.length!==1))) {
      throw unavailable('parallel_invalid_stage');
    }
    Object.assign(stage,{stage_type:kind,...labels[kind],assignee_id:assignee,depends_on:dependencies,
      completion_mode:completion,review_video:false});
    if(completion==='submit') stage.reviewers=[];
    else stage.reviewers[0].reviewer_id=selection.reviewer;
    draft.stages.push(stage);return stage;
  };
  const plot=selection.plot ? add('plot',selection.plot,[]) : null;
  if(selection.graphic) add('graphic',selection.graphic,[]);
  if(plot){const filming=add('filming',selection.filming,[plot.id],'submit');add('editing',selection.editing,[filming.id]);}
  return draft;
}

export async function startParallelAttempt({actor,projectId,configuration,makeId,storage,session,locks,request}) {
  const observed=readMarker(storage,actor);
  return withActorLock(actor,locks,async()=>{
    let marker=readMarker(storage,actor), pending;
    if(marker) {
      pending=readPayload(session,actor,marker);
      if(!pending) return {state:'unresolved',projectId:marker.projectId};
    } else {
      if(observed) return {state:'superseded',projectId:observed.projectId};
      const requestId=makeId();
      if(!validId(projectId) || !validId(requestId) || configuration?.workflow_kind!=='planner_parallel_v1') {
        throw unavailable('parallel_recovery_invalid');
      }
      marker={actor,projectId,requestId};
      pending={...marker,configuration};
      session.setItem(payloadKey(actor),JSON.stringify(pending));
      if(!readPayload(session,actor,marker)) throw unavailable('parallel_recovery_unavailable');
      storage.setItem(markerKey(actor),JSON.stringify(marker));
      const check=readMarker(storage,actor);
      if(!check || check.projectId!==projectId || check.requestId!==requestId) throw unavailable('parallel_recovery_unavailable');
    }
    const result=await request({projectId:marker.projectId,request_id:marker.requestId,expected_actor_id:actor,configuration:pending.configuration});
    if(result?.outcome==='rejected') {
      if(result.reason!=='validation'||result.request_id!==marker.requestId||result.project_id!==marker.projectId) {
        throw unavailable('parallel_recovery_invalid');
      }
      session.removeItem(payloadKey(actor));
      storage.removeItem(markerKey(actor));
      if(readMarker(storage,actor)!==null) throw unavailable('parallel_recovery_unavailable');
      return {state:'rejected',projectId:marker.projectId,configuration:pending.configuration};
    }
    return {state:'sent',projectId:marker.projectId,result};
  });
}

export async function inspectParallelAttempt({actor,storage,session,locks}) {
  return withActorLock(actor,locks,async()=>{
    const marker=readMarker(storage,actor);
    if(!marker) return {state:'none'};
    return {state:readPayload(session,actor,marker)?'retryable':'unresolved',projectId:marker.projectId};
  });
}

export async function resolveParallelAttempt({actor,storage,session,locks,readProject}) {
  return withActorLock(actor,locks,async()=>{
    const marker=readMarker(storage,actor);
    if(!marker) return {state:'none'};
    const project=await readProject(marker.projectId);
    if(project?.id!==marker.projectId || !['active','closed'].includes(project?.status)) {
      throw unavailable('parallel_recovery_unconfirmed');
    }
    storage.removeItem(markerKey(actor));
    session.removeItem(payloadKey(actor));
    return {state:'resolved',projectId:marker.projectId};
  });
}
