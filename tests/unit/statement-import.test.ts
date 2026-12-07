import { describe, expect, it } from "vitest";
import { buildMemory } from "@/lib/domain/quick-add";
import { parseCsvStatement, parseOfxStatement, parsePdfStatement, parseStatementAmount, parseStatementDate, type PdfLine } from "@/lib/domain/statement-parse";
import { buildReview, cleanMerchant, groupReview, incomeEntries, mergeStatements } from "@/lib/domain/statement-review";

// All statement lines below are made up. Never put a real statement in this public repo.

const cats = [
  { id: "g", name: "Groceries" },
  { id: "e", name: "Eating out" },
  { id: "t", name: "Gas & transit" },
  { id: "s", name: "Shopping" },
  { id: "f", name: "Fun" },
];
const today = "2026-12-07";

describe("amounts and dates", () => {
  it("reads the money formats banks print", () => {
    expect(parseStatementAmount("45.67")).toBe(4567);
    expect(parseStatementAmount("-45.67")).toBe(-4567);
    expect(parseStatementAmount("$1,234.56")).toBe(123456);
    expect(parseStatementAmount("(12.00)")).toBe(-1200);
    expect(parseStatementAmount("12.00-")).toBe(-1200);
    expect(parseStatementAmount("250.00 CR")).toBe(-25000);
    expect(parseStatementAmount("1 234,56")).toBe(123456);
    expect(parseStatementAmount("-$5.00")).toBe(-500);
    expect(parseStatementAmount("abc")).toBeNull();
    expect(parseStatementAmount("12", { requireDecimals: true })).toBeNull();
  });

  it("reads dates in the common layouts", () => {
    expect(parseStatementDate("2026-11-03")).toBe("2026-11-03");
    expect(parseStatementDate("11/3/2026")).toBe("2026-11-03");
    expect(parseStatementDate("03/11/2026", "dmy")).toBe("2026-11-03");
    expect(parseStatementDate("25/11/2026")).toBe("2026-11-25");
    expect(parseStatementDate("Nov 3, 2026")).toBe("2026-11-03");
    expect(parseStatementDate("03 Nov 2026")).toBe("2026-11-03");
    expect(parseStatementDate("20261103120000[-5:EST]")).toBe("2026-11-03");
    expect(parseStatementDate("31/02/2026")).toBeNull();
  });
});

