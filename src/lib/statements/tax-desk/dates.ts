// Copied from Norfleet Tax Desk (packages/core/src, commit 89d41b4) so both apps read statements the same way.
// Keep changes in step with that repo.
/**
 * Calendar dates are ISO strings 'YYYY-MM-DD' with no time zone. Bank statements
 * carry posting dates, not instants, so we never convert them through Date().
 */

import type { ParseResult } from './money';

export type IsoDate = string;
export type YearMonth = string; // 'YYYY-MM'

export const DATE_FORMATS = [
  'YYYY-MM-DD',
  'YYYY/MM/DD',
  'DD/MM/YYYY',
  'MM/DD/YYYY',
  'DD-MM-YYYY',
  'MM-DD-YYYY',
  'DD MMM YYYY',
  'MMM DD YYYY',
  'YYYYMMDD',
] as const;

export type DateFormat = (typeof DATE_FORMATS)[number];

const MONTHS: Record<string, number> = {
  jan: 1, janv: 1, january: 1, janvier: 1,
  feb: 2, fev: 2, fév: 2, fevr: 2, févr: 2, february: 2, février: 2, fevrier: 2,
  mar: 3, mars: 3, march: 3,
  apr: 4, avr: 4, april: 4, avril: 4,
  may: 5, mai: 5,
  jun: 6, juin: 6, june: 6,
  jul: 7, juil: 7, july: 7, juillet: 7,
  aug: 8, aou: 8, aoû: 8, août: 8, aout: 8, august: 8,
  sep: 9, sept: 9, september: 9, septembre: 9,
  oct: 10, october: 10, octobre: 10,
  nov: 11, november: 11, novembre: 11,
  dec: 12, déc: 12, december: 12, décembre: 12, decembre: 12,
};

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function makeIsoDate(year: number, month: number, day: number): ParseResult<IsoDate> {
  if (!Number.isInteger(year) || year < 1900 || year > 2100) return { ok: false, error: `year ${year} out of range` };
  if (!Number.isInteger(month) || month < 1 || month > 12) return { ok: false, error: `month ${month} out of range` };
  if (!Number.isInteger(day) || day < 1 || day > daysInMonth(year, month)) {
    return { ok: false, error: `day ${day} is not valid for ${year}-${String(month).padStart(2, '0')}` };
  }
  return { ok: true, value: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}` };
}

function monthFromName(name: string): number | undefined {
  return MONTHS[name.toLowerCase().replace(/\.$/, '')];
}

export function parseDate(input: string | null | undefined, format: DateFormat): ParseResult<IsoDate> {
  if (input == null || String(input).trim() === '') return { ok: false, error: 'empty date' };
  const s = String(input).trim().replace(/\s+/g, ' ');
  const fail = { ok: false as const, error: `"${s}" does not match date format ${format}` };
  let m: RegExpMatchArray | null;
  switch (format) {
    case 'YYYY-MM-DD':
      m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
      return m ? makeIsoDate(+m[1]!, +m[2]!, +m[3]!) : fail;
    case 'YYYY/MM/DD':
      m = s.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
      return m ? makeIsoDate(+m[1]!, +m[2]!, +m[3]!) : fail;
    case 'DD/MM/YYYY':
      m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
      return m ? makeIsoDate(+m[3]!, +m[2]!, +m[1]!) : fail;
    case 'MM/DD/YYYY':
      m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
      return m ? makeIsoDate(+m[3]!, +m[1]!, +m[2]!) : fail;
    case 'DD-MM-YYYY':
      m = s.match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/);
      return m ? makeIsoDate(+m[3]!, +m[2]!, +m[1]!) : fail;
    case 'MM-DD-YYYY':
      m = s.match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/);
      return m ? makeIsoDate(+m[3]!, +m[1]!, +m[2]!) : fail;
    case 'DD MMM YYYY': {
      m = s.match(/^(\d{1,2})[ -]([A-Za-zÀ-ÿ.]+)[ -,]*(\d{4})$/);
      const mo = m ? monthFromName(m[2]!) : undefined;
      return m && mo ? makeIsoDate(+m[3]!, mo, +m[1]!) : fail;
    }
    case 'MMM DD YYYY': {
      m = s.match(/^([A-Za-zÀ-ÿ.]+)[ -](\d{1,2}),?[ -](\d{4})$/);
      const mo = m ? monthFromName(m[1]!) : undefined;
      return m && mo ? makeIsoDate(+m[3]!, mo, +m[2]!) : fail;
    }
    case 'YYYYMMDD':
      m = s.match(/^(\d{4})(\d{2})(\d{2})$/);
      return m ? makeIsoDate(+m[1]!, +m[2]!, +m[3]!) : fail;
  }
}

/**
 * Return every format that parses ALL non-empty samples. If more than one remains
 * (e.g. 03/04/2023 fits DD/MM and MM/DD), the caller must ask the user — we never
 * pick silently.
 */
export function detectDateFormats(samples: string[]): DateFormat[] {
  const values = samples.map((s) => s?.trim()).filter((s): s is string => !!s);
  if (values.length === 0) return [];
  return DATE_FORMATS.filter((f) => values.every((v) => parseDate(v, f).ok));
}

/**
 * Formats that read the largest share of samples, tolerating a few bad rows (a
 * typo like Feb 30 must not hide the format). Returns every format tied for best
 * when it reads at least `minShare` of the samples; ties mean the user chooses.
 */
export function rankDateFormats(samples: string[], minShare = 0.8): { formats: DateFormat[]; unreadable: number } {
  const values = samples.map((s) => s?.trim()).filter((s): s is string => !!s);
  if (values.length === 0) return { formats: [], unreadable: 0 };
  const scores = DATE_FORMATS.map((f) => ({ f, n: values.filter((v) => parseDate(v, f).ok).length }));
  const best = Math.max(...scores.map((s) => s.n));
  if (best === 0 || best / values.length < minShare) return { formats: [], unreadable: values.length - best };
  return { formats: scores.filter((s) => s.n === best).map((s) => s.f), unreadable: values.length - best };
}

export function yearMonthOf(date: IsoDate): YearMonth {
  return date.slice(0, 7);
}

export function compareIso(a: IsoDate, b: IsoDate): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Inclusive list of months touched by [start, end]. */
export function monthsBetween(start: IsoDate, end: IsoDate): YearMonth[] {
  if (compareIso(start, end) > 0) return [];
  const out: YearMonth[] = [];
  let y = +start.slice(0, 4);
  let m = +start.slice(5, 7);
  const ey = +end.slice(0, 4);
  const em = +end.slice(5, 7);
  while (y < ey || (y === ey && m <= em)) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return out;
}

export function firstOfMonth(ym: YearMonth): IsoDate {
  return `${ym}-01`;
}

export function lastOfMonth(ym: YearMonth): IsoDate {
  const y = +ym.slice(0, 4);
  const m = +ym.slice(5, 7);
  return `${ym}-${String(daysInMonth(y, m)).padStart(2, '0')}`;
}

/** Whole days from a to b (b − a). */
export function daysBetween(a: IsoDate, b: IsoDate): number {
  const ta = Date.UTC(+a.slice(0, 4), +a.slice(5, 7) - 1, +a.slice(8, 10));
  const tb = Date.UTC(+b.slice(0, 4), +b.slice(5, 7) - 1, +b.slice(8, 10));
  return Math.round((tb - ta) / 86_400_000);
}

export function addDays(d: IsoDate, n: number): IsoDate {
  const t = Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) + n * 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}

export function isIsoDate(s: unknown): s is IsoDate {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  return makeIsoDate(+s.slice(0, 4), +s.slice(5, 7), +s.slice(8, 10)).ok;
}
