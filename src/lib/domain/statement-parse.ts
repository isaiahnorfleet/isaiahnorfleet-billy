import { daysInMonth, formatLocalDate, type LocalDate } from "./dates";
import { guessStatementYear, lineText, parsePdfStatement as parseTaxDeskPdf, type PdfLine } from "@/lib/statements/tax-desk/pdfStatement";

export type { PdfLine };

/**
 * Read bank and credit card statements (CSV, OFX/QFX, or the text of a PDF) into plain
 * transactions. Pure and deterministic, so it runs in the browser: the statement itself never
 * leaves the phone. Tuned for Canadian banks (RBC, TD, Scotiabank, BMO, CIBC, Tangerine,
 * Desjardins, Simplii, EQ, Amex, PC Financial...), but reads most tables with a date, a
 * description and an amount.
 */

export interface StatementTxn {
  date: LocalDate;
  /** The bank's description, as printed (whitespace collapsed). */
  description: string;
  /** Always positive; see `direction`. */
  amount_minor: number;
  direction: "out" | "in";
}

export interface ParsedStatement {
  format: "csv" | "ofx" | "pdf";
  txns: StatementTxn[];
  /**
   * True when the file has one signed amount column and Billy guessed which sign is spending
   * (most rows are purchases). The review screen offers a "flip" in case it guessed wrong.
   */
  signGuessed: boolean;
  /** Lines that looked like transactions but couldn't be read. */
  skipped: number;
}

// ---------------------------------------------------------------------------
// Amounts
// ---------------------------------------------------------------------------

/**
 * "45.67", "-45.67", "$1,234.56", "(45.67)", "45.67-", "45.67 CR", "1 234,56" -> signed cents.
 * Returns null for anything else (including bare integers like "1234", which are usually ids).
 */
export function parseStatementAmount(input: string, opts: { requireDecimals?: boolean } = {}): number | null {
  let s = input.trim().replace(/−/g, "-").replace(/\s+/g, " ");
  if (!s) return null;
  let neg = false;
  if (/\s?(CR|cr|Cr)$/.test(s)) {
    neg = true;
    s = s.replace(/\s?(CR|cr|Cr)$/, "");
  }
  s = s.replace(/\s?(DR|dr|Dr)$/, "");
  if (/^\(.*\)$/.test(s)) {
    neg = !neg;
    s = s.slice(1, -1);
  }
  if (s.endsWith("-")) {
    neg = !neg;
    s = s.slice(0, -1);
  }
  if (s.startsWith("-")) {
    neg = !neg;
    s = s.slice(1);
  } else if (s.startsWith("+")) s = s.slice(1);
  s = s.trim().replace(/^(CA|C|US)?\$\s?/i, "").replace(/\s?\$$/, "").trim();
  if (s.startsWith("-")) {
    neg = !neg;
    s = s.slice(1).trim();
  }
  let whole: string;
  let frac = "";
  let m: RegExpExecArray | null;
  if ((m = /^(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?$/.exec(s))) {
    whole = m[1].replace(/,/g, "");
    frac = m[2] ?? "";
  } else if ((m = /^(\d{1,3}(?:[  .]\d{3})+|\d+),(\d{2})$/.exec(s))) {
    // French Canadian style: "1 234,56" or "45,67".
    whole = m[1].replace(/[  .]/g, "");
    frac = m[2];
  } else return null;
  if (opts.requireDecimals && frac.length !== 2) return null;
  const minor = Number(whole) * 100 + Number(frac.padEnd(2, "0") || "0");
  if (!Number.isSafeInteger(minor)) return null;
  return neg ? -minor : minor;
}

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, janv: 1, janvier: 1,
  feb: 2, february: 2, fev: 2, fevr: 2, fevrier: 2,
  mar: 3, march: 3, mars: 3,
  apr: 4, april: 4, avr: 4, avril: 4,
  may: 5, mai: 5,
  jun: 6, june: 6, juin: 6,
  jul: 7, july: 7, juil: 7, juillet: 7,
  aug: 8, august: 8, aou: 8, aout: 8,
  sep: 9, sept: 9, september: 9, septembre: 9,
  oct: 10, october: 10, octobre: 10,
  nov: 11, november: 11, novembre: 11,
  dec: 12, december: 12, decembre: 12,
};

