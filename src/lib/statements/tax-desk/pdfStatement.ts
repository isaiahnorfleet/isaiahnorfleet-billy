// Copied from Norfleet Tax Desk (packages/core/src, commit 89d41b4) so both apps read statements the same way.
// Keep changes in step with that repo.
/**
 * Bank / credit-card statements in PDF form → statement rows.
 *
 * Works on the text layer of a PDF (lines of positioned text runs). A line is a
 * transaction when it starts with a date. Direction (money in vs out) is decided,
 * in order of reliability:
 *   1. the running balance: the change in balance must equal the amount;
 *   2. the column the amount sits under (Withdrawal/Debit vs Deposit/Credit);
 *   3. otherwise the row is marked unreadable for manual review — never guessed.
 * Every line is kept in the output (non-transaction lines as "header"), so
 * nothing is silently dropped. Scanned PDFs have no text layer and are refused.
 */

import { parseAmount, type Cents } from './money';
import { DATE_FORMATS, daysBetween, makeIsoDate, parseDate, type DateFormat, type IsoDate } from './dates';
import { checkRunningBalance, type ParsedStatementRow, type StatementParseResult } from './statementImport';

export type PdfRun = { s: string; x: number; w: number };
export type PdfLine = { page: number; y: number; runs: PdfRun[] };

export type PdfStatementOptions = {
  /** Year for dates printed without one ("Jan 05"). */
  defaultYear?: number;
  /** Account convention for amounts without a column: card statements list charges as positive. */
  kind?: 'bank' | 'credit_card';
};

export type PdfStatementResult = StatementParseResult & {
  openingBalance?: Cents;
  closingBalance?: Cents;
  /** The period printed in the statement's header, when it has one. */
  period?: { start: IsoDate; end: IsoDate };
  method: { balance: number; column: number; sign: number; unresolved: number };
};

const MONTHS: Record<string, number> = {
  jan: 1, janv: 1, feb: 2, fev: 2, fév: 2, févr: 2, fevr: 2, mar: 3, mars: 3, apr: 4, avr: 4, may: 5, mai: 5, jun: 6, juin: 6,
  jul: 7, juil: 7, aug: 8, aou: 8, aoû: 8, août: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12, déc: 12,
};

const MONEY = /^\(?-?\$?\s?\d{1,3}(?:[ , ]\d{3})*(?:[.,]\d{2})\)?-?(?:\s?(?:CR|DR))?\$?$|^\(?-?\$?\d+[.,]\d{2}\)?-?(?:\s?(?:CR|DR))?\$?$/i;

export function lineText(l: PdfLine): string {
  return l.runs.map((r) => r.s).join(' ').replace(/\s+/g, ' ').trim();
}

/**
 * Leading date of a line, with or without a year. A date like 03/04/2023 is
 * only read when `order` says which format the statement uses.
 */
export function leadingDate(text: string, defaultYear?: number, order?: DateFormat): { date: IsoDate; consumed: number } | null {
  const t = text.trim();
  // full dates in any supported format
  for (const m of [t.match(/^(\d{4}[-/]\d{1,2}[-/]\d{1,2})\b/), t.match(/^(\d{1,2}[-/]\d{1,2}[-/]\d{4})\b/), t.match(/^(\d{1,2} [A-Za-zÀ-ÿ.]{3,9},? \d{4})\b/), t.match(/^([A-Za-zÀ-ÿ.]{3,9} \d{1,2},? \d{4})\b/)]) {
    if (!m) continue;
    const formats = DATE_FORMATS.filter((f) => parseDate(m[1]!, f).ok);
    if (formats.length === 1) return { date: (parseDate(m[1]!, formats[0]!) as { value: string }).value, consumed: m[1]!.length };
    if (formats.length > 1 && order && formats.includes(order)) return { date: (parseDate(m[1]!, order) as { value: string }).value, consumed: m[1]!.length };
    if (formats.length > 1) return null; // ambiguous 03/04/2023 — never guess
  }
  if (!defaultYear) return null;
  const a = t.match(/^([A-Za-zÀ-ÿ]{3,5})\.? (\d{1,2})\b/); // Jan 05
  const b = t.match(/^(\d{1,2}) ([A-Za-zÀ-ÿ]{3,5})\.?(?=\s|$)/); // 05 janv
  const hit = a ? { mon: a[1]!, day: a[2]!, len: a[0].length } : b ? { mon: b[2]!, day: b[1]!, len: b[0].length } : null;
  if (!hit) return null;
  const mo = MONTHS[hit.mon.toLowerCase()];
  if (!mo) return null;
  const d = makeIsoDate(defaultYear, mo, Number(hit.day));
  return d.ok ? { date: d.value, consumed: hit.len } : null;
}

