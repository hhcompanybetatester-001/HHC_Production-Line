export const columns = ('period_start period_end period_timezone project_id stage_number stage_id activity_id activity_seq activity_at period_day activity workflow_role actor_id actor_name project_status_at_export revision_id revision_number review_round_id review_slot_id extension_id work_started_at review_assigned_at actual_action_at baseline_due_on effective_due_on bangkok_cutoff baseline_on_time effective_on_time work_elapsed_seconds reviewer_wait_seconds dependency_delay_seconds is_rework_submission requested_due_on approved_extension_due_on changed_stage_count timing_quality').split(' ');
const records = ({rows,starts_on,ends_on,timezone}) => rows.map(row=>columns.map(key=>
  ({period_start:starts_on,period_end:ends_on,period_timezone:timezone})[key] ?? row[key] ?? null));
function csvCell(value) {
  if (value == null) return '';
  if (typeof value==='number' || typeof value==='boolean') return String(value);
  let s=String(value);
  if (typeof value==='string' && /^(?:[\t\r\n]|[\s\uFEFF]*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20])/.test(s)) s="'"+s;
  return '"' + s.replaceAll('"','""') + '"';
}
export const csvText = report => '\ufeff'+columns.join(',')+'\r\n'+records(report).map(r=>r.map(csvCell).join(',')).join('\r\n')+'\r\n';
export async function workbookBytes(ExcelJS,report) {
  const book=new ExcelJS.Workbook(), data=book.addWorksheet('KPI Activity',{views:[{state:'frozen',ySplit:1}]});
  data.addRow(columns); data.addRows(records(report)); data.getRow(1).font={bold:true};
  columns.forEach((key,i)=>{data.getColumn(i+1).width=Math.min(38,Math.max(14,key.length+2));});
  data.autoFilter={from:{row:1,column:1},to:{row:1,column:columns.length}};
  const info=book.addWorksheet('Read me'); info.columns=[{width:30},{width:115}];
  info.addRows([
    ['Period',report.starts_on+' to '+report.ends_on+' (inclusive, '+report.timezone+')'],
    ['Scope','Committed workflow activity only; not legacy Planner task completion or historical job-title data.'],
    ['Time','Activity times in UTC, period day and date-only deadlines in Bangkok time.'],
    ['Unavailable','Blank means not applicable or unavailable; measured zero is numeric.'],
    ['Contributor','Work elapsed from availability or latest return to submission; elapsed clock time, not labor hours.'],
    ['Reviewer','Time from round open or reviewer replacement to the actor’s decision; parallel decisions overlap.'],
    ['Dependency','Delay past the predecessor deadline as of handoff; only recorded on first submit, not attributed to the next assignee.'],
    ['Revisions','A rework row is a resubmission, not a separate task. Review events may refer to the same round.'],
    ['Extensions','Request and decision are separate activities, linked by extension_id; do not sum them as two requests.'],
    ['Privacy','No project or stage titles, submissions, reasons, links or attachments. Actor name is the recorded audit identity.'],
  ]);
  return book.xlsx.writeBuffer();
}