function monthNumber(word: string): number | null {
  const key = word
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\.$/, "");
  return MONTHS[key] ?? null;
}

function safeDate(y: number, m: number, d: number): LocalDate | null {
  if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1 || d > daysInMonth(y, m)) return null;
  return formatLocalDate(y, m, d);
}

function fullYear(y: number): number {
  return y < 100 ? 2000 + y : y;
}

type NumericOrder = "mdy" | "dmy";

/** A date with a year. Numeric dates like 03/04/2026 use `order` (month first unless told). */
export function parseStatementDate(input: string, order: NumericOrder = "mdy"): LocalDate | null {
  const s = input.trim().replace(/\s+/g, " ");
  let m: RegExpExecArray | null;
  if ((m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T].*)?$/.exec(s))) return safeDate(+m[1], +m[2], +m[3]);
  if ((m = /^(\d{4})(\d{2})(\d{2})(?:\d{6})?(?:\.\d+)?(?:\[.*\])?$/.exec(s))) return safeDate(+m[1], +m[2], +m[3]);
  if ((m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})(?: .*)?$/.exec(s))) {
    const a = +m[1];
    const b = +m[2];
    const y = fullYear(+m[3]);
    if (a > 12) return safeDate(y, b, a);
    if (b > 12) return safeDate(y, a, b);
    return order === "dmy" ? safeDate(y, b, a) : safeDate(y, a, b);
  }
  // "Jan 5, 2026", "January 05 2026", "5 Jan 2026", "05-Jan-2026", "5 janv. 2026"
  if ((m = /^([A-Za-zÀ-ÿ]{3,9}\.?)[ -](\d{1,2}),?[ -](\d{2}|\d{4})$/.exec(s))) {
    const mo = monthNumber(m[1]);
    return mo ? safeDate(fullYear(+m[3]), mo, +m[2]) : null;
  }
  if ((m = /^(\d{1,2})[ -]([A-Za-zÀ-ÿ]{3,9}\.?)[ -,]+(\d{2}|\d{4})$/.exec(s))) {
    const mo = monthNumber(m[2]);
    return mo ? safeDate(fullYear(+m[3]), mo, +m[1]) : null;
  }
  return null;
}

/** Decide whether a column of numeric dates is month-first or day-first. */
function detectOrder(values: string[]): NumericOrder {
  let dmy = 0;
  let mdy = 0;
  for (const v of values) {
    const m = /^(\d{1,2})[-/.](\d{1,2})[-/.]\d{2,4}/.exec(v.trim());
    if (!m) continue;
    if (+m[1] > 12) dmy++;
    if (+m[2] > 12) mdy++;
  }
  return dmy > mdy ? "dmy" : "mdy";
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

/** RFC 4180-ish CSV: quoted fields, doubled quotes, newlines inside quotes. */
export function parseCsv(text: string, delimiter = ","): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"' && field.trim() === "") {
      quoted = true;
      field = "";
    } else if (c === delimiter) {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.map((r) => r.map((f) => f.trim())).filter((r) => r.some((f) => f !== ""));
}

function pickDelimiter(text: string): string {
  const lines = text.split(/\r?\n/).filter((l) => l.trim()).slice(0, 20);
  let best = ",";
  let bestScore = -1;
  for (const d of [",", ";", "\t", "|"]) {
    const counts = parseCsv(lines.join("\n"), d).map((r) => r.length);
    if (counts.length === 0) continue;
    const common = mode(counts);
    if (common < 2) continue;
    const score = counts.filter((c) => c === common).length * common;
    if (score > bestScore) {
      best = d;
      bestScore = score;
    }
  }
  return best;
}

