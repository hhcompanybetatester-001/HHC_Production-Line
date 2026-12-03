-- REVIEW CANDIDATE ONLY. For serial rollback, stop new parallel requests and
-- drain active transactions first. This closes the feature and capability;
-- it never deletes projects, events, receipts or HR evidence and does not
-- remove functions or alter grants. Pair separately with Worker rollback.
begin;
set local lock_timeout='5s';
set local statement_timeout='30s';
lock table uat_private.workflow_project in share row exclusive mode;
do $deactivate$
declare target oid; definition text; original_owner oid; original_acl aclitem[];
  needle text; replacement text;
begin
  target:=to_regprocedure('public.uat_workflow_command(uuid,bigint,text,jsonb,uuid)');
  if not exists(select from pg_proc where oid=target and proowner='postgres'::regrole and prosecdef
    and proacl::text='{postgres=X/postgres,authenticated=X/postgres}'
    and md5(prosrc)='43bac72cf5f7293d93d1836b713384fe') then raise exception 'parallel_deactivation_command_mismatch'; end if;
  select pg_get_functiondef(target),proowner,proacl into strict definition,original_owner,original_acl from pg_proc where oid=target;
  needle:=$old$  if action in ('create','save_draft') and payload#>>'{config,workflow_kind}'='planner_parallel_v1' then
    perform uat_private.wf_forbidden();
  end if;$old$;
  replacement:=$new$  -- No API or runtime setting can activate this review-only gate.
  if action in ('launch_parallel','resolve_parallel') or (action in ('create','save_draft') and payload#>>'{config,workflow_kind}'='planner_parallel_v1') then
    perform uat_private.wf_forbidden();
  end if;$new$;
  if (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 then raise exception 'parallel_deactivation_anchor_mismatch'; end if;
  definition:=replace(definition,needle,replacement);
  needle:=$old$  if action='start' and (p.config->>'workflow_kind'='planner_parallel_v1' or p.plan->>'workflow_kind'='planner_parallel_v1') then
    perform uat_private.wf_forbidden();
  end if;$old$;
  replacement:=$new$  if p.config->>'workflow_kind'='planner_parallel_v1' or p.plan->>'workflow_kind'='planner_parallel_v1' then
    perform uat_private.wf_forbidden();
  end if;$new$;
  if (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 then raise exception 'parallel_deactivation_anchor_mismatch'; end if;
  execute replace(definition,needle,replacement);
  if not exists(select from pg_proc where oid=target and proowner=original_owner and proacl is not distinct from original_acl
    and md5(prosrc)='e0158f08a62b882ffebc275b631c7e61') then raise exception 'parallel_deactivation_command_changed'; end if;

  target:=to_regprocedure('public.uat_workflow_context()');
  if not exists(select from pg_proc where oid=target and proowner='postgres'::regrole and prosecdef
    and proacl::text='{postgres=X/postgres,authenticated=X/postgres}'
    and md5(prosrc)='989e97e77472b06f77a48dd45634e87b') then raise exception 'parallel_deactivation_context_mismatch'; end if;
  select pg_get_functiondef(target),proowner,proacl into strict definition,original_owner,original_acl from pg_proc where oid=target;
  needle:=$old$'planner_role',m.planner_role),'can_create',can_plan,'final_parallel_launch',can_plan,$old$;
  replacement:=$new$'planner_role',m.planner_role),'can_create',can_plan,$new$;
  if (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 then raise exception 'parallel_deactivation_context_anchor_mismatch'; end if;
  execute replace(definition,needle,replacement);
  if not exists(select from pg_proc where oid=target and proowner=original_owner and proacl is not distinct from original_acl
    and md5(prosrc)='e7a15c3e9fa5519158c196c30970e8a5') then raise exception 'parallel_deactivation_context_changed'; end if;
end $deactivate$;
commit;
