"use server";

import { revalidatePath } from "next/cache";
import { withUser } from "@/lib/db/client";
import { requireUserForAction } from "@/lib/auth/session";
import {
  addExpense,
  addExpenses,
  addOneTimeIncomes,
  deleteIncomeSources,
  deleteExpenses,
  importContext,
  type ImportContext,
  type ImportRowInput,
  addStarterCategories,
  deleteCategory,
  deleteExpense,
  deleteGoal,
  deleteIncomeSource,
  listCategories,
  listRecentForQuickAdd,
  saveGoal,
  setAutoLimits,
  saveCategory,
  saveIncomeSource,
  updateExpense,
} from "@/lib/data/budget";
import { isLocalDate, localMinutesIn, todayIn } from "@/lib/domain/dates";
import type { PastExpense, QuickCategory } from "@/lib/domain/quick-add";
import { categoryInput, expenseInput, fieldErrors, goalInput, incomeInput } from "@/lib/validation";
import { failure, type ActionResult } from "./result";

const UUID = /^[0-9a-f-]{36}$/i;
const optionalId = (id: string | null | undefined) => (id && UUID.test(id) ? id : null);

function done(): ActionResult {
  revalidatePath("/budget");
  return { ok: true };
}

export async function saveIncomeAction(input: { id?: string | null; name: string; amount: string; recurrence: string; anchor_date: string }): Promise<ActionResult> {
  try {
    const { user, profile } = await requireUserForAction();
    const parsed = incomeInput.safeParse({ ...input, currency: profile.currency });
    if (!parsed.success) return failure("Please fix the highlighted fields.", fieldErrors(parsed.error));
    await withUser(user.id, (tx) => saveIncomeSource(tx, user.id, optionalId(input.id), parsed.data));
    return done();
  } catch (err) {
    console.error("saveIncome failed", (err as Error).message);
    return failure("Couldn't save the income. Try again.");
  }
}

export async function deleteIncomeAction(id: string): Promise<ActionResult> {
  try {
    const { user } = await requireUserForAction();
    if (!UUID.test(id)) return failure("Income not found.");
    await withUser(user.id, (tx) => deleteIncomeSource(tx, user.id, id));
    return done();
  } catch {
    return failure("Couldn't remove the income. Try again.");
  }
}

export async function saveCategoryAction(input: { id?: string | null; name: string; limit: string }): Promise<ActionResult> {
  try {
    const { user, profile } = await requireUserForAction();
    const parsed = categoryInput.safeParse({ ...input, currency: profile.currency });
    if (!parsed.success) return failure("Please fix the highlighted fields.", fieldErrors(parsed.error));
    const ok = await withUser(user.id, (tx) => saveCategory(tx, user.id, optionalId(input.id), parsed.data));
    if (!ok) return failure("You already have a category with that name.", { name: "Pick a different name" });
    return done();
  } catch (err) {
    console.error("saveCategory failed", (err as Error).message);
    return failure("Couldn't save the category. Try again.");
  }
}

export async function deleteCategoryAction(id: string): Promise<ActionResult> {
  try {
    const { user } = await requireUserForAction();
    if (!UUID.test(id)) return failure("Category not found.");
    await withUser(user.id, (tx) => deleteCategory(tx, user.id, id));
    return done();
  } catch {
    return failure("Couldn't remove the category. Try again.");
  }
}

export async function addStarterCategoriesAction(): Promise<ActionResult> {
  try {
    const { user } = await requireUserForAction();
    await withUser(user.id, (tx) => addStarterCategories(tx, user.id));
    return done();
  } catch {
    return failure("Couldn't add the categories. Try again.");
  }
}

export async function saveExpenseAction(input: { id?: string | null; amount: string; category_id: string | null; spent_on: string; note: string }): Promise<ActionResult> {
  try {
    const { user, profile } = await requireUserForAction();
    const parsed = expenseInput.safeParse({ ...input, category_id: optionalId(input.category_id), currency: profile.currency });
    if (!parsed.success) return failure("Please fix the highlighted fields.", fieldErrors(parsed.error));
    if (parsed.data.spent_on > todayIn(profile.time_zone)) return failure("That date is in the future.", { spent_on: "Pick today or an earlier date" });
    const id = optionalId(input.id);
    const ok = await withUser(user.id, async (tx) => {
      if (id) return updateExpense(tx, user.id, id, parsed.data);
      await addExpense(tx, user.id, parsed.data);
      return true;
    });
    if (!ok) return failure("That entry no longer exists.");
    return done();
  } catch (err) {
    console.error("saveExpense failed", (err as Error).message);
    return failure("Couldn't save the spending. Try again.");
  }
}

