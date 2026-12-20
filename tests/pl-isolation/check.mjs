const object=x=>x!==null && typeof x==='object' && !Array.isArray(x);
export function check(uat,prod,approved){
 const errors=[]; const fail=x=>errors.push(x);
 if(!object(uat)||!object(prod)||!object(approved)) return ['invalid_input'];
 const allowed=new Set(['name','account_id','workers_dev','preview_urls','vars','ratelimits']);
 for(const k of Object.keys(uat)) if(!allowed.has(k)) fail('unsupported_config:'+k);
 if(approved.enabled!==true) fail('approval_missing');
 if(typeof uat.name!=='string'||!uat.name||typeof prod.name!=='string'||!prod.name||uat.name===prod.name) fail('worker_name_collision');
 if(!uat.account_id||uat.account_id!==approved.account_id||uat.name!==approved.name) fail('identity_unapproved');
 if(uat.workers_dev!==false||uat.preview_urls!==false) fail('exposure_not_disabled');
 if(!object(uat.vars)||uat.vars.APP_ENV!=='UAT') fail('environment');
 for(const [k,v] of Object.entries(object(uat.vars)?uat.vars:{})) {
   if(k==='APP_ENV') continue;
   if(k!=='API_URL') {fail('unsupported_var:'+k); continue;}
   if(typeof v!=='string'||!v||!object(approved.destinations)||approved.destinations[k]!==v||!object(prod.vars)||Object.values(prod.vars).includes(v)) fail('destination_unapproved:'+k);
 }
 if(uat.ratelimits!==undefined&&!Array.isArray(uat.ratelimits)) fail('invalid_ratelimits');
 for(const x of Array.isArray(uat.ratelimits)?uat.ratelimits:[]) {
  if(!object(x)||Object.keys(x).some(k=>k!=='namespace_id')||typeof x.namespace_id!=='string'||!x.namespace_id) {fail('unsupported_rate'); continue;}
  if(!Array.isArray(prod.ratelimits)||prod.ratelimits.some(p=>p.namespace_id===x.namespace_id)||!Array.isArray(approved.rate_namespaces)||!approved.rate_namespaces.includes(x.namespace_id)) fail('rate_namespace_unapproved');
 }
 return errors;
}
