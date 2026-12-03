-- REVIEW CANDIDATE ONLY. Do not place in an automatic migration directory.
-- Derived from repository phase 041; target identity, installed prosrc, owner,
-- privileges, trigger state and HR receiver compatibility require independent
-- production readback before the central release owner can approve execution.
begin;
set local search_path = '';
set local lock_timeout = '5s';
set local statement_timeout = '30s';
lock table uat_private.workflow_event, uat_private.workflow_project in share row exclusive mode;

do $patch$
declare
  target oid := to_regprocedure('uat_private.capture_workflow_evidence_events()');
  original text;
  patched text;
  old_owner oid;
  old_acl aclitem[];
  needle text;
  replacement text;
begin
  if target is null or not exists (
    select from pg_proc p join pg_language l on l.oid=p.prolang
    where p.oid=target and p.pronargs=0 and p.prorettype='pg_catalog.trigger'::regtype
      and l.lanname='plpgsql' and not p.prosecdef and p.provolatile='v'
      -- Expected hash of the literal phase-041 prosrc in repository 43164927.
      -- This is NOT a claim that the hosted function has been compared.
      and md5(p.prosrc)='3ea6d178c50a47470d6d587ee7bb0a6d'
  ) then
    raise exception 'phase041_capture_source_mismatch';
  end if;
  if not exists (
    select from pg_trigger t where t.tgrelid='uat_private.workflow_event'::regclass
      and t.tgname='capture_workflow_evidence_events' and t.tgfoid=target
      and t.tgenabled='O' and t.tgtype=5 and t.tgqual is null and not t.tgisinternal
  ) then
    raise exception 'phase041_capture_trigger_mismatch';
  end if;
  select pg_get_functiondef(target),proowner,proacl into strict original,old_owner,old_acl from pg_proc where oid=target;
  patched:=original;

  needle:=$old$  ordinal smallint := 0;$old$;
  replacement:=$new$  ordinal smallint := 0;
  handoff_actor_role text := 'reviewer';$new$;
  if (length(patched)-length(replace(patched,needle,'')))/length(needle)<>1 then raise exception 'phase041_capture_anchor_mismatch'; end if;
  patched:=replace(patched,needle,replacement);

  needle:=$old$  if new.type in ('assigned','handoff') then
    stage_uuid :=$old$;
  replacement:=$new$  if new.type in ('assigned','handoff') then
    if new.type='handoff' and (project.plan->>'workflow_kind'='planner_parallel_v1'
      or project.config->>'workflow_kind'='planner_parallel_v1') then
      if project.plan is null or project.status is distinct from 'active'
        or project.plan->>'workflow_kind' is distinct from 'planner_parallel_v1'
        or project.config->>'workflow_kind' is distinct from 'planner_parallel_v1' then
        raise exception 'parallel_handoff_evidence_mismatch' using errcode='23514';
      end if;
      select stage into strict stage_config from jsonb_array_elements(frozen->'stages') stage
        where stage->>'id'=new.detail->>'stage_id';
      if coalesce(stage_config->>'stage_type','') not in ('plot','graphic','filming','editing') then
        raise exception 'parallel_handoff_evidence_mismatch' using errcode='23514';
      end if;
      if stage_config->>'stage_type'='filming' or stage_config->>'completion_mode'='submit'
        or new.detail->>'stage_type'='filming' or new.detail->>'completion_mode'='submit' then
        if stage_config->>'stage_type' is distinct from 'filming'
          or stage_config->>'completion_mode' is distinct from 'submit'
          or new.detail->>'completion_mode' is distinct from 'submit'
          or new.detail->>'stage_type' is distinct from 'filming'
          or uat_private.wf_uuid(stage_config->>'assignee_id') is distinct from new.actor_id
          or uat_private.wf_uuid(new.detail->>'revision_id') is null
          or not exists (
            select from uat_private.workflow_event e
            where e.project_id=new.project_id and e.type='submitted' and e.actor_id=new.actor_id
              and e.seq<new.seq and e.created_at=new.created_at
              and e.detail->>'stage_id'=new.detail->>'stage_id'
              and e.detail->>'revision_id'=new.detail->>'revision_id'
              and e.detail->>'completion_mode'='submit'
          ) or (select count(*) from jsonb_array_elements(frozen->'stages') downstream
            where downstream->>'id'=new.detail->>'next_stage_id')<>1
          or not exists (
            select from jsonb_array_elements(frozen->'stages') downstream
            where downstream->>'id'=new.detail->>'next_stage_id'
              and downstream->>'stage_type'='editing'
              and downstream->'depends_on'=jsonb_build_array(stage_config->'id')
              and uat_private.wf_uuid(downstream->>'assignee_id')=uat_private.wf_uuid(new.detail->>'assignee_id')
          ) then
          raise exception 'parallel_handoff_evidence_mismatch' using errcode='23514';
        end if;
        handoff_actor_role:='contributor';
      elsif stage_config->>'completion_mode' is distinct from 'review' then
        raise exception 'parallel_handoff_evidence_mismatch' using errcode='23514';
      end if;
    end if;
    stage_uuid :=$new$;
  if (length(patched)-length(replace(patched,needle,'')))/length(needle)<>1 then raise exception 'phase041_capture_anchor_mismatch'; end if;
  patched:=replace(patched,needle,replacement);

  needle:=$old$case when new.type='assigned' then 'planner' else 'reviewer' end$old$;
  replacement:=$new$case when new.type='assigned' then 'planner' else handoff_actor_role end$new$;
  if (length(patched)-length(replace(patched,needle,'')))/length(needle)<>1 then raise exception 'phase041_capture_anchor_mismatch'; end if;
  patched:=replace(patched,needle,replacement);
  execute patched;
  if not exists (select from pg_proc p where p.oid=target and p.proowner=old_owner and p.proacl is not distinct from old_acl) then
    raise exception 'phase041_capture_acl_changed';
  end if;
end $patch$;
commit;
