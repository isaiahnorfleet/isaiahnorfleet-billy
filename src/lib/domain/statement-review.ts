import { compareDates, diffDays, type LocalDate } from "./dates";
import { categoryForNote, normalizeKey, type Memory, type QuickCategory } from "./quick-add";
import type { StatementTxn } from "./statement-parse";

/**
 * Turn statement transactions into a review list: a clean store name for each, a category from
 * what the user taught Billy (or a built-in store hint), and flags for anything that shouldn't be
 * added: money coming in, transfers and card payments, bill payments (bills already count under
 * Bills), and purchases already logged by hand. Pure; runs in the browser.
 */

export type RowKind = "spend" | "in" | "transfer";

export type RowMatch =
  | { type: "logged"; note: string | null; date: LocalDate }
  | { type: "bill"; name: string; date: LocalDate }
  | { type: "income"; name: string; date: LocalDate }
  | { type: "future" };

export interface ReviewRow {
  key: string;
  date: LocalDate;
  /** The bank's own text, for the "what is this?" detail. */
  description: string;
  /** Clean store name, saved as the note: "METRO #123 TORONTO ON" -> "Metro". */
  merchant: string;
  /** normalizeKey(merchant): rows with the same key are the same store. */
  merchantKey: string;
  amount_minor: number;
  kind: RowKind;
  match: RowMatch | null;
  category_id: string | null;
  category_source: "remembered" | "store" | null;
  /** Ticked rows get saved. Spending that matched nothing starts ticked. */
  include: boolean;
}

export interface ExistingExpense {
  amount_minor: number;
  spent_on: LocalDate;
  note: string | null;
}

/** A pay date from the user's Income list. */
export interface KnownIncome {
  name: string;
  amount_minor: number;
  date: LocalDate;
}

export interface KnownBill {
  name: string;
  amount_minor: number;
  date: LocalDate;
  /** A payment the user marked, or a due date that may not be marked paid yet. */
  status: "paid" | "due";
}

// ---------------------------------------------------------------------------
// Store names
// ---------------------------------------------------------------------------

