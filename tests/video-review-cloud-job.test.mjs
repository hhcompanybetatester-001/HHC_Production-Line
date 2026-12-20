import test from 'node:test';
import assert from 'node:assert/strict';
import {inputForJob,processPreview,cloudDriveToken} from '../tools/review-cloud-job.mjs';
import {createHash,randomUUID} from 'node:crypto';
const sample={APP_ENV:'UAT',REVIEW_DRIVE_FOLDER_ID:'1iKmyupTpT_DW4c9RYidmnwFw_XLyYOv-',REVIEW_ARTIFACT_ID:randomUUID(),REVIEW_SOURCE_ID:'fakeDriveSource',
  REVIEW_SOURCE_SHA256:createHash('sha256').update('abcd').digest('hex'),REVIEW_SOURCE_BYTES:'4'};
test('Cloud Run requests a short-lived drive.file credential only for the UAT identity',async()=>{
  let calls=0;
  const get=cloudDriveToken(async(url,options)=>{
    ++calls;
    assert.equal(options.redirect,'error');
    if(calls===1){
      assert.equal(new URL(url).hostname,'metadata.google.internal');
      assert.equal(options.headers['Metadata-Flavor'],'Google');
      return Response.json({access_token:'mock'},{headers:{'Metadata-Flavor':'Google'}});
    }
    assert.equal(url,'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/hhc-video-review-uat@hhc-video-review-uat.iam.gserviceaccount.com:generateAccessToken');
    assert.equal(options.headers.authorization,'Bearer mock');
    assert.deepEqual(JSON.parse(options.body),{scope:['https://www.googleapis.com/auth/drive.file'],lifetime:'900s'});
    return Response.json({accessToken:'drive',expireTime:new Date(Date.now()+900000).toISOString()});
  });
  assert.equal(await get(),'drive');assert.equal(await get(),'drive');assert.equal(calls,2);
});
test('refuse missing metadata response header or permission',async()=>{
  await assert.rejects(cloudDriveToken(async()=>Response.json({access_token:'mock'}))(),/metadata_unavailable/);
  await assert.rejects(cloudDriveToken(async(_,o)=>o.method==='POST'?new Response('',{status:403}):
    Response.json({access_token:'mock'},{headers:{'Metadata-Flavor':'Google'}}))(),/identity_denied/);
});
test('cloud job restricts account scope, folder, input size and identifiers',()=>{
  const {artifact,ref}=inputForJob(sample);
  assert.equal(ref.tag,artifact+'-source-'+sample.REVIEW_SOURCE_SHA256.slice(0,16));
  for(const patch of [{APP_ENV:'PROD'},{REVIEW_DRIVE_FOLDER_ID:'another'},{REVIEW_ARTIFACT_ID:'../'},{REVIEW_SOURCE_ID:'https://other/'},{REVIEW_SOURCE_SHA256:'xx'},{REVIEW_SOURCE_BYTES:'0'},{REVIEW_SOURCE_BYTES:'268435457'}]){
    assert.throws(()=>inputForJob({...sample,...patch}),/uat_input_invalid/);
  }
});
test('cloud job rejects overrun, short read and changed bytes before encoding or upload',async()=>{
  for(const value of ['abcde','abc','abce']){
    const drive={read:async()=>new Response(value).body,save(){assert.fail('unexpected upload')}};
    await assert.rejects(processPreview(inputForJob(sample),drive),/size_mismatch|source_mismatch/);
  }
});
