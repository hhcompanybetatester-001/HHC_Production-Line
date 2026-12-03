import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { createSignedFixtureSessionStore } from './signed-native-session-store.mjs';

// Actual pinned issuer source, fake PostgreSQL driver; no listener is opened.
// Use only a source checkout of the synthetic runner, never its private state.
const issuerFile=process.env.PL_SYNTHETIC_ISSUER_SOURCE;
if(!issuerFile) throw Error('synthetic_issuer_source_required');
const bytes=await readFile(issuerFile);
if(createHash('sha256').update(bytes).digest('hex')!=='d3dba25bc1f7591b33528d0a6713c1771b828fd1424f8e369cc371811809b841') throw Error('synthetic_issuer_source_mismatch');
const {createFixtureIssuer}=await import(pathToFileURL(issuerFile).href);
const now=2000000000;
function fixture({breakCreate=false}={}) {
  const account={phone:'+999'+String(randomInt(1e10)).padStart(10,'0'),password:randomBytes(32).toString('base64url'),subjectId:randomUUID()};
  const issuer='http://127.0.0.1:60332/auth/v1/simulated';
  const target={database:'pl_signed_fixture_0123456789abcdef',port:60331,issuer};
  const authority=new Map(),native=new Map();let quarantines=0;
  const connect=async()=>({async query(sql,params=[]){
    if(sql.includes('current_database()'))return {rows:[{database:target.database,role:'pl_fixture_issuer',host:'127.0.0.1/32',port:target.port}]};
    if(sql.startsWith('SELECT issuer FROM pl_fixture.settings'))return {rows:[{issuer}]};
    if(sql.startsWith('INSERT INTO pl_fixture.session_authority')){if(breakCreate)throw Error('synthetic unavailable');const [id,subject,family,expires]=params;authority.set(id,{subject,family,expires,revoked:false});return {rows:[{session_id:id}]};}
    if(sql.startsWith('INSERT INTO auth.sessions')){native.set(params[0],params[1]);return {rows:[]};}
    if(sql.startsWith('SELECT subject_id')){const r=authority.get(params[0]);return {rows:r?[{subject_id:r.subject,family_id:r.family,expires_epoch:r.expires,revoked:r.revoked,fresh:r.expires>now}]:[]};}
    if(sql.startsWith('SELECT user_id FROM auth.sessions')){const subject=native.get(params[0]);return {rows:subject?[{user_id:subject}]:[]};}
    if(sql.startsWith('UPDATE pl_fixture.session_authority')){authority.get(params[0]).revoked=true;return {rows:[]};}
    if(sql.startsWith('DELETE FROM auth.sessions')){native.delete(params[0]);return {rows:[]};}
    return {rows:[]};
  },async end(){}});
  const store=createSignedFixtureSessionStore({target,allowedSubjects:[account.subjectId],connect,assertOwned:async()=>true,
    quarantine:async()=>{quarantines++;return true;},now:()=>now});
  const server=createFixtureIssuer({issuer,account,secret:randomBytes(32),sessionStore:store,now:()=>now});
  async function request(method,url,{body,token}={}) {
    const req=Readable.from(body?[Buffer.from(JSON.stringify(body))]:[]);req.method=method;req.url=url;
    req.headers={...(body?{'content-type':'application/json'}:{}),...(token?{authorization:'Bearer '+token}:{})};
    let status,payload;const res={headersSent:false,setHeader(){},writeHead(value){status=value;this.headersSent=true;return this;},end(value){payload=value;}};
    await server.handle(req,res);return {status,body:payload?JSON.parse(payload):null};
  }
  return {account,request,get quarantines(){return quarantines;}};
}
test('actual synthetic issuer signs and checks DB-backed hook before and after revocation',async()=>{
  const f=fixture(),login=await f.request('POST','/token?grant_type=password',{body:{phone:f.account.phone,password:f.account.password}});
  assert.equal(login.status,200);const token=login.body.access_token;assert.equal(typeof token,'string');
  assert.equal((await f.request('POST','/session/introspect',{token})).status,200);
  assert.equal((await f.request('POST','/logout',{token})).status,204);
  assert.equal((await f.request('POST','/session/introspect',{token})).status,401);
});
test('actual issuer fails closed and quarantines when session create is unavailable',async()=>{
  const f=fixture({breakCreate:true}),login=await f.request('POST','/token?grant_type=password',{body:{phone:f.account.phone,password:f.account.password}});
  assert.equal(login.status,503);assert.equal(login.body?.access_token,undefined);assert(f.quarantines>0);
});