function moneyRuns(l: PdfLine): { run: PdfRun; cents: Cents; center: number }[] {
  const out: { run: PdfRun; cents: Cents; center: number }[] = [];
  for (const r of l.runs) {
    // "- $45.00" and "= - $45.00" (RBC's negative balances) read as -45.00.
    // Footnote marks after an amount ("-0.11***", CIBC's interest adjustments) aren't part of it.
    const s = r.s.trim().replace(/^=\s*/, '').replace(/^-\s+(?=\$?\d)/, '-').replace(/(\d)\*+$/, '$1');
    if (!MONEY.test(s)) continue;
    const decimal = /,\d{2}\)?-?(\s?(CR|DR))?\$?$/i.test(s) && !/\.\d{2}/.test(s) ? ',' : '.';
    const p = parseAmount(s, { decimal });
    if (p.ok) out.push({ run: r, cents: p.value, center: r.x + r.w / 2 });
  }
  return out;
}

type Columns = { out?: number; in?: number; amount?: number; balance?: number; descLeft?: number };

function findColumns(lines: PdfLine[]): Columns {
  for (const l of lines) {
    const cols: Columns = {};
    for (const r of l.runs) {
      const s = r.s.trim().toLowerCase();
      const c = r.x + r.w / 2;
      if (/^(withdrawals?|debits?|débits?|retraits?|paid out|charges|sorties?)/.test(s)) cols.out = c;
      else if (/^(deposits?|credits?|crédits?|dépôts?|depots?|paid in|payments?|entrées?)/.test(s)) cols.in = c;
      else if (/^(balance|solde)/.test(s)) cols.balance = c;
      else if (/^(amount|montant)/.test(s)) cols.amount = c;
      else if (/^(description|details|détails|libellé)\b/.test(s)) cols.descLeft = r.x;
    }
    if ((cols.out !== undefined && cols.in !== undefined) || cols.balance !== undefined || cols.amount !== undefined) return cols;
  }
  return {};
}