export async function deleteExpenseAction(id: string): Promise<ActionResult> {
  try {
    const { user } = await requireUserForAction();
    if (!UUID.test(id)) return failure("Entry not found.");
    await withUser(user.id, (tx) => deleteExpense(tx, user.id, id));
    return done();
  } catch {
    return failure("Couldn't remove the entry. Try again.");
  }
}

export async function saveGoalAction(input: {
  id?: string | null;
  name: string;
  mode: "amount" | "percent";
  value: string;
  target: string;
  balance: string;
  annual_return: string;
}): Promise<ActionResult> {
  try {
    const { user, profile } = await requireUserForAction();
    const parsed = goalInput.safeParse({ ...input, currency: profile.currency });
    if (!parsed.success) return failure("Please fix the highlighted fields.", fieldErrors(parsed.error));
    const ok = await withUser(user.id, (tx) => saveGoal(tx, user.id, optionalId(input.id), parsed.data));
    if (!ok) return failure("You already have a goal with that name.", { name: "Pick a different name" });
    return done();
  } catch (err) {
    console.error("saveGoal failed", (err as Error).message);
    return failure("Couldn't save the goal. Try again.");
  }
}

export async function deleteGoalAction(id: string): Promise<ActionResult> {
  try {
    const { user } = await requireUserForAction();
    if (!UUID.test(id)) return failure("Goal not found.");
    await withUser(user.id, (tx) => deleteGoal(tx, user.id, id));
    return done();
  } catch {
    return failure("Couldn't remove the goal. Try again.");
  }
}

export async function setAutoLimitsAction(on: boolean): Promise<ActionResult> {
  try {
    const { user } = await requireUserForAction();
    await withUser(user.id, (tx) => setAutoLimits(tx, user.id, on === true));
    return done();
  } catch {
    return failure("Couldn't change that setting. Try again.");
  }
}

export interface QuickAddData {
  categories: QuickCategory[];
  past: PastExpense[];
  today: string;
  minuteNow: number;
  currency: string;
}

/** Everything the quick-add sheet needs to make smart suggestions. Loaded when the sheet opens. */
export async function quickAddDataAction(): Promise<ActionResult<{ data: QuickAddData }>> {
  try {
    const { user, profile } = await requireUserForAction();
    const { categories, past } = await withUser(user.id, async (tx) => ({
      categories: (await listCategories(tx, user.id)).map((c) => ({ id: c.id, name: c.name })),
      past: await listRecentForQuickAdd(tx, user.id, profile.time_zone, profile.currency),
    }));
    const now = new Date();
    return { ok: true, data: { categories, past, today: todayIn(profile.time_zone, now), minuteNow: localMinutesIn(profile.time_zone, now), currency: profile.currency } };
  } catch (err) {
    console.error("quickAddData failed", (err as Error).message);
    return failure("Couldn't load your categories.");
  }
}

/** Log one expense from the quick-add sheet. Returns its id so the toast can undo it. */
export async function quickLogAction(input: { amount: string; category_id: string | null; spent_on: string; note: string }): Promise<ActionResult<{ id: string }>> {
  try {
    const { user, profile } = await requireUserForAction();
    const parsed = expenseInput.safeParse({ ...input, category_id: optionalId(input.category_id), currency: profile.currency });
    if (!parsed.success) return failure("Enter an amount like 23.50.", fieldErrors(parsed.error));
    if (parsed.data.spent_on > todayIn(profile.time_zone)) return failure("That date is in the future.");
    const id = await withUser(user.id, (tx) => addExpense(tx, user.id, parsed.data));
    revalidatePath("/", "layout");
    return { ok: true, id };
  } catch (err) {
    console.error("quickLog failed", (err as Error).message);
    return failure("Couldn't log that. Try again.");
  }
}

// ---------------------------------------------------------------------------
// Statement import
// ---------------------------------------------------------------------------

export interface ImportContextData {
  categories: QuickCategory[];
  existing: ImportContext["existing"];
  bills: ImportContext["bills"];
  incomes: ImportContext["incomes"];
  past: PastExpense[];
  today: string;
}

