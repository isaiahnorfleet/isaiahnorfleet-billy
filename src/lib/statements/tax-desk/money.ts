// Copied from Norfleet Tax Desk (packages/core/src, commit 89d41b4) so both apps read statements the same way.
// Keep changes in step with that repo.
/**
 * Money is always an integer number of minor units (cents) plus an ISO 4217 code.
 * No floating-point arithmetic is ever applied to amounts. Parsing works on the
 * string form; FX conversion uses BigInt with an exact decimal rate string.
 */

export type Cents = number;

export type CurrencyCode = string; // 'CAD', 'USD', …

export class MoneyError extends Error {
  override name = 'MoneyError';
}

export function assertCents(value: number, label = 'amount'): asserts value is Cents {
  if (!Number.isSafeInteger(value)) {
    throw new MoneyError(`${label} must be a safe integer number of cents, got ${value}`);
  }
}

export function addCents(...values: Cents[]): Cents {
  let total = 0;
  for (const v of values) {
    assertCents(v);
    total += v;
    assertCents(total, 'sum');
  }
  return total;
}

export function sumCents(values: Iterable<Cents>): Cents {
  return addCents(...values);
}

export type ParseAmountOptions = {
  /** Decimal separator used in the source. Default '.'. */
  decimal?: '.' | ',';
};

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * Parse a human/bank formatted amount into signed cents without floats.
 * Accepts: "1,234.56", "$1 234,56" (decimal ','), "(12.00)", "-12.00", "12.00-",
 * "12.00 CR", "12.00 DR", "+5". More than 2 decimals is an error (never rounded
 * silently).
 */
export function parseAmount(input: string | null | undefined, opts: ParseAmountOptions = {}): ParseResult<Cents> {
  const decimal = opts.decimal ?? '.';
  if (input == null) return { ok: false, error: 'empty amount' };
  let s = String(input).trim();
  if (s === '') return { ok: false, error: 'empty amount' };

  let negative = false;
  const upper = s.toUpperCase();
  if (/\bDR\.?$/.test(upper)) {
    negative = true;
    s = s.replace(/\s*DR\.?$/i, '');
  } else if (/\bCR\.?$/.test(upper)) {
    s = s.replace(/\s*CR\.?$/i, '');
  }
  if (/^\(.*\)$/.test(s)) {
    negative = !negative;
    s = s.slice(1, -1);
  }
  s = s.trim();
  if (s.endsWith('-')) {
    negative = !negative;
    s = s.slice(0, -1);
  }
  if (s.startsWith('-')) {
    negative = !negative;
    s = s.slice(1);
  } else if (s.startsWith('+')) {
    s = s.slice(1);
  }
  // currency symbols / codes and spaces (incl. NBSP / narrow NBSP used in fr-CA)
  s = s.replace(/^(CAD|USD|EUR|C\$|US\$|\$|€)\s*/i, '').replace(/\s*(CAD|USD|EUR|\$|€)$/i, '');
  s = s.replace(/[\s  ]/g, '');
  if (s.startsWith('-')) {
    // e.g. "$-12.00"
    negative = !negative;
    s = s.slice(1);
  }

  const thousands = decimal === '.' ? ',' : '.';
  if (decimal === ',') {
    // "1.234,56" → thousands '.', decimal ','
    s = s.split(thousands).join('');
  } else {
    s = s.split(thousands).join('');
  }
  const parts = s.split(decimal);
  if (parts.length > 2) return { ok: false, error: `cannot parse amount "${input}"` };
  const whole = parts[0] ?? '';
  const frac = parts[1] ?? '';
  if (!/^\d*$/.test(whole) || !/^\d*$/.test(frac) || (whole === '' && frac === '')) {
    return { ok: false, error: `cannot parse amount "${input}"` };
  }
  if (frac.length > 2) {
    return { ok: false, error: `amount "${input}" has more than 2 decimal places` };
  }
  const centsStr = (whole === '' ? '0' : whole) + frac.padEnd(2, '0');
  const big = BigInt(centsStr);
  if (big > BigInt(Number.MAX_SAFE_INTEGER)) return { ok: false, error: `amount "${input}" is too large` };
  const n = Number(big);
  return { ok: true, value: negative && n !== 0 ? -n : n };
}

/** Exact decimal string for cents, e.g. -123456 → "-1234.56". */
export function centsToDecimalString(cents: Cents): string {
  assertCents(cents);
  const neg = cents < 0;
  const abs = Math.abs(cents);
  const whole = Math.trunc(abs / 100);
  const frac = String(abs % 100).padStart(2, '0');
  return `${neg ? '-' : ''}${whole}.${frac}`;
}

export function formatMoney(cents: Cents, currency: CurrencyCode = 'CAD', locale = 'en-CA'): string {
  assertCents(cents);
  // Intl accepts a decimal string in modern runtimes; fall back to number division
  // only for display (never for arithmetic).
  const fmt = new Intl.NumberFormat(locale, { style: 'currency', currency, currencyDisplay: 'narrowSymbol' });
  try {
    return fmt.format(centsToDecimalString(cents) as unknown as number);
  } catch {
    return fmt.format(cents / 100);
  }
}

/** Signed difference a − b, convenience for reconciliation checks. */
export function diffCents(a: Cents, b: Cents): Cents {
  assertCents(a);
  assertCents(b);
  return a - b;
}