function mode(values: number[]): number {
  const counts = new Map<number, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best = 0;
  let bestN = 0;
  for (const [v, n] of counts) if (n > bestN || (n === bestN && v > best)) [best, bestN] = [v, n];
  return best;
}

interface ColumnMap {
  date: number;
  desc: number[];
  amount: number | null;
  debit: number | null;
  credit: number | null;
  /** Some cards add a separate "CR" / "DR" or "Debit"/"Credit" type column. */
  type: number | null;
}

const norm = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

function headerColumns(header: string[]): ColumnMap | null {
  const h = header.map(norm);
  const find = (re: RegExp, skip: number[] = []) => h.findIndex((v, i) => !skip.includes(i) && re.test(v));
  let date = find(/^(transaction date|date de (la )?transaction|trans(action)?\.? date|date of transaction)$/);
  if (date < 0) date = find(/date/);
  if (date < 0) return null;
  let amount = find(/^(cad\$?|amount|amount \(cad\)|cad amount|montant|montant \(\$\)|transaction amount|amount \(\$\)|\$)$/, [date]);
  if (amount < 0) amount = find(/^(amount|montant)\b/, [date]);
  const debit = find(/(debit|withdraw|retrait|money out|paid out|sortie|purchases?|charges?)/, [date, amount]);
  const credit = find(/(credit|deposit|depot|money in|paid in|entree|payments?)/, [date, amount, debit]);
  if (amount < 0 && (debit < 0 || credit < 0) && debit < 0) return null;
  const used = [date, amount, debit, credit].filter((i) => i >= 0);
  const descPrimary = find(/^(description( 1)?|desc(ription)?|name|merchant( name)?|payee|details|libelle|nom|transaction|transaction description|description de la transaction|marchand)$/, used);
  const descSecondary = find(/^(description 2|sub-?description|additional description|memo|details 2)$/, [...used, descPrimary]);
  const desc: number[] = [];
  if (descPrimary >= 0) desc.push(descPrimary);
  if (descSecondary >= 0 && !(descPrimary >= 0 && /^memo$/.test(h[descSecondary]) && /^name$/.test(h[descPrimary]))) desc.push(descSecondary);
  if (desc.length === 0) {
    const any = find(/(desc|name|merchant|payee|memo|libell)/, used);
    if (any >= 0) desc.push(any);
  }
  if (desc.length === 0) return null;
  const type = find(/^(type|transaction type|type de transaction|dr\/cr|debit\/credit)$/, [...used, ...desc]);
  return {
    date,
    desc,
    amount: amount >= 0 ? amount : null,
    debit: amount >= 0 ? null : debit,
    credit: amount >= 0 ? null : credit >= 0 ? credit : null,
    type: type >= 0 ? type : null,
  };
}

