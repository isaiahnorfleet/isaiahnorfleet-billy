import { expect, test, type Page } from "@playwright/test";
import { addBill, db, expectNoHorizontalOverflow, signInOnboarded, torontoToday, uniqueEmail } from "./helpers";

// Made-up statements. Never use a real one here: this repo is public.

const SHOTS = process.env.IMPORT_SHOTS_DIR;
async function shot(page: Page, name: string, fullPage = false) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage });
}

/** "11/3/2026" the way RBC's CSV writes dates. */
function rbcDate(iso: string) {
  const [y, m, d] = iso.split("-").map(Number);
  return `${m}/${d}/${y}`;
}

function rbcCsv(days: (n: number) => string): string {
  const row = (n: number, d1: string, d2: string, amount: string) => `Chequing,00000-1234567,${rbcDate(days(n))},,"${d1}","${d2}",${amount},`;
  return [
    '"Account Type","Account Number","Transaction Date","Cheque Number","Description 1","Description 2","CAD$","USD$"',
    row(20, "CONTACTLESS INTERAC PURCHASE - 1234", "LOBLAWS #1234", "-82.10"),
    row(19, "OPOS 9876 TIM HORTONS #4567", "", "-3.25"),
    row(18, "PAYROLL DEPOSIT", "ACME INC", "1500.00"),
    row(17, "VISA DEBIT PUR-0001", "AMAZON.CA", "-40.00"),
    row(16, "PRE-AUTHORIZED DEBIT", "ROGERS ******1234", "-95.00"),
    row(15, "INTERAC E-TRANSFER SENT", "J SMITH", "-400.00"),
    row(14, "CONTACTLESS INTERAC PURCHASE - 1234", "ESSO 5555 TORONTO ON", "-55.00"),
    row(12, "CONTACTLESS INTERAC PURCHASE - 1234", "METRO #123", "-45.67"),
    row(11, "OPOS 9876 TIM HORTONS #4567", "", "-2.95"),
    row(9, "POS PURCHASE", "BLUE DOOR CAFE", "-12.50"),
    row(8, "CONTACTLESS INTERAC PURCHASE - 1234", "SHOPPERS DRUG MART #1", "-23.45"),
    row(6, "ONLINE BANKING TRANSFER - 1111", "", "-200.00"),
    row(5, "POS PURCHASE", "CINEPLEX ODEON", "-28.00"),
    row(4, "POS PURCHASE", "BLUE DOOR CAFE", "-9.75"),
    row(2, "CONTACTLESS INTERAC PURCHASE - 1234", "METRO #123", "-61.20"),
    row(3, "Sales", "", "320.00"),
    row(1, "Sales", "", "180.00"),
  ].join("\n");
}

/** A chequing statement PDF laid out in columns like RBC's, printed by the browser. */
async function chequingPdf(page: Page, days: (n: number) => string): Promise<Buffer> {
  const label = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-CA", { day: "2-digit", month: "short", timeZone: "UTC" }).replace(".", "");
  const long = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
  const lines: [string, string, string, string, string][] = [
    [label(days(13)), "Opening balance", "", "", "2,000.00"],
    [label(days(12)), "Contactless Interac purchase - 1234 FRESHCO #99", "62.30", "", "1,937.70"],
    ["", "Payroll deposit ACME", "", "1,500.00", "3,437.70"],
    [label(days(10)), "Interac purchase - 5678 PIZZA PIZZA #12", "24.86", "", "3,412.84"],
    [label(days(7)), "Contactless Interac purchase - 1234 UBER* TRIP", "18.40", "", "3,394.44"],
    [label(days(3)), "Contactless Interac purchase - 1234 KIMS CONVENIENCE #2", "11.30", "", "3,383.14"],
  ];
  const html = `<html><body style="font-family: Helvetica; font-size: 11px; margin: 40px">
    <p>Your account statement</p><p>From ${long(days(13))} to ${long(days(0))}</p>
    <style>td { vertical-align: baseline; padding: 2px 14px 2px 0; white-space: nowrap }</style>
    <table style="width: 100%; border-collapse: collapse">
      <tr><td style="width:60px">Date</td><td>Description</td><td style="width:90px;text-align:right">Withdrawals</td><td style="width:90px;text-align:right">Deposits</td><td style="width:90px;text-align:right">Balance</td></tr>
      ${lines.map((l) => `<tr>${l.map((c, i) => `<td style="${i >= 2 ? "text-align:right" : ""}">${c}</td>`).join("")}</tr>`).join("")}
    </table><p>Closing balance 3,383.14</p></body></html>`;
  const printer = await page.context().newPage();
  await printer.setContent(html);
  const pdf = await printer.pdf({ format: "Letter" });
  await printer.close();
  return pdf;
}

