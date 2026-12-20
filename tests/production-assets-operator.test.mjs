import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { useReleaseHistory } from './release-fixture.mjs';
import {
  loadFrozenAssetBundle,
  operatorLock,
  uploadFrozenAssetBundle,
} from '../tools/production-assets-operator.mjs';

const execute=promisify(execFile);
useReleaseHistory();
const root=fileURLToPath(new URL('..',import.meta.url));

test('operator lock pins the frozen package, target and reviewed upload module',async()=>{
  const lock=JSON.parse(await readFile(new URL('../release/production/assets-operator-lock.json',import.meta.url),'utf8'));
  assert.deepEqual(operatorLock,lock);
  assert.equal(lock.releasePackageCommit,'1ccfd41d1d38a9ee13bb5e54a782d6fb93792f33');
  assert.equal(lock.sourceBaseline,'8d4899acfdf601b51e59d079db69f8cfeb9275fb');
  assert.equal(lock.manifestSha256,'80588dd633a8a6093a5434e7a8bfdf58621b4a7decda7ef29bcd2f83a144cc79');
  assert.equal(lock.cloudflareAccountId,'0898cd59640695ae6458cf3d2ce07f27');
  assert.equal(lock.worker,'hhc-production-line');
  assert.equal(lock.uploadModuleSha256,'a23e3ac4c03d874225913bf6c0f8d74feb18d996c55f5cb73b05318508be39f1');
});

test('manifest reads only verified Git blobs from the frozen source baseline',async()=>{
  const bundle=await loadFrozenAssetBundle();
  assert.equal(bundle.files,41);
  assert(bundle.bytes>0);
  assert.equal(bundle.assets.size,41);
  assert.equal(Object.keys(bundle.manifest).length,41);
  assert(bundle.manifest['/workflows.js']);
  assert.equal(bundle.manifest['/admin.html'],undefined);
  assert.equal(bundle.assetsSha256,operatorLock.assetsSha256);
});

test('upload accepts only private session shape and writes completion outside the repo',async()=>{
  const bundle=await loadFrozenAssetBundle();
  const keys=[...bundle.assets.keys()];
  const calls=[];
  const uploader={
    validateBuckets(buckets,assets){ calls.push(['validate',buckets.length,assets.size]); },
    async uploadBuckets({buckets,assets,token}){
      calls.push(['upload',buckets.flat().length,assets.size,token.length]);
      return 'completion.header.signature';
    },
    async writePrivateCompletion(value){ calls.push(['write',value.length]); return 'C:/private/completion.jwt'; },
  };
  await assert.rejects(uploadFrozenAssetBundle({jwt:'a.b.c',buckets:[[keys[0]]],extra:true},bundle,uploader),/private_input_invalid/);
  const result=await uploadFrozenAssetBundle({jwt:'header.payload.signature',buckets:[keys.slice(0,20),keys.slice(20)]},bundle,uploader);
  assert.deepEqual(result,{result:'uploaded',files:41,completionPath:'C:/private/completion.jwt'});
  assert.deepEqual(calls,[['validate',2,41],['upload',41,41,24],['write',27]]);
});

test('manifest CLI is read-only and returns the pinned target inventory',async()=>{
  const tool=fileURLToPath(new URL('../tools/production-assets-operator.mjs',import.meta.url));
  const output=await execute(process.execPath,[tool,'manifest'],{cwd:root,maxBuffer:8*1024*1024});
  const result=JSON.parse(output.stdout);
  assert.equal(result.target.accountId,operatorLock.cloudflareAccountId);
  assert.equal(result.target.worker,operatorLock.worker);
  assert.equal(result.files,41);
  assert.equal(Object.keys(result.manifest).length,41);
});
