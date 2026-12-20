// Private, one-task Cloud Run Job, UAT only. Only a trusted dispatcher may set the input.
import {readFile, mkdtemp, rm, stat} from 'node:fs/promises';
import {createWriteStream} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {pipeline} from 'node:stream/promises';
import {createHash} from 'node:crypto';
import {googleToken,reviewDrive} from './review-drive.mjs';
import {ffprobe,validateMediaProbe} from './review-media-agent.mjs';
import {encodePreview} from './review-preview.mjs';

const uatFolder='1iKmyupTpT_DW4c9RYidmnwFw_XLyYOv-';
const uatPrincipal='hhc-video-review-uat@hhc-video-review-uat.iam.gserviceaccount.com';
export function inputForJob(env){
  const {REVIEW_ARTIFACT_ID:artifact, REVIEW_SOURCE_ID:id, REVIEW_SOURCE_SHA256:sha, REVIEW_SOURCE_BYTES:bytes}=env;
  if(env.APP_ENV!=='UAT'||env.REVIEW_DRIVE_FOLDER_ID!==uatFolder||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(artifact??'')||
      !/^[a-zA-Z0-9_-]{8,200}$/.test(id??'')||!/^[a-f0-9]{64}$/.test(sha??'')||
      !/^[1-9][0-9]{0,8}$/.test(bytes??'')||Number(bytes)>256*1024*1024)throw Error('uat_input_invalid');
  return {artifact,ref:{id,sha,size:Number(bytes),tag:artifact+'-source-'+sha.slice(0,16)}};
}
export async function processPreview({artifact,ref},drive){
  const dir=await mkdtemp(join(tmpdir(),'review-job-'));
  const input=join(dir,'source.mp4'),output=join(dir,'preview.mp4');
  try{
    const hash=createHash('sha256');
    let total=0;
    await pipeline(await drive.read(ref,0,ref.size-1),async function* (chunks){
      for await(const chunk of chunks){
        total+=chunk.byteLength;
        if(total>ref.size)throw Error('size_mismatch');
        hash.update(chunk);yield chunk;
      }
    },createWriteStream(input,{flags:'wx',mode:0o600}));
    if(total!==ref.size||hash.digest('hex')!==ref.sha)throw Error('source_mismatch');
    const src=validateMediaProbe(await ffprobe(input));
    if(src.duration_ms>600000 || Math.max(src.width,src.height)>1920 || Math.min(src.width,src.height)>1080 ||
       src.fps_num>60*src.fps_den) throw Error('uat_media_too_large');
    await encodePreview(input,output,src);
    const dst=validateMediaProbe(await ffprobe(output));
    if(dst.fps_num*src.fps_den!==src.fps_num*dst.fps_den||
       Math.abs(dst.duration_ms-src.duration_ms)>Math.max(2,500*src.fps_den/src.fps_num)||
       Math.abs(src.width*dst.height/(src.height*dst.width)-1)>=0.01||
       dst.audio_codec!==src.audio_codec)throw Error('invalid_preview');
    const {size}=await stat(output);
    if(size>=total)return {kind:'original',size:total};
    const preview=await drive.save({artifact,kind:'preview',path:output,size});
    return {kind:'preview',width:dst.width,height:dst.height,duration:dst.duration_ms,preview};
  }finally{await rm(dir,{recursive:true,force:true})}
}

export function cloudDriveToken(request=fetch) {
  const principal=process.env.APP_ENV==='PROD' && process.env.K_SERVICE==='review-media-prod'
    ? 'review-drive-prod@hhc-video-review-prod.iam.gserviceaccount.com' : uatPrincipal;
  let cached, until=0;
  return async()=>{
    if(cached && Date.now()<until) return cached;
    const opts={redirect:'error',signal:AbortSignal.timeout(10000)};
    const meta=await request('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
      {...opts,headers:{'Metadata-Flavor':'Google'}});
    if(!meta.ok || meta.headers.get('metadata-flavor')!=='Google')throw Error('metadata_unavailable');
    const {access_token:token}=await meta.json();
    if(!token)throw Error('identity_unavailable');
    const res=await request('https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/'+principal+':generateAccessToken',
      {method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
       headers:{authorization:'Bearer '+token,'content-type':'application/json'},
       body:JSON.stringify({scope:['https://www.googleapis.com/auth/drive.file'],lifetime:'900s'})});
    if(!res.ok)throw Error('identity_denied');
    const data=await res.json();
    if(!data.accessToken || !(Date.parse(data.expireTime)>Date.now()))throw Error('identity_denied');
    until=Date.parse(data.expireTime)-90000;
    return cached=data.accessToken;
  };
}
async function main(){
  const input=inputForJob(process.env);
  const path=process.env.REVIEW_GOOGLE_DRIVE_SA_JSON_FILE;
  delete process.env.REVIEW_GOOGLE_DRIVE_SA_JSON_FILE;
  if(process.env.REVIEW_GOOGLE_DRIVE_SA_JSON)throw Error('file_only');
  let token;
  if(process.env.CLOUD_RUN_JOB){
    if(path || process.env.CLOUD_RUN_JOB!=='review-preview-uat')throw Error('wrong_job');
    token=cloudDriveToken();
  } else {
    if(!path)throw Error('file_only');
    const json=await readFile(path,'utf8');
    if(JSON.parse(json).client_email!==uatPrincipal)throw Error('wrong_account');
    token=googleToken(json);
  }
  const drive=reviewDrive(uatFolder,token);
  const result=await processPreview(input,drive);
  if(result.preview){
    const digest=createHash('sha256');
    for await(const part of await drive.read(result.preview,0,result.preview.size-1))digest.update(part);
    if(digest.digest('hex')!==result.preview.sha)throw Error('readback_failed');
  }
  console.log(JSON.stringify({kind:result.kind,size:result.preview?.size??result.size,width:result.width,height:result.height,duration_ms:result.duration}));
}
if(import.meta.url===pathToFileURL(process.argv[1]??'').href){
  main().catch(e=>{console.error(/^(drive_[a-z_]+|metadata_unavailable|identity_denied|wrong_job|invalid_preview|readback_failed|uat_input_invalid|preview_encoding_failed|uat_media_too_large)$/.test(e.message)?e.message:'Review UAT job failed');process.exitCode=1});
}
