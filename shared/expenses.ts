// The Expenses page: every expense line in a date range in one table, with entries that look like
// the same purchase entered twice flagged, so a Supervisor can check before (or after) approving.

import type { Book } from "./types";

export interface ExpenseRow {
  entryId: number;
  lineNo: number;
  date: string;
  /** Form name, e.g. "#12 Purchase – Paid", or "Daily report". */
  form: string;
  status: string;
  book: Book;
  profitCenter: string | null;
  supplier: string | null;
  accountCode: string;
  accountName: string;
  /** What was bought (the line's description). */
  item: string | null;
  quantity: number | null;
  unit: string | null;
  unitPrice: number | null;
  cents: number;
  /** OR / invoice / reference number on the entry. */
  reference: string | null;
  enteredBy: string;
  attachments: { path: string; name: string }[];
  dailyReportId: number | null;
  /** Other entries that look like the same purchase, and why. */
  duplicates?: { entryId: number; why: string }[];
}

export interface ExpensesSummary {
  from: string;
  to: string;
  rows: ExpenseRow[];
  truncated: boolean;
}

/** Days apart for "same supplier, same amount" to count as a possible double entry. */
export const DUPLICATE_WINDOW_DAYS = 3;

const norm = (s: string | null | undefined) => (s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const refKey = (s: string | null | undefined) => (s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "").replace(/^(or|si|inv|invoice|receipt|ref|no)+/, "");
const days = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;

/**
 * Flags entries that look like the same purchase entered twice. Two different entries match when:
 * - they have the same receipt / invoice number (and, when both name one, the same supplier); or
 * - the same supplier and the same expense total, within DUPLICATE_WINDOW_DAYS days; or
 * - an expense line with the same account, amount and date (e.g. on a daily report and a form).
 * Returns the rows with `duplicates` set on every line of a flagged entry.
 */
export function flagDuplicates(rows: ExpenseRow[]): ExpenseRow[] {
  type E = { id: number; date: string; supplier: string; ref: string; cents: number };
  const entries = new Map<number, E>();
  for (const r of rows) {
    const e = entries.get(r.entryId) ?? { id: r.entryId, date: r.date, supplier: norm(r.supplier), ref: refKey(r.reference), cents: 0 };
    e.cents += r.cents;
    if (!e.supplier && r.supplier) e.supplier = norm(r.supplier);
    entries.set(r.entryId, e);
  }
  const found = new Map<number, Map<number, string>>();
  const add = (a: number, b: number, why: string) => {
    for (const [x, y] of [[a, b], [b, a]]) {
      const m = found.get(x) ?? new Map<number, string>();
      if (!m.has(y)) m.set(y, why);
      found.set(x, m);
    }
  };
  const list = [...entries.values()].sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i];
      const b = list[j];
      if (a.ref.length >= 3 && a.ref === b.ref && (!a.supplier || !b.supplier || a.supplier === b.supplier)) add(a.id, b.id, "same receipt / invoice number");
      else if (a.supplier && a.supplier === b.supplier && a.cents === b.cents && a.cents > 0 && days(a.date, b.date) <= DUPLICATE_WINDOW_DAYS)
        add(a.id, b.id, a.date === b.date ? "same supplier and amount, same day" : "same supplier and amount, within a few days");
    }
  }
  const byKey = new Map<string, number[]>();
  for (const r of rows) {
    if (r.cents <= 0) continue;
    const k = `${r.date}|${r.accountCode}|${r.cents}`;
    const ids = byKey.get(k) ?? [];
    if (!ids.includes(r.entryId)) ids.push(r.entryId);
    byKey.set(k, ids);
  }
  for (const ids of byKey.values()) for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) add(ids[i], ids[j], "same account and amount, same day");
  return rows.map((r) => {
    const m = found.get(r.entryId);
    return m ? { ...r, duplicates: [...m].map(([entryId, why]) => ({ entryId, why })).sort((a, b) => a.entryId - b.entryId) } : r;
  });
}
