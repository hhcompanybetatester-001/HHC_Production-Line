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

do $$
declare f regprocedure;
begin
  foreach f in array array[
    'public.uat_review_cleanup_candidates(integer)'::regprocedure,
    'public.uat_review_cleanup_mark(uuid,boolean,text)'::regprocedure
  ] loop
    execute format('revoke all on function %s from public,anon,authenticated,service_role',f);
    execute format('grant execute on function %s to service_role',f);
  end loop;
end $$;
