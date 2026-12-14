import { Hono } from "hono";
import { REIMBURSEMENTS } from "../../shared/accounts";
import { billLabel } from "../../shared/ledger";
import { formatPeso } from "../../shared/money";
import { isMonth, monthLabel, recurringLines as recurringLinesFor, recurringMonths, type RecurringMovement, type RecurringPayment } from "../../shared/recurring";
import { isDueKey, setsDueDates, type PayableItem, type PayableKind, type PayablesSummary } from "../../shared/payables";
import type { Account } from "../../shared/types";
import { isOwner, todayManila, viewsSubLedgers } from "../access";
import { clearCache, createRecords, getAccounts, getParties, getRecurring, type RecurringFields, TABLES, updateRecord } from "../airtable";
import { badRequest, dbError, forbidden } from "../db";
import type { AppContext } from "../env";
import { loadOpenBills, OTHER_PAYABLES } from "../openBills";
import { getUserNames } from "../journal";
import { serviceClient } from "../supabase";

/** Other payables shown with no due date (balance only). */
const NOT_LOANS = new Set(["2250", "2260"]); // accrued interest is paid with the installment; owner loans aren't planned

export const payables = new Hono<AppContext>();

type Installment = { id: number; seq: number; due_date: string; principal: number; interest: number; paid: boolean };
type LoanReg = { id: number; name: string; lender_name: string; account_code: string; book: "Store" | "Commissary"; in_force: boolean; installments: Installment[] | null };

payables.get("/", async (c) => {
  if (!viewsSubLedgers(c.get("user"))) forbidden();
  return c.json(await loadPayables(c.env));
});

