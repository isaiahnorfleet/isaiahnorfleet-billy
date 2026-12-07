// Copied from Norfleet Tax Desk (packages/core/src, commit 89d41b4) so both apps read statements the same way.
// Keep changes in step with that repo.
/**
 * Deterministic bank / credit-card statement import from tabular data (CSV/XLSX
 * already split into string cells). Every input row produces an output row —
 * blank, header-repeat and invalid rows are kept with a status and reason so that
 * nothing is silently discarded.
 */

import { parseAmount, sumCents, type Cents } from './money';
import { parseDate, type DateFormat, type IsoDate } from './dates';

export type AccountKind = 'bank' | 'credit_card' | 'payment_processor' | 'cash' | 'loan' | 'other';

export type ColumnMapping = {
  date: number;
  description: number;
  /** Optional second description column (memo) appended to description. */
  memo?: number;
  /** Single signed amount column … */
  amount?: number;
  /** … or separate debit/credit columns. */
  debit?: number;
  credit?: number;
  balance?: number;
  reference?: number;
  dateFormat: DateFormat;
  decimal?: '.' | ',';
  /**
   * How the signed amount column is expressed from the account holder's view:
   *  - 'inflow_positive': deposits positive, withdrawals negative (most bank CSVs)
   *  - 'outflow_positive': charges positive, payments negative (most card CSVs)
   */
  signConvention?: 'inflow_positive' | 'outflow_positive';
  /** Number of leading rows (incl. header) to treat as non-data. */
  headerRows?: number;
};

export type RowStatus = 'ok' | 'error' | 'blank' | 'header';

export type ParsedStatementRow = {
  rowNumber: number; // 1-based line number in the source
  raw: string[];
  status: RowStatus;
  errors: string[];
  warnings: string[];
  date?: IsoDate;
  description?: string;
  reference?: string;
  /** Signed from the account holder's point of view: + money in, − money out. */
  amount?: Cents;
  balance?: Cents;
};

export type StatementParseResult = {
  rows: ParsedStatementRow[];
  counts: { total: number; ok: number; error: number; blank: number; header: number };
  dateRange?: { start: IsoDate; end: IsoDate };
  balanceCheck: BalanceCheck;
};

export type BalanceCheck =
  | { status: 'not_available' }
  | { status: 'consistent'; checkedRows: number }
  | { status: 'inconsistent'; mismatches: { rowNumber: number; expected: Cents; actual: Cents }[] };

export function validateMapping(mapping: ColumnMapping, columnCount: number): string[] {
  const errs: string[] = [];
  const check = (name: string, idx: number | undefined, required = false) => {
    if (idx === undefined) {
      if (required) errs.push(`Column for "${name}" is required`);
      return;
    }
    if (!Number.isInteger(idx) || idx < 0 || idx >= columnCount) errs.push(`Column for "${name}" is out of range`);
  };
  check('date', mapping.date, true);
  check('description', mapping.description, true);
  check('memo', mapping.memo);
  check('amount', mapping.amount);
  check('debit', mapping.debit);
  check('credit', mapping.credit);
  check('balance', mapping.balance);
  check('reference', mapping.reference);
  const hasSigned = mapping.amount !== undefined;
  const hasSplit = mapping.debit !== undefined || mapping.credit !== undefined;
  if (!hasSigned && !hasSplit) errs.push('Map either a signed amount column or debit/credit columns');
  if (hasSigned && hasSplit) errs.push('Map a signed amount column OR debit/credit columns, not both');
  if (hasSplit && (mapping.debit === undefined || mapping.credit === undefined)) {
    errs.push('Both debit and credit columns are required when using split columns');
  }
  return errs;
}

function cell(row: string[], idx: number | undefined): string {
  if (idx === undefined) return '';
  return (row[idx] ?? '').trim();
}

