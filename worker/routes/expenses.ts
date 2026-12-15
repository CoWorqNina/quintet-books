import { Hono } from "hono";
import { isExpenseAccount } from "../../shared/accounts";
import { flagDuplicates, type ExpenseRow, type ExpensesSummary } from "../../shared/expenses";
import { toCents } from "../../shared/money";
import { TEMPLATE_NAMES } from "../../shared/templates";
import type { Book } from "../../shared/types";
import { todayManila, viewsSubLedgers } from "../access";
import { getAccounts } from "../airtable";
import { badRequest, dbError, forbidden } from "../db";
import type { AppContext } from "../env";
import { getUserNames } from "../journal";
import { serviceClient } from "../supabase";

// Every expense line in a date range, in both books, for checking what was spent and catching
// purchases entered twice. Entries still waiting for approval are included (that's when a double
// entry is best caught); cancelled, rejected and reversed ones are left out.

export const expenses = new Hono<AppContext>();

const MAX_DAYS = 92;
const isDate = (d: unknown): d is string => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d));

type Line = { line_no: number; account_code: string; profit_center: string | null; debit: number; credit: number; party_id: string | null; party_name: string | null; quantity: number | null; unit: string | null; unit_price: number | null; memo: string | null };
type Entry = {
  id: number; kind: string; transaction_type: number | null; book: Book; entry_date: string; status: string; description: string | null; source_document: string | null;
  attachments: { path: string; name: string }[] | null; daily_report_id: number | null; reverses_entry_id: number | null; created_by: string; entry_lines: Line[];
};

expenses.get("/", async (c) => {
  if (!viewsSubLedgers(c.get("user"))) forbidden();
  const today = todayManila();
  const from = isDate(c.req.query("from")) ? c.req.query("from")! : `${today.slice(0, 7)}-01`;
  const to = isDate(c.req.query("to")) ? c.req.query("to")! : today;
  if (to < from) badRequest("The end date is before the start date.");
  if ((Date.parse(to) - Date.parse(from)) / 86_400_000 > MAX_DAYS) badRequest("Choose up to 3 months at a time.");

  const db = serviceClient(c.env);
  const accounts = await getAccounts(c.env);
  const expenseAccounts = new Map(accounts.filter(isExpenseAccount).map((a) => [a.code, a]));
  const codes = [...expenseAccounts.keys()];
  // Entries in the range with at least one expense line.
  const { data: hits, error: hitErr } = await db
    .from("entry_lines")
    .select("entry_id, entries!inner(entry_date, status, kind)")
    .in("account_code", codes.length ? codes : ["0000"])
    .gte("entries.entry_date", from)
    .lte("entries.entry_date", to)
    .not("entries.status", "in", "(Cancelled,Rejected)")
    .not("entries.kind", "in", "(Reversal,Closing,Opening)")
    .limit(10000);
  dbError(hitErr);
  const ids = [...new Set((hits ?? []).map((h) => Number(h.entry_id)))];
  const truncated = ids.length > 2000;
  const chunks: number[][] = [];
  for (let i = 0; i < Math.min(ids.length, 2000); i += 200) chunks.push(ids.slice(i, i + 200));
  const SELECT =
    "id, kind, transaction_type, book, entry_date, status, description, source_document, attachments, daily_report_id, reverses_entry_id, created_by, " +
    "entry_lines(line_no, account_code, profit_center, debit, credit, party_id, party_name, quantity, unit, unit_price, memo)";
  const [results, reversals, names] = await Promise.all([
    Promise.all(chunks.map((ch) => db.from("entries").select(SELECT).in("id", ch))),
    ids.length ? db.from("entries").select("reverses_entry_id").eq("status", "Approved").not("reverses_entry_id", "is", null).in("reverses_entry_id", ids.slice(0, 2000)) : Promise.resolve({ data: [], error: null }),
    getUserNames(db),
  ]);
  for (const r of results) dbError(r.error);
  dbError(reversals.error);
  const reversed = new Set((reversals.data ?? []).map((r) => Number(r.reverses_entry_id)));

  const rows: ExpenseRow[] = [];
  for (const e of results.flatMap((r) => (r.data ?? []) as unknown as Entry[])) {
    if (reversed.has(e.id)) continue;
    const lines = [...e.entry_lines].sort((a, b) => a.line_no - b.line_no);
    // The supplier: the line's own (a purchase can name one per line), else the entry's.
    const entrySupplier = lines.find((l) => l.party_id?.startsWith("rec"))?.party_name ?? lines.find((l) => l.party_name && !expenseAccounts.has(l.account_code))?.party_name ?? null;
    const form = e.daily_report_id ? "Daily report" : e.transaction_type ? `#${e.transaction_type} ${TEMPLATE_NAMES[e.transaction_type] ?? ""}`.trim() : e.kind;
    for (const l of lines) {
      const account = expenseAccounts.get(l.account_code);
      if (!account) continue;
      const cents = toCents(Number(l.debit)) - toCents(Number(l.credit));
      if (!cents) continue;
      rows.push({
        entryId: e.id,
        lineNo: l.line_no,
        date: e.entry_date,
        form,
        status: e.status,
        book: e.book,
        profitCenter: l.profit_center,
        supplier: (l.party_id?.startsWith("rec") ? l.party_name : null) ?? entrySupplier,
        accountCode: l.account_code,
        accountName: account.name,
        item: l.memo || e.description,
        quantity: l.quantity === null ? null : Number(l.quantity),
        unit: l.unit,
        unitPrice: l.unit_price === null ? null : Number(l.unit_price),
        cents,
        reference: e.source_document,
        enteredBy: names.get(e.created_by) ?? "Unknown",
        attachments: (e.attachments ?? []).map((a) => ({ path: a.path, name: a.name })),
        dailyReportId: e.daily_report_id,
      });
    }
  }
  rows.sort((a, b) => b.date.localeCompare(a.date) || b.entryId - a.entryId || a.lineNo - b.lineNo);
  const out: ExpensesSummary = { from, to, rows: flagDuplicates(rows), truncated };
  return c.json(out);
});
