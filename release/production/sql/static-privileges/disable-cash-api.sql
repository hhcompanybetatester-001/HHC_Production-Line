-- Production release uses an audited static privilege boundary.
revoke execute on function public.uat_cash_list(), public.uat_cash_detail(uuid),
  public.uat_cash_save(uuid,text,integer), public.uat_cash_attach(uuid,text),
  public.uat_cash_transition(uuid,text,text), public.uat_receipt_allowed(text,boolean)
from public, anon, authenticated;