const OPENING = /(opening balance|starting balance|balance forward|previous balance|solde (d'ouverture|précédent|precedent|antérieur|anterieur|au début))/i;
const CLOSING = /(closing balance|new balance|ending balance|total balance|nouveau solde|solde (de fermeture|final|à la fin|a la fin))/i;

/**
 * The day/month order a statement uses, from its dates that can only be read
 * one way (25/04/2025). Undefined when there are none, or they disagree.
 */
export function statementDateOrder(lines: PdfLine[]): DateFormat | undefined {
  const seen = new Set<DateFormat>();
  for (const l of lines) {
    const m = lineText(l).match(/^(\d{1,2}[-/]\d{1,2}[-/]\d{4})\b/);
    if (!m) continue;
    const formats = DATE_FORMATS.filter((f) => parseDate(m[1]!, f).ok);
    if (formats.length === 1) seen.add(formats[0]!);
  }
  return seen.size === 1 ? [...seen][0] : undefined;
}

export function parsePdfStatement(lines: PdfLine[], opts: PdfStatementOptions = {}): PdfStatementResult {
  let cols = findColumns(lines);
  const order = statementDateOrder(lines);
  const period = statementPeriod(lines);
  const rows: ParsedStatementRow[] = [];
  let openingBalance: Cents | undefined;
  let closingBalance: Cents | undefined;
  let prevBalance: Cents | undefined;
  const method = { balance: 0, column: 0, sign: 0, unresolved: 0 };
  // Statements that print a date once per day, and split a description over two lines,
  // carry the day forward and hold description lines until their amount arrives.
  let lastDate: IsoDate | undefined;
  let pending: string[] = [];
  // Only inside the activity table, after its column header: summaries above it hold dates and amounts too.
  let inTable = false;
  // When a statement has a column header, dated lines above it (due dates, summaries) aren't transactions.
  const hasHeader = lines.some((l) => { const c = findColumns([l]); return c.descLeft !== undefined && (c.out !== undefined || c.balance !== undefined || c.amount !== undefined); });
  // Card statements can list payments in their own section, as plain positive amounts.
  let creditSection = false;

  lines.forEach((l, i) => {
    const text = lineText(l);
    const rowNumber = i + 1;
    const base: ParsedStatementRow = { rowNumber, raw: [text], status: 'header', errors: [], warnings: [] };
    if (!text) {
      rows.push({ ...base, status: 'blank' });
      return;
    }
    const money = moneyRuns(l);
    if (CREDITS_SECTION.test(text)) creditSection = true;
    else if (CHARGES_SECTION.test(text)) creditSection = false;
    // A "Total …" line closes a section: nothing below it continues the last day, until the next column header.
    // (A barcode can be printed in the margin of the same line.) A summary table ("Spend Categories") ends it too.
    if ((/^(\*[^*\s]+\*\s*)?total\b/i.test(text) || /^spend categories\b/i.test(text)) && !CLOSING.test(text) && !OPENING.test(text)) {
      creditSection = false;
      lastDate = undefined;
      pending = [];
      rows.push(base);
      return;
    }
    const found = leadingDate(text, opts.defaultYear, order);
    const ld = found && (inTable || !hasHeader) ? { ...found, date: withinPeriod(found.date, period) } : null;
    if (found && !ld && !inTable && hasHeader) {
      rows.push(base);
      return;
    }
    // Outside any activity table, a dated line after the period (a payment due date) or with no amount
    // (the statement date) isn't a transaction: a statement with no activity has only these.
    if (ld && !inTable && period && (ld.date > period.end || !money.length)) {
      rows.push(base);
      return;
    }

    // A column header (repeated on each page, sometimes in a new position).
    const here = findColumns([l]);
    if (!ld && here.descLeft !== undefined && (here.out !== undefined || here.balance !== undefined || here.amount !== undefined)) {
      cols = here;
      pending = [];
      inTable = true;
      rows.push(base);
      return;
    }
    // Margin marks (barcodes, sideways page codes) sit left of the description column; a carried line ignores them.
    // A margin mark printed on the same line can run into the description; keep only the description part.
    const body = cols.descLeft === undefined ? l.runs : l.runs.flatMap((r) => {
      if (r.x >= cols.descLeft! - 12) return [r];
      if (r.x + r.w <= cols.descLeft! + 10) return [];
      const s = stripMargin(r.s);
      return s && s !== r.s ? [{ ...r, s, x: cols.descLeft! }] : [];
    });
    const firstX = body[0]?.x ?? 0;
    const amountsOnly = body.length > 0 && body.every((r) => money.some((m) => m.run === r));
    // A line that starts with a date we couldn't read is never carried onto the day before.
    const inDescription = inTable && cols.descLeft !== undefined && body.length > 0 && !LOOKS_DATED.test(text)
      && (firstX < (cols.out ?? cols.amount ?? cols.balance ?? 1e9) - 40 || (amountsOnly && pending.length > 0));

    if (!ld) {
      if (OPENING.test(text) && money.length) {
        openingBalance = summaryBalance(money, opts.kind);
        prevBalance = openingBalance;
        pending = [];
      } else if (CLOSING.test(text) && money.length) {
        closingBalance = summaryBalance(money, opts.kind);
        pending = [];
      } else if (lastDate && inDescription && !money.length) {
        pending.push(body.map((r) => r.s).join(' ').trim());
      }
      if (!(lastDate && inDescription && money.length && !OPENING.test(text) && !CLOSING.test(text))) {
        rows.push(base);
        return;
      }
    }
    const date = ld ? ld.date : lastDate!;
    const consumed = ld ? ld.consumed : 0;
    if (ld && OPENING.test(text) && money.length) {
      openingBalance = summaryBalance(money, opts.kind);
      prevBalance = openingBalance;
      rows.push({ ...base, date, warnings: ['Opening balance line'] });
      return;
    }
    if (!money.length) {
      if (inTable && cols.descLeft !== undefined) {
        // The day's first line, with its amount on the next line.
        lastDate = date;
        pending = [text.slice(consumed).trim()].filter(Boolean);
        rows.push({ ...base, date });
        return;
      }
      rows.push({ ...base, status: 'error', date, description: text.slice(consumed).trim(), errors: ['Amount: no amount found on this line'] });
      method.unresolved++;
      return;
    }
    lastDate = date;

    // Separate the running balance (rightmost, under the Balance column when known).
    let balance: Cents | undefined;
    let amounts = money;
    if (money.length >= 2) {
      const last = money[money.length - 1]!;
      const isBalanceCol = cols.balance !== undefined ? Math.abs(last.center - cols.balance) < Math.abs(last.center - (cols.out ?? cols.amount ?? -1e9)) : true;
      if (isBalanceCol) {
        balance = last.cents;
        amounts = money.slice(0, -1);
      }
    }
    if (amounts.length !== 1) {
      pending = [];
      rows.push({ ...base, status: 'error', date, description: text, errors: [`Amount: found ${amounts.length} amounts on the line — check it by hand`] });
      method.unresolved++;
      return;
    }
    const a = amounts[0]!;
    const desc = (ld ? l.runs : body).filter((r) => r !== a.run && !(balance !== undefined && r === money[money.length - 1]!.run)).map((r) => r.s).join(' ').replace(/\s+/g, ' ').trim().slice(consumed).trim()
      // A second date (the posting date, after the transaction date) isn't part of the description.
      .replace(/^([A-Za-zÀ-ÿ]{3,5}\.? \d{1,2}|\d{1,2} [A-Za-zÀ-ÿ]{3,5}\.?|\d{1,2}[-/]\d{1,2}(?:[-/]\d{2,4})?)\s+/, '');
    const fullDesc = [...pending, desc].filter(Boolean).join(' ');
    pending = [];
    const mag = Math.abs(a.cents);
    let signed: Cents | undefined;
    const row: ParsedStatementRow = { ...base, status: 'ok', date, description: fullDesc, balance };

    if (balance !== undefined && prevBalance !== undefined) {
      const delta = balance - prevBalance;
      if (Math.abs(delta) === mag) {
        signed = delta;
        method.balance++;
      } else {
        row.warnings.push('Running balance does not match this amount');
      }
    }
    if (signed === undefined && cols.out !== undefined && cols.in !== undefined) {
      signed = Math.abs(a.center - cols.out) < Math.abs(a.center - cols.in) ? -mag : mag;
      method.column++;
    }
    if (signed === undefined && (a.cents < 0 || /CR|DR|\(|-$/i.test(a.run.s))) {
      // explicit sign on the amount (card statements: CR = payment/credit)
      const credit = /CR/i.test(a.run.s) || a.cents < 0;
      signed = opts.kind === 'credit_card' ? (credit ? mag : -mag) : a.cents;
      method.sign++;
    }
    if (signed === undefined && opts.kind === 'credit_card' && cols.amount !== undefined && creditSection) {
      signed = mag; // the payments section lists payments as plain amounts
      method.sign++;
    }
    if (signed === undefined && opts.kind === 'credit_card' && cols.amount !== undefined) {
      signed = -mag; // card statements list charges as plain positive amounts; credits carry CR or a minus
      method.sign++;
      row.warnings.push('Treated as a charge (no CR or minus sign on the statement)');
    }
    if (signed === undefined) {
      rows.push({ ...row, status: 'error', errors: ['Direction: could not tell if this is money in or out — check it by hand'] });
      method.unresolved++;
      if (balance !== undefined) prevBalance = balance;
      return;
    }
    row.amount = signed;
    // A day's last line carries the balance; keep a running one for the lines before it.
    if (balance !== undefined) prevBalance = balance;
    else if (prevBalance !== undefined) prevBalance += signed;
    rows.push(row);
  });

  const counts = { total: rows.length, ok: 0, error: 0, blank: 0, header: 0 };
  for (const r of rows) counts[r.status] += 1;
  const okDates = rows.filter((r) => r.status === 'ok' && r.date).map((r) => r.date!).sort();
  return {
    rows,
    counts,
    dateRange: okDates.length ? { start: okDates[0]!, end: okDates[okDates.length - 1]! } : undefined,
    balanceCheck: checkRunningBalance(rows),
    openingBalance,
    closingBalance,
    period,
    method,
  };
}

// Only real month names: "Fee 3" or "Pay 2" at the start of a line isn't a date.
const MONTH_NAME = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|janv|févr|fevr|mars|avr|mai|juin|juil|août|aout|sept|déc)[a-zà-ÿ]*\\.?';
const LOOKS_DATED = new RegExp(`^(\\d{1,2}[-/.]\\d{1,2}[-/.]\\d{2,4}|\\d{4}[-/]\\d{1,2}[-/]\\d{1,2}|\\d{1,2} ${MONTH_NAME}(\\s|$)|${MONTH_NAME} \\d{1,2}(\\s|,|$))`, 'i');
/** A barcode (*0012345*) or a page code (abc12345_1234567_123 - … - -) printed in the margin, then the line's own text. */
const stripMargin = (s: string) => s.replace(/^\*[^*\s]+\*\s*/, '').replace(/^[A-Za-z0-9]*_\d+_\d+.*?\s-\s-\s*/, '').trim();
const PERIOD = /(?:from|du|period:?|période:?)\s+([A-Za-zÀ-ÿ]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})\s+(?:to|au|-|–)\s+([A-Za-zÀ-ÿ]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})/i;

