"use client";

import { createElement, useMemo, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeftRight, Check, ChevronDown, FileText, Lock, RotateCcw, Upload } from "lucide-react";
import { importContextAction, importExpensesAction, undoImportAction, type ImportContextData } from "@/app/actions/budget";
import { AnimatedBilly } from "@/components/billy/AnimatedBilly";
import { iconFor } from "@/components/app/SpendingCharts";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { Dialog } from "@/components/ui/Dialog";
import { formatDateLabel, startOfMonth } from "@/lib/domain/dates";
import { formatMoney } from "@/lib/domain/money";
import { buildMemory } from "@/lib/domain/quick-add";
import type { ParsedStatement } from "@/lib/domain/statement-parse";
import { buildReview, flipDirections, groupReview, incomeEntries, mergeStatements, type ReviewGroup, type ReviewRow } from "@/lib/domain/statement-review";
import { readStatementFile, StatementReadError } from "@/lib/statements/read-file";

interface LoadedFile {
  name: string;
  parsed: ParsedStatement | null;
  error: string | null;
  flipped: boolean;
}

type Stage = { kind: "pick" } | { kind: "reading" } | { kind: "review" } | { kind: "done"; ids: string[]; incomeIds: string[]; count: number; total: number; income: number; month: string };

const SKIP_REASON: Record<string, string> = {
  logged: "You already logged these by hand. Same amount within a few days.",
  bill: "These look like bills Billy tracks. Bills already count in your budget, so adding them would count them twice.",
  transfer: "Moving your own money around: card payments, transfers, e-Transfers and cash withdrawals. Tick an e-Transfer if it paid for something, like rent split with a friend.",
  in: "Pay, sales, refunds and other money coming in. Tick what you want counted as income, like Square sales, and Billy adds it to your Income list, one line per source each month. Leave refunds and money moved from your own accounts unticked.",
  income: "Already on your Income list, so they're counted.",
  future: "Dated after today. Pending lines can come in next time.",
};

const fmtDate = (d: string) => formatDateLabel(d, { month: "short", day: "numeric" });