export function parseStatementRows(table: string[][], mapping: ColumnMapping): StatementParseResult {
  const width = Math.max(0, ...table.map((r) => r.length));
  const mappingErrors = validateMapping(mapping, width);
  if (mappingErrors.length) throw new Error(mappingErrors.join('; '));

  const headerRows = mapping.headerRows ?? 1;
  const decimal = mapping.decimal ?? '.';
  const sign = mapping.signConvention ?? 'inflow_positive';
  const headerSignature = headerRows > 0 ? (table[headerRows - 1] ?? []).map((c) => c.trim().toLowerCase()).join('|') : null;

  const rows: ParsedStatementRow[] = table.map((raw, i) => {
    const rowNumber = i + 1;
    const base: ParsedStatementRow = { rowNumber, raw, status: 'ok', errors: [], warnings: [] };
    if (i < headerRows) return { ...base, status: 'header' };
    if (raw.every((c) => c.trim() === '')) return { ...base, status: 'blank' };
    if (headerSignature && raw.map((c) => c.trim().toLowerCase()).join('|') === headerSignature) {
      return { ...base, status: 'header', warnings: ['Repeated header row'] };
    }

    const d = parseDate(cell(raw, mapping.date), mapping.dateFormat);
    if (d.ok) base.date = d.value;
    else base.errors.push(`Date: ${d.error}`);

    const desc = [cell(raw, mapping.description), cell(raw, mapping.memo)].filter(Boolean).join(' — ');
    base.description = desc;
    if (!desc) base.warnings.push('Description is empty');
    const ref = cell(raw, mapping.reference);
    if (ref) base.reference = ref;

    if (mapping.amount !== undefined) {
      const a = parseAmount(cell(raw, mapping.amount), { decimal });
      if (a.ok) base.amount = sign === 'inflow_positive' ? a.value : -a.value;
      else base.errors.push(`Amount: ${a.error}`);
    } else {
      const dr = cell(raw, mapping.debit);
      const cr = cell(raw, mapping.credit);
      if (!dr && !cr) base.errors.push('Amount: both debit and credit are empty');
      else if (dr && cr) {
        const pd = parseAmount(dr, { decimal });
        const pc = parseAmount(cr, { decimal });
        if (pd.ok && pc.ok && (pd.value === 0 || pc.value === 0)) {
          base.amount = Math.abs(pc.value) - Math.abs(pd.value);
        } else {
          base.errors.push('Amount: both debit and credit contain values');
        }
      } else {
        const p = parseAmount(dr || cr, { decimal });
        if (!p.ok) base.errors.push(`Amount: ${p.error}`);
        else {
          // Debit/credit columns are magnitudes; direction comes from the column.
          // For a credit-card statement the "debit" column holds charges (outflows).
          const mag = Math.abs(p.value);
          base.amount = dr ? -mag : mag;
          if (p.value < 0) base.warnings.push('Negative value inside a debit/credit column; treated as magnitude');
        }
      }
    }

    if (mapping.balance !== undefined) {
      const bs = cell(raw, mapping.balance);
      if (bs) {
        const b = parseAmount(bs, { decimal });
        if (b.ok) base.balance = b.value;
        else base.warnings.push(`Balance: ${b.error}`);
      }
    }
    if (base.amount === 0) base.warnings.push('Zero amount');
    base.status = base.errors.length ? 'error' : 'ok';
    return base;
  });

  const counts = { total: rows.length, ok: 0, error: 0, blank: 0, header: 0 };
  for (const r of rows) counts[r.status] += 1;

  const okDates = rows.filter((r) => r.status === 'ok' && r.date).map((r) => r.date!).sort();
  const dateRange = okDates.length ? { start: okDates[0]!, end: okDates[okDates.length - 1]! } : undefined;

  return { rows, counts, dateRange, balanceCheck: checkRunningBalance(rows) };
}

/**
 * When a running balance column exists, verify balance[i] = balance[i-1] + amount[i]
 * in file order (works for both ascending and descending order files).
 */
export function checkRunningBalance(rows: ParsedStatementRow[]): BalanceCheck {
  const withBal = rows.filter((r) => r.status === 'ok' && r.balance !== undefined && r.amount !== undefined);
  if (withBal.length < 2) return { status: 'not_available' };

  const tryOrder = (ordered: ParsedStatementRow[]) => {
    const mismatches: { rowNumber: number; expected: Cents; actual: Cents }[] = [];
    for (let i = 1; i < ordered.length; i++) {
      const prev = ordered[i - 1]!;
      const cur = ordered[i]!;
      const expected = prev.balance! + cur.amount!;
      if (expected !== cur.balance!) mismatches.push({ rowNumber: cur.rowNumber, expected, actual: cur.balance! });
    }
    return mismatches;
  };
  const asc = tryOrder(withBal);
  const desc = tryOrder([...withBal].reverse());
  const best = asc.length <= desc.length ? asc : desc;
  return best.length === 0 ? { status: 'consistent', checkedRows: withBal.length } : { status: 'inconsistent', mismatches: best };
}

/** Opening/closing balance check for a statement period. */
export function checkStatementTotals(opening: Cents, closing: Cents, amounts: Cents[]): { ok: boolean; difference: Cents } {
  const difference = opening + sumCents(amounts) - closing;
  return { ok: difference === 0, difference };
}
