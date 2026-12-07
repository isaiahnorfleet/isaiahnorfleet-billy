import type { Metadata } from "next";
import Link from "next/link";
import { ChevronLeft } from "lucide-react";
import { StatementImport } from "@/components/app/StatementImport";
import { pageContext } from "@/lib/server/context";

export const metadata: Metadata = { title: "Import a statement" };

export default async function ImportStatementPage() {
  const ctx = await pageContext();
  return (
    <div className="space-y-5">
      <div>
        <Link href="/budget" className="-ml-1 inline-flex items-center gap-1 text-sm font-semibold text-muted hover:text-ivory">
          <ChevronLeft size={16} aria-hidden /> Budget
        </Link>
        <h1 className="mt-1 font-display text-3xl font-extrabold sm:text-4xl">Import a statement</h1>
      </div>
      <StatementImport currency={ctx.profile.currency} />
    </div>
  );
}
