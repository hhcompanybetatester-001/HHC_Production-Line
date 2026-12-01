begin;
alter table uat_private.review_attachment
  add column cleanup_attempts integer not null default 0 check(cleanup_attempts>=0),
  add column cleanup_last_attempt_at timestamptz,
  add column cleanup_error text;

create index review_attachment_cleanup on uat_private.review_attachment(state,created_at,cleanup_last_attempt_at)
  where state in ('reserved','abandoned');

create function public.uat_review_cleanup_candidates(batch_size integer) returns jsonb
language plpgsql security definer set search_path='' as $$
declare result jsonb;
begin
  if batch_size is null or batch_size not between 1 and 100 then
    perform uat_private.wf_invalid('batch_size','Select 1 to 100 cleanup candidates');
  end if;
  with targets as materialized (
    select a.id from uat_private.review_attachment a
    where a.created_at<statement_timestamp()-interval '24 hours'
      and (a.state='reserved' or (a.state='abandoned' and a.cleanup_last_attempt_at<statement_timestamp()-interval '15 minutes'))
    order by a.created_at,a.id for update skip locked limit batch_size
  ), updated as (
    update uat_private.review_attachment a set state='abandoned',cleanup_attempts=a.cleanup_attempts+1,
      cleanup_last_attempt_at=statement_timestamp(),cleanup_error=null
    from targets t where a.id=t.id
    returning a.id,a.path,a.state,a.cleanup_attempts
  )
  select coalesce(jsonb_agg(jsonb_build_object('id',u.id,'path',u.path,'state',u.state,'cleanup_attempts',u.cleanup_attempts)
    order by u.id),'[]') into result from updated u;
  return result;
end $$;

create function public.uat_review_cleanup_mark(target_attachment uuid,deletion_succeeded boolean,cleanup_failure_code text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare a uat_private.review_attachment;
begin
  if target_attachment is null or deletion_succeeded is null or
    (not deletion_succeeded and (cleanup_failure_code is null or cleanup_failure_code !~ '^[a-z0-9_]{1,64}$')) then
    perform uat_private.wf_invalid('cleanup','Supply a bounded cleanup result');
  end if;
  select * into a from uat_private.review_attachment where id=target_attachment for update;
  if not found or a.state<>'abandoned' then perform uat_private.wf_conflict(); end if;
  update uat_private.review_attachment set state=case when deletion_succeeded then 'deleted' else 'abandoned' end,
    cleanup_error=case when deletion_succeeded then null else cleanup_failure_code end
    where id=a.id;
  return jsonb_build_object('ok',true);
end $$;

-- Production release uses an audited static privilege boundary.
revoke all on function public.uat_review_cleanup_candidates(integer),
  public.uat_review_cleanup_mark(uuid,boolean,text)
from public, anon, authenticated, service_role;
grant execute on function public.uat_review_cleanup_candidates(integer),
  public.uat_review_cleanup_mark(uuid,boolean,text)
to service_role;


-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (36,'d29fbdb8eda52713a7bce26239a0400bdae085b7080bd03b0891c7024f0d8620','supabase/migrations/20261130100035_production_line_035.sql','1163f2efe9de12b7b8f7a267ac6a322fcb7cbfacd581f8ed2c49613494516e23');
commit;