/** What a statement covering from..to gets checked against. The statement itself never comes here. */
export async function importContextAction(from: string, to: string): Promise<ActionResult<{ data: ImportContextData }>> {
  try {
    const { user, profile } = await requireUserForAction();
    if (!isLocalDate(from) || !isLocalDate(to) || from > to) return failure("Those dates don't look right.");
    const today = todayIn(profile.time_zone);
    const { categories, ctx } = await withUser(user.id, async (tx) => ({
      categories: (await listCategories(tx, user.id)).map((c) => ({ id: c.id, name: c.name })),
      ctx: await importContext(tx, user.id, from, to, profile.currency),
    }));
    const past = ctx.notes.map((n) => ({ note: n.note, category_id: n.category_id, amount_minor: 0, minute_of_day: 0 }));
    return { ok: true, data: { categories, existing: ctx.existing, bills: ctx.bills, incomes: ctx.incomes, past, today } };
  } catch (err) {
    console.error("importContext failed", (err as Error).message);
    return failure("Couldn't load your budget to check the statement against.");
  }
}

const MAX_IMPORT_ROWS = 2000;

/**
 * Save what the user kept, all or nothing: purchases as spending, and ticked money in as one-time
 * income. Notes and names never keep long digit runs (card or account numbers), and a category
 * that isn't the user's becomes Uncategorized.
 */
export async function importExpensesAction(
  rows: { amount_minor: number; category_id: string | null; spent_on: string; note: string | null }[],
  income: { name: string; amount_minor: number; date: string }[] = [],
): Promise<ActionResult<{ ids: string[]; incomeIds: string[] }>> {
  try {
    const { user, profile } = await requireUserForAction();
    if (!Array.isArray(rows) || !Array.isArray(income) || rows.length + income.length === 0) return failure("Pick at least one line to add.");
    if (rows.length + income.length > MAX_IMPORT_ROWS) return failure(`That's more than ${MAX_IMPORT_ROWS} lines. Import one statement at a time.`);
    const today = todayIn(profile.time_zone);
    const okAmount = (n: number) => Number.isSafeInteger(n) && n > 0 && n <= 100000000000;
    const scrub = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\d{5,}/g, "").replace(/\s+/g, " ").trim().slice(0, max) : "");
    const clean: ImportRowInput[] = [];
    for (const r of rows) {
      const amount = Number(r?.amount_minor);
      if (!okAmount(amount)) return failure("One of the amounts doesn't look right.");
      if (!isLocalDate(r.spent_on) || r.spent_on > today) return failure("One of the dates is in the future.");
      clean.push({ amount_minor: amount, category_id: optionalId(r.category_id), spent_on: r.spent_on, note: scrub(r.note, 200) || null });
    }
    const cleanIncome: { name: string; amount_minor: number; date: string }[] = [];
    for (const r of income) {
      const amount = Number(r?.amount_minor);
      if (!okAmount(amount)) return failure("One of the amounts doesn't look right.");
      if (!isLocalDate(r.date) || r.date > today) return failure("One of the dates is in the future.");
      cleanIncome.push({ name: scrub(r.name, 80) || "Money in", amount_minor: amount, date: r.date });
    }
    const { ids, incomeIds } = await withUser(user.id, async (tx) => {
      const mine = new Set((await listCategories(tx, user.id)).map((c) => c.id));
      return {
        ids: await addExpenses(
          tx,
          user.id,
          profile.currency,
          clean.map((r) => ({ ...r, category_id: r.category_id && mine.has(r.category_id) ? r.category_id : null })),
        ),
        incomeIds: await addOneTimeIncomes(tx, user.id, profile.currency, cleanIncome),
      };
    });
    revalidatePath("/", "layout");
    return { ok: true, ids, incomeIds };
  } catch (err) {
    console.error("importExpenses failed", (err as Error).message);
    return failure("Couldn't save the import. Nothing was added. Try again.");
  }
}

/** Take a whole import back out (the Undo on the done screen). */
export async function undoImportAction(ids: string[], incomeIds: string[] = []): Promise<ActionResult<{ removed: number }>> {
  try {
    const { user } = await requireUserForAction();
    const only = (list: unknown) => (Array.isArray(list) ? list.filter((id): id is string => typeof id === "string" && UUID.test(id)).slice(0, MAX_IMPORT_ROWS) : []);
    const removed = await withUser(user.id, async (tx) => (await deleteExpenses(tx, user.id, only(ids))) + (await deleteIncomeSources(tx, user.id, only(incomeIds))));
    revalidatePath("/", "layout");
    return { ok: true, removed };
  } catch {
    return failure("Couldn't undo the import. Try again.");
  }
}
