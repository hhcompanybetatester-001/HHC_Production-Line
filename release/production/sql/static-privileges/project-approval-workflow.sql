-- Production release uses an audited static privilege boundary.
revoke all on all functions in schema uat_private from public, anon, authenticated, service_role;
revoke all on function public.uat_workflow_context(),
  public.uat_workflow_settings_save(bigint,jsonb,uuid), public.uat_workflow_preview(jsonb),
  public.uat_workflow_list(uuid,integer), public.uat_workflow_detail(uuid),
  public.uat_workflow_command(uuid,bigint,text,jsonb,uuid),
  public.uat_workflow_artifact_reserve(uuid,uuid,uuid,text,text,bigint,text),
  public.uat_workflow_artifact_complete(uuid,text,bigint), public.uat_workflow_artifact_read(uuid),
  public.uat_workflow_storage_allowed(text,text,text)
from public, anon, authenticated, service_role;
grant execute on function public.uat_workflow_context(),
  public.uat_workflow_settings_save(bigint,jsonb,uuid), public.uat_workflow_preview(jsonb),
  public.uat_workflow_list(uuid,integer), public.uat_workflow_detail(uuid),
  public.uat_workflow_command(uuid,bigint,text,jsonb,uuid),
  public.uat_workflow_artifact_reserve(uuid,uuid,uuid,text,text,bigint,text),
  public.uat_workflow_artifact_complete(uuid,text,bigint), public.uat_workflow_artifact_read(uuid),
  public.uat_workflow_storage_allowed(text,text,text)
to authenticated;