export function StatementImport({ currency }: { currency: string }) {
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);
  const [stage, setStage] = useState<Stage>({ kind: "pick" });
  const [files, setFiles] = useState<LoadedFile[]>([]);
  const [ctx, setCtx] = useState<ImportContextData | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The user's choices on top of Billy's suggestions, by row key.
  const [included, setIncluded] = useState<Record<string, boolean>>({});
  const [categoryOf, setCategoryOf] = useState<Record<string, string | null>>({});
  const [picking, setPicking] = useState<ReviewRow | null>(null);
  const [saving, startSaving] = useTransition();
  const money = (m: number) => formatMoney(m, currency);

  async function onFiles(list: FileList | null) {
    if (!list || list.length === 0) return;
    setError(null);
    setStage({ kind: "reading" });
    const loaded: LoadedFile[] = [];
    for (const f of Array.from(list)) {
      try {
        const parsed = await readStatementFile(f);
        loaded.push({ name: f.name, parsed, error: parsed.txns.length === 0 ? "Billy couldn't find any transactions in this file." : null, flipped: false });
      } catch (err) {
        loaded.push({ name: f.name, parsed: null, error: err instanceof StatementReadError ? err.message : "Billy couldn't read this file.", flipped: false });
      }
    }
    const all = loaded.flatMap((f) => f.parsed?.txns ?? []);
    if (all.length === 0) {
      setFiles(loaded);
      setStage({ kind: "pick" });
      setError(loaded.map((f) => `${f.name}: ${f.error}`).join(" "));
      return;
    }
    const dates = all.map((t) => t.date).sort();
    const res = await importContextAction(dates[0], dates[dates.length - 1]);
    if (!res.ok) {
      setStage({ kind: "pick" });
      setError(res.error);
      return;
    }
    setFiles(loaded);
    setCtx(res.data);
    setIncluded({});
    setCategoryOf({});
    setStage({ kind: "review" });
    window.scrollTo({ top: 0 });
  }

  const baseRows = useMemo(() => {
    if (!ctx) return [];
    const txns = mergeStatements(files.map((f) => (f.parsed ? (f.flipped ? flipDirections(f.parsed.txns) : f.parsed.txns) : [])));
    return buildReview({ txns, categories: ctx.categories, memory: buildMemory(ctx.past), existing: ctx.existing, bills: ctx.bills, incomes: ctx.incomes, today: ctx.today });
  }, [ctx, files]);

  const rows = useMemo(
    () =>
      baseRows.map((r) => ({
        ...r,
        include: included[r.key] ?? r.include,
        category_id: r.key in categoryOf ? categoryOf[r.key] : r.category_id,
      })),
    [baseRows, included, categoryOf],
  );
  const groups = useMemo(() => groupReview(rows, ctx?.categories ?? []), [rows, ctx]);
  // Ticked purchases (and transfers the user chose) are spending; ticked money in is income.
  const chosen = rows.filter((r) => r.include && r.kind !== "in");
  const chosenTotal = chosen.reduce((n, r) => n + r.amount_minor, 0);
  const income = incomeEntries(rows);
  const incomeTotal = income.reduce((n, e) => n + e.amount_minor, 0);
  const spendRows = rows.filter((r) => r.kind === "spend" && !r.match);
  const leftOut = rows.length - spendRows.length;

  const toggle = (keys: string[], on: boolean) => setIncluded((prev) => ({ ...prev, ...Object.fromEntries(keys.map((k) => [k, on])) }));

  function setCategory(row: ReviewRow, id: string | null, sameStore: boolean) {
    const keys = sameStore && row.merchantKey ? rows.filter((r) => r.merchantKey === row.merchantKey).map((r) => r.key) : [row.key];
    setCategoryOf((prev) => ({ ...prev, ...Object.fromEntries(keys.map((k) => [k, id])) }));
    setPicking(null);
  }

  function save() {
    setError(null);
    startSaving(async () => {
      const res = await importExpensesAction(
        chosen.map((r) => ({ amount_minor: r.amount_minor, category_id: r.category_id, spent_on: r.date, note: r.merchant || null })),
        income.map((e) => ({ name: e.name, amount_minor: e.amount_minor, date: e.date })),
      );
      if (!res.ok) {
        setError(res.error);
        return;
      }
      const latest = [...chosen.map((r) => r.date), ...income.map((e) => e.date)].sort().at(-1)!;
      setStage({ kind: "done", ids: res.ids, incomeIds: res.incomeIds, count: chosen.length, total: chosenTotal, income: incomeTotal, month: startOfMonth(latest).slice(0, 7) });
      window.scrollTo({ top: 0 });
      router.refresh();
    });
  }

  function undo(ids: string[], incomeIds: string[]) {
    startSaving(async () => {
      const res = await undoImportAction(ids, incomeIds);
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setStage({ kind: "review" });
      router.refresh();
    });
  }

  const fileInput = (
    <input
      ref={inputRef}
      type="file"
      accept=".csv,.pdf,.qfx,.ofx,.qbo,.txt,text/csv,application/pdf"
      multiple
      className="sr-only"
      aria-label="Choose statement files"
      onChange={(e) => {
        onFiles(e.target.files);
        e.target.value = "";
      }}
      data-testid="statement-input"
    />
  );

  if (stage.kind === "pick" || stage.kind === "reading") {
    const reading = stage.kind === "reading";
    return (
      <div className="space-y-4">
        <section className="relative overflow-hidden rounded-[1.5rem] bg-lime p-5 text-ink sm:p-7">
          <div className="flex items-center gap-3">
            <div className="min-w-0 flex-1">
              <h2 className="font-display text-[1.6rem] leading-[1.05] font-extrabold sm:text-4xl">Behind on logging?</h2>
              <p className="mt-2 text-[15px] font-medium">Hand me your bank statement. I&apos;ll sort every purchase into your categories and skip what&apos;s already counted. You check it before anything saves.</p>
            </div>
            <div className="-mr-2 shrink-0 [--billy-ink:#1b2612]">
              <AnimatedBilly mood={reading ? "heads_up" : "neutral"} size={100} />
            </div>
          </div>
        </section>

        <Card className="p-5">
          {fileInput}
          <button
            type="button"
            onClick={() => inputRef.current?.click()}
            disabled={reading}
            className="flex w-full flex-col items-center gap-2 rounded-[var(--radius-card)] border-2 border-dashed border-line px-4 py-8 text-center hover:border-lime/60 hover:bg-ivory/5 disabled:opacity-60"
          >
            <span className="flex h-12 w-12 items-center justify-center rounded-full bg-lime/15 text-lime">
              <Upload size={22} aria-hidden />
            </span>
            <span className="font-bold">{reading ? "Reading your statement…" : "Choose statement files"}</span>
            <span className="text-sm text-muted">PDF, CSV or QFX. Pick a few at once if you&apos;re a couple of months behind.</span>
          </button>
          {error && (
            <p className="mt-3 text-sm text-peach" role="alert">
              {error}
            </p>
          )}
          <p className="mt-4 flex items-start gap-2 text-sm text-muted">
            <Lock size={16} className="mt-0.5 shrink-0" aria-hidden />
            Your statement is read on this device and never uploaded. Billy only saves the purchases you keep: date, store and amount.
          </p>
        </Card>

        <details className="group rounded-[var(--radius-card)] border border-line bg-panel">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-3 p-4 font-semibold">
            Where do I get my statement?
            <ChevronDown size={18} className="text-muted transition-transform group-open:rotate-180" aria-hidden />
          </summary>
          <ul className="space-y-2.5 px-4 pb-4 text-sm text-muted">
            <li>
              <span className="font-semibold text-ivory">RBC:</span> Online Banking, open the account, Statements, then download the PDF. For a CSV: Account Services, Download Transactions.
            </li>
            <li>
              <span className="font-semibold text-ivory">CIBC:</span> open the chequing or credit card account, then Download Transactions (CSV), or eStatements for the PDF.
            </li>
            <li>
              <span className="font-semibold text-ivory">Square Card:</span> Square Dashboard, Banking, Square Card, Statements, then download the PDF.
            </li>
            <li>Any other bank: look for Statements or Download Transactions. PDF statements work best when they come straight from the bank, not a photo or scan.</li>
          </ul>
        </details>
      </div>
    );
  }

  if (stage.kind === "done") {
    return (
      <div className="space-y-4">
        <section className="relative overflow-hidden rounded-[1.5rem] bg-lime p-5 text-ink sm:p-7" data-testid="import-done">
          <div className="flex items-center gap-3">
            <div className="min-w-0 flex-1">
              <h2 className="font-display text-[1.75rem] leading-[1.05] font-extrabold sm:text-4xl">All caught up.</h2>
              <p className="mt-2 text-[15px] font-medium">
                {stage.count > 0 && `Added ${stage.count} ${stage.count === 1 ? "purchase" : "purchases"} worth ${money(stage.total)}. `}
                {stage.income > 0 && `Counted ${money(stage.income)} of income. `}
                Your budget and charts are up to date.
              </p>
            </div>
            <div className="-mr-2 shrink-0 [--billy-ink:#1b2612]">
              <AnimatedBilly mood="celebrating" animation="victory-scream" size={110} />
            </div>
          </div>
        </section>
        <div className="flex flex-wrap gap-2">
          <Link href={`/budget?month=${stage.month}`} className="inline-flex h-11 items-center rounded-[var(--radius-control)] bg-lime px-4 font-semibold text-ink hover:bg-lime-press">
            See your budget
          </Link>
          <Button variant="secondary" onClick={() => undo(stage.ids, stage.incomeIds)} disabled={saving}>
            <RotateCcw size={16} aria-hidden /> Undo this import
          </Button>
          <Button variant="ghost" onClick={() => setStage({ kind: "pick" })}>
            Import another
          </Button>
        </div>
        {error && (
          <p className="text-sm text-peach" role="alert">
            {error}
          </p>
        )}
      </div>
    );
  }

  // Review
  const dates = rows.map((r) => r.date).sort();
  const unreadable = files.reduce((n, f) => n + (f.parsed?.skipped ?? 0), 0);
  return (
    <div className="space-y-5">
      {fileInput}
      <Card className="p-4 sm:p-5">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <p className="font-display text-2xl font-extrabold" data-testid="import-found">
              {spendRows.length} {spendRows.length === 1 ? "purchase" : "purchases"} found
            </p>
            <p className="mt-0.5 text-sm text-muted">
              {dates.length > 0 && `${fmtDate(dates[0])} to ${formatDateLabel(dates[dates.length - 1], { month: "short", day: "numeric", year: "numeric" })}. `}
              {leftOut > 0 && `${leftOut} other ${leftOut === 1 ? "line is" : "lines are"} left out below.`}
            </p>
          </div>
          <AnimatedBilly mood="all_clear" size={64} className="-my-2 shrink-0" />
        </div>
        <ul className="mt-3 space-y-1.5 border-t border-line pt-3 text-sm">
          {files.map((f) => (
            <li key={f.name} className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <FileText size={15} className="shrink-0 text-muted" aria-hidden />
              <span className="min-w-0 truncate font-semibold">{f.name}</span>
              {f.parsed ? (
                <span className="text-muted">
                  {f.parsed.txns.length} lines{f.parsed.skipped > 0 ? `, ${f.parsed.skipped} unreadable` : ""}
                </span>
              ) : (
                <span className="text-peach">{f.error}</span>
              )}
              {f.parsed?.signGuessed && (
                <button
                  type="button"
                  onClick={() => setFiles((prev) => prev.map((x) => (x.name === f.name ? { ...x, flipped: !x.flipped } : x)))}
                  className="inline-flex items-center gap-1 rounded-full border border-line px-2.5 py-0.5 text-xs font-semibold text-muted hover:text-ivory"
                >
                  <ArrowLeftRight size={12} aria-hidden /> Purchases look like money in? Flip
                </button>
              )}
            </li>
          ))}
        </ul>
        {unreadable > 0 && <p className="mt-2 text-xs text-muted">Unreadable lines are ones Billy couldn&apos;t be sure about (no clear amount or direction). Add those with the + button if they matter.</p>}
        <button type="button" onClick={() => inputRef.current?.click()} className="mt-3 text-sm font-semibold text-lime hover:underline">
          Choose different files
        </button>
      </Card>

      {groups.spend.map((g) => (
        <GroupCard key={g.id} group={g} currency={currency} onToggle={toggle} onPick={setPicking} categories={ctx?.categories ?? []} />
      ))}

      {groups.skipped.length > 0 && (
        <section aria-labelledby="left-out-title" className="space-y-3">
          <h2 id="left-out-title" className="text-lg font-bold">
            Left out
          </h2>
          {groups.skipped.map((g) => (
            <GroupCard key={g.id} group={g} currency={currency} onToggle={toggle} onPick={setPicking} categories={ctx?.categories ?? []} reason={SKIP_REASON[g.id]} collapsed />
          ))}
        </section>
      )}

      <div className="sticky bottom-[calc(4.75rem+var(--safe-bottom))] z-20 -mx-1 lg:bottom-6">
        <div className="rounded-[var(--radius-card)] border border-line bg-panel-2/95 p-3 shadow-[0_10px_30px_rgba(0,0,0,0.45)] backdrop-blur">
          {error && (
            <p className="mb-2 text-sm text-peach" role="alert">
              {error}
            </p>
          )}
          <Button className="w-full" size="lg" onClick={save} disabled={saving || chosen.length + income.length === 0} data-testid="import-save">
            <Check size={18} aria-hidden />
            {saving ? "Adding…" : saveLabel(chosen.length, chosenTotal, incomeTotal, money)}
          </Button>
        </div>
      </div>

      <CategoryPicker currency={currency} row={picking} rows={rows} categories={ctx?.categories ?? []} onClose={() => setPicking(null)} onPick={setCategory} />
    </div>
  );
}

