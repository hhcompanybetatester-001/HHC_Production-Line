begin;
-- Record review thread IDs as scoped references in the same transaction as a workflow return.
create or replace function uat_private.wf_review(p uat_private.workflow_project,m public.uat_members,operation text,input jsonb) returns uat_private.workflow_project
language plpgsql set search_path='' as $$
declare idx int:=(p.runtime->>'current_index')::int; s jsonb:=p.runtime->'stages'->idx; cfg jsonb:=p.plan->'stages'->idx;
  rd jsonb:=s->'rounds'->-1; sl jsonb; slot_index int; info jsonb; replacement text:=input->>'substitute_id'; reason text:=uat_private.wf_text(input->'reason');
  now_at timestamptz:=statement_timestamp(); next_cfg jsonb; cancelled jsonb;
  thread_ids jsonb:=input->'review_thread_ids'; target_scope uuid;
begin
  if s->>'status'<>'review' or rd->>'id' is distinct from input->>'round_id' or rd->>'status'<>'pending' then perform uat_private.wf_conflict(); end if;
  select value,(n-1)::int into sl,slot_index from jsonb_array_elements(rd->'slots') with ordinality as t(value,n) where value->>'id'=input->>'slot_id';
  if sl is null or sl->>'status'<>'pending' then perform uat_private.wf_conflict(); end if;
  info:=jsonb_build_object('stage_id',s->'id','round_id',rd->'id','revision_id',rd->'revision_id','slot_id',sl->'id','reason',reason);
  if input ? 'review_thread_ids' and (operation<>'decide' or input->>'decision' is distinct from 'return') then
    perform uat_private.wf_invalid('review_thread_ids','Review threads apply to Return');
  end if;
  if operation='replace_reviewer' then
    if not uat_private.wf_plans(p,m) then perform uat_private.wf_forbidden(); end if;
    if coalesce(reason,'')='' then perform uat_private.wf_invalid('reason','Enter a replacement reason'); end if;
    if not uat_private.wf_can_substitute(replacement,cfg->>'assignee_id',rd->'slots') then
      perform uat_private.wf_invalid('substitute_id','Select a distinct eligible substitute');
    end if;
    info:=info||jsonb_build_object('old_reviewer_id',sl->'reviewer_id','substitute_id',replacement);
    sl:=sl||jsonb_build_object('reviewer_id',replacement,'replaced_at',now_at); rd:=jsonb_set(rd,array['slots',slot_index::text],sl);
    perform uat_private.wf_event(p.id,m,'reviewer_replaced',info);
  else
    if sl->>'reviewer_id'<>m.user_id::text or cfg->>'assignee_id'=m.user_id::text then perform uat_private.wf_forbidden(); end if;
    if coalesce(input->>'decision','') not in ('return','approve') then perform uat_private.wf_invalid('decision','Choose approve or return'); end if;
    if input->>'decision'='return' and coalesce(reason,'')='' then perform uat_private.wf_invalid('reason','Enter feedback for the submitter'); end if;
    sl:=sl||jsonb_build_object('status',case when input->>'decision'='return' then 'rejected' else 'approved' end,'decision_at',now_at,'reason',reason);
    if input ? 'review_thread_ids' then
      if jsonb_typeof(thread_ids) is distinct from 'array' then
        perform uat_private.wf_invalid('review_thread_ids','Select review root comments');
      end if;
      if jsonb_array_length(thread_ids) not between 1 and 20 or exists (
        select from jsonb_array_elements_text(thread_ids) id group by uat_private.wf_uuid(id) having count(*)>1
      ) then perform uat_private.wf_invalid('review_thread_ids','Select up to 20 distinct review root comments'); end if;
      select rs.id into target_scope from uat_private.review_scope rs
      where rs.project_id=p.id and rs.stage_id=(s->>'id')::uuid and rs.submission_id=(rd->>'revision_id')::uuid
        and rs.round_id=(rd->>'id')::uuid and rs.status='pending' for update;
      if target_scope is null or exists (
        select from jsonb_array_elements_text(thread_ids) thread_id where not exists (
          select from uat_private.review_comment c
          where c.id=uat_private.wf_uuid(thread_id) and c.scope_id=target_scope and c.parent_id is null and c.deleted_at is null
        )
      ) then perform uat_private.wf_invalid('review_thread_ids','Choose current root comments in this review'); end if;
      select jsonb_agg(uat_private.wf_uuid(id) order by n) into thread_ids
        from jsonb_array_elements_text(thread_ids) with ordinality as roots(id,n);
      info:=info||jsonb_build_object('review_thread_ids',thread_ids);
      sl:=sl||jsonb_build_object('review_thread_ids',thread_ids);
    end if;
    rd:=jsonb_set(rd,array['slots',slot_index::text],sl);
    perform uat_private.wf_event(p.id,m,case when input->>'decision'='return' then 'returned' else 'review_approved' end,info);
    if input->>'decision'='return' then
      select jsonb_agg(case when v->>'status'='pending' then v||'{"status":"cancelled"}' else v end order by n) into cancelled
        from jsonb_array_elements(rd->'slots') with ordinality as t(v,n);
      rd:=rd||jsonb_build_object('status','returned','closed_at',now_at,'slots',cancelled);
      s:=s||jsonb_build_object('status','assigned','returned_at',now_at);
    elsif not exists(select from jsonb_array_elements(rd->'slots') item where item->>'status'<>'approved') then
      rd:=rd||jsonb_build_object('status','approved','closed_at',now_at);
      s:=s||jsonb_build_object('status','approved','approved_at',now_at,'approved_revision_id',rd->'revision_id');
      if p.plan->>'stage_flow'='dependencies' then
        s:=jsonb_set(s,'{rounds,-1}',rd);
        p.runtime:=jsonb_set(p.runtime,array['stages',idx::text],s);
        return uat_private.wf_graph_unlock(p,m,(s->>'id')::uuid);
      end if;
      next_cfg:=p.plan->'stages'->(idx+1);
      if next_cfg is null then
        p.status:='closed'; p.delivered_at:=(s->'submissions'->-1->>'submitted_at')::timestamptz; p.closed_at:=now_at;
        perform uat_private.wf_event(p.id,m,'closed',info||jsonb_build_object('delivered_at',p.delivered_at,'closed_at',now_at));
      else
        p.runtime:=jsonb_set(p.runtime,'{current_index}',to_jsonb(idx+1));
        p.runtime:=jsonb_set(p.runtime,array['stages',(idx+1)::text],(p.runtime->'stages'->(idx+1))||jsonb_build_object('status','assigned','available_at',now_at));
        perform uat_private.wf_event(p.id,m,'handoff',info||jsonb_build_object('next_stage_id',next_cfg->'id','assignee_id',next_cfg->'assignee_id','due_on',next_cfg->'work_due'));
      end if;
    end if;
  end if;
  s:=jsonb_set(s,'{rounds,-1}',rd); p.runtime:=jsonb_set(p.runtime,array['stages',idx::text],s);
  return p;
end $$;


-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (40,'39a3d4e0696af86351c7606105a9f197895c788a348ece5ce039764a5ea817b8','supabase/migrations/20261130100039_production_line_039.sql','00d28d99d6791b3ecfde1d519560c3295502b63c680162cf3c6a5268e405edbc');
commit;