describe("CSV statements", () => {
  it("reads a headed export with one signed amount column (RBC style)", () => {
    const csv = [
      '"Account Type","Account Number","Transaction Date","Cheque Number","Description 1","Description 2","CAD$","USD$"',
      'Chequing,00000-0000000,11/3/2026,,"CONTACTLESS INTERAC PURCHASE - 1234","METRO #123",-45.67,',
      "Chequing,00000-0000000,11/4/2026,,PAYROLL DEPOSIT,ACME INC,1500.00,",
      "Chequing,00000-0000000,11/5/2026,,OPOS 9876 TIM HORTONS #4567,,-3.25,",
    ].join("\n");
    const p = parseCsvStatement(csv);
    expect(p.txns).toEqual([
      { date: "2026-11-03", description: "CONTACTLESS INTERAC PURCHASE - 1234 METRO #123", amount_minor: 4567, direction: "out" },
      { date: "2026-11-04", description: "PAYROLL DEPOSIT ACME INC", amount_minor: 150000, direction: "in" },
      { date: "2026-11-05", description: "OPOS 9876 TIM HORTONS #4567", amount_minor: 325, direction: "out" },
    ]);
    expect(p.signGuessed).toBe(true);
  });

  it("treats positive as spending when most lines are positive (credit card exports)", () => {
    const csv = ["Date,Description,Amount", "2026-11-03,STARBUCKS 123,6.45", "2026-11-04,AMAZON.CA,40.00", "2026-11-06,PAYMENT THANK YOU,-500.00"].join("\n");
    const p = parseCsvStatement(csv);
    expect(p.txns.map((t) => t.direction)).toEqual(["out", "out", "in"]);
  });

  it("reads a headerless withdrawals / deposits / balance export (TD style)", () => {
    const csv = ["11/03/2026,LOBLAWS #1234,82.10,,1917.90", "11/04/2026,CANADA PRO DEPOSIT,,1500.00,3417.90", "11/05/2026,ESSO 5555,55.00,,3362.90"].join("\n");
    const p = parseCsvStatement(csv);
    expect(p.txns).toEqual([
      { date: "2026-11-03", description: "LOBLAWS #1234", amount_minor: 8210, direction: "out" },
      { date: "2026-11-04", description: "CANADA PRO DEPOSIT", amount_minor: 150000, direction: "in" },
      { date: "2026-11-05", description: "ESSO 5555", amount_minor: 5500, direction: "out" },
    ]);
    expect(p.signGuessed).toBe(false);
  });

  it("reads a headerless card export with a masked card column (CIBC style)", () => {
    const csv = ["2026-11-03,SHOPPERS DRUG MART #1,23.45,,4500********1234", "2026-11-09,PAYMENT THANK YOU/PAIEMENT MERCI,,300.00,4500********1234"].join("\n");
    const p = parseCsvStatement(csv);
    expect(p.txns).toEqual([
      { date: "2026-11-03", description: "SHOPPERS DRUG MART #1", amount_minor: 2345, direction: "out" },
      { date: "2026-11-09", description: "PAYMENT THANK YOU/PAIEMENT MERCI", amount_minor: 30000, direction: "in" },
    ]);
  });

  it("reads semicolons and French decimals", () => {
    const csv = ["Date;Description;Retrait;Dépôt", "2026-11-03;IGA 123;45,67;", "2026-11-04;PAIE;;1 200,00"].join("\n");
    const p = parseCsvStatement(csv);
    expect(p.txns.map((t) => [t.amount_minor, t.direction])).toEqual([
      [4567, "out"],
      [120000, "in"],
    ]);
  });
});