/** Everything owed today, item by item, with the payables already in an open payment request. */
export async function loadPayables(env: AppContext["Bindings"]): Promise<PayablesSummary> {
  const today = todayManila();
  const db = serviceClient(env);
  const accounts = new Map((await getAccounts(env)).map((a) => [a.code, a]));
  const name = (code: string) => accounts.get(code)?.name ?? code;
  const kindOf = (a: Account | undefined): PayableKind =>
    a?.code === "2100" ? "supplier" : a?.parentCode === "2190" ? "card" : a?.parentCode === "2160" ? "spaylater" : a?.parentCode === REIMBURSEMENTS ? "reimbursement" : "other";

  const cashCodes = [...accounts.values()].filter((a) => a.isCashAccount && !a.isHeader).map((a) => a.code);
  const loanCodes = [...accounts.values()].filter((a) => a.parentCode === "2200" && a.type === "Liability" && !NOT_LOANS.has(a.code)).map((a) => a.code);
  const recurringList = (await getRecurring(env)).filter((r) => r.active && isMonth(r.trackFrom));
  const [bills, regs, balances, movementsFor] = await Promise.all([
    loadOpenBills(env, today),
    db.rpc("registers_overview"),
    db.from("account_period_balances").select("book, account_code, debits, credits").in("account_code", [...cashCodes, ...loanCodes, ...OTHER_PAYABLES]),
    loadRecurringMovements(db, recurringList),
  ]);
  dbError(regs.error);
  dbError(balances.error);
  const bal = new Map<string, number>(); // book|code -> credit-positive centavos
  for (const r of balances.data ?? []) {
    const k = `${r.book}|${r.account_code}`;
    bal.set(k, (bal.get(k) ?? 0) + Math.round(Number(r.credits) * 100) - Math.round(Number(r.debits) * 100));
  }
  const items: PayableItem[] = [];
  const billAccounts = new Set([...OTHER_PAYABLES, ...loanCodes]);

  for (const b of bills) {
    const kind = loanCodes.includes(b.accountCode) ? "loan" : kindOf(accounts.get(b.accountCode));
    const isCardLike = kind === "card" || kind === "spaylater" || kind === "reimbursement";
    items.push({
      key: `bill:${b.lineId}`,
      kind,
      book: b.book,
      accountCode: b.accountCode,
      accountName: name(b.accountCode),
      payee: kind === "supplier" || (kind === "loan" && b.party) ? (b.party ?? "Supplier") : name(b.accountCode),
      label: billLabel(b),
      date: b.date,
      dueDate: b.dueDate,
      openCents: b.openCents,
      pendingCents: b.pendingCents,
      pay:
        kind === "supplier" && b.partyId
          ? { template: 14, values: { supplier: b.partyId, bill: String(b.lineId) } }
          : isCardLike
            ? { template: 18, values: { person: b.accountCode, bill: String(b.lineId) } }
            : // payroll, gov't contributions, accrued expenses, loans with no schedule: #44
              { template: 44, values: { payTo: b.party ?? name(b.accountCode), items: `bill:${b.lineId}:${(Math.max(0, b.openCents - b.pendingCents) / 100).toFixed(2)}` } },
    });
  }

  // Scheduled loans: each unpaid installment. Their accounts are left out of the unscheduled list.
  const scheduled = new Set<string>();
  for (const l of ((regs.data as { loans?: LoanReg[] })?.loans ?? []).filter((x) => x.in_force)) {
    scheduled.add(`${l.book}|${l.account_code}`);
    const rows = l.installments ?? [];
    for (const i of rows.filter((r) => !r.paid)) {
      items.push({
        key: `inst:${i.id}`,
        kind: "loan",
        book: l.book,
        accountCode: l.account_code,
        accountName: name(l.account_code),
        payee: l.lender_name,
        label: `${l.name} – installment ${i.seq} of ${rows.length}`,
        date: null,
        dueDate: i.due_date,
        openCents: Math.round((Number(i.principal) + Number(i.interest)) * 100),
        pendingCents: 0,
        pay: { template: 34, values: { loan: String(l.id) } },
      });
    }
  }
  // Loans with no schedule (on demand) and other payables: balance only.
  for (const [k, cents] of bal) {
    const [book, code] = k.split("|") as ["Store" | "Commissary", string];
    // Accounts ticked bill by bill (payroll, gov't, accrued, loans with no schedule) are in the bills above.
    if (cents <= 0 || cashCodes.includes(code) || scheduled.has(k) || billAccounts.has(code)) continue;
    const isLoan = loanCodes.includes(code);
    items.push({
      key: `acct:${k}`,
      kind: isLoan ? "loan" : "other",
      book,
      accountCode: code,
      accountName: name(code),
      payee: name(code).replace(/^Loans Payable – /, ""),
      label: isLoan ? "No schedule (on demand); add it to the Loan Tracker for a due date" : "Balance owed",
      date: null,
      dueDate: null,
      openCents: cents,
      pendingCents: 0,
    });
  }

  // Rent and other recurring payments: each month not yet covered by payments.
  const recurring = recurringList.map((payment) => ({ payment, months: recurringMonths(payment, movementsFor(payment), today) }));
  for (const { payment: r, months } of recurring) {
    for (const m of months.filter((x) => x.openCents + x.pendingCents > 0)) {
      items.push({
        key: `rent:${r.id}:${m.month}`,
        kind: "rent",
        book: r.book,
        accountCode: r.accountCode,
        accountName: name(r.accountCode),
        payee: r.payee || r.name,
        label: `${r.name} – ${monthLabel(m.month)}${m.paidCents ? ` (${formatPeso(m.paidCents)} paid)` : ""}`,
        date: null,
        dueDate: m.dueDate,
        openCents: m.amountCents - m.paidCents,
        pendingCents: m.pendingCents,
        pay: {
          template: 12,
          values: {
            ...(r.supplierId ? { supplier: r.supplierId } : {}),
            reference: `${r.name} ${monthLabel(m.month)}`,
            lines: JSON.stringify(recurringLinesFor(r, m.month, m.openCents)),
          },
        },
      });
    }
  }

  // Due dates set by hand (bills already come with theirs through party_lines).
  const { data: set, error: setErr } = await db.from("payable_due_dates").select("item_key, due_date");
  dbError(setErr);
  const setDue = new Map((set ?? []).map((d) => [d.item_key as string, d.due_date as string]));
  for (const i of items) {
    const d = setDue.get(i.key);
    if (d) Object.assign(i, { dueDate: d, dueDateSet: true });
  }

  const cashCents = [...bal].filter(([k]) => cashCodes.includes(k.split("|")[1])).reduce((s, [, v]) => s - v, 0);
  const requested = await openRequestItems(db);
  return { asOf: today, cashCents, items, recurring, requested };
}

// Set (or clear, dueDate null) the due date of one payable by hand.
payables.put("/due-date", async (c) => {
  const user = c.get("user");
  if (!setsDueDates(user.role)) forbidden("Only Owners, Admins and Supervisors change due dates.");
  const { key, dueDate } = await c.req.json<{ key?: string; dueDate?: string | null }>();
  if (!isDueKey(key)) badRequest("Unknown payable.");
  const db = serviceClient(c.env);
  if (dueDate === null || dueDate === undefined || dueDate === "") {
    dbError((await db.from("payable_due_dates").delete().eq("item_key", key)).error);
  } else {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate) || Number.isNaN(Date.parse(dueDate))) badRequest("Choose a due date.");
    dbError((await db.from("payable_due_dates").upsert({ item_key: key, due_date: dueDate, set_by: user.id, set_at: new Date().toISOString() })).error);
  }
  dbError((await db.from("audit_log").insert({ user_id: user.id, action: "Set due date", entity: "payable", entity_id: key, details: { dueDate: dueDate || null } })).error);
  return c.json({ ok: true });
});