function saveLabel(count: number, spend: number, income: number, money: (m: number) => string): string {
  if (count === 0 && income === 0) return "Nothing ticked";
  if (income === 0) return `Add ${count} to Billy · ${money(spend)}`;
  if (count === 0) return `Add ${money(income)} of income`;
  return `Add ${count} · ${money(spend)} + ${money(income)} in`;
}

/** A category's picture, guessed from its name (same as the spending charts). */
function NameIcon({ name, size }: { name: string; size: number }) {
  return createElement(iconFor(name), { size, className: "shrink-0", "aria-hidden": true });
}

function GroupCard({
  group,
  currency,
  categories,
  onToggle,
  onPick,
  reason,
  collapsed = false,
}: {
  group: ReviewGroup;
  currency: string;
  categories: { id: string; name: string }[];
  onToggle: (keys: string[], on: boolean) => void;
  onPick: (row: ReviewRow) => void;
  reason?: string;
  collapsed?: boolean;
}) {
  const [open, setOpen] = useState(!collapsed);
  const ticked = group.rows.filter((r) => r.include).length;
  const all = ticked === group.rows.length;
  const names = new Map(categories.map((c) => [c.id, c.name]));
  const needsCat = group.id === "none";
  return (
    <section className="overflow-hidden rounded-[var(--radius-card)] border border-line bg-panel" data-testid={`group-${group.id}`}>
      <div className="flex items-center gap-3 p-4">
        <span className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${needsCat ? "bg-amber/15 text-amber" : collapsed ? "bg-ivory/5 text-muted" : "bg-lime/12 text-lime"}`} aria-hidden>
          <NameIcon name={group.title} size={19} />
        </span>
        <button type="button" onClick={() => setOpen((o) => !o)} className="min-w-0 flex-1 text-left" aria-expanded={open}>
          <span className="block truncate font-bold">{group.title}</span>
          <span className="block text-sm text-muted">
            {group.rows.length} · {formatMoney(group.total_minor, currency)}
            {collapsed && ticked > 0 ? ` · ${ticked} ticked` : ""}
          </span>
        </button>
        <label className="flex h-10 items-center gap-2 text-sm font-semibold text-muted">
          <span className="sr-only sm:not-sr-only">All</span>
          <input type="checkbox" className="h-5 w-5 accent-[var(--color-lime)]" checked={all} onChange={(e) => onToggle(group.rows.map((r) => r.key), e.target.checked)} aria-label={`Tick all in ${group.title}`} />
        </label>
        <button type="button" onClick={() => setOpen((o) => !o)} className="-mr-1 p-1 text-muted" aria-label={open ? "Hide lines" : "Show lines"}>
          <ChevronDown size={18} className={`transition-transform ${open ? "rotate-180" : ""}`} aria-hidden />
        </button>
      </div>
      {open && (
        <>
          {reason && <p className="border-t border-line px-4 py-3 text-sm text-muted">{reason}</p>}
          {needsCat && <p className="border-t border-line px-4 py-3 text-sm text-muted">Billy didn&apos;t recognize these stores. Tap one to pick a category, and Billy remembers it next time.</p>}
          <ul className="divide-y divide-line border-t border-line">
            {group.rows.map((r) => (
              <li key={r.key} className={`flex items-center gap-3 px-4 py-3 ${r.include ? "" : "opacity-70"}`}>
                <input type="checkbox" className="h-5 w-5 shrink-0 accent-[var(--color-lime)]" checked={r.include} onChange={(e) => onToggle([r.key], e.target.checked)} aria-label={`Add ${r.merchant} ${formatMoney(r.amount_minor, currency)}`} />
                <button type="button" onClick={() => (r.kind === "in" ? onToggle([r.key], !r.include) : onPick(r))} className="min-w-0 flex-1 text-left">
                  <span className="block truncate font-semibold">{r.merchant || r.description}</span>
                  <span className="block truncate text-xs text-muted">
                    {fmtDate(r.date)}
                    {r.match?.type === "logged" && ` · you logged ${r.match.note ? `“${r.match.note}”` : "it"} ${fmtDate(r.match.date)}`}
                    {r.match?.type === "bill" && ` · matches your ${r.match.name} bill`}
                    {!r.match && r.kind === "spend" && r.category_id && ` · ${names.get(r.category_id) ?? ""}${r.category_source === "remembered" ? " (you usually)" : ""}`}
                    {!r.match && r.kind === "spend" && !r.category_id && " · tap to pick a category"}
                    {r.kind === "transfer" && !r.match && r.include && ` · ${r.category_id ? names.get(r.category_id) : "tap for a category"}`}
                    {r.kind === "in" && !r.match && (r.include ? " · adds to income" : " · tick to count as income")}
                    {r.match?.type === "income" && ` · matches ${r.match.name} ${fmtDate(r.match.date)}`}
                  </span>
                </button>
                <span className="shrink-0 font-bold tabular">{formatMoney(r.amount_minor, currency)}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

function CategoryPicker({
  row,
  rows,
  categories,
  currency,
  onClose,
  onPick,
}: {
  currency: string;
  row: ReviewRow | null;
  rows: ReviewRow[];
  categories: { id: string; name: string }[];
  onClose: () => void;
  onPick: (row: ReviewRow, id: string | null, sameStore: boolean) => void;
}) {
  const [sameStore, setSameStore] = useState(true);
  const others = row && row.merchantKey ? rows.filter((r) => r.merchantKey === row.merchantKey).length - 1 : 0;
  return (
    <Dialog open={row !== null} onClose={onClose} title={row ? row.merchant || "Pick a category" : "Pick a category"}>
      {row && (
        <div className="space-y-4">
          <p className="text-sm text-muted">
            {formatDateLabel(row.date, { weekday: "short", month: "short", day: "numeric" })} · {formatMoney(row.amount_minor, currency)}
            <span className="mt-1 block break-words text-xs">On your statement: {row.description}</span>
          </p>
          <div className="grid grid-cols-2 gap-2">
            {categories.map((c) => {
              const on = row.category_id === c.id;
              return (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => onPick(row, c.id, sameStore)}
                  className={`flex min-h-12 items-center gap-2 rounded-xl border px-3 text-left text-sm font-semibold ${on ? "border-lime bg-lime/12 text-lime" : "border-line hover:bg-ivory/5"}`}
                >
                  <NameIcon name={c.name} size={16} />
                  <span className="min-w-0 truncate">{c.name}</span>
                </button>
              );
            })}
            <button type="button" onClick={() => onPick(row, null, sameStore)} className="flex min-h-12 items-center rounded-xl border border-line px-3 text-left text-sm font-semibold text-muted hover:bg-ivory/5">
              No category
            </button>
          </div>
          {others > 0 && (
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" className="h-5 w-5 accent-[var(--color-lime)]" checked={sameStore} onChange={(e) => setSameStore(e.target.checked)} />
              Also for the other {others} from {row.merchant}
            </label>
          )}
        </div>
      )}
    </Dialog>
  );
}