/** No header row (TD, CIBC, older Scotiabank): work the columns out from the values. */
function guessColumns(rows: string[][]): ColumnMap | null {
  const sample = rows.slice(0, 40);
  const width = mode(sample.map((r) => r.length));
  if (width < 3) return null;
  const order = detectOrder(sample.map((r) => r[0] ?? ""));
  const share = (col: number, test: (v: string) => boolean) => {
    const vals = sample.map((r) => r[col] ?? "").filter((v) => v !== "");
    return vals.length === 0 ? 0 : vals.filter(test).length / vals.length;
  };
  const filled = (col: number) => sample.filter((r) => (r[col] ?? "") !== "").length / sample.length;
  let date = -1;
  for (let c = 0; c < width; c++) if (date < 0 && share(c, (v) => parseStatementDate(v, order) !== null) >= 0.8) date = c;
  if (date < 0) return null;
  const numeric: number[] = [];
  for (let c = 0; c < width; c++) if (c !== date && filled(c) > 0 && share(c, (v) => parseStatementAmount(v) !== null && /[.,]\d{2}\)?-?$|^-?\d+$/.test(v)) >= 0.95) numeric.push(c);
  const textCols = [...Array(width).keys()].filter((c) => c !== date && !numeric.includes(c));
  const avgLen = (c: number) => sample.reduce((n, r) => n + (r[c] ?? "").length, 0) / sample.length;
  // A masked card number column ("4500********1234") isn't a description.
  const desc = textCols.filter((c) => share(c, (v) => /[a-z]{2}/i.test(v) && !/^\d{4}[*x•]+\d{4}$/i.test(v)) > 0.5).sort((a, b) => avgLen(b) - avgLen(a));
  if (desc.length === 0 || numeric.length === 0) return null;
  // Two amount columns where each row fills only one: withdrawals then deposits (TD, CIBC).
  // A column that's always filled after them is the running balance.
  const amountCols = numeric.filter((c) => filled(c) < 0.999 || numeric.length === 1);
  if (amountCols.length >= 2) {
    const [debit, credit] = amountCols;
    const exclusive = sample.every((r) => !((r[debit] ?? "") !== "" && (r[credit] ?? "") !== ""));
    if (exclusive) return { date, desc: [desc[0]], amount: null, debit, credit, type: null };
  }
  return { date, desc: [desc[0]], amount: amountCols[0] ?? numeric[0], debit: null, credit: null, type: null };
}

export function parseCsvStatement(text: string): ParsedStatement {
  const rows = parseCsv(text.replace(/^﻿/, ""), pickDelimiter(text));
  let headerIdx = -1;
  let cols: ColumnMap | null = null;
  for (let i = 0; i < Math.min(rows.length, 30); i++) {
    const c = headerColumns(rows[i]);
    if (c && !rows[i].some((v) => parseStatementDate(v) !== null)) {
      headerIdx = i;
      cols = c;
      break;
    }
  }
  const data = rows.slice(headerIdx + 1);
  if (!cols) cols = guessColumns(data);
  if (!cols) return { format: "csv", txns: [], signGuessed: false, skipped: data.length };
  const map = cols;
  const order = detectOrder(data.map((r) => r[map.date] ?? ""));
  const txns: StatementTxn[] = [];
  let skipped = 0;
  const signed: { date: LocalDate; description: string; minor: number }[] = [];
  for (const r of data) {
    const date = parseStatementDate(r[map.date] ?? "", order);
    const description = map.desc
      .map((c) => r[c] ?? "")
      .filter(Boolean)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (!date) {
      skipped += r.length >= 3 ? 1 : 0;
      continue;
    }
    if (map.amount !== null) {
      let minor = parseStatementAmount(r[map.amount] ?? "");
      if (minor === null || minor === 0) {
        if ((r[map.amount] ?? "") !== "") skipped++;
        continue;
      }
      if (map.type !== null) {
        const t = norm(r[map.type] ?? "");
        if (/^(cr|credit|deposit|refund)/.test(t)) minor = -Math.abs(minor);
        else if (/^(dr|debit|purchase|withdrawal)/.test(t)) minor = Math.abs(minor);
      }
      signed.push({ date, description, minor });
    } else {
      const out = parseStatementAmount(r[map.debit!] ?? "");
      const inn = map.credit !== null ? parseStatementAmount(r[map.credit] ?? "") : null;
      if (out) txns.push({ date, description, amount_minor: Math.abs(out), direction: out > 0 ? "out" : "in" });
      else if (inn) txns.push({ date, description, amount_minor: Math.abs(inn), direction: inn > 0 ? "in" : "out" });
      else skipped++;
    }
  }
  let signGuessed = false;
  if (signed.length > 0) {
    if (map.type !== null) {
      // The type column already told us: positive is spending.
      txns.push(...signed.map((s) => ({ date: s.date, description: s.description, amount_minor: Math.abs(s.minor), direction: s.minor > 0 ? ("out" as const) : ("in" as const) })));
    } else {
      // Bank accounts show spending as negative; most credit card exports show it as positive.
      // Purchases outnumber everything else, so the common sign is spending.
      const negatives = signed.filter((s) => s.minor < 0).length;
      const outIsNegative = negatives >= signed.length - negatives;
      signGuessed = true;
      txns.push(...signed.map((s) => ({ date: s.date, description: s.description, amount_minor: Math.abs(s.minor), direction: (s.minor < 0) === outIsNegative ? ("out" as const) : ("in" as const) })));
    }
  }
  return { format: "csv", txns, signGuessed, skipped };
}

