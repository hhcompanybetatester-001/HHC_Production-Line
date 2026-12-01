import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execute=promisify(execFile);
const root=fileURLToPath(new URL('..',import.meta.url));
const defaultUploadModule='C:/AI/Hamhang/HAMHANG — Integration/evidence/production-hhc-admin/release-integration/asset-data-plane/upload-15d5abd.mjs';
const sha256=value=>createHash('sha256').update(value).digest('hex');

export const operatorLock=Object.freeze(JSON.parse(await readFile(
  new URL('../release/production/assets-operator-lock.json',import.meta.url),'utf8'
)));

async function git(args,{encoding='buffer'}={}) {
  const result=await execute('git',args,{cwd:root,encoding,maxBuffer:32*1024*1024,windowsHide:true});
  return result.stdout;
}

function safeAssetPath(path) {
  return typeof path==='string' && path.startsWith('public/') && !path.includes('\\') &&
    path.split('/').every(part=>part && part!=='.' && part!=='..');
}

async function reviewedUploader(modulePath) {
  const absolute=resolve(modulePath ?? process.env.HHC_INTEGRATION_ASSET_UPLOAD_MODULE ?? defaultUploadModule);
  const bytes=await readFile(absolute);
  if(sha256(bytes)!==operatorLock.uploadModuleSha256) throw Error('reviewed_upload_module_changed');
  const module=await import(pathToFileURL(absolute).href);
  for(const name of ['assetKey','validateBuckets','uploadBuckets','writePrivateCompletion']) {
    if(typeof module[name]!=='function') throw Error('reviewed_upload_module_invalid');
  }
  return module;
}

export async function loadFrozenAssetBundle({uploadModulePath}={}) {
  const manifestBytes=await git(['show',`${operatorLock.releasePackageCommit}:release/production/generated/manifest.json`]);
  if(sha256(manifestBytes)!==operatorLock.manifestSha256) throw Error('frozen_manifest_changed');
  const release=JSON.parse(manifestBytes);
  if(release.sourceBaseline!==operatorLock.sourceBaseline ||
      release.targets?.cloudflareAccountId!==operatorLock.cloudflareAccountId ||
      release.targets?.worker!==operatorLock.worker ||
      release.workerDeployment?.entrypoint?.sha256!==operatorLock.workerEntrySha256 ||
      release.workerDeployment?.assets?.sha256!==operatorLock.assetsSha256) {
    throw Error('frozen_release_target_mismatch');
  }
  const files=release.workerDeployment.assets.files;
  if(!Array.isArray(files) || files.length!==41 || files.some(file=>!safeAssetPath(file.path)) ||
      sha256(Buffer.from(JSON.stringify(files),'utf8'))!==operatorLock.assetsSha256) {
    throw Error('frozen_asset_inventory_mismatch');
  }
  const uploader=await reviewedUploader(uploadModulePath);
  const mime={'.html':'text/html; charset=utf-8','.js':'application/javascript; charset=utf-8',
    '.css':'text/css; charset=utf-8','.png':'image/png','.ico':'image/x-icon','.txt':'text/plain; charset=utf-8'};
  const assets=new Map(),manifest={}; let bytes=0;
  for(const file of files) {
    const content=await git(['show',`${operatorLock.sourceBaseline}:${file.path}`]);
    if(content.length!==file.bytes || sha256(content)!==file.sha256) throw Error(`frozen_asset_changed:${file.path}`);
    const contentType=mime[extname(file.path).toLowerCase()];
    if(!contentType) throw Error(`unsupported_asset_type:${file.path}`);
    const key=await uploader.assetKey(content,file.path);
    if(assets.has(key)) throw Error('asset_hash_collision');
    assets.set(key,{bytes:content,contentType});
    manifest['/'+file.path.slice('public/'.length)]={hash:key,size:content.length};
    bytes+=content.length;
  }
  return {assets,manifest,files:files.length,bytes,assetsSha256:operatorLock.assetsSha256,uploader};
}

export async function uploadFrozenAssetBundle(session,bundle,uploader=bundle.uploader) {
  if(!session || Object.keys(session).sort().join(',')!=='buckets,jwt') throw Error('private_input_invalid');
  uploader.validateBuckets(session.buckets,bundle.assets);
  const completion=await uploader.uploadBuckets({buckets:session.buckets,assets:bundle.assets,token:session.jwt});
  const completionPath=await uploader.writePrivateCompletion(completion);
  return {result:'uploaded',files:bundle.files,completionPath};
}

async function main() {
  const action=process.argv[2];
  if(process.argv.length!==3 || !['manifest','upload'].includes(action)) throw Error('usage_manifest_or_upload');
  const bundle=await loadFrozenAssetBundle();
  if(action==='manifest') {
    process.stdout.write(JSON.stringify({
      target:{accountId:operatorLock.cloudflareAccountId,worker:operatorLock.worker},
      releasePackageCommit:operatorLock.releasePackageCommit,sourceBaseline:operatorLock.sourceBaseline,
      manifestSha256:operatorLock.manifestSha256,assetsSha256:bundle.assetsSha256,
      files:bundle.files,bytes:bundle.bytes,manifest:bundle.manifest,
    })+'\n');
    return;
  }
  if(process.stdin.isTTY) throw Error('private_pipe_required');
  let input='';
  for await(const chunk of process.stdin) {
    input+=chunk;
    if(input.length>65536) throw Error('private_input_too_large');
  }
  let session;
  try { session=JSON.parse(input); } catch { throw Error('private_input_invalid'); }
  process.stdout.write(JSON.stringify(await uploadFrozenAssetBundle(session,bundle))+'\n');
}

if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  await main();
}
