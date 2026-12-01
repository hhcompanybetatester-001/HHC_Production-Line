/**
 * @OnlyCurrentDoc
 * Bound to the private Hamhang Production UAT spreadsheet.
 */
const TASK_SHEET_ID = '1zPwKax42yNGGIVP7SdxaUaodB_2nLo62DgbiFlIQ6fg';
const TASK_SHEET_FEED = 'https://hhc-production-line.hhcompanybetatester.workers.dev/api/internal/task-sheet';
const TASK_SHEET_TOKEN_PROPERTY = 'HHC_UAT_SYNC_TOKEN';
const TASK_SHEET_BATCH_SIZE = 250;

function prepareMyTaskSheetSync() {
  const book = taskWorkbook_();
  prepareTaskSheets_(book, []);
  const properties = PropertiesService.getScriptProperties();
  let token = properties.getProperty(TASK_SHEET_TOKEN_PROPERTY);
  if (!token) {
    token = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '').toLowerCase();
    properties.setProperty(TASK_SHEET_TOKEN_PROPERTY, token);
  }
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, token, Utilities.Charset.UTF_8);
  const hexDigest = digest.map(byte => ('0' + (byte & 255).toString(16)).slice(-2)).join('');
  console.info('HHC UAT sync digest: ' + hexDigest);
}

function enableMyTaskSheetSync() {
  syncMyTaskSheet();
  const triggers = ScriptApp.getProjectTriggers().filter(trigger => trigger.getHandlerFunction() === 'syncMyTaskSheet');
  if (!triggers.length) ScriptApp.newTrigger('syncMyTaskSheet').timeBased().everyMinutes(1).create();
  triggers.slice(1).forEach(trigger => ScriptApp.deleteTrigger(trigger));
  console.info('HHC UAT My Task history sync is scheduled.');
}

function syncMyTaskSheet() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  try {
    const token = PropertiesService.getScriptProperties().getProperty(TASK_SHEET_TOKEN_PROPERTY);
    if (!token) throw new Error('Run prepareMyTaskSheetSync first.');
    const book = taskWorkbook_();
    const history = book.getSheetByName('Activities History');
    if (!history) throw new Error('Run prepareMyTaskSheetSync before enabling sync.');
    let lastRow = history.getLastRow();
    let lastEvent = lastRow < 2 ? 0 : Number(history.getRange(lastRow, 1).getValue());
    if (!Number.isSafeInteger(lastEvent) || lastEvent < 0) throw new Error('Invalid event ID in Activities History.');
    for (let batch = 0; batch < 4; batch++) {
      const page = fetchTaskEvents_(token, lastEvent);
      if (!batch) ensureStaffReports_(book, page.staff);
      if (!page.events.length) return;
      const values = page.events.map(event => {
        const seq = Number(event.seq);
        const occurred = new Date(event.occurred_at);
        if (!Number.isSafeInteger(seq) || seq <= lastEvent || !Number.isFinite(occurred.getTime())
          || typeof event.checked !== 'boolean') throw new Error('Invalid or unordered My Task event.');
        lastEvent = seq;
        return [seq, occurred, taskReportLiteral_(event.username), taskReportLiteral_(event.full_name),
          taskReportLiteral_(event.task_title), event.checked ? 'ติ๊กเสร็จ' : 'เอาติ๊กออก',
          taskReportLiteral_(event.source), taskReportLiteral_(event.task_id)];
      });
      const extraRows = lastRow + values.length - history.getMaxRows();
      if (extraRows > 0) history.insertRowsAfter(history.getMaxRows(), extraRows);
      const destination = history.getRange(lastRow + 1, 1, values.length, 8);
      destination.setValues(values);
      history.getRange(lastRow + 1, 2, values.length, 1).setNumberFormat('yyyy-mm-dd hh:mm:ss');
      SpreadsheetApp.flush();
      lastRow += values.length;
      if (page.events.length < TASK_SHEET_BATCH_SIZE) return;
    }
  } finally {
    lock.releaseLock();
  }
}

function taskWorkbook_() {
  const book = SpreadsheetApp.getActiveSpreadsheet();
  if (!book || book.getId() !== TASK_SHEET_ID) throw new Error('Open the bound Apps Script project from the Hamhang UAT spreadsheet.');
  return book;
}

function fetchTaskEvents_(token, afterEvent) {
  const response = UrlFetchApp.fetch(TASK_SHEET_FEED, {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + token },
    payload: JSON.stringify({after_event: afterEvent}),
    muteHttpExceptions: true,
    followRedirects: false
  });
  const status = response.getResponseCode();
  if (status !== 200) throw new Error('HHC UAT task feed HTTP ' + status);
  const page = JSON.parse(response.getContentText());
  if (!Array.isArray(page.staff) || !Array.isArray(page.events)) throw new Error('Invalid HHC UAT task feed.');
  return page;
}


