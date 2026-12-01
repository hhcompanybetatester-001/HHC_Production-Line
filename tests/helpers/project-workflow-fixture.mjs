import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

export const users = Object.fromEntries(['admin','planner','outsider','author','reviewA','reviewB','backup','successor','noWork'].map((name, i) => [name, '00000000-0000-4000-8000-' + String(101 + i).padStart(12, '0')]));
export const setupKey = 'a'.repeat(64);
export const calendar = {mode:'calendar', weekdays:[1,2,3,4,5], holidays:[]};
export function configuration() {
  return { title:'Synthetic approval', brief:'Production plan', starts_on:'2026-11-01', delivery_on:'2026-11-11', timezone:'Asia/Bangkok', cutoff:'23:59', day_policy:calendar,
    stages:[[2,1],[3,2],[1,1]].map(([work_weight,review_weight],i) => ({
      id:randomUUID(), title:'Stage ' + (i+1), brief:'Create stage ' + i, deliverable:'Evidence', submission_kind:'text',
      assignee_id:i ? users.successor : users.author, work_weight, review_weight, min_work_days:1, min_review_days:1,
      manual_work_due:false, manual_review_due:false, work_due:null, review_due:null, reviewers:(i ? [users.reviewA] : [users.reviewA,users.reviewB]).map(reviewer_id => ({id:randomUUID(),reviewer_id,backup_id:reviewer_id === users.reviewB ? users.backup : null}))
    })) };
}

export function videoTemplateConfiguration() {
  const role = name => ({ role: name });
  return {
    name: 'Synthetic video phase 1',
    job_type: 'video',
    workflow_kind: 'video_phase1',
    required_window_days: 7,
    stages: [
      {
        stage_key: 'video-pod', stage_type: 'video_pod', completion_mode: 'review',
        title: 'Video Pod', brief: 'Prepare the clip package', deliverable: 'Lead-approved package', submission_kind: 'text',
        work_weight: 1, review_weight: 1, min_work_days: 1, min_review_days: 1,
        assignee: role('Pod'), reviewers: [{ reviewer: role('Lead'), backup: null }]
      },
      {
        stage_key: 'footage-ready', stage_type: 'footage', completion_mode: 'submit',
        title: 'Footage ready', brief: 'Confirm the footage is ready for editing', deliverable: 'Footage handoff', submission_kind: 'text',
        work_weight: 1, review_weight: 0, min_work_days: 1, min_review_days: 0,
        assignee: role('Pod'), reviewers: []
      },
      {
        stage_key: 'editor-final', stage_type: 'editor', completion_mode: 'review',
        title: 'Editor', brief: 'Edit the clip', deliverable: 'Lead-approved final', submission_kind: 'text',
        work_weight: 1, review_weight: 1, min_work_days: 1, min_review_days: 1,
        assignee: role('Editor'), reviewers: [{ reviewer: role('Lead'), backup: null }]
      }
    ]
  };
}

export async function createWorkflowFixture({ includeMigration = () => true } = {}) {
  const db = new PGlite({extensions:{pgcrypto}});
  await db.exec(`
    create schema auth;
    create schema storage;
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create table auth.users(id uuid primary key, email text, encrypted_password text, deleted_at timestamptz);
    create table auth.sessions(id uuid primary key, user_id uuid references auth.users on delete cascade);
    create function auth.jwt() returns jsonb language sql stable as 'select jsonb_build_object(''session_id'',nullif(current_setting(''request.jwt.claim.sub'',true),''''))';
    create function auth.uid() returns uuid language sql stable as 'select nullif(current_setting(''request.jwt.claim.sub'',true),'''')::uuid';
    create table storage.buckets(id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
    create table storage.objects(bucket_id text, name text, primary key(bucket_id,name));
    alter table storage.objects enable row level security;
    grant usage on schema auth, storage to authenticated;
    grant select, insert, update, delete on storage.objects to authenticated;
  `);
  const directory = new URL('../../supabase/migrations/', import.meta.url);
  for (const file of (await readdir(directory)).filter(name=>name.endsWith('.sql') && includeMigration(name)).sort()) {
    await db.exec(await readFile(new URL(file,directory), 'utf8'));
  }
  for (const [name,id] of Object.entries(users)) {
    await db.query('insert into auth.users(id) values ($1)',[id]);
    await db.query('insert into auth.sessions(id,user_id) values($1,$1)',[id]);
    const role = name === 'admin' ? 'admin' : ['planner','outsider'].includes(name) ? 'co_admin' : 'user';
    await db.query(`insert into public.uat_members(user_id,full_name,department,planner_role,planner_person_id,system_role,username)
      values($1,$2,'QA',$3,$2,$4,$5)`,[id,name,name === 'admin' ? 'admin' : 'team',role,name.toLowerCase()]);
  }
  await db.query("update public.uat_members set planner_tabs=array['c'] where user_id=$1",[users.noWork]);
  await db.exec("insert into uat_private.account_setup_worker(id,key_digest) values(true,encode(extensions.digest(repeat('a',64),'sha256'),'hex'))");
  const as = (user,operation) => db.transaction(async tx=>{
    await tx.exec('set local role authenticated');
    await tx.query("select set_config('request.jwt.claim.sub',$1,true)",[user]);
    return operation(tx);
  });
  const rpc = (user,name,args=[],headers={}) => {
    if (!/^\w+$/.test(name)) throw Error('invalid RPC name');
    return as(user,async tx=>{
      await tx.query("select set_config('request.headers',$1,true)",[JSON.stringify(headers)]);
      const placeholders = args.map((_,i)=>'$'+(i+1)).join(',');
      return (await tx.query('select public.uat_workflow_'+name+'('+placeholders+') as value',args)).rows[0].value;
    });
  };
  const command = (user,id,version,action,payload={},key=randomUUID()) => rpc(user,'command',[id,version,action,payload,key]);
  return {db,rpc,command,as};
}
