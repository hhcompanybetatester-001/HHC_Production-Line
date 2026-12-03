-- REVIEW CANDIDATE ONLY. Serial activation must be packaged with the next
-- append-only release receipt by the central release owner, after HR pairing,
-- native concurrent and browser proof, target reread and independent review.
-- No new API grants, Cloudflare settings, employee assignments or data writes.
begin;
set local lock_timeout='5s';
set local statement_timeout='30s';
lock table uat_private.workflow_project in share row exclusive mode;
do $activate$
declare target oid; definition text; original_owner oid; original_acl aclitem[];
  needle text; replacement text; item record;
begin
  -- The exact closed engine, authority, evidence and source scopes are checked
  -- together. A target mismatch aborts rather than changing the expected hash.
  if not exists(select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where n.nspname='uat_private' and c.relname='parallel_launch_resolution' and c.relkind='r'
      and c.relowner='postgres'::regrole and c.relrowsecurity
      and not exists(select 1 from pg_policy p where p.polrelid=c.oid)
      and not exists(select 1 from pg_trigger t where t.tgrelid=c.oid and not t.tgisinternal)
      and (select jsonb_agg(jsonb_build_array(a.attname,format_type(a.atttypid,a.atttypmod),a.attnotnull,a.atthasdef) order by a.attnum)
        from pg_attribute a where a.attrelid=c.oid and a.attnum>0 and not a.attisdropped)
        = jsonb_build_array(jsonb_build_array('actor_id','uuid',true,false),jsonb_build_array('request_id','uuid',true,false),
          jsonb_build_array('project_id','uuid',true,false),jsonb_build_array('outcome','text',true,false))
      and (select count(*) from pg_constraint k where k.conrelid=c.oid and k.contype in ('p','c'))=2
      and not exists(select 1 from pg_constraint k where k.conrelid=c.oid and k.contype not in ('p','c','n'))
      and exists(select 1 from pg_constraint k where k.conrelid=c.oid and k.contype='p'
        and pg_get_constraintdef(k.oid)='PRIMARY KEY (actor_id, request_id)')
      and exists(select 1 from pg_constraint k where k.conrelid=c.oid and k.contype='c'
        and pg_get_constraintdef(k.oid)='CHECK ((outcome = ANY (ARRAY[''sealed''::text, ''committed''::text])))')
      and not exists(select 1 from aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a
        where a.grantee<>c.relowner)
      and not exists(select 1 from (values ('anon'),('authenticated'),('service_role')) r(role_name)
        cross join (values ('SELECT'),('INSERT'),('UPDATE'),('DELETE'),('TRUNCATE'),('REFERENCES'),('TRIGGER')) p(priv)
        where has_table_privilege(r.role_name,c.oid,p.priv))) then
    raise exception 'parallel_resolution_authority_mismatch';
  end if;
  for item in select * from (values
    ('public.uat_workflow_command(uuid,bigint,text,jsonb,uuid)','650ad90537697b57179607fc4c1217a3'),
    ('public.uat_workflow_context()','e7a15c3e9fa5519158c196c30970e8a5'),
    ('uat_private.wf_can_plan(public.uat_members)','12ee89f76c7cc2b29b9a61bacff63046'),
    ('uat_private.wf_eligible(text,boolean)','c24265bdb1cfcbed3b72dd86b1aaa25d'),
    ('uat_private.require_planner_tab(text)','3f9e9d5831be87daf030f4bf7470bd50'),
    ('uat_private.wf_access(uat_private.workflow_project,public.uat_members)','d798e813fa7181f08c38d53d2e3e8763'),
    ('uat_private.wf_plans(uat_private.workflow_project,public.uat_members)','963c95a170831ce809415bde314b17c0'),
    ('uat_private.wf_retry(uuid,uuid,jsonb)','75f4efb14d06a749f824b3e8cc82c75d'),
    ('uat_private.wf_review_pre_video_phase1(uat_private.workflow_project,public.uat_members,text,jsonb)','1fea11295977da2c7c9aa0cd0ac15ad1'),
    ('uat_private.capture_workflow_evidence_events()','ca0fcd875fbcb22cd2d455aef50bd2cb'),
    ('uat_private.wf_final_parallel_errors(jsonb)','79fd318ee1bffdedf23d112c9445fd5b'),
    ('uat_private.wf_draft_errors(jsonb)','868a3f0af38e5726329add685e97ada2'),
    ('uat_private.wf_preview(jsonb,boolean)','a8a6a2a93dcdd3787c2d160a2ae5d50b'),
    ('uat_private.wf_start(uat_private.workflow_project,public.uat_members)','aa8f3add6f65b047329205f9ca0ef32c'),
    ('uat_private.wf_submit(uat_private.workflow_project,public.uat_members,jsonb)','a792a01431b53c9aad02ddc3b2b926ca'),
    ('uat_private.wf_review(uat_private.workflow_project,public.uat_members,text,jsonb)','566d36ef70763eb18972a6f2acf8b88d'),
    ('uat_private.wf_graph_unlock(uat_private.workflow_project,public.uat_members,uuid)','fe6ce3276baef1da8c9ab61d47445e51'),
    ('uat_private.wf_tasks_v2_projects(public.uat_members,text,uuid[])','d191c50de5920864f4833113e40e120f'),
    ('uat_private.wf_extension(uat_private.workflow_project,public.uat_members,text,jsonb)','f364bba825a8242fb445f893e2515b41'),
    ('uat_private.wf_draft_scope(uat_private.workflow_project,uuid,uuid)','64eb9a112234137eeac36f2c79bad56a'),
    ('uat_private.wf_upload(uat_private.workflow_project,uuid,uuid,public.uat_members)','f002de535365df7a9f89e8b1db557f07'),
    ('uat_private.wf_artifact_visible(uat_private.workflow_artifact,uat_private.workflow_project,public.uat_members)','d4eb42555b8e155c9f11990582eb70ec'),
    ('public.uat_workflow_detail(uuid)','92f585ca4664c619cd1325bbf28f2043'),
    ('public.uat_workflow_list_pre_video_tasks_v2(uuid,integer)','f0aaec4f929d8b66040d8df895c95cdd')
  ) x(signature,expected_hash) loop
    if not exists(select from pg_proc p where p.oid=to_regprocedure(item.signature)
      and md5(p.prosrc)=item.expected_hash and p.proowner='postgres'::regrole
      and p.prosecdef=(item.signature like 'public.%')
      and p.proacl::text=case when item.signature in (
        'public.uat_workflow_command(uuid,bigint,text,jsonb,uuid)',
        'public.uat_workflow_context()', 'public.uat_workflow_detail(uuid)')
        then '{postgres=X/postgres,authenticated=X/postgres}' else '{postgres=X/postgres}' end) then
      raise exception 'parallel_activation_source_mismatch: %',item.signature;
    end if;
  end loop;
  if not exists(select from pg_trigger t where t.tgrelid='uat_private.workflow_event'::regclass
    and t.tgname='capture_workflow_evidence_events'
    and t.tgfoid='uat_private.capture_workflow_evidence_events()'::regprocedure
    and t.tgenabled='O' and t.tgtype=5 and t.tgqual is null and not t.tgisinternal) then
    raise exception 'parallel_activation_evidence_trigger_mismatch';
  end if;
  -- BEGIN HR RECEIVER TARGET CHECK
  if not exists(select from pg_trigger t join pg_proc p on p.oid=t.tgfoid
    where t.tgrelid='uat_private.workflow_evidence_event'::regclass and t.tgname='hr_workflow_kpi_receipt'
      and t.tgenabled='O' and t.tgtype=5 and t.tgqual is null and not t.tgisinternal
      and p.oid=to_regprocedure('hhc_hr.capture_workflow_evidence_event()')
      and p.proowner='postgres'::regrole and p.prosecdef and p.proacl::text='{postgres=X/postgres}'
      and md5(p.prosrc)='47789f54b49816d56fdb8da31eb8b3af') then
    raise exception 'parallel_hr_receiver_mismatch';
  end if;
  if not exists(select from pg_trigger t join pg_proc p on p.oid=t.tgfoid
    where t.tgrelid='uat_private.workflow_evidence_event'::regclass and t.tgname='enrich_workflow_evidence_v2'
      and t.tgenabled='O' and t.tgtype=7 and t.tgqual is null and not t.tgisinternal
      and p.oid=to_regprocedure('uat_private.enrich_workflow_evidence_v2()')
      and p.proowner='postgres'::regrole and not p.prosecdef and p.proacl::text='{postgres=X/postgres}'
      and md5(p.prosrc)='63797c115ac83ef41c690c6bcc2ec07b') then
    raise exception 'parallel_hr_enrichment_mismatch';
  end if;
  if not exists(select from pg_trigger t join pg_proc p on p.oid=t.tgfoid
    where t.tgrelid='uat_private.workflow_evidence_event'::regclass and t.tgname='reject_workflow_evidence_mutation'
      and t.tgenabled='O' and t.tgtype=27 and t.tgqual is null and not t.tgisinternal
      and p.oid=to_regprocedure('uat_private.reject_workflow_evidence_mutation()')
      and p.proowner='postgres'::regrole and not p.prosecdef and p.proacl::text='{postgres=X/postgres}'
      and md5(p.prosrc)='9c75a721313e2a3c2c7783b9644b69b1') then
    raise exception 'parallel_hr_immutability_mismatch';
  end if;
  -- END HR RECEIVER TARGET CHECK

  target:='public.uat_workflow_command(uuid,bigint,text,jsonb,uuid)'::regprocedure;
  select pg_get_functiondef(target),proowner,proacl into strict definition,original_owner,original_acl from pg_proc where oid=target;
  needle:=$old$  -- No API or runtime setting can activate this review-only gate.
  if action in ('launch_parallel','resolve_parallel') or (action in ('create','save_draft') and payload#>>'{config,workflow_kind}'='planner_parallel_v1') then
    perform uat_private.wf_forbidden();
  end if;
$old$;
  if (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 then raise exception 'parallel_activation_gate_mismatch'; end if;
  replacement:=$new$  if action in ('create','save_draft') and payload#>>'{config,workflow_kind}'='planner_parallel_v1' then
    perform uat_private.wf_forbidden();
  end if;
$new$;
  definition:=replace(definition,needle,replacement);
  needle:=$old$  if p.config->>'workflow_kind'='planner_parallel_v1' or p.plan->>'workflow_kind'='planner_parallel_v1' then
    perform uat_private.wf_forbidden();
  end if;
$old$;
  if (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 then raise exception 'parallel_activation_gate_mismatch'; end if;
  replacement:=$new$  if action='start' and (p.config->>'workflow_kind'='planner_parallel_v1' or p.plan->>'workflow_kind'='planner_parallel_v1') then
    perform uat_private.wf_forbidden();
  end if;
$new$;
  execute replace(definition,needle,replacement);
  if not exists(select from pg_proc where oid=target and proowner=original_owner and proacl is not distinct from original_acl) then
    raise exception 'parallel_activation_acl_changed';
  end if;

  target:='public.uat_workflow_context()'::regprocedure;
  select pg_get_functiondef(target),proowner,proacl into strict definition,original_owner,original_acl from pg_proc where oid=target;
  needle:=$old$'planner_role',m.planner_role),'can_create',can_plan,$old$;
  replacement:=$new$'planner_role',m.planner_role),'can_create',can_plan,'final_parallel_launch',can_plan,$new$;
  if (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 then raise exception 'parallel_context_anchor_mismatch'; end if;
  execute replace(definition,needle,replacement);
  if not exists(select from pg_proc where oid=target and proowner=original_owner and proacl is not distinct from original_acl) then
    raise exception 'parallel_activation_acl_changed';
  end if;
end $activate$;
commit;
