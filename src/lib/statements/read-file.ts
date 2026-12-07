"use client";

import { parsePdfStatement, parseStatementText, type ParsedStatement, type PdfLine } from "@/lib/domain/statement-parse";

/**
 * Read a statement file in the browser. Nothing is uploaded: CSV and QFX are read as text, and
 * PDFs through pdf.js's text layer (the same line grouping Norfleet Tax Desk uses).
 */

export class StatementReadError extends Error {}

/** UTF-8, UTF-16, or the Windows-1252 some older Canadian bank exports still use. */
export function decodeText(bytes: Uint8Array): string {
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) {
    return new TextDecoder(bytes[0] === 0xff ? "utf-16le" : "utf-16be").decode(bytes).replaceAll("\0", "");
  }
  const utf8 = new TextDecoder("utf-8").decode(bytes);
  if (!utf8.includes("�")) return utf8.replace(/^﻿/, "").replaceAll("\0", "");
  return new TextDecoder("windows-1252").decode(bytes).replace(/^﻿/, "").replaceAll("\0", "");
}

async function pdfLines(bytes: Uint8Array): Promise<PdfLine[]> {
  const pdfjs = await import("pdfjs-dist");
  pdfjs.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url).toString();
  let doc;
  try {
    doc = await pdfjs.getDocument({ data: bytes.slice() }).promise;
  } catch (err) {
    if ((err as Error).name === "PasswordException") throw new StatementReadError("This PDF has a password. Save it without one, or download the CSV instead.");
    throw new StatementReadError("Billy couldn't open this PDF.");
  }
  const out: PdfLine[] = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    const lines = new Map<number, PdfLine["runs"]>();
    for (const item of content.items) {
      if (!("str" in item) || !item.str.trim()) continue;
      const y = Math.round(item.transform[5] as number);
      const key = [...lines.keys()].find((k) => Math.abs(k - y) <= 2) ?? y;
      lines.set(key, [...(lines.get(key) ?? []), { s: item.str.replaceAll("\0", ""), x: item.transform[4] as number, w: item.width }]);
    }
    for (const [y, runs] of [...lines.entries()].sort((a, b) => b[0] - a[0])) out.push({ page: p, y, runs: mergeRuns(runs.sort((a, b) => a.x - b.x)) });
  }
  await doc.cleanup?.();
  return out;
}

/** Join runs separated by a normal word gap so "ADOBE" + "STOCK" stay one cell, while column gaps stay separate. */
function mergeRuns(runs: PdfLine["runs"]): PdfLine["runs"] {
  const out: PdfLine["runs"] = [];
  for (const r of runs) {
    const last = out[out.length - 1];
    if (last && r.x - (last.x + last.w) < 6) {
      last.s = `${last.s} ${r.s}`.replace(/\s+/g, " ");
      last.w = r.x + r.w - last.x;
    } else out.push({ ...r });
  }
  return out;
}

export async function readStatementFile(file: File): Promise<ParsedStatement> {
  if (file.size > 25 * 1024 * 1024) throw new StatementReadError("That file is over 25 MB. Is it the right one?");
  const bytes = new Uint8Array(await file.arrayBuffer());
  const isPdf = /\.pdf$/i.test(file.name) || (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46);
  if (isPdf) {
    const lines = await pdfLines(bytes);
    if (lines.length === 0) throw new StatementReadError("This PDF is a scan with no text in it. Download the statement from your bank's website instead.");
    return parsePdfStatement(lines);
  }
  if (/\.(xlsx?|numbers)$/i.test(file.name)) throw new StatementReadError("Billy reads CSV, PDF and QFX. Download the CSV version from your bank.");
  return parseStatementText(file.name, decodeText(bytes));
}
