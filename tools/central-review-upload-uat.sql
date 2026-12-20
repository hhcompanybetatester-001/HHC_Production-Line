create function public.hhc_pl_lab_upload_allowed(artifact uuid) returns boolean language sql stable security definer set search_path='' as $$
select hhc_pl_review_uat.current_account_session(auth.uid()) and exists(select 1 from hhc_pl_review_uat.workflow_artifact a join hhc_pl_review_uat.workflow_project p on p.id=a.project_id where a.id=artifact and a.owner_id=auth.uid() and a.media_state='reserved' and a.storage_kind='lan' and p.status='active')
$$;
revoke all on function public.hhc_pl_lab_upload_allowed(uuid) from public,anon,authenticated,service_role;
grant execute on function public.hhc_pl_lab_upload_allowed(uuid) to authenticated;
notify pgrst,'reload schema';