describe("OFX / QFX", () => {
  it("reads transactions", () => {
    const ofx = `OFXHEADER:100\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261103120000[-5:EST]<TRNAMT>-45.67<FITID>1<NAME>METRO #123<MEMO>TORONTO ON</STMTTRN>
<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261104<TRNAMT>1500.00<FITID>2<NAME>PAYROLL</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
    expect(parseOfxStatement(ofx).txns).toEqual([
      { date: "2026-11-03", description: "METRO #123 TORONTO ON", amount_minor: 4567, direction: "out" },
      { date: "2026-11-04", description: "PAYROLL", amount_minor: 150000, direction: "in" },
    ]);
  });
});

describe("PDF statements (read by the tax desk parser)", () => {
  let y = 800;
  const run = (s: string, x: number) => ({ s, x, w: s.length * 5 });
  const line = (...runs: { s: string; x: number; w: number }[]): PdfLine => ({ page: 1, y: (y -= 14), runs });

  it("reads a credit card statement with two dates per line and the year from the period", () => {
    y = 800;
    const p = parsePdfStatement([
      line(run("Statement period: December 5, 2025 to January 4, 2026", 40)),
      line(run("Minimum payment", 40), run("10.00", 440)),
      line(run("Trans date", 40), run("Post date", 90), run("Description", 150), run("Amount", 440)),
      line(run("Dec 28", 40), run("Dec 29", 90), run("METRO #123 TORONTO ON", 150), run("45.67", 440)),
      line(run("Jan 02", 40), run("Jan 03", 90), run("PAYMENT - THANK YOU", 150), run("300.00 CR", 440)),
      line(run("Jan 03", 40), run("Jan 03", 90), run("NETFLIX.COM", 150), run("16.49", 440)),
    ]);
    expect(p.kind).toBe("credit_card");
    expect(p.txns).toEqual([
      { date: "2025-12-28", description: "METRO #123 TORONTO ON", amount_minor: 4567, direction: "out" },
      { date: "2026-01-02", description: "PAYMENT - THANK YOU", amount_minor: 30000, direction: "in" },
      { date: "2026-01-03", description: "NETFLIX.COM", amount_minor: 1649, direction: "out" },
    ]);
  });

  it("reads a chequing statement by running balance, carrying the date and joining two-line descriptions", () => {
    y = 800;
    const p = parsePdfStatement([
      line(run("From November 1, 2026 to November 30, 2026", 40)),
      line(run("Date", 40), run("Description", 120), run("Withdrawals ($)", 330), run("Deposits ($)", 420), run("Balance ($)", 510)),
      line(run("01 Nov", 40), run("Opening balance", 120), run("2,000.00", 510)),
      line(run("03 Nov", 40), run("Contactless Interac purchase - 1234", 120)),
      line(run("FRESHCO #99", 120), run("62.30", 340), run("1,937.70", 510)),
      line(run("Payroll deposit ACME", 120), run("1,500.00", 430), run("3,437.70", 510)),
      line(run("05 Nov", 40), run("Online Banking transfer - 1111", 120), run("200.00", 340), run("3,237.70", 510)),
    ]);
    expect(p.kind).toBe("bank");
    expect(p.txns).toEqual([
      { date: "2026-11-03", description: "Contactless Interac purchase - 1234 FRESHCO #99", amount_minor: 6230, direction: "out" },
      { date: "2026-11-03", description: "Payroll deposit ACME", amount_minor: 150000, direction: "in" },
      { date: "2026-11-05", description: "Online Banking transfer - 1111", amount_minor: 20000, direction: "out" },
    ]);
  });
});

describe("store names", () => {
  it("cleans the usual bank noise", () => {
    expect(cleanMerchant("OPOS 9876 TIM HORTONS #4567 MISSISSAUGA ON")).toBe("Tim Hortons");
    expect(cleanMerchant("CONTACTLESS INTERAC PURCHASE - 1234 METRO #123")).toBe("Metro");
    expect(cleanMerchant("VISA DEBIT PUR-0001 AMAZON.CA")).toBe("Amazon.ca");
    expect(cleanMerchant("SQ *BLUE DOOR CAFE TORONTO ON")).toBe("Blue Door Cafe");
    expect(cleanMerchant("SHOPPERS DRUG MART #1")).toBe("Shoppers Drug Mart");
    expect(cleanMerchant("NETFLIX.COM")).toBe("Netflix.com");
    expect(cleanMerchant("ROGERS ******1234")).toBe("Rogers");
    expect(cleanMerchant("Uber Eats")).toBe("Uber Eats");
    expect(cleanMerchant("UBER* TRIP")).toBe("Uber Trip");
  });

  it("never keeps long digit runs", () => {
    expect(cleanMerchant("PRE-AUTHORIZED 123456789 ACME")).not.toMatch(/\d{5}/);
  });
});

describe("buildReview", () => {
  const memory = buildMemory([{ note: "Blue Door Cafe", category_id: "f", amount_minor: 900, minute_of_day: 600 }]);
  const txn = (date: string, description: string, amount_minor: number, direction: "out" | "in" = "out") => ({ date, description, amount_minor, direction });

  it("categorizes, flags bills, hand-logged spending, transfers and money in", () => {
    const rows = buildReview({
      txns: [
        txn("2026-11-03", "LOBLAWS #1234 TORONTO ON", 8210),
        txn("2026-11-04", "SQ *BLUE DOOR CAFE", 1250),
        txn("2026-11-05", "ROGERS ******1234", 9500),
        txn("2026-11-06", "TIM HORTONS #22", 325),
        txn("2026-11-07", "PAYMENT THANK YOU", 50000),
        txn("2026-11-08", "PAYROLL", 150000, "in"),
        txn("2026-11-09", "MYSTERY SHOP", 1000),
        txn("2026-11-10", "INTERAC E-TRANSFER SENT", 4000),
        txn("2026-12-20", "PENDING THING", 100),
      ],
      categories: cats,
      memory,
      existing: [{ amount_minor: 325, spent_on: "2026-11-05", note: "Tims" }],
      bills: [{ name: "Rogers", amount_minor: 9000, date: "2026-11-01", status: "due" }],
      today,
    });
    const by = (d: string) => rows.find((r) => r.description.startsWith(d))!;
    expect(by("LOBLAWS")).toMatchObject({ merchant: "Loblaws", category_id: "g", category_source: "store", include: true, match: null });
    expect(by("SQ")).toMatchObject({ merchant: "Blue Door Cafe", category_id: "f", category_source: "remembered", include: true });
    expect(by("ROGERS")).toMatchObject({ include: false, match: { type: "bill", name: "Rogers" } });
    expect(by("TIM")).toMatchObject({ include: false, match: { type: "logged", note: "Tims" } });
    expect(by("PAYMENT")).toMatchObject({ kind: "transfer", include: false });
    expect(by("PAYROLL")).toMatchObject({ kind: "in", include: false });
    expect(by("MYSTERY")).toMatchObject({ category_id: null, include: true });
    expect(by("INTERAC")).toMatchObject({ kind: "transfer", include: false });
    expect(by("PENDING")).toMatchObject({ match: { type: "future" }, include: false });

    const groups = groupReview(rows, cats);
    expect(groups.spend.map((g) => g.title)).toEqual(["Needs a category", "Groceries", "Fun"]);
    expect(groups.skipped.map((g) => g.title)).toEqual(["Already in Billy", "Bill payments", "Transfers & payments", "Money in", "Not happened yet"]);
  });

  it("matches each hand-logged entry only once", () => {
    const rows = buildReview({
      txns: [txn("2026-11-05", "TIM HORTONS", 325), txn("2026-11-05", "TIM HORTONS", 325)],
      categories: cats,
      memory: buildMemory([]),
      existing: [{ amount_minor: 325, spent_on: "2026-11-05", note: "Tim Hortons" }],
      bills: [],
      today,
    });
    expect(rows.filter((r) => r.include)).toHaveLength(1);
    expect(new Set(rows.map((r) => r.key)).size).toBe(2);
  });
});

describe("money in as income", () => {
  const txn = (date: string, description: string, amount_minor: number) => ({ date, description, amount_minor, direction: "in" as const });

  it("flags pay already on the Income list, and groups ticked money in by source and month", () => {
    const rows = buildReview({
      txns: [
        txn("2026-11-14", "PAYROLL DEPOSIT ACME", 150000),
        txn("2026-11-02", "Sales", 12000),
        txn("2026-11-03", "Sales", 8050),
        txn("2026-12-01", "Sales", 5000),
        txn("2026-11-20", "REFUND AMAZON.CA", 2000),
      ],
      categories: cats,
      memory: buildMemory([]),
      existing: [],
      bills: [],
      incomes: [{ name: "Paycheque", amount_minor: 150000, date: "2026-11-13" }],
      today,
    });
    expect(rows.find((r) => r.description.startsWith("PAYROLL"))!.match).toEqual({ type: "income", name: "Paycheque", date: "2026-11-13" });
    expect(groupReview(rows, cats).skipped.map((g) => g.id)).toEqual(["income", "in"]);
    // Nothing is income until ticked.
    expect(incomeEntries(rows)).toEqual([]);
    const ticked = rows.map((r) => (r.description === "Sales" ? { ...r, include: true } : r));
    expect(incomeEntries(ticked)).toEqual([
      { name: "Sales", amount_minor: 20050, date: "2026-11-03", count: 2 },
      { name: "Sales", amount_minor: 5000, date: "2026-12-01", count: 1 },
    ]);
  });
});

describe("mergeStatements", () => {
  it("drops the overlap between two files but keeps real repeats", () => {
    const a = { date: "2026-11-05", description: "TIM HORTONS", amount_minor: 325, direction: "out" as const };
    const b = { date: "2026-11-06", description: "METRO", amount_minor: 2000, direction: "out" as const };
    const merged = mergeStatements([
      [a, a, b],
      [a, b],
    ]);
    expect(merged).toHaveLength(3);
  });
});
