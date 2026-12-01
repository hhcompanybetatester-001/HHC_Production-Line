begin;
-- UAT-only, private assignee draft. Never used to advance status or read somebody else's version.
create table uat_private.workflow_stage_draft (
 project_id uuid not null references uat_private.workflow_project(id) on delete cascade,
 stage_id uuid not null,
 owner_id uuid not null,
 version integer not null check (version > 0),
 body text not null,
 updated_at timestamptz not null default now(),
 primary key(project_id,stage_id,owner_id)
);
alter table uat_private.workflow_stage_draft enable row level security;
revoke all on uat_private.workflow_stage_draft from public, anon, authenticated;

create function uat_private.wf_draft_scope(p uat_private.workflow_project, person uuid, stage uuid)
returns boolean language sql stable set search_path='' as $$
 select coalesce(p.status='active' and
   p.runtime->'stages'->((p.runtime->>'current_index')::int)->>'status' = 'assigned' and
   p.plan->'stages'->((p.runtime->>'current_index')::int)->>'id'=stage::text and
   p.plan->'stages'->((p.runtime->>'current_index')::int)->>'assignee_id'=person::text and
   p.plan->'stages'->((p.runtime->>'current_index')::int)->>'submission_kind'='text',false)
$$;
revoke all on function uat_private.wf_draft_scope(uat_private.workflow_project,uuid,uuid) from public;

create function public.uat_workflow_stage_draft_read(target_project uuid,target_stage uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w');
p uat_private.workflow_project; d uat_private.workflow_stage_draft;
begin
 select * into p from uat_private.workflow_project where id=target_project;
 if not found or not uat_private.wf_draft_scope(p,m.user_id,target_stage) then perform uat_private.wf_forbidden(); end if;
 select * into d from uat_private.workflow_stage_draft where project_id=target_project and stage_id=target_stage and owner_id=m.user_id;
 if not found then return jsonb_build_object('version',0,'body',''); end if;
 return jsonb_build_object('version',d.version,'body',d.body,'updated_at',d.updated_at);
end $$;

create function public.uat_workflow_stage_draft_save(target_project uuid,target_stage uuid,expected_version integer,draft_body text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w');
p uat_private.workflow_project; d uat_private.workflow_stage_draft;
begin
 if expected_version is null or expected_version<0 or draft_body is null or octet_length(draft_body)>48000 then
   perform uat_private.wf_invalid('body','Draft text is too long or invalid'); end if;
 select * into p from uat_private.workflow_project where id=target_project for update;
 if not found or not uat_private.wf_draft_scope(p,m.user_id,target_stage) then perform uat_private.wf_forbidden(); end if;
 select * into d from uat_private.workflow_stage_draft where project_id=target_project and stage_id=target_stage and owner_id=m.user_id;
 if coalesce(d.version,0)<>expected_version then
   if d.body=draft_body and d.version=expected_version+1 then
     return jsonb_build_object('version',d.version,'body',d.body,'updated_at',d.updated_at);
   end if;
   perform uat_private.wf_conflict();
 end if;
 insert into uat_private.workflow_stage_draft(project_id,stage_id,owner_id,version,body)
 values(target_project,target_stage,m.user_id,expected_version+1,draft_body)
 on conflict(project_id,stage_id,owner_id) do update set version=excluded.version,body=excluded.body,updated_at=now()
 returning * into d;
 return jsonb_build_object('version',d.version,'body',d.body,'updated_at',d.updated_at);
end $$;

create function uat_private.wf_trim_submitted_draft() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 delete from uat_private.workflow_stage_draft where project_id=new.id
   and not uat_private.wf_draft_scope(new,owner_id,stage_id);
 return null;
end $$;
revoke all on function uat_private.wf_trim_submitted_draft() from public;
create trigger workflow_stage_draft_trim after update of runtime, status, plan
on uat_private.workflow_project for each row execute function uat_private.wf_trim_submitted_draft();

revoke all on function public.uat_workflow_stage_draft_read(uuid,uuid),public.uat_workflow_stage_draft_save(uuid,uuid,integer,text) from public, anon;
grant execute on function public.uat_workflow_stage_draft_read(uuid,uuid),public.uat_workflow_stage_draft_save(uuid,uuid,integer,text) to authenticated;


-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (32,'f8f3f9d29fe31733314ee97cae6345f88603a798b960bbe04368e3179bff4a7a','supabase/migrations/20261130100031_production_line_031.sql','3064f2097a7de165f61396faed5d29ed4e53842a9671ca42cda934cbada8231f');
commit;
