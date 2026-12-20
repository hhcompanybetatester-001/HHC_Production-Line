-- Release step only. The operator must verify the current JD mapping and set
-- hhc.confirmed_content_lead to the approved employee code within this transaction.
do $lead$
declare
 code text:=nullif(current_setting('hhc.confirmed_content_lead',true),'');
 subject uuid;
begin
 if code is null or code !~ '^hhc[0-9]{3}$' then raise insufficient_privilege; end if;
 select j.subject_id into strict subject
 from hhc_admin.jd_native_access j join public.uat_members m on m.user_id=j.subject_id
 where j.application_id='production' and j.employee_id=code and uat_private.wf_eligible(m.user_id::text)
 and m.system_role='user' and m.planner_role='team' and not m.can_assign_tasks;
 if exists(select from uat_private.workflow_planner_entitlement e
   where e.source='jd:content-lead' and e.user_id<>subject) then raise insufficient_privilege; end if;
 insert into uat_private.workflow_planner_entitlement(user_id,enabled,source)
 values(subject,true,'jd:content-lead') on conflict(user_id) do nothing;
 if not exists(select from uat_private.workflow_planner_entitlement e where e.user_id=subject
   and e.enabled and e.source='jd:content-lead') or not uat_private.wf_eligible(subject::text,true) then
   raise insufficient_privilege;
 end if;
end $lead$;