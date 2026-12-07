import { describe, expect, it } from 'vitest';
import { guessStatementYear, leadingDate, parsePdfStatement, statementDateOrder, type PdfLine } from '@/lib/statements/tax-desk/pdfStatement';

// Column x-positions of a typical bank layout
const X = { date: 40, desc: 110, out: 360, in: 440, bal: 520 };
const run = (s: string, x: number, w = s.length * 5) => ({ s, x, w });
let y = 800;
const line = (...runs: { s: string; x: number; w: number }[]): PdfLine => ({ page: 1, y: (y -= 14), runs });

const bank: PdfLine[] = [
  line(run('DEMO BANK — Business Chequing', 40)),
  line(run('Statement period: 2023-01-01 to 2023-01-31', 40)),
  line(run('Date', X.date), run('Description', X.desc), run('Withdrawals', X.out), run('Deposits', X.in), run('Balance', X.bal)),
  line(run('2023-01-01', X.date), run('Opening balance', X.desc), run('1,000.00', X.bal)),
  line(run('2023-01-05', X.date), run('ADOBE CREATIVE CLOUD', X.desc), run('29.99', X.out), run('970.01', X.bal)),
  line(run('2023-01-09', X.date), run('E-TRANSFER CLIENT A', X.desc), run('450.00', X.in), run('1,420.01', X.bal)),
  line(run('2023-01-12', X.date), run('TIM HORTONS', X.desc), run('4.50', X.out)), // no balance on this line: column decides
  line(run('2023-01-20', X.date), run('MYSTERY', X.desc), run('10.00', X.out), run('99.00', X.in), run('1,405.51', X.bal)), // two amounts
  line(run('03/04/2023', X.date), run('AMBIGUOUS DATE', X.desc), run('1.00', X.out)),
  line(run('Closing balance', X.desc), run('1,405.51', X.bal)),
];

describe('parsePdfStatement (bank)', () => {
  const r = parsePdfStatement(bank, { kind: 'bank' });

  it('keeps every line and reads opening/closing balances', () => {
    expect(r.rows).toHaveLength(bank.length);
    expect(r.openingBalance).toBe(100000);
    expect(r.closingBalance).toBe(140551);
  });

  it('decides direction from the running balance, then from the column', () => {
    const ok = r.rows.filter((x) => x.status === 'ok');
    expect(ok.map((x) => [x.description, x.amount])).toEqual([
      ['ADOBE CREATIVE CLOUD', -2999],
      ['E-TRANSFER CLIENT A', 45000],
      ['TIM HORTONS', -450],
    ]);
    expect(r.method.balance).toBe(2);
    expect(r.method.column).toBe(1);
  });

  it('sends unclear lines to manual review instead of guessing', () => {
    const errors = r.rows.filter((x) => x.status === 'error');
    expect(errors.map((e) => e.errors[0])).toEqual(['Amount: found 2 amounts on the line — check it by hand']);
    // the ambiguous 03/04/2023 line is not treated as a transaction date at all
    expect(r.rows.find((x) => x.raw[0]!.includes('AMBIGUOUS'))!.status).toBe('header');
  });
});

describe('parsePdfStatement (credit card, dates without a year)', () => {
  y = 800;
  const card: PdfLine[] = [
    line(run('VISA STATEMENT — January 2023', 40)),
    line(run('Trans date', 40), run('Description', 110), run('Amount', 440)),
    line(run('Jan 08', 40), run('ADOBE STOCK', 110), run('15.99', 440)),
    line(run('Jan 22', 40), run('PAYMENT - THANK YOU', 110), run('300.00 CR', 440)),
    line(run('22 janv', 40), run('REMBOURSEMENT', 110), run('-12.00', 440)),
  ];
  const r = parsePdfStatement(card, { kind: 'credit_card', defaultYear: guessStatementYear(card) });

  it('uses the year from the statement header and card sign conventions', () => {
    expect(guessStatementYear(card)).toBe(2023);
    expect(r.rows.filter((x) => x.status === 'ok').map((x) => [x.date, x.amount])).toEqual([
      ['2023-01-08', -1599],
      ['2023-01-22', 30000],
      ['2023-01-22', 1200],
    ]);
  });
});

describe('leadingDate', () => {
  it('refuses ambiguous numeric dates and accepts unambiguous ones', () => {
    expect(leadingDate('03/04/2023 X')).toBeNull();
    expect(leadingDate('25/04/2023 X')?.date).toBe('2023-04-25');
    expect(leadingDate('Jan 5 COFFEE')).toBeNull(); // no year known
    expect(leadingDate('Jan 5 COFFEE', 2022)?.date).toBe('2022-01-05');
  });
});

describe('day and month order', () => {
  // A Square Card statement: day first, and most days are 12 or under.
  const sq = [
    line(run('Date', 36), run('Details', 95), run('Activity type', 296), run('Amount', 434), run('Balance', 511)),
    line(run('Starting balance', 396), run('$100.00', 528)),
    line(run('03/01/2025', 36), run('Card payment', 95), run('Sales', 296), run('$50.00', 471), run('$150.00', 547)),
    line(run('05/01/2025', 36), run('Coffee', 95), run('Card spend · Debit 1234', 296), run('-$4.50', 476), run('$145.50', 547)),
    line(run('25/01/2025', 36), run('Transfer in', 95), run('Tax', 296), run('$20.00', 474), run('$165.50', 547)),
  ];

  it('reads 03/01/2025 as January 3 when the same statement has 25/01/2025', () => {
    expect(statementDateOrder(sq)).toBe('DD/MM/YYYY');
    const r = parsePdfStatement(sq, { kind: 'bank' });
    expect(r.rows.filter((x) => x.status === 'ok').map((x) => [x.date, x.amount])).toEqual([
      ['2025-01-03', 5000],
      ['2025-01-05', -450],
      ['2025-01-25', 2000],
    ]);
  });

  it('still refuses to guess when nothing settles it, or the dates disagree', () => {
    expect(statementDateOrder([line(run('03/01/2025 X', 36))])).toBeUndefined();
    expect(statementDateOrder([line(run('25/01/2025 X', 36)), line(run('01/25/2025 X', 36))])).toBeUndefined();
    expect(leadingDate('03/04/2023 X')).toBeNull();
    expect(leadingDate('03/04/2023 X', undefined, 'DD/MM/YYYY')?.date).toBe('2023-04-03');
  });
});

describe('statements that print each date once (RBC style)', () => {
  // Fictional figures. The date appears on a day's first line only, descriptions wrap onto a
  // second line that holds the amount, the balance only closes a day, and the year changes mid-statement.
  const rbc = [
    line(run('Your account statement', 300)),
    line(run('From December 18, 2024 to January 17, 2025', 300)),
    line(run('Your opening balance on December 18, 2024', 45), run('$100.00', 330)), // a summary above the table
    line(run('Date', 45), run('Description', 90), run('Withdrawals ($)', 319), run('Deposits ($)', 424), run('Balance ($)', 554)),
    line(run('Opening Balance', 90), run('100.00', 571)),
    line(run('20 Dec', 45), run('e-Transfer - Autodeposit', 90)),
    line(run('CLIENT A', 98), run('50.00', 443), run('150.00', 566)),
    line(run('COFFEE SHOP', 90), run('4.50', 351)),
    line(run('Interac purchase - 1234', 90)),
    line(run('*0012345*', 34), run('8.00', 351), run('137.50', 566)), // a margin code before the amount
    line(run('2 Jan', 45), run('Monthly fee', 90), run('7.50', 351), run('130.00', 566)),
    line(run('Closing Balance', 90), run('$130.00', 561)),
  ];
  const r = parsePdfStatement(rbc, { kind: 'bank', defaultYear: guessStatementYear(rbc) });

  it('carries each day forward, joins wrapped descriptions and puts January in the later year', () => {
    expect(r.period).toEqual({ start: '2024-12-18', end: '2025-01-17' });
    expect(r.rows.filter((x) => x.status === 'ok').map((x) => [x.date, x.description, x.amount])).toEqual([
      ['2024-12-20', 'e-Transfer - Autodeposit CLIENT A', 5000],
      ['2024-12-20', 'COFFEE SHOP', -450],
      ['2024-12-20', 'Interac purchase - 1234', -800],
      ['2025-01-02', 'Monthly fee', -750],
    ]);
    expect(r.rows.filter((x) => x.status === 'error')).toHaveLength(0);
  });

  it('adds up: opening plus every line equals the closing balance', () => {
    const net = r.rows.filter((x) => x.status === 'ok').reduce((a, x) => a + x.amount!, 0);
    expect(r.openingBalance! + net).toBe(r.closingBalance);
  });
});

