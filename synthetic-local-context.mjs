// This capability exists only in an owner-held synthetic UAT process. It is
// never constructed from a browser request or a hosted configuration string.
export function syntheticLocalMarker(env) {
  if(env?.APP_ENV!=='UAT') return false;
  for(const [key,host] of [['HUB_SSO_SOURCE_ORIGIN','production.localhost'],['HUB_SSO_HUB_ORIGIN','hub.localhost']]) {
    try {if(new URL(env[key]).hostname===host) return true;} catch {}
  }
  return false;
}

export function syntheticLocalContext(env) {
  const cap=env?.PL_SYNTHETIC_LOCAL;
  if(cap===undefined) return null;
  const unavailable=()=>{throw Error('fixture_unavailable')};
  if(env?.APP_ENV!=='UAT'||env.APP_MODULES!=='planner'||env.HUB_SSO_ENABLED!=='true'||!cap||typeof cap!=='object'||typeof cap.assertLease!=='function'||typeof cap.isLeaseLive!=='function') unavailable();
  if(['GOOGLE_CALENDAR_ORIGIN','GOOGLE_CALENDAR_CLIENT_ID','GOOGLE_CALENDAR_CLIENT_SECRET','GOOGLE_CALENDAR_SYNC_KEY','GOOGLE_CALENDAR_TOKEN_KEY','BRIEF_DRIVE_FOLDER_URL','REVIEW_MEDIA_AGENT_ORIGIN'].some(key=>Boolean(env[key]))) unavailable();
  const input=cap.tuple, lease=cap.lease;
  if(!input||typeof input!=='object'||!lease||typeof lease!=='object'||!/^[A-Za-z0-9_-]{16,128}$/.test(lease.id||'')||typeof lease.expiresAt!=='string') unavailable();
  const expiry=Date.parse(lease.expiresAt);
  if(!Number.isFinite(expiry)||new Date(expiry).toISOString()!==lease.expiresAt||expiry<=Date.now()||expiry>Date.now()+86400000) unavailable();
  function origin(key,host){let u;try{u=new URL(input[key])}catch{unavailable()}
    if(u.origin!==input[key]||u.protocol!=='http:'||u.hostname!==host||!u.port||!Number.isInteger(Number(u.port))||Number(u.port)<1||Number(u.port)>65535) unavailable();return u.origin;}
  const tuple=Object.freeze({hub:origin('hub','hub.localhost'),production:origin('production','production.localhost'),admin:origin('admin','admin.localhost'),hr:origin('hr','hr.localhost'),issuerApi:origin('issuerApi','127.0.0.1'),issuer:input.issuer,hubBackend:origin('hubBackend','127.0.0.1'),productionBackend:origin('productionBackend','127.0.0.1'),productionApi:origin('productionApi','127.0.0.1')});
  if(tuple.issuer!==tuple.issuerApi+'/auth/v1/simulated'||new Set([tuple.issuerApi,tuple.hubBackend,tuple.productionBackend,tuple.productionApi]).size!==4||env.SUPABASE_URL!==tuple.productionApi||env.HUB_SSO_SOURCE_ORIGIN!==tuple.production||env.HUB_SSO_HUB_ORIGIN!==tuple.hub||(env.HUB_UI_ORIGIN&&env.HUB_UI_ORIGIN!==tuple.hub)) unavailable();
  async function check(){if(Date.now()>=expiry||cap.isLeaseLive()!==true) unavailable();if(await cap.assertLease(tuple)!==true) unavailable();if(Date.now()>=expiry||cap.isLeaseLive()!==true) unavailable();}
  return Object.freeze({tuple,check});
}
