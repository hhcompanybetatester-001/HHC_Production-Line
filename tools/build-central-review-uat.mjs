import {createWorkflowFixture} from '../tests/helpers/project-workflow-fixture.mjs'
const {db}=await createWorkflowFixture()
const f=(await db.query("select nspname||'.'||proname as name,pg_get_functiondef(p.oid) def,pg_get_function_identity_arguments(p.oid) args from pg_proc p join pg_namespace n on p.pronamespace=n.oid where nspname in ('uat_private','public') and p.prokind='f' order by p.oid")).rows;
const targets=new Set('workflow_context workflow_command workflow_detail workflow_preview workflow_list review_media_reserve review_media_commit review_media_expire review_snapshot review_resolve review_hydrate review_mutate review_delta review_fields_update'.split(' ').map(n=>'public.uat_'+n))

const exposed=[...targets];
const trigs=(await db.query("select pg_get_triggerdef(t.oid) def, 'uat_private.'||p.proname fn from pg_trigger t join pg_proc p on p.oid=t.tgfoid where not tgisinternal and tgrelid::regclass::text ~ '^uat_private.(workflow|review)'")).rows;
trigs.forEach(t=>targets.add(t.fn));
const cons=(await db.query("select conrelid::regclass::text tbl,conname,pg_get_constraintdef(oid) def,contype from pg_constraint where contype<>'n' and conrelid::regclass::text ~ '^uat_private.(workflow|review)' order by contype='f'")).rows;
for(const c of cons)for(const m of c.def.matchAll(/uat_private\.\w+(?=\()/g))targets.add(m[0]);
for(const name of targets)for(const r of f.filter(r=>r.name===name))for(const k of r.def.matchAll(/\b(?:public|uat_private)\.\w+(?=\s*\()/gi))if(f.some(t=>t.name===k[0])&&!k[0].includes('current_account_session'))targets.add(k[0]);
const all=f.filter(r=>targets.has(r.name));

import {readFile,writeFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
const q=async text=>(await db.query(text)).rows;
const fields=await q("select c.relname,a.attname,format_type(a.atttypid,a.atttypmod) typ,pg_get_expr(adbin,adrelid) val,attidentity,attnotnull from pg_class c join pg_attribute a on a.attrelid=c.oid left join pg_attrdef on adrelid=c.oid and adnum=a.attnum where c.relnamespace='uat_private'::regnamespace and c.relkind='r' and c.relname ~ '^(workflow|review)_' and a.attnum>0 and not attisdropped order by c.relname,a.attnum");
const indexes=await q("select pg_get_indexdef(i.indexrelid) def from pg_index i where indrelid::regclass::text ~ '^uat_private.(workflow|review)' and not exists(select 1 from pg_constraint c where c.conindid=i.indexrelid and c.contype in ('p','u','x'))")
let sql=[
'create schema hhc_pl_review_uat',
'revoke all on schema hhc_pl_review_uat from public,anon,authenticated,service_role',
'set local check_function_bodies = off',
"create table uat_private.uat_members(user_id uuid primary key references auth.users(id),full_name text not null,username text unique not null,active boolean not null default true,deleted_at timestamptz,planner_role text not null default 'team',system_role text not null default 'user' check(system_role='user'),planner_person_id text not null,planner_tabs text[] not null default array['w'],manage_reviewers boolean not null default false)",
"create table uat_private.account_setup_worker(id boolean primary key check(id), key_digest text not null check(key_digest ~ '^[a-f0-9]{64}$'))",
"create function uat_private.current_account_session(member_id uuid) returns boolean language sql stable set search_path='' as $$select exists(select from auth.sessions a join auth.users u on u.id=a.user_id join uat_private.uat_members m on u.id=m.user_id where u.id=member_id and auth.uid()=u.id and a.id::text=auth.jwt()->>'session_id' and (a.not_after is null or a.not_after>now()) and u.deleted_at is null and (u.banned_until is null or u.banned_until<=now()) and m.active and m.deleted_at is null)$$"
];
for(const table of new Set(fields.map(x=>x.relname))){
 const cols=fields.filter(x=>x.relname===table).map(x=>'"'+x.attname+'" '+x.typ+(x.attidentity?' generated always as identity':x.val?' default '+x.val:'')+(x.attnotnull?' not null':''));
 sql.push('create table uat_private.'+table+' ('+cols.join(',')+')');
}
for(const r of all){
 const def=['uat_private.wf_people','uat_private.wf_eligible'].includes(r.name)?r.def.replace('m.active','m.active and not m.manage_reviewers'):r.def;
 sql.push(def.replace('CREATE OR REPLACE FUNCTION','CREATE FUNCTION'));
}
for(const c of cons)sql.push('alter table '+c.tbl+' add constraint "'+c.conname+'" '+c.def);
for(const i of [...indexes,...trigs])sql.push(i.def);
sql.push("insert into uat_private.workflow_defaults(policy) values ('"+JSON.stringify((await q('select policy from uat_private.workflow_defaults'))[0].policy)+"')","insert into uat_private.workflow_evidence_source(singleton) values(true)");
const admin=(await readFile('../AdminConsole/supabase/migrations/20261218123400_pl_draft_reviewers.sql','utf8')).replaceAll('hhc_admin.jd_native_access',"(select user_id as subject_id,'production'::text as application_id from uat_private.uat_members where not manage_reviewers)").replaceAll('hhc_admin.pl_draft_reviewer_audit','uat_private.pl_draft_reviewer_audit').replace(/if actor is null or not exists\([\s\S]+?then raise insufficient_privilege;/,"if not uat_private.current_account_session(actor) or not exists(select from uat_private.uat_members where user_id=actor and manage_reviewers) then raise insufficient_privilege;").split('revoke all on function')[0].replace('public.hhc_pl_reviewers_v1','uat_private.hhc_pl_reviewers_v1');
assert(!admin.includes('hhc_admin.'));
sql.push(admin);
for(const name of ['uat_members','account_setup_worker',...new Set(fields.map(x=>x.relname))])sql.push('alter table uat_private.'+name+' enable row level security');
sql.push('revoke all on all tables in schema hhc_pl_review_uat from public,anon,authenticated,service_role','revoke all on all functions in schema hhc_pl_review_uat from public,anon,authenticated,service_role','revoke all on all sequences in schema hhc_pl_review_uat from public,anon,authenticated,service_role');
let ddl=sql.join(';\n').replaceAll('uat_private.','hhc_pl_review_uat.').replaceAll('public.uat_','hhc_pl_review_uat.uat_').replace(/(?<![\w.])uat_members\b/g,'hhc_pl_review_uat.uat_members')+';\n';
assert(!ddl.includes('uat_private.')&&!ddl.includes('public.uat_'));
for(const r of [...all.filter(x=>exposed.includes(x.name)),{name:'public.hhc_pl_reviewers_v1',args:'change_set jsonb'}]){
 const name=r.name.slice(7),sig=r.args.split(', ').filter(Boolean);
 const params=sig.map(x=>x.split(' ')[0]).join(',');
 const internal=/^uat_review_media_(commit|expire)$/.test(name);
 const check=internal?'':"if not hhc_pl_review_uat.current_account_session(auth.uid()) then raise insufficient_privilege; end if;";
 const limit=name==='uat_workflow_command'?"if action not in ('create','start','submit','decide','save') then raise insufficient_privilege; end if;":"";
 ddl+='create function public.hhc_pl_lab_'+name+'('+r.args+') returns jsonb language plpgsql security definer set search_path=\'\' as $call$ begin '+check+limit+'return hhc_pl_review_uat.'+name+'('+params+'); end $call$;\n';
 const key='public.hhc_pl_lab_'+name+'('+sig.map(x=>x.split(' ')[1]).join(',')+')';
 ddl+='revoke all on function '+key+' from public,anon,authenticated,service_role;\ngrant execute on function '+key+' to '+(internal?'anon':'authenticated')+';\n';
}
ddl+="notify pgrst, 'reload schema';\n";
const {configuration,users}=await import('../tests/helpers/project-workflow-fixture.mjs')
await db.exec("alter table auth.sessions add column not_after timestamptz;alter table auth.users add column banned_until timestamptz;");
try{
await db.exec("begin;"+ddl+"commit;");
await db.exec("insert into hhc_pl_review_uat.uat_members(user_id,full_name,username,planner_person_id,manage_reviewers) select user_id,full_name,username,username,username='admin' from public.uat_members;insert into hhc_pl_review_uat.workflow_planner_entitlement(user_id,source) select user_id,'test' from public.uat_members where username='planner'");
const run=(who,name,...args)=>db.transaction(async tx=>{await tx.exec('set local role authenticated');await tx.query("select set_config('request.jwt.claim.sub',$1,true)",[who]);return (await tx.query('select public.hhc_pl_lab_'+name+'('+args.map((_,i)=>'$'+(i+1)).join(',')+') as v',args)).rows[0].v});
const cfg=configuration(),pid=crypto.randomUUID();
Object.assign(cfg.stages[0],{submission_kind:'file',review_video:true});
assert.equal((await run(users.planner,'uat_workflow_context')).can_create,true);
await run(users.planner,'uat_workflow_command',pid,0,'create',{config:cfg},crypto.randomUUID());
const drafts=await run(users.admin,'hhc_pl_reviewers_v1',{});
assert.equal(drafts.drafts.length,1);
await assert.rejects(run(users.author,'hhc_pl_reviewers_v1',{}),{code:'42501'});
await run(users.planner,'uat_workflow_command',pid,1,'start',{},crypto.randomUUID());
console.log('Verified private schema',ddl.length,all.length,trigs.length);
if(process.argv[2])await writeFile(process.argv[2],ddl,{flag:'wx'});
}catch(e){console.error(e.code,e.message,e.position,e.where?.slice(0,500),ddl.slice(Math.max(0,Number(e.position)-60),Number(e.position)+120));process.exitCode=1}finally{await db.close()}
