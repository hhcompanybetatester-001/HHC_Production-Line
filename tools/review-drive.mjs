// Drive stores the MP4s. Only the signed media gateway receives Drive credentials.
import {createHash,sign} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {open} from 'node:fs/promises';
const tokenUrl='https://oauth2.googleapis.com/token';
const base='https://www.googleapis.com';
const fields='id,size,sha256Checksum,parents,trashed,appProperties';
const validId=x=>typeof x==='string' && /^[a-zA-Z0-9_-]{8,200}$/.test(x);
const requireOk=(ok,reason)=>{ if(!ok) throw new Error('drive_'+reason); };
const enc=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
export function googleToken(credentials,request=fetch) {
  let sa;
  try { sa=JSON.parse(credentials.trim()); } catch { throw new Error('drive_account'); }
  requireOk(sa && typeof sa==='object','account');
  requireOk(sa.type==='service_account' && /^[^@\s]+@[^@\s]+\.gserviceaccount\.com$/.test(sa.client_email)
   && typeof sa.private_key==='string','account');
  let cached,expires=0;
  return async()=>{
    const now=Math.floor(Date.now()/1000);
    if(cached && now<expires-90) return cached;
    const claims={iss:sa.client_email,scope:'https://www.googleapis.com/auth/drive.file',aud:tokenUrl,iat:now,exp:now+3600};
    const jwt=enc({alg:'RS256',typ:'JWT'})+'.'+enc(claims);
    const assertion=jwt+'.'+sign('RSA-SHA256',Buffer.from(jwt),sa.private_key).toString('base64url');
    const res=await request(tokenUrl,{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
      body:new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer',assertion})});
    requireOk(res.ok,'oauth');
    const data=await res.json();
    requireOk(data.token_type==='Bearer' && !!data.access_token && data.expires_in>0 && data.expires_in<=3600,'oauth');
    expires=now+Number(data.expires_in);cached=data.access_token;
    return cached;
  };
}
async function digest(path) {
  const h=createHash('sha256');
  for await(const chunk of createReadStream(path)) h.update(chunk);
  return h.digest('hex');
}
export function reviewDrive(folder,token,request=fetch) {
  requireOk(validId(folder),'folder');
  const call=async(url,opts={})=>request(url,{...opts,redirect:'manual',signal:opts.signal??AbortSignal.timeout(90000),
    headers:{...opts.headers,authorization:'Bearer '+await token()}});
  const check=(file,ref)=>{
    requireOk(validId(file.id) && file.parents?.length===1 && file.parents[0]===folder && !file.trashed &&
      file.appProperties?.hhcReview===ref.tag && Number(file.size)===ref.size && file.sha256Checksum===ref.sha,'mismatch');
    return {...ref,id:file.id};
  };
  async function save({artifact,kind,path,size,sha}) {
    requireOk(/^[a-f0-9-]{36}$/.test(artifact) && ['source','preview'].includes(kind) && Number.isSafeInteger(size) && size>0,'input');
    const hash=await digest(path);
    requireOk(!sha || hash===sha,'local_digest');
    const tag=artifact+'-'+kind+'-'+hash.slice(0,16);
    const ref={tag,size,sha:hash};
    const search=new URLSearchParams({q:"'"+folder+"' in parents and trashed = false and appProperties has { key='hhcReview' and value='"+tag+"' }",
      fields:'nextPageToken,incompleteSearch,files('+fields+')',supportsAllDrives:'true',includeItemsFromAllDrives:'true',pageSize:'2'});
    const found=await call(base+'/drive/v3/files?'+search);
    requireOk(found.ok,'lookup');
    const list=await found.json();
    requireOk(!list.incompleteSearch && !list.nextPageToken && list.files?.length<=1,'ambiguous');
    if(list.files.length) return check(list.files[0],ref);
    const upload=await call(base+'/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields='+fields,{
      method:'POST',headers:{'content-type':'application/json','x-upload-content-length':String(size),'x-upload-content-type':'video/mp4'},
      body:JSON.stringify({name:tag+'.mp4',parents:[folder],mimeType:'video/mp4',appProperties:{hhcReview:tag}})});
    requireOk(upload.ok && upload.headers.has('location'),'init');
    const target=new URL(upload.headers.get('location'));
    requireOk(target.origin===base && target.pathname==='/upload/drive/v3/files' && !target.username && !target.password,'origin');
    const file=await open(path,'r');
    try {
      let start=0,retries=0,probe=false;
      const buffer=Buffer.alloc(Math.min(size,8*1024*1024));
      while(start<size) {
        const count=probe?0:Math.min(size-start,buffer.length);
        if(count) requireOk((await file.read(buffer,0,count,start)).bytesRead===count,'read');
        const range=probe?'bytes */'+size:'bytes '+start+'-'+(start+count-1)+'/'+size;
        const response=await call(target.href,{method:'PUT',headers:{'content-range':range,'content-type':'video/mp4'},
          body:buffer.subarray(0,count)}).catch(()=>null);
        if(!response || response.status>=500 || response.status===429){
          requireOk(++retries<=3,'retry_limit');probe=true;
          await new Promise(resolve=>setTimeout(resolve,500*2**retries));continue;
        }
        if(response.ok) return check(await response.json(),ref);
        requireOk(response.status===308,'upload');
        const progress=/^bytes=0-(\d+)$/.exec(response.headers.get('range')||'');
        const next=progress?Number(progress[1])+1:0;
        requireOk(next>=start && next<size && next<=start+buffer.length,'range');
        if(next===start)requireOk(++retries<=3,'stalled');else retries=0;
        start=next;probe=false;
      }
      throw new Error('drive_incomplete');
    } finally { await file.close(); }
  }
  async function read(ref,start,end) {
    requireOk(validId(ref.id) && Number.isSafeInteger(start) && Number.isSafeInteger(end) && start>=0 && start<=end && end<ref.size,'range');
    const url=base+'/drive/v3/files/'+ref.id+'?supportsAllDrives=true';
    const meta=await call(url+'&fields='+fields);
    requireOk(meta.ok,'metadata');
    check(await meta.json(),ref);
    const res=await call(url+'&alt=media',{headers:{range:'bytes='+start+'-'+end},signal:AbortSignal.timeout(4*3600000)});
    requireOk(res.status===206 && res.headers.get('content-range')==='bytes '+start+'-'+end+'/'+ref.size,'stream');
    return res.body;
  }
  return {save,read};
}
