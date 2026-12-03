const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const validId = value => typeof value === 'string' && idPattern.test(value);
const markerKey = actor => 'wf-final-parallel:' + actor;
const payloadKey = actor => 'wf-final-parallel-payload:' + actor;

function unavailable(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

async function withActorLock(actor, locks, fn,lockTimeoutMs=45_000) {
  if (!validId(actor) || !locks || typeof locks.request !== 'function') throw unavailable('parallel_recovery_unavailable');
  if(!Number.isFinite(lockTimeoutMs)||lockTimeoutMs<=0) throw unavailable('parallel_recovery_unavailable');
  const controller=new AbortController();let timer,expired=false,acquired=false;
  try {
    return await Promise.race([
      locks.request(markerKey(actor),{signal:controller.signal},()=>{
        if(expired) throw unavailable('parallel_recovery_lock_timeout');
        acquired=true;clearTimeout(timer);return fn();
      }),
      new Promise((_,reject)=>{timer=setTimeout(()=>{if(!acquired){expired=true;reject(unavailable('parallel_recovery_lock_timeout'));controller.abort();}},lockTimeoutMs);})
    ]);
  } finally {clearTimeout(timer);}
}

async function boundedRequest(fn,timeoutMs=45_000) {
  if(!Number.isFinite(timeoutMs) || timeoutMs<=0) throw unavailable('parallel_recovery_unavailable');
  const controller=new AbortController();let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(()=>fn(controller.signal)),
      new Promise((_,reject)=>{timer=setTimeout(()=>{reject(unavailable('parallel_recovery_timeout'));controller.abort();},timeoutMs);})
    ]);
  } finally {clearTimeout(timer);}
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
  if(!payload || !validId(payload.actor) || !validId(payload.projectId) || !validId(payload.requestId) ||
     payload.configuration?.workflow_kind!=='planner_parallel_v1') {
    throw unavailable('parallel_recovery_invalid');
  }
  if(payload.actor!==actor || payload.projectId!==marker.projectId || payload.requestId!==marker.requestId) return null;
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

export async function startParallelAttempt({actor,projectId,configuration,makeId,storage,session,locks,request,timeoutMs,lockTimeoutMs}) {
  const observed=readMarker(storage,actor);
  return withActorLock(actor,locks,async()=>{
    let marker=readMarker(storage,actor), pending;
    if(marker) {
      pending=readPayload(session,actor,marker);
      if(!pending) return {state:'unresolved',projectId:marker.projectId,requestId:marker.requestId};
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
    const result=await boundedRequest(signal=>request({projectId:marker.projectId,request_id:marker.requestId,expected_actor_id:actor,configuration:pending.configuration},signal),timeoutMs);
    if(result?.outcome==='rejected') {
      if(result.reason!=='validation'||result.sealed!==true||result.request_id!==marker.requestId||result.project_id!==marker.projectId) {
        throw unavailable('parallel_recovery_invalid');
      }
      storage.removeItem(markerKey(actor));
      if(readMarker(storage,actor)!==null) throw unavailable('parallel_recovery_unavailable');
      try {session.removeItem(payloadKey(actor));} catch {}
      return {state:'rejected',projectId:marker.projectId,configuration:pending.configuration};
    }
    return {state:'sent',projectId:marker.projectId,result};
  },lockTimeoutMs);
}

export async function inspectParallelAttempt({actor,storage,session,locks,lockTimeoutMs}) {
  return withActorLock(actor,locks,async()=>{
    const marker=readMarker(storage,actor);
    if(!marker) return {state:'none'};
    return {state:readPayload(session,actor,marker)?'retryable':'unresolved',projectId:marker.projectId,requestId:marker.requestId};
  },lockTimeoutMs);
}

export async function resolveParallelAttempt({actor,storage,session,locks,resolveRequest,expectedProjectId,expectedRequestId,timeoutMs,lockTimeoutMs}) {
  return withActorLock(actor,locks,async()=>{
    const marker=readMarker(storage,actor);
    if(!marker) return {state:'none'};
    if(!validId(expectedProjectId)||!validId(expectedRequestId)) throw unavailable('parallel_recovery_invalid');
    if(marker.projectId!==expectedProjectId || marker.requestId!==expectedRequestId) return {state:'superseded'};
    const result=await boundedRequest(signal=>resolveRequest({projectId:marker.projectId,requestId:marker.requestId},signal),timeoutMs);
    if(!['committed','sealed'].includes(result?.outcome) || result.project_id!==marker.projectId || result.request_id!==marker.requestId) {
      throw unavailable('parallel_recovery_unconfirmed');
    }
    const pending=result.outcome==='sealed'?readPayload(session,actor,marker):null;
    storage.removeItem(markerKey(actor));
    if(readMarker(storage,actor)!==null) throw unavailable('parallel_recovery_unavailable');
    try {session.removeItem(payloadKey(actor));} catch {}
    return {state:result.outcome==='committed'?'resolved':'sealed',projectId:marker.projectId,...(pending?{configuration:pending.configuration}:{})};
  },lockTimeoutMs);
}