// ---------------------------------------------------------------------------
// OFX / QFX (Quicken, Money): every Canadian bank offers one of these
// ---------------------------------------------------------------------------

export function parseOfxStatement(text: string): ParsedStatement {
  const txns: StatementTxn[] = [];
  let skipped = 0;
  const blocks = text.split(/<STMTTRN>/i).slice(1);
  const tag = (block: string, name: string) => {
    const m = new RegExp(`<${name}>([^<\\r\\n]*)`, "i").exec(block);
    return m ? m[1].trim() : "";
  };
  for (const raw of blocks) {
    const block = raw.split(/<\/STMTTRN>/i)[0];
    const date = parseStatementDate(tag(block, "DTPOSTED")) ?? parseStatementDate(tag(block, "DTUSER"));
    const minor = parseStatementAmount(tag(block, "TRNAMT"));
    const name = decodeEntities(tag(block, "NAME"));
    const memo = decodeEntities(tag(block, "MEMO"));
    if (!date || minor === null || minor === 0) {
      skipped++;
      continue;
    }
    const description = [name, memo && !name.includes(memo) && !/^\d+$/.test(memo) ? memo : ""].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
    txns.push({ date, description: description || tag(block, "TRNTYPE"), amount_minor: Math.abs(minor), direction: minor < 0 ? "out" : "in" });
  }
  return { format: "ofx", txns, signGuessed: false, skipped };
}

function decodeEntities(s: string): string {
  return s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&apos;/g, "'").replace(/&quot;/g, '"');
}

// ---------------------------------------------------------------------------
// PDF: the browser extracts positioned text with pdf.js (src/lib/statements/pdf-lines.ts), and the
// statement reader from Norfleet Tax Desk (src/lib/statements/tax-desk) reads the lines. It was
// tuned on real RBC, CIBC and Square Card statements, and decides money in or out from the running
// balance first, then the column, and never guesses: unclear lines come back unreadable.
// ---------------------------------------------------------------------------

const CARD_STATEMENT = /(minimum payment|paiement minimum|credit limit|limite de cr[ée]dit|available credit|cr[ée]dit disponible)/i;

export function parsePdfStatement(lines: PdfLine[]): ParsedStatement & { kind: "bank" | "credit_card" } {
  const text = lines.slice(0, 120).map(lineText).join("\n");
  const kind = CARD_STATEMENT.test(text) ? "credit_card" : "bank";
  const r = parseTaxDeskPdf(lines, { kind, defaultYear: guessStatementYear(lines) });
  const txns: StatementTxn[] = [];
  for (const row of r.rows) {
    if (row.status !== "ok" || row.amount === undefined || row.amount === 0 || !row.date) continue;
    txns.push({ date: row.date, description: (row.description ?? "").replace(/\s+/g, " ").trim(), amount_minor: Math.abs(row.amount), direction: row.amount < 0 ? "out" : "in" });
  }
  return { format: "pdf", txns, signGuessed: false, skipped: r.counts.error, kind };
}

/** Pick the reader by file name and content. */
export function parseStatementText(name: string, text: string): ParsedStatement {
  if (/\.(ofx|qfx|qbo)$/i.test(name) || /<OFX>|OFXHEADER/i.test(text.slice(0, 2000))) return parseOfxStatement(text);
  return parseCsvStatement(text);
}
