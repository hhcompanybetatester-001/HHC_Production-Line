const encoder = new TextEncoder();
const sequenceEpoch = Date.UTC(2020, 0, 1);
const maxSequence = 2147483647;

export function calendarName(environment, provider = 'apple') {
  const platform = provider === 'google' ? ' · Google' : '';
  return `Hamhang – แพลนลงคลิป${platform}${environment === 'PROD' ? '' : ' (UAT)'}`;
}

function escapeCalendarText(text) {
  return text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/[,;]/g, '\\$&');
}

function foldCalendarLine(line) {
  if (encoder.encode(line).length <= 75) return line;

  const parts = [];
  let part = '';
  let bytes = 0;
  for (const character of line) {
    const size = encoder.encode(character).length;
    if (bytes + size > 75) {
      parts.push(part);
      part = ' ';
      bytes = 1;
    }
    part += character;
    bytes += size;
  }
  parts.push(part);
  return parts.join('\r\n');
}

function calendarRevision(modifiedAt) {
  const date = new Date(modifiedAt ?? 0);
  const utcYear = date.getUTCFullYear();
  const effectiveDate = Number.isFinite(utcYear) && utcYear >= 0 && utcYear <= 9999 ? date : new Date(0);
  const timestamp = effectiveDate.toISOString().replace(/[-:]|\.\d{3}/g, '');
  // Base revisions on the same persisted time on every request. iCalendar integers are signed 32-bit.
  const seconds = Math.floor((effectiveDate.getTime() - sequenceEpoch) / 1000);
  return { timestamp, sequence: Math.min(maxSequence, Math.max(0, seconds)) };
}

function calendarDates(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const day = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== date) return null;
  day.setUTCDate(day.getUTCDate() + 1);
  if (day.getUTCFullYear() > 9999) return null;
  return { start: date.replaceAll('-', ''), end: day.toISOString().slice(0, 10).replaceAll('-', '') };
}

async function calendarEventUid(namespace, source, id) {
  const key = JSON.stringify([namespace, source, id]);
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(key));
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex}@${namespace}.invalid`;
}

export async function renderCalendarFeed(tasks, plannerUrl, { environment = 'UAT', modifiedAt, provider = 'apple' } = {}) {
  const planner = new URL(plannerUrl);
  if (!['https:', 'http:'].includes(planner.protocol) || planner.username || planner.password) {
    throw new TypeError('Invalid planner URL');
  }

  const { timestamp, sequence } = calendarRevision(modifiedAt);
  const productEnvironment = environment === 'PROD' ? 'PROD' : 'UAT';
  const google = provider === 'google';
  const namespace = `hamhang-${productEnvironment.toLowerCase()}${google ? '-google' : ''}`;
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:-//Hamhang//Planner Calendar ${productEnvironment}//TH`,
    'CALSCALE:GREGORIAN',
    `X-WR-CALNAME:${escapeCalendarText(calendarName(productEnvironment, provider))}`,
    'X-WR-TIMEZONE:Asia/Bangkok',
    'BEGIN:VTIMEZONE',
    'TZID:Asia/Bangkok',
    'BEGIN:STANDARD',
    'DTSTART:19700101T000000',
    'TZOFFSETFROM:+0700',
    'TZOFFSETTO:+0700',
    'TZNAME:ICT',
    'END:STANDARD',
    'END:VTIMEZONE'
  ];

  const events = new Map();
  for (const { id, source, title, due_date: date } of tasks) {
    if ((source !== 'clip' && source !== 'work') || typeof id !== 'string' || !id) continue;
    const dates = calendarDates(date);
    if (!dates) continue;
    const uid = await calendarEventUid(namespace, source, id);
    events.set(uid, { ...dates, title: typeof title === 'string' ? title : '' });
  }

  for (const uid of [...events.keys()].sort()) {
    const { start, end, title } = events.get(uid);
    lines.push(
      'BEGIN:VEVENT',
      `UID:${uid}`,
      `DTSTAMP:${timestamp}`,
      `LAST-MODIFIED:${timestamp}`,
      `SEQUENCE:${sequence}`,
      `DTSTART;VALUE=DATE:${start}`,
      `DTEND;VALUE=DATE:${end}`,
      `SUMMARY:${escapeCalendarText(title)}`,
      `URL:${planner.href}`,
      ...(google ? [] : ['CLASS:PRIVATE']),
      'TRANSP:TRANSPARENT',
      'END:VEVENT'
    );
  }

  lines.push('END:VCALENDAR', '');
  return lines.map(foldCalendarLine).join('\r\n');
}

