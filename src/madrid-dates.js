// Datas de calendario en Europe/Madrid.
// toISOString() devolve o día UTC, que entre as 00:00 e as 02:00 en Madrid
// é o día anterior. Sumar días con setDate() sobre un Date mal ancorado
// tamén salta ou repite un día cando cambia a hora (horario de verán).
// Aquí trabállase con YYYY-MM-DD e con aritmética en UTC do calendario,
// sen pasar pola hora local.

export const MADRID_TZ = 'Europe/Madrid';

function partsInMadrid(date) {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: MADRID_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const bag = { year: '', month: '', day: '', hour: '00', minute: '00' };
  for (const part of fmt.formatToParts(date)) {
    if (part.type in bag) bag[part.type] = part.value;
  }
  if (bag.hour === '24') bag.hour = '00';
  return bag;
}

export function madridToday(now = new Date()) {
  const p = partsInMadrid(now);
  return `${p.year}-${p.month}-${p.day}`;
}

export function madridTimeHHMM(now = new Date()) {
  const p = partsInMadrid(now);
  return `${p.hour}:${p.minute}`;
}

export function madridHour(now = new Date()) {
  return Number(partsInMadrid(now).hour);
}

/** Día de calendario en Madrid para un instante ou para un Date. */
export function madridDateString(input) {
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) return '';
  return madridToday(date);
}

export function addCalendarDays(isoDate, days) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(isoDate || ''));
  if (!match) return '';
  const utc = new Date(Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]) + Number(days || 0),
  ));
  const y = utc.getUTCFullYear();
  const m = String(utc.getUTCMonth() + 1).padStart(2, '0');
  const d = String(utc.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Datas inclusive, de startIso a endIso (YYYY-MM-DD). */
export function eachCalendarDate(startIso, endIso) {
  const start = String(startIso || '').slice(0, 10);
  const end = String(endIso || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end) || start > end) {
    return [];
  }
  const out = [];
  let cursor = start;
  let guard = 0;
  while (cursor <= end && guard < 3700) {
    out.push(cursor);
    cursor = addCalendarDays(cursor, 1);
    guard += 1;
  }
  return out;
}

/** Noites de estancia: dende checkIn inclusive ata o día anterior ao checkOut. */
export function nightsBetween(checkIn, checkOut) {
  const start = String(checkIn || '').slice(0, 10);
  const end = String(checkOut || '').slice(0, 10);
  if (!start || !end || end <= start) return [];
  return eachCalendarDate(start, addCalendarDays(end, -1));
}
