begin;
-- The hosted apps expose the planner only. Keep the cash data for a future release.
drop policy if exists uat_receipt_upload on storage.objects;
drop policy if exists uat_receipt_download on storage.objects;

-- Production release uses an audited static privilege boundary.
revoke execute on function public.uat_cash_list(), public.uat_cash_detail(uuid),
  public.uat_cash_save(uuid,text,integer), public.uat_cash_attach(uuid,text),
  public.uat_cash_transition(uuid,text,text), public.uat_receipt_allowed(text,boolean)
from public, anon, authenticated;


-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (22,'fc0a04f904e802ec330d94c1aa5adc2449d54a8f6f60854dcc4582bb4a27a088','supabase/migrations/20261130100021_production_line_021.sql','e1f195dac9a07de0931eb1c6a63072091f3cd705f7726e4fa25ecda677785f97');
commit;