describe('RBC negative balances, margin marks and card numbers', () => {
  const lines = [
    line(run('From March 18, 2024 to April 18, 2024', 300)),
    line(run('Date', 45), run('Description', 90), run('Withdrawals ($)', 319), run('Deposits ($)', 424), run('Balance ($)', 554)),
    line(run('Opening Balance', 90), run('- $20.00', 556)),
    line(run('20 Mar', 45), run('Interac purchase - 1234', 90)),
    line(run('*0012345* COFFEE SHOP', 34, 120), run('5.00', 351)),
    line(run('4506-1234 GROCER', 98), run('10.00', 351), run('- 35.00', 561)),
    line(run('abc12345_1234567_001 - 1234567 E - 01 - 2 - 0042 - 1 - - Monthly fee', 22, 300), run('4.00', 351), run('- 39.00', 561)),
    line(run('Closing Balance', 90), run('- $39.00', 556)),
  ];
  const r = parsePdfStatement(lines, { kind: 'bank', defaultYear: 2024 });

  it('reads every line and adds up, by hand: −20 −5 −10 −4 = −39', () => {
    expect([r.openingBalance, r.closingBalance]).toEqual([-2000, -3900]);
    expect(r.rows.filter((x) => x.status === 'ok').map((x) => [x.description, x.amount])).toEqual([
      ['Interac purchase - 1234 COFFEE SHOP', -500],
      ['4506-1234 GROCER', -1000],
      ['Monthly fee', -400],
    ]);
  });
});

describe('CIBC credit card layout', () => {
  // Fictional figures. Owed: 50.00 − 100.00 payment + 0.75 interest − 0.10 interest refund + 20.00 + 12.34 = −17.01 → "17.01 CR".
  const lines = [
    line(run('Jan 26 to Feb 25, 2022', 60)),
    line(run('Previous balance', 73), run('$50.00', 338)),
    line(run('Total balance', 73), run('=', 307), run('$17.01 CR', 338)),
    line(run('Minimum payment due by', 392)),
    line(run('March 17, 2022', 392), run('$10.00', 547)),
    line(run('Your payments', 37)),
    line(run('Trans date', 37), run('Post date', 79), run('Description', 119), run('Amount($)', 510)),
    line(run('Feb 01', 37), run('Feb 02', 79), run('PAYMENT THANK YOU', 119), run('100.00', 516)),
    line(run('Total payments', 37), run('$100.00', 511)),
    line(run('Feb 25', 37), run('Feb 25', 79), run('REGULAR PURCHASES', 119), run('19.99%', 338), run('0.75', 520)),
    line(run('Feb 25', 37), run('Feb 25', 79), run('INTEREST ADJUSTMENT', 119), run('-0.10***', 516)),
    line(run('Total interest this period', 37), run('$0.65', 516)),
    line(run('Your new charges and credits', 37)),
    line(run('Trans date', 37), run('Post date', 79), run('Description', 119), run('Spend Categories', 360), run('Amount($)', 510)),
    line(run('Feb 03', 37), run('Feb 04', 79), run('GROCER MONTREAL QC', 123), run('Retail', 360), run('20.00', 516)),
    line(run('Feb 05', 37), run('Feb 07', 79), run('GAS STATION QC', 123), run('Transportation', 360), run('12.34', 516)),
    line(run('*0012345* Total for 4500 XXXX XXXX 1234', 37, 200), run('$32.34', 516)),
    line(run('Spend Categories', 96), run('Transactions', 255), run('Amount ($)', 364), run('Amount ($)', 552)),
    line(run('Retail', 96), run('1', 255), run('20.00', 364), run('-', 420), run('1', 480), run('20.00', 552)),
    line(run('Total', 96), run('2', 255), run('32.34', 364), run('$32.34', 552)),
  ];
  const r = parsePdfStatement(lines, { kind: 'credit_card', defaultYear: 2022 });

  it('reads payments as credits, interest and purchases as charges, and skips summary tables', () => {
    expect(r.rows.filter((x) => x.status === 'ok').map((x) => [x.date, x.description, x.amount])).toEqual([
      ['2022-02-01', 'PAYMENT THANK YOU', 10000],
      ['2022-02-25', 'REGULAR PURCHASES 19.99%', -75],
      ['2022-02-25', 'INTEREST ADJUSTMENT', 10],
      ['2022-02-03', 'GROCER MONTREAL QC Retail', -2000],
      ['2022-02-05', 'GAS STATION QC Transportation', -1234],
    ]);
    expect(r.rows.filter((x) => x.status === 'error')).toHaveLength(0);
  });

  it('reads a CR balance as owed to you, and adds up: opening − net = closing', () => {
    expect([r.openingBalance, r.closingBalance]).toEqual([5000, -1701]);
    const net = r.rows.filter((x) => x.status === 'ok').reduce((a, x) => a + x.amount!, 0);
    expect(r.openingBalance! - net).toBe(r.closingBalance);
  });
});