test("statement import: sorts purchases into categories, skips what's counted, saves all at once", async ({ page }) => {
  const email = uniqueEmail("import");
  await signInOnboarded(page, email);
  const days = (n: number) => torontoToday(-n);

  await addBill(page, { name: "Rogers", amount: "95", due: days(16), recurrence: "monthly" });
  await page.goto("/budget");
  await page.getByRole("button", { name: "Use starter categories" }).click();
  await expect(page.getByTestId("budget-category").first()).toBeVisible();

  // Something already logged by hand, and a store Billy learned.
  const [{ id: userId }] = await db<{ id: string }[]>`select id::text from auth.users where email = ${email}`;
  const [{ id: funId }] = await db<{ id: string }[]>`select id from budget_categories where user_id = ${userId} and name = 'Fun'`;
  await db`insert into expenses (user_id, category_id, amount_minor, currency, spent_on, note) values
    (${userId}, null, 325, 'CAD', ${days(19)}, 'Tims'),
    (${userId}, ${funId}, 900, 'CAD', ${days(60)}, 'Blue Door Cafe')`;

  await page.goto("/budget");
  await page.getByTestId("import-link").click();
  await page.waitForURL("**/budget/import");
  await expectNoHorizontalOverflow(page);
  await shot(page, "1-start");

  await page.getByTestId("statement-input").setInputFiles([
    { name: "rbc-chequing.csv", mimeType: "text/csv", buffer: Buffer.from(rbcCsv(days)) },
    { name: "chequing-statement.pdf", mimeType: "application/pdf", buffer: await chequingPdf(page, days) },
  ]);
  await expect(page.getByTestId("import-found")).toBeVisible();
  await expectNoHorizontalOverflow(page);

  // CSV: Loblaws, Tims (2.95), Amazon, Esso, Metro x2, Blue Door x2, Shoppers, Cineplex = 10
  // PDF: FreshCo, Pizza Pizza, Uber, Dollarama = 4
  await expect(page.getByTestId("import-found")).toHaveText("14 purchases found");
  // Every line of the PDF was read: 4 purchases and the pay that has no date of its own.
  await expect(page.getByText("chequing-statement.pdf").locator("..")).toContainText("5 lines");
  await expect(page.getByTestId("group-g").or(page.locator("section", { hasText: "Groceries" })).first()).toBeVisible();
  const groceries = page.locator("section", { has: page.getByText("Groceries", { exact: true }) }).first();
  await expect(groceries).toContainText("Loblaws");
  await expect(groceries).toContainText("Freshco");
  await expect(page.locator("section", { has: page.getByText("Fun", { exact: true }) }).first()).toContainText("Blue Door Cafe");
  await shot(page, "2-review", false);
  await shot(page, "2-review-full", true);

  // Left out: the hand-logged Tims, the Rogers bill, transfers, and pay.
  await expect(page.getByTestId("group-logged")).toContainText("1");
  await expect(page.getByTestId("group-bill")).toContainText("1");
  await expect(page.getByTestId("group-transfer")).toBeVisible();
  await expect(page.getByTestId("group-in")).toBeVisible();
  await page.getByTestId("group-bill").getByRole("button", { name: /Bill payments/ }).click();
  await expect(page.getByTestId("group-bill")).toContainText("Rogers");
  await shot(page, "3-left-out", false);

  // Teach Billy a store: a corner store goes to Groceries.
  const unknown = page.getByTestId("group-none");
  await unknown.getByRole("button", { name: /Kims Convenience/ }).click();
  const picker = page.getByRole("dialog");
  await shot(page, "4-pick-category");
  await picker.getByRole("button", { name: "Groceries" }).click();
  await expect(page.locator("section", { has: page.getByText("Groceries", { exact: true }) }).first()).toContainText("Kims Convenience");

  // Count the sales as income: one line on the Income list for the month (or one per month).
  const moneyIn = page.getByTestId("group-in");
  await moneyIn.getByRole("button", { name: /Money in/ }).click();
  for (const box of await moneyIn.getByRole("checkbox", { name: /^Add Sales/ }).all()) await box.check();
  await expect(page.getByTestId("import-save")).toContainText("+ $500.00 in");
  await shot(page, "4b-income");

  await page.getByTestId("import-save").click();
  await expect(page.getByTestId("import-done")).toBeVisible();
  await expect(page.getByTestId("import-done")).toContainText("Added 14 purchases");
  await expect(page.getByTestId("import-done")).toContainText("Counted $500.00 of income");
  const [{ total }] = await db<{ total: number }[]>`select coalesce(sum(amount_minor), 0)::int as total from income_sources where user_id = ${userId} and recurrence = 'once' and name = 'Sales'`;
  expect(total).toBe(50000);
  await shot(page, "5-done");

  const [{ n }] = await db<{ n: number }[]>`select count(*)::int as n from expenses where user_id = ${userId}`;
  expect(n).toBe(16);
  const notes = await db<{ note: string }[]>`select note from expenses where user_id = ${userId} and note ~ '[0-9]{5,}'`;
  expect(notes).toHaveLength(0);

  // Undo takes the whole import back out.
  await page.getByRole("button", { name: "Undo this import" }).click();
  await expect(page.getByTestId("import-found")).toBeVisible();
  const [{ n: after }] = await db<{ n: number }[]>`select count(*)::int as n from expenses where user_id = ${userId}`;
  expect(after).toBe(2);
  const [{ n: incomesLeft }] = await db<{ n: number }[]>`select count(*)::int as n from income_sources where user_id = ${userId}`;
  expect(incomesLeft).toBe(0);
});
