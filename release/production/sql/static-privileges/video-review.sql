-- Production release uses an audited static privilege boundary.
revoke all on all functions in schema uat_private from public, anon, authenticated, service_role;
revoke all on function public.uat_review_media_reserve(uuid,uuid,uuid,text,bigint,text),
  public.uat_review_snapshot(uuid,bigint,integer,integer), public.uat_review_resolve(uuid,uuid),
  public.uat_review_delta(uuid,bigint,integer), public.uat_review_hydrate(uuid,uuid[]),
  public.uat_review_mutate(uuid,bigint,text,jsonb,uuid),
  public.uat_review_media_commit(uuid,uuid,text,bigint,jsonb)
from public, anon, authenticated, service_role;
grant execute on function public.uat_review_media_reserve(uuid,uuid,uuid,text,bigint,text),
  public.uat_review_snapshot(uuid,bigint,integer,integer), public.uat_review_resolve(uuid,uuid),
  public.uat_review_delta(uuid,bigint,integer), public.uat_review_hydrate(uuid,uuid[]),
  public.uat_review_mutate(uuid,bigint,text,jsonb,uuid)
to authenticated;
grant execute on function public.uat_review_media_commit(uuid,uuid,text,bigint,jsonb)
to anon, authenticated;
