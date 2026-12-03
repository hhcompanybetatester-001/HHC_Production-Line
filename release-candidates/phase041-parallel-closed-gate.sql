-- REVIEW CANDIDATE ONLY. Never auto-install or activate the Planner engine.
-- Derived from 041 repository source; hosted function, owner, ACL, history,
-- receiver and release order require separate readback and approval.
begin;
set local lock_timeout='5s';
set local statement_timeout='30s';
lock table uat_private.workflow_project in share row exclusive mode;
do $patch$
declare
  target oid:=to_regprocedure('public.uat_workflow_command(uuid,bigint,text,jsonb,uuid)');
  definition text; old_owner oid; old_acl aclitem[]; needle text; replacement text;
begin
  if target is null or not exists (
    select from pg_proc p join pg_language l on l.oid=p.prolang
    where p.oid=target and p.prosecdef and l.lanname='plpgsql'
      and p.prorettype='pg_catalog.jsonb'::regtype
      -- Observed hosted prosrc: recheck the complete definition before apply.
      and md5(p.prosrc)='9e5cb1754bc1f407bf9e20466564a68e'
  ) then raise exception 'phase041_command_source_mismatch'; end if;
  select pg_get_functiondef(target),proowner,proacl into strict definition,old_owner,old_acl
    from pg_proc where oid=target;

  needle:=$old$  retry:=uat_private.wf_retry(m.user_id,request_id,jsonb_build_array(target_project,expected_version,action,payload));$old$;
  replacement:=$new$  -- No API or runtime setting can activate this review-only gate.
  if action in ('launch_parallel','resolve_parallel') or (action in ('create','save_draft') and payload#>>'{config,workflow_kind}'='planner_parallel_v1') then
    perform uat_private.wf_forbidden();
  end if;
  retry:=uat_private.wf_retry(m.user_id,request_id,jsonb_build_array(target_project,expected_version,action,payload));$new$;
  if (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 then raise exception 'phase041_command_anchor_mismatch'; end if;
  definition:=replace(definition,needle,replacement);

  needle:=$old$    if retry then return public.uat_workflow_detail(target_project); end if;$old$;
  replacement:=$new$    if existing and (p.config->>'workflow_kind'='planner_parallel_v1' or p.plan->>'workflow_kind'='planner_parallel_v1') then
      perform uat_private.wf_forbidden();
    end if;
    if retry then return public.uat_workflow_detail(target_project); end if;$new$;
  if (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 then raise exception 'phase041_command_anchor_mismatch'; end if;
  definition:=replace(definition,needle,replacement);

  needle:=$old$  if not existing or not uat_private.wf_access(p,m) then perform uat_private.wf_forbidden(); end if;$old$;
  replacement:=$new$  if not existing or not uat_private.wf_access(p,m) then perform uat_private.wf_forbidden(); end if;
  if p.config->>'workflow_kind'='planner_parallel_v1' or p.plan->>'workflow_kind'='planner_parallel_v1' then
    perform uat_private.wf_forbidden();
  end if;$new$;
  if (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 then raise exception 'phase041_command_anchor_mismatch'; end if;
  definition:=replace(definition,needle,replacement);
  execute definition;
  if not exists (select from pg_proc p where p.oid=target and p.proowner=old_owner and p.proacl is not distinct from old_acl) then
    raise exception 'phase041_command_acl_changed';
  end if;
end $patch$;
commit;