const PREFIXES = [
  /^(contactless )?interac (purchase|retail purchase|achat)( -)?/i,
  /^(visa|mastercard|mc) debit (purchase|pur|refund)( -)?/i,
  /^(opos|apos|fpos|pos|idp|point of sale|purchase|achat|retail purchase|pmt|pre-?auth(orized)?( debit)?|bill payment|misc payment|preauthorized)\b( -)?( purchase| pur)?/i,
  /^(sq|tst|sp|pp|paypal|py|ext|wpy|clv|dd|in|bt|pos w\/d|ccp)\s?\*\s?/i,
  /^\d{3,}\s+/,
  /^[-*#:\s]+/,
];

const PROVINCES = /\s+(on|qc|bc|ab|mb|sk|ns|nb|nl|pe|yt|nt|nu|ont|que|can|ca|usa|us|wa|ny|ca)$/i;

function titleCase(s: string): string {
  return s
    .toLowerCase()
    .replace(/(^|[\s\-/&(])([a-zà-ÿ])/g, (_, p: string, c: string) => p + c.toUpperCase())
    .replace(/\b(Ii|Iii|Iv)\b/g, (w) => w.toUpperCase())
    .replace(/'S\b/g, "'s");
}

/**
 * "OPOS 1234 TIM HORTONS #4567 MISSISSAUGA ON" -> "Tim Hortons". Drops payment-method prefixes,
 * store numbers, card digits, and the city and province. Never keeps 5+ digit runs (they're
 * usually account or card numbers).
 */
export function cleanMerchant(description: string): string {
  let s = description.replace(/\s+/g, " ").trim();
  for (let pass = 0; pass < 3; pass++) for (const p of PREFIXES) s = s.replace(p, "").trim();
  // Everything from a store number onwards is location detail.
  s = s.replace(/\s+(#\s?\d+|store\s?#?\d+|\d{3,}).*$/i, "");
  s = s.replace(/\s+[*x•]{2,}\d*.*$/i, "");
  s = s.replace(/https?:\/\/\S+|www\.\S+/gi, "").trim();
  // "UBER* TRIP" -> "UBER TRIP"
  s = s.replace(/\s*\*\s*/g, " ").trim();
  // "... TORONTO ON" -> drop the province and the city word before it.
  if (PROVINCES.test(s)) {
    s = s.replace(PROVINCES, "");
    const parts = s.split(" ");
    if (parts.length > 2) s = parts.slice(0, -1).join(" ");
  }
  s = s.replace(/\d{5,}/g, "").replace(/[\s\-*#/.,]+$/g, "").replace(/\s+/g, " ").trim();
  if (!s) s = description.replace(/\d{5,}/g, "").trim();
  const cleaned = /[a-z]/.test(s) ? s : titleCase(s);
  return cleaned.slice(0, 60).trim();
}

// ---------------------------------------------------------------------------
// What kind of line is it?
// ---------------------------------------------------------------------------

const TRANSFER = [
  /\bpayment\b.*\b(thank you|received|merci)\b/i,
  /\b(thank you|merci)\b.*\bpayment\b/i,
  /\bpaiement\b.*\b(merci|recu)\b/i,
  /\b(credit card|visa|mastercard|mc|amex|american express|card)\s*(payment|pmt|pymt|paymt)\b/i,
  /\b(payment|pmt)\s*-?\s*(visa|mastercard|amex|card)\b/i,
  /\b(e-?transfer|etransfer|e-?trnsfr|virement interac|interac e-?transfer)\b/i,
  /\b(transfer|tfr|xfer|virement|trsf)\b/i,
  /\b(atm|abm|guichet)\b.*\b(withdrawal|w\/d|retrait)\b/i,
  /\b(withdrawal|w\/d|retrait)\b.*\b(atm|abm|guichet)\b/i,
  /\b(cash withdrawal|abm withdrawal|atm withdrawal)\b/i,
  /\b(investment|wealthsimple|questrade|tfsa|rrsp|celi|reer|mutual fund|savings)\b/i,
];

export function classify(t: StatementTxn): RowKind {
  if (t.direction === "in") return "in";
  if (TRANSFER.some((re) => re.test(t.description))) return "transfer";
  return "spend";
}

// ---------------------------------------------------------------------------
// Building the review
// ---------------------------------------------------------------------------

function sameStore(a: string | null, b: string): boolean {
  if (!a) return false;
  const x = normalizeKey(a);
  const y = normalizeKey(b);
  if (!x || !y) return false;
  return x === y || x.startsWith(`${y} `) || y.startsWith(`${x} `) || x.split(" ")[0] === y.split(" ")[0];
}

/** "Rogers" matches "ROGERS ******1234"; "Hydro One" matches "HYDRO ONE NETWORKS". */
function mentionsBill(description: string, billName: string): boolean {
  const name = normalizeKey(billName)
    .split(" ")
    .filter((w) => w.length >= 3 && !["bill", "the", "payment", "monthly", "plan", "my"].includes(w));
  if (name.length === 0) return false;
  const words = new Set(normalizeKey(description).split(" "));
  return name.every((w) => words.has(w));
}

export function buildReview(input: {
  txns: StatementTxn[];
  categories: QuickCategory[];
  memory: Memory;
  existing: ExistingExpense[];
  bills: KnownBill[];
  incomes?: KnownIncome[];
  today: LocalDate;
}): ReviewRow[] {
  const sorted = [...input.txns].sort((a, b) => compareDates(a.date, b.date) || a.description.localeCompare(b.description) || a.amount_minor - b.amount_minor);
  const usedExisting = new Set<number>();
  const usedBill = new Set<number>();
  const usedIncome = new Set<number>();
  const seen = new Map<string, number>();
  const rows: ReviewRow[] = [];

  for (const t of sorted) {
    const merchant = cleanMerchant(t.description);
    const merchantKey = normalizeKey(merchant);
    const base = `${t.date}|${t.amount_minor}|${t.direction}|${normalizeKey(t.description)}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    const kind = classify(t);
    let match: RowMatch | null = null;

    if (compareDates(t.date, input.today) > 0) match = { type: "future" };

    if (!match && kind !== "in") {
      // A bill payment: a payment the user marked (same amount, within a week), or a bill that's
      // named in the description, or one due around then for exactly that amount.
      let best = -1;
      let bestScore = Infinity;
      input.bills.forEach((b, i) => {
        if (usedBill.has(i)) return;
        const gap = Math.abs(diffDays(t.date, b.date));
        const named = mentionsBill(t.description, b.name);
        const sameAmount = b.amount_minor === t.amount_minor;
        const ok = (named && gap <= 12) || (sameAmount && gap <= (b.status === "paid" ? 7 : 5));
        if (!ok) return;
        const score = gap + (named ? 0 : 5) + (sameAmount ? 0 : 3);
        if (score < bestScore) {
          best = i;
          bestScore = score;
        }
      });
      if (best >= 0) {
        usedBill.add(best);
        match = { type: "bill", name: input.bills[best].name, date: input.bills[best].date };
      }
    }

    if (!match && kind === "in") {
      // Already in the Income list: a pay date within 3 days for the same amount, or named.
      let best = -1;
      let bestScore = Infinity;
      (input.incomes ?? []).forEach((inc, i) => {
        if (usedIncome.has(i)) return;
        const gap = Math.abs(diffDays(t.date, inc.date));
        const named = mentionsBill(t.description, inc.name);
        const ok = (inc.amount_minor === t.amount_minor && gap <= 3) || (named && gap <= 5);
        if (!ok) return;
        const score = gap + (named ? 0 : 2);
        if (score < bestScore) {
          best = i;
          bestScore = score;
        }
      });
      if (best >= 0) {
        usedIncome.add(best);
        match = { type: "income", name: input.incomes![best].name, date: input.incomes![best].date };
      }
    }

    if (!match && kind === "spend") {
      // Already logged by hand: same amount within 3 days. Closest date and same store win.
      let best = -1;
      let bestScore = Infinity;
      input.existing.forEach((e, i) => {
        if (usedExisting.has(i) || e.amount_minor !== t.amount_minor) return;
        const gap = Math.abs(diffDays(t.date, e.spent_on));
        if (gap > 3) return;
        const score = gap + (sameStore(e.note, merchant) ? 0 : 2);
        if (score < bestScore) {
          best = i;
          bestScore = score;
        }
      });
      if (best >= 0) {
        usedExisting.add(best);
        const e = input.existing[best];
        match = { type: "logged", note: e.note, date: e.spent_on };
      }
    }

    const cat = kind === "spend" ? (categoryForNote(merchant, input.categories, input.memory) ?? categoryForNote(t.description, input.categories, input.memory)) : null;
    rows.push({
      key: `${base}|${n}`,
      date: t.date,
      description: t.description,
      merchant,
      merchantKey,
      amount_minor: t.amount_minor,
      kind,
      match,
      category_id: cat?.id ?? null,
      category_source: cat?.source ?? null,
      include: kind === "spend" && match === null,
    });
  }
  return rows.sort((a, b) => compareDates(b.date, a.date));
}

/**
 * Several statements at once (say, two months that overlap by a few days): keep each
 * transaction once. Within one file identical lines are real (two coffees), so for each
 * line keep the most copies any single file has.
 */
export function mergeStatements(files: StatementTxn[][]): StatementTxn[] {
  const keep = new Map<string, { t: StatementTxn; n: number }>();
  for (const txns of files) {
    const counts = new Map<string, number>();
    for (const t of txns) {
      const k = `${t.date}|${t.amount_minor}|${t.direction}|${normalizeKey(t.description)}`;
      const n = (counts.get(k) ?? 0) + 1;
      counts.set(k, n);
      const prev = keep.get(k);
      if (!prev || prev.n < n) keep.set(k, { t, n });
    }
  }
  return [...keep.values()].flatMap(({ t, n }) => Array.from({ length: n }, () => t));
}

/** Flip money in and out, when a file's sign was guessed wrong. */
export function flipDirections(txns: StatementTxn[]): StatementTxn[] {
  return txns.map((t) => ({ ...t, direction: t.direction === "out" ? "in" : "out" }));
}

export interface ReviewGroup {
  id: string;
  title: string;
  rows: ReviewRow[];
  total_minor: number;
}

/**
 * Lay the review out: spending grouped by category (biggest first, "Needs a category" on top),
 * then the lines Billy left out, each with its reason.
 */
export function groupReview(rows: ReviewRow[], categories: QuickCategory[]): { spend: ReviewGroup[]; skipped: ReviewGroup[] } {
  const byCat = new Map<string, ReviewRow[]>();
  const skipped: Record<"logged" | "bill" | "income" | "transfer" | "in" | "future", ReviewRow[]> = { logged: [], bill: [], income: [], transfer: [], in: [], future: [] };
  for (const r of rows) {
    if (r.match) skipped[r.match.type].push(r);
    else if (r.kind === "in") skipped.in.push(r);
    else if (r.kind === "transfer") skipped.transfer.push(r);
    else {
      const k = r.category_id ?? "none";
      byCat.set(k, [...(byCat.get(k) ?? []), r]);
    }
  }
  const total = (rs: ReviewRow[]) => rs.reduce((n, r) => n + r.amount_minor, 0);
  const names = new Map(categories.map((c) => [c.id, c.name]));
  const spend: ReviewGroup[] = [...byCat.entries()]
    .map(([id, rs]) => ({ id, title: id === "none" ? "Needs a category" : (names.get(id) ?? "Needs a category"), rows: rs, total_minor: total(rs) }))
    .sort((a, b) => (a.id === "none" ? -1 : b.id === "none" ? 1 : b.total_minor - a.total_minor));
  const titles = {
    logged: "Already in Billy",
    bill: "Bill payments",
    income: "Already in your income",
    transfer: "Transfers & payments",
    in: "Money in",
    future: "Not happened yet",
  } as const;
  const skippedGroups = (Object.keys(skipped) as (keyof typeof skipped)[])
    .filter((k) => skipped[k].length > 0)
    .map((k) => ({ id: k, title: titles[k], rows: skipped[k], total_minor: total(skipped[k]) }));
  return { spend, skipped: skippedGroups };
}

export interface IncomeEntry {
  /** Shown in the Income list, like "Sales" or "Payroll Deposit". */
  name: string;
  amount_minor: number;
  /** The month's last deposit from this source. Saved as one-time income on that date. */
  date: LocalDate;
  count: number;
}

/**
 * Money in the user ticked, as income: one entry per source per month (a month of daily Square
 * sales is one line in the Income list, not thirty).
 */
export function incomeEntries(rows: ReviewRow[]): IncomeEntry[] {
  const groups = new Map<string, IncomeEntry>();
  for (const r of rows) {
    if (!r.include || r.kind !== "in" || r.match) continue;
    const name = (r.merchant || r.description).slice(0, 80).trim() || "Money in";
    const key = `${normalizeKey(name)}|${r.date.slice(0, 7)}`;
    const g = groups.get(key);
    if (g) {
      g.amount_minor += r.amount_minor;
      g.count++;
      if (r.date > g.date) g.date = r.date;
    } else groups.set(key, { name, amount_minor: r.amount_minor, date: r.date, count: 1 });
  }
  return [...groups.values()].sort((a, b) => compareDates(a.date, b.date) || a.name.localeCompare(b.name));
}
