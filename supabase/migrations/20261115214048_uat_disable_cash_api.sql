-- The hosted apps expose the planner only. Keep the cash data for a future release.
drop policy if exists uat_receipt_upload on storage.objects;
drop policy if exists uat_receipt_download on storage.objects;

do $$
declare
  signature text;
begin
  foreach signature in array array[
    'public.uat_cash_list()', 'public.uat_cash_detail(uuid)', 'public.uat_cash_save(uuid,text,integer)',
    'public.uat_cash_attach(uuid,text)', 'public.uat_cash_transition(uuid,text,text)',
    'public.uat_receipt_allowed(text,boolean)'
  ] loop
    if to_regprocedure(signature) is not null then
      execute 'revoke execute on function ' || signature || ' from public, anon, authenticated';
    end if;
  end loop;
end
$$;

