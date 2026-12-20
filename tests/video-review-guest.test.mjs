import {guestRouter} from '../tools/review-guest.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
test('Guest access requires deployment AND administrator. Only one pending preview, with immediate revocation and expiry',async()=>{
 const state={enabled:false,version:0,shares:[],events:[],feedback:[]};
 const preview={size:2};
 const req={path:'/uat/guest',method:'POST',admin:true,ready:false,state,persist:async()=>{},now:100,
   records:[{artifact_id:'sample',drivePreview:preview,probe:{duration_ms:500}}],
   drive:{read:async r=>{assert.equal(r,preview);return 'ok'}}};
 const toggle=enabled=>guestRouter({...req,body:{version:state.version,action:'toggle',enabled}});
 assert.equal((await toggle(true)).status,404);
 req.ready=true;req.admin=false;
 assert.equal((await toggle(true)).status,404);
 req.admin=true;assert.equal((await toggle(true)).status,200);
 const make=async()=>{const resp=await guestRouter({...req,body:{action:'create',hours:1,artifact:'sample',version:state.version}});
   return (await resp.json()).link.split('#')[1]};
 const token=await make();assert(!JSON.stringify(state).includes(token));
 const visit=opts=>guestRouter({...req,path:'/guest/video',method:'GET',admin:false,token,...opts});
 assert.equal((await visit()).status,200);
 for(const opts of [{ready:false},{token:'bad'},{path:'/guest/source'},{path:'/guest/approve'},{now:3600101},{records:[]}]){
  assert.equal((await visit(opts)).status,404)
 }
 const comment=ms=>visit({path:'/guest/comment',method:'POST',body:{ms,text:'color'}});
 assert.equal((await comment(501)).status,404);
 assert.equal((await comment(200)).status,200);
 assert.equal(state.feedback.length,1);
 await guestRouter({...req,body:{version:state.version,action:'revoke',id:state.shares[0].id}});
 assert.equal((await visit()).status,404);
 const second=await make();await toggle(false);await toggle(true);assert.equal((await visit({token:second})).status,404);
});