/** Payables in an open payment request (Requested, or its payment waiting for approval). */
export async function openRequestItems(db: ReturnType<typeof serviceClient>): Promise<PayablesSummary["requested"]> {
  const { data, error } = await db
    .from("payment_request_items")
    .select("item_key, amount, payment_requests!inner(id, status, requested_by)")
    .eq("active", true);
  dbError(error);
  const names = await getUserNames(db);
  const out: PayablesSummary["requested"] = {};
  for (const r of (data ?? []) as unknown as { item_key: string; amount: number; payment_requests: { id: number; status: string; requested_by: string } }[]) {
    out[r.item_key] = { requestId: r.payment_requests.id, status: r.payment_requests.status, by: names.get(r.payment_requests.requested_by) ?? "Unknown", cents: Math.round(Number(r.amount) * 100) };
  }
  return out;
}

/**
 * Movements on each recurring payment's expense account (entries waiting for approval or
 * approved; month-end adjusting entries such as accruals don't pay anything).
 */
async function loadRecurringMovements(db: ReturnType<typeof serviceClient>, list: RecurringPayment[]) {
  const empty = (_: RecurringPayment): RecurringMovement[] => [];
  if (!list.length) return empty;
  const from = list.map((r) => `${r.trackFrom}-01`).sort()[0];
  const { data, error } = await db
    .from("entry_lines")
    .select("account_code, debit, credit, entries!inner(book, entry_date, status, kind)")
    .in("account_code", [...new Set(list.map((r) => r.accountCode))])
    .in("entries.status", ["Submitted", "Approved"])
    .not("entries.kind", "in", "(Adjusting,Closing)")
    .gte("entries.entry_date", addDaysIso(from, -20));
  dbError(error);
  type Row = { account_code: string; debit: number; credit: number; entries: { book: string; entry_date: string; status: string } };
  const rows = (data ?? []) as unknown as Row[];
  return (r: RecurringPayment): RecurringMovement[] =>
    rows
      .filter((x) => x.account_code === r.accountCode && x.entries.book === r.book)
      .map((x) => ({ date: x.entries.entry_date, cents: Math.round((Number(x.debit) - Number(x.credit)) * 100), pending: x.entries.status !== "Approved" }));
}

const addDaysIso = (date: string, days: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

type RecurringInput = { name?: string; book?: string; accountCode?: string; payee?: string; supplierId?: string | null; monthlyAmount?: number; dueDay?: number; ggcSharePct?: number | null; trackFrom?: string; active?: boolean; notes?: string | null };

/** Checks a recurring payment from the form; Owners only. */
async function recurringFields(env: AppContext["Bindings"], b: RecurringInput): Promise<RecurringFields> {
  const name = b.name?.trim() ?? "";
  if (!name) badRequest("Name it, e.g. Store rent.");
  if (b.book !== "Store" && b.book !== "Commissary") badRequest("Choose the Store or Commissary book.");
  const account = (await getAccounts(env)).find((a) => a.code === b.accountCode);
  if (!account || account.isHeader || !account.active || account.statement !== "Income Statement") badRequest("Choose the expense account it is paid to (e.g. 6200 Rent – Store).");
  const amount = Number(b.monthlyAmount);
  if (!(amount > 0)) badRequest("Enter the monthly amount.");
  const day = Number(b.dueDay);
  if (!Number.isInteger(day) || day < 1 || day > 31) badRequest("The due day is a day of the month, 1 to 31.");
  const pct = b.ggcSharePct === null || b.ggcSharePct === undefined || (b.ggcSharePct as unknown) === "" ? null : Number(b.ggcSharePct);
  if (pct !== null && !(pct >= 0 && pct <= 100)) badRequest("The GGC share is 0 to 100%.");
  if (!isMonth(b.trackFrom ?? "")) badRequest("Choose the first month to check.");
  const supplierId = b.supplierId || "";
  if (supplierId && !(await getParties(env)).some((p) => p.id === supplierId && p.type === "Supplier")) badRequest("Choose the payee from the suppliers list.");
  return {
    Name: name,
    Book: b.book,
    "Account Code": account!.code,
    Payee: b.payee?.trim() ?? "",
    "Supplier ID": supplierId,
    "Monthly Amount": Math.round(amount * 100) / 100,
    "Due Day": day,
    "GGC Share %": b.book === "Store" ? pct : null,
    "Track From": b.trackFrom!,
    Active: b.active !== false,
    Notes: b.notes?.trim() ?? "",
  };
}

payables.post("/recurring", async (c) => {
  if (!isOwner(c.get("user"))) forbidden("Only an Owner sets up recurring payments.");
  const fields = await recurringFields(c.env, await c.req.json());
  const [rec] = await createRecords(c.env, TABLES.recurringPayments, [fields]);
  clearCache("recurring:");
  return c.json({ id: rec.id });
});

payables.put("/recurring/:id", async (c) => {
  if (!isOwner(c.get("user"))) forbidden("Only an Owner sets up recurring payments.");
  const fields = await recurringFields(c.env, await c.req.json());
  await updateRecord(c.env, TABLES.recurringPayments, c.req.param("id"), fields);
  clearCache("recurring:");
  return c.json({ ok: true });
});