const PERIOD_SHORT = /^([A-Za-zÀ-ÿ]{3,9})\.?\s+(\d{1,2})\s+(?:to|au|-|–)\s+([A-Za-zÀ-ÿ]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})\b/i;
/** A section of credits on a card statement ("Your payments"), and one of charges ("Your new charges"). */
const CREDITS_SECTION = /^(your payments|payments and credits|payments & credits|vos paiements|paiements et crédits)\b/i;
const CHARGES_SECTION = /^(your new charges|new charges|your interest charges|interest charges|purchases|vos nouveaux frais|frais d'intérêt|achats)\b/i;

/** The period a statement covers, from a header like "From December 18, 2024 to January 17, 2025". */
export function statementPeriod(lines: PdfLine[]): { start: IsoDate; end: IsoDate } | undefined {
  const month = (w: string) => MONTHS[w.toLowerCase()] ?? MONTHS[w.toLowerCase().slice(0, 3)];
  for (const l of lines.slice(0, 60)) {
    const m = lineText(l).match(PERIOD);
    if (m) {
      const ma = month(m[1]!);
      const mb = month(m[4]!);
      const a = ma ? makeIsoDate(Number(m[3]), ma, Number(m[2])) : null;
      const b = mb ? makeIsoDate(Number(m[6]), mb, Number(m[5])) : null;
      if (a?.ok && b?.ok && a.value <= b.value) return { start: a.value, end: b.value };
    }
    // "Jan 26 to Feb 25, 2022" (CIBC): the year is only on the end; a December start is in the year before.
    const s = lineText(l).match(PERIOD_SHORT);
    if (s && month(s[1]!) && month(s[3]!)) {
      const end = makeIsoDate(Number(s[5]), month(s[3]!)!, Number(s[4]));
      const startYear = month(s[1]!)! > month(s[3]!)! ? Number(s[5]) - 1 : Number(s[5]);
      const start = makeIsoDate(startYear, month(s[1]!)!, Number(s[2]));
      if (start.ok && end.ok && start.value <= end.value) return { start: start.value, end: end.value };
    }
  }
  return undefined;
}

/** A date printed without its year lands in the statement's period: Jan 2 on a Dec–Jan statement is in the later year. */
function withinPeriod(date: IsoDate, period: { start: IsoDate; end: IsoDate } | undefined): IsoDate {
  const inside = (d: IsoDate) => daysBetween(period!.start, d) >= -7 && daysBetween(d, period!.end) >= -7;
  if (!period || inside(date)) return date;
  for (const y of new Set([period.start.slice(0, 4), period.end.slice(0, 4)])) {
    const d = `${y}${date.slice(4)}`;
    if (inside(d)) return d;
  }
  return date;
}

/** Year hints from statement header text, e.g. "Statement period: January 1 – 31, 2023". */
export function guessStatementYear(lines: PdfLine[]): number | undefined {
  for (const l of lines.slice(0, 40)) {
    const m = lineText(l).match(/\b(20\d{2}|19\d{2})\b/);
    if (m) return Number(m[1]);
  }
  return undefined;
}

/** A summary balance (the line's last amount). On a card statement, "CR" means the card owes you: a negative balance. */
function summaryBalance(money: { run: PdfRun; cents: Cents }[], kind: PdfStatementOptions['kind']): Cents {
  const last = money[money.length - 1]!;
  return kind === 'credit_card' && /CR\s*$/i.test(last.run.s.trim()) ? -Math.abs(last.cents) : last.cents;
}
