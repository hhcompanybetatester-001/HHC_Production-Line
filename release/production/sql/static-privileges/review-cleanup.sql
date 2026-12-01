-- Production release uses an audited static privilege boundary.
revoke all on function public.uat_review_cleanup_candidates(integer),
  public.uat_review_cleanup_mark(uuid,boolean,text)
from public, anon, authenticated, service_role;
grant execute on function public.uat_review_cleanup_candidates(integer),
  public.uat_review_cleanup_mark(uuid,boolean,text)
to service_role;
