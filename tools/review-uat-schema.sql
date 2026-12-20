-- Test-only extensions for the isolated PL test database. Never load on a Supabase database.
alter table auth.users add column banned_until timestamptz;
alter table auth.sessions add column not_after timestamptz;
create schema hhc_admin;
create view hhc_admin.jd_native_access as select user_id as subject_id,'production'::text as application_id from public.uat_members where username<>'admin';
create table hhc_admin.admin_principals(subject_id uuid primary key,status text);
create table hhc_admin.admin_actor_roles(subject_id uuid, role text,scope text);
insert into hhc_admin.admin_principals select user_id,'active' from public.uat_members where username='admin';
insert into hhc_admin.admin_actor_roles select subject_id,'policy_admin','*' from hhc_admin.admin_principals;
