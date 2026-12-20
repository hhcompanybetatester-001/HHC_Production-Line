import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync,verify} from 'node:crypto';
import {readFile,writeFile,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {googleToken,reviewDrive} from '../tools/review-drive.mjs';
const folder='qaFolderId';
const artifact='eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
test('OAuth assertion is local, short-lived and limited to drive.file',async()=>{
 const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
 const get=googleToken(JSON.stringify({client_email:'qa@example.iam.gserviceaccount.com',type:'service_account',
 private_key:privateKey.export({type:'pkcs8',format:'pem'})}),async(url,opts)=>{
  assert.equal(url,'https://oauth2.googleapis.com/token');
  const [h,p,sig]=opts.body.get('assertion').split('.');
  assert.ok(verify('RSA-SHA256',Buffer.from(h+'.'+p),publicKey,Buffer.from(sig,'base64url')));
  const claims=JSON.parse(Buffer.from(p,'base64url'));
  assert.equal(claims.scope,'https://www.googleapis.com/auth/drive.file');
  assert.equal(claims.exp-claims.iat,3600);
  return Response.json({access_token:'synthetic',token_type:'Bearer',expires_in:3600});
 });
 assert.equal(await get(),'synthetic');
});
test('private Drive supports chunk resume, duplicate detection, range reads, tamper rejection',async t=>{
 const temp=await mkdtemp(join(tmpdir(),'draft-fixture-'));
 const path=join(temp,'qa.mp4'); t.after(()=>rm(temp,{recursive:true,force:true}));
 const data=Buffer.alloc(8388629,42);await writeFile(path,data);
 let info,uploadCount=0,received=0;
 const sha=createHash('sha256').update(data).digest('hex');
 const save={artifact,kind:'source',path,size:data.length,sha};
 const drive=reviewDrive(folder,async()=>'mock',async(url,opts)=>{
  const u=new URL(url);assert.equal(u.origin,'https://www.googleapis.com');assert.equal(opts.headers.authorization,'Bearer mock');
  if(u.searchParams.has('q'))return Response.json({files:received===data.length?[info]:[]});
  if(opts.method==='POST'){
   uploadCount++;info={...JSON.parse(opts.body),id:'qaAssetId',sha256Checksum:sha,size:String(data.length),trashed:false};
   return new Response(null,{headers:{location:'https://www.googleapis.com/upload/drive/v3/files?upload_id=qa'}});
  }
  if(opts.method==='PUT'){
   assert.ok(opts.headers['content-range'].startsWith('bytes '+received+'-'));received+=opts.body.length;
   if(received<data.length)return new Response(null,{status:308,headers:{range:'bytes=0-'+(received-1)}});
   return Response.json(info);
  }
  if(u.searchParams.get('alt')==='media'){
   assert.equal(opts.headers.range,'bytes=200-550');
   return new Response(data.subarray(200,551),{status:206,headers:{'content-range':'bytes 200-550/'+data.length}});
  }
  return Response.json(info);
 });
 const ref=await drive.save(save);assert.equal(received,data.length);
 assert.deepEqual(await drive.save(save),ref);assert.equal(uploadCount,1);
 assert.equal((await new Response(await drive.read(ref,200,550)).arrayBuffer()).byteLength,351);
 info.parents=['anotherFolder'];await assert.rejects(drive.read(ref,200,550),/mismatch/);
 await assert.rejects(drive.save({...save,sha:'bad'}),/digest/);
 await assert.rejects(drive.read(ref,-1,2),/range/);
 const hostile=reviewDrive(folder,async()=>'mock',async (url,opts)=>opts.method==='POST'?
 new Response(null,{headers:{location:'https://example.org/upload/drive/v3/files'}}):Response.json({files:[]}));
 await assert.rejects(hostile.save(save),/origin/);
});

test('malformed credentials do not echo JSON fragments in startup errors',()=>{
 for(const input of [undefined,'null','wrong-value','{"private_key":"dummy"']){
   assert.throws(()=>googleToken(input),{message:'drive_account'});
 }
});
