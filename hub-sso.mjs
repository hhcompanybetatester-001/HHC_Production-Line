// Hub receiver is disabled unless the exact source and broker registry is configured.
// The broker reference and end-user JWT never enter browser storage or responses.
const opaque = /^[A-Za-z0-9_-]{43}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const continuationPattern = /^(?:\/|\/hub\/task\/launch\/[A-Za-z0-9_-]{43})$/;
const sessionName = '__Host-pl_sso', transactionName = '__Secure-pl_sso_tx';
export class HubSsoError extends Error { constructor(status) { super('sso_unavailable'); this.status=status; } }
const fail = status => { throw new HubSsoError(status); };
const encoded = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
const random = () => encoded(crypto.getRandomValues(new Uint8Array(32)));
const cookieHeader = (name,value,path,sameSite,maxAge) => `${name}=${value}; Path=${path}; HttpOnly; Secure; SameSite=${sameSite}; Max-Age=${maxAge}`;
function cookieParts(request,name) {
  return (request.headers.get('cookie')||'').split(';').map(v=>v.trim()).filter(v=>v.split('=',1)[0].trim()===name);
}
function readCookie(request,name) {
  const parts=cookieParts(request,name);
  if(parts.length!==1 || !parts[0].startsWith(name+'=')) return null;
  const value=parts[0].slice(name.length+1); return opaque.test(value)?value:null;
}
function validExpiry(value,now) {
  return typeof value==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) && Date.parse(value)>now;
}
async function boundedText(message,limit,status) {
  if(Number(message.headers.get('content-length'))>limit) fail(status);
  const reader=message.body?.getReader(); if(!reader) return '';
  const chunks=[]; let size=0;
  try { while(true) { const {done,value}=await reader.read(); if(done) break; size+=value.byteLength;
    if(size>limit) { await reader.cancel().catch(()=>{}); fail(status); } chunks.push(value);
  }} finally { reader.releaseLock(); }
  return new TextDecoder().decode(await new Blob(chunks).arrayBuffer());
}
export function createHubSso({env,store,verify,fetchImpl,local=null,now=()=>Date.now(),storeTimeoutMs=5000}) {
  const prod=env?.APP_ENV==='PROD' && env.HUB_SSO_SOURCE_ORIGIN==='https://hhc-production-line.hhc-admin.workers.dev' && env.HUB_SSO_HUB_ORIGIN==='https://hhc-hamhang-hub.hhc-admin.workers.dev';
  const test=env?.APP_ENV==='UAT' && env.HUB_SSO_SOURCE_ORIGIN==='https://production.example.test' && env.HUB_SSO_HUB_ORIGIN==='https://hub.example.test';
  const synthetic=env?.APP_ENV==='UAT' && local?.tuple?.production===env.HUB_SSO_SOURCE_ORIGIN && local?.tuple?.hub===env.HUB_SSO_HUB_ORIGIN && typeof local?.check==='function';
  if(env?.HUB_SSO_ENABLED!=='true' || !(prod||test||synthetic) || ((test||synthetic) && typeof fetchImpl!=='function') || env.HUB_SSO_CLIENT_ID!=='production' || !/^[A-Za-z0-9_-]{43,128}$/.test(env.HUB_SSO_CLIENT_SECRET||'') || !store?.getByName || typeof verify!=='function' || !Number.isInteger(storeTimeoutMs) || storeTimeoutMs<10 || storeTimeoutMs>5000) fail(503);
  const fetchBroker=fetchImpl||fetch;
  const source=env.HUB_SSO_SOURCE_ORIGIN, hub=env.HUB_SSO_HUB_ORIGIN, brokerOrigin=synthetic?local.tuple.hubBackend:hub, callbackUri=source+'/auth/sso/callback';
  const ready=async()=>{if(synthetic)try{await local.check()}catch{fail(503)}};
  const obj=handle=>store.getByName('sso:'+handle);
  // A timeout is an unknown outcome, never an invitation to retry a mutation.
  async function storage(operation) {
    let timer;
    try {await ready();const result=await Promise.race([Promise.resolve().then(operation),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new HubSsoError(503)),storeTimeoutMs);})]);await ready();return result;}
    catch {fail(503);} finally {clearTimeout(timer);}
  }
  const atSource=request=>{ try {return new URL(request.url).origin===source;} catch {return false;} };
  async function check(token,subject) { try { await ready();await verify(token,subject);await ready(); } catch(error) { fail([401,403,503].includes(error?.status)?error.status:503); } }
  async function broker(path,body) {
    let response;
    try { await ready();response=await fetchBroker(brokerOrigin+path,{method:'POST',redirect:'manual',signal:AbortSignal.timeout(10000),headers:new Headers({'content-type':'application/json',authorization:'Basic '+btoa('production:'+env.HUB_SSO_CLIENT_SECRET)}),body:JSON.stringify(body)});await ready(); } catch {fail(503);}
    if(response.status===401||response.status===403) fail(response.status);
    if(!response.ok) fail(503);
    try {const value=JSON.parse(await boundedText(response,16384,503)); if(!value || typeof value!=='object' || Array.isArray(value)) fail(503); return value;} catch {fail(503);}
  }
  function identity(result) {
    if(result?.active!==true || !uuid.test(result.subject_id||'') || !validExpiry(result.expires_at,now()) || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(result.access_token||'') || result.access_token.length>8192) fail(401);
    return result;
  }
  async function begin(request,continuation='/') {
    const urlRequest=new URL(request.url);
    if(request.method!=='GET'||!atSource(request)||urlRequest.pathname!=='/auth/sso/start'||urlRequest.search||!continuationPattern.test(continuation)) fail(400);
    const handle=random(), state=random(), verifier=random();
    const challenge=encoded(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier))));
    await storage(()=>obj(handle).putTransaction({state,verifier,continuation,expiresAt:now()+300000}));
    const url=new URL('/sso/authorize',hub);
    for(const [k,v] of Object.entries({client_id:'production',redirect_uri:callbackUri,state,code_challenge:challenge,code_challenge_method:'S256'})) url.searchParams.set(k,v);
    return new Response(null,{status:303,headers:{location:url.href,'set-cookie':cookieHeader(transactionName,handle,'/auth/sso/callback','None',300),'cache-control':'no-store','referrer-policy':'no-referrer'}});
  }
  async function current(request) {
    if(!atSource(request)) fail(401);
    const handle=readCookie(request,sessionName); if(!handle) fail(401);
    const stored=await storage(()=>obj(handle).getSession());
    if(!stored||!opaque.test(stored.ref||'')||!uuid.test(stored.subjectId||'')||!validExpiry(stored.expiresAt,now())||!continuationPattern.test(stored.continuation||'')) fail(401);
    const result=identity(await broker('/sso/introspect',{session_ref:stored.ref}));
    if(result.subject_id!==stored.subjectId) fail(401);
    await check(result.access_token,result.subject_id);
    return {token:result.access_token,subjectId:result.subject_id,continuation:stored.continuation};
  }
  async function callback(request) {
    const url=new URL(request.url);
    if(request.method!=='POST'||!atSource(request)||url.pathname!=='/auth/sso/callback'||url.search||request.headers.get('origin')!==hub) fail(401);
    if(!/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(request.headers.get('content-type')||'')) fail(400);
    const form=new URLSearchParams(await boundedText(request,2048,400));
    if([...form.keys()].sort().join(',')!=='code,state') fail(400);
    const code=form.get('code'),state=form.get('state'),handle=readCookie(request,transactionName);
    if(!handle||!opaque.test(code||'')||!opaque.test(state||'')) fail(401);
    const transaction=await storage(()=>obj(handle).takeTransaction(state));
    if(!transaction||transaction.expiresAt<=now()||!continuationPattern.test(transaction.continuation||'')||!opaque.test(transaction.verifier||'')) fail(401);
    const result=await broker('/sso/token',{client_id:'production',redirect_uri:callbackUri,code,code_verifier:transaction.verifier});
    if(!opaque.test(result.session_ref||'')||!validExpiry(result.expires_at,now())) fail(401);
    const person=identity(await broker('/sso/introspect',{session_ref:result.session_ref}));
    await check(person.access_token,person.subject_id);
    const session=random(), sessionExpiry=new Date(Math.min(Date.parse(result.expires_at),now()+86400000)).toISOString();
    await storage(()=>obj(session).putSession({ref:result.session_ref,subjectId:person.subject_id,expiresAt:sessionExpiry,continuation:transaction.continuation}));
    const headers=new Headers({'content-type':'text/html; charset=utf-8','cache-control':'no-store','referrer-policy':'no-referrer','x-content-type-options':'nosniff','content-security-policy':"default-src 'none'; script-src 'sha256-yor9OkeczOuflEHd3hO1stNK4E8DMnpYGuOxQ3CDKmI='; base-uri 'none'; frame-ancestors 'none'"});
    headers.append('set-cookie',cookieHeader(sessionName,session,'/','Strict',Math.max(0,Math.floor((Date.parse(sessionExpiry)-now())/1000))));
    headers.append('set-cookie',cookieHeader(transactionName,'','/auth/sso/callback','None',0));
    headers.append('set-cookie',cookieHeader('__Host-hamhang_session','','/','Lax',0));
    return new Response("<!doctype html><meta charset=utf-8><title>Hamhang</title><script>location.replace('/auth/sso/continue')</script>",{status:200,headers});
  }
  async function proceed(request) {
    if(request.method!=='GET'||!atSource(request)||new URL(request.url).pathname!=='/auth/sso/continue') fail(405);
    const session=await current(request);
    return new Response(null,{status:303,headers:{location:session.continuation,'cache-control':'no-store','referrer-policy':'no-referrer'}});
  }
  async function end(request) {
    if(request.method!=='POST'||!atSource(request)||request.headers.get('origin')!==source) fail(403);
    const handle=readCookie(request,sessionName);
    if(!handle) fail(401);
    await storage(()=>obj(handle).deleteSession());
    const headers=new Headers({'content-type':'application/json','cache-control':'no-store'});
    headers.append('set-cookie',cookieHeader(sessionName,'','/','Strict',0));
    headers.append('set-cookie',cookieHeader('__Host-pl_reauth','','/','Strict',0));
    headers.append('set-cookie',cookieHeader(transactionName,'','/auth/sso/callback','None',0));
    headers.append('set-cookie',cookieHeader('__Host-hamhang_session','','/','Lax',0));
    return new Response('{"ok":true,"returnTo":"/auth/sso/return"}',{headers});
  }
  function returnToHub(request) {
    const url=new URL(request.url);
    if(request.method!=='GET'||!atSource(request)||url.pathname!=='/auth/sso/return') fail(405);
    if(url.search) fail(400);
    return new Response(null,{status:303,headers:{location:hub+'/', 'cache-control':'no-store','referrer-policy':'no-referrer'}});
  }
  return {begin,callback,current,continue:proceed,end,returnToHub,hasSession:request=>cookieParts(request,sessionName).length>0};
}
