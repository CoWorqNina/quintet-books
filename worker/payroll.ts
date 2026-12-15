import type { SupabaseClient } from "@supabase/supabase-js";
import { toCents } from "../shared/money";
import { planDeductions, summarize, type DeductionLine, type PayPeriod, type PayrollSummary } from "../shared/timeclock";
import type { Book } from "../shared/types";
import { getAccounts, getParties } from "./airtable";
import { dbError } from "./db";
import type { Env } from "./env";
import { loadShifts, syncStaff } from "./timeclock";

// Payroll for one pay period: pay from the time clock, less what each employee owes on the
// employee receivables (1241-1244: shortages, cash advances, food charges, others), read from the
// books through the employee's link to the People list.

type Line = { book: Book; account_code: string; party_id: string | null; party_name: string | null; entry_id: number; entry_date: string; description: string | null; debit: number; credit: number };

/**
 * What each person owes on each employee receivable at the end of the period, by book. The
 * period's own payroll accrual (#22, dated the last day) is left out, so the balance is what
 * stood before this payroll, whether or not it has been recorded yet.
 */
async function receivableBalances(env: Env, db: SupabaseClient, period: PayPeriod) {
  const accounts = await getAccounts(env);
  const codes = accounts.filter((a) => a.parentCode === "1240" && !a.isHeader).map((a) => a.code);
  const names = new Map(accounts.map((a) => [a.code, a.name.replace(/^Receivable from Employees – /, "")]));
  const [lines, own] = await Promise.all([
    db.rpc("party_lines", { p_accounts: codes, p_to: period.to }),
    db.from("entries").select("id").eq("transaction_type", 22).eq("entry_date", period.to).eq("status", "Approved"),
  ]);
  dbError(lines.error);
  dbError(own.error);
  const skip = new Set((own.data ?? []).map((e) => Number(e.id)));
  type Row = { book: Book; accountCode: string; accountName: string; balanceCents: number; entries: NonNullable<DeductionLine["entries"]> };
  const byParty = new Map<string, { name: string; rows: Map<string, Row> }>();
  for (const l of (lines.data ?? []) as Line[]) {
    if (!l.party_id || skip.has(Number(l.entry_id))) continue;
    const p = byParty.get(l.party_id) ?? { name: l.party_name ?? l.party_id, rows: new Map() };
    const k = `${l.book}|${l.account_code}`;
    const r = p.rows.get(k) ?? { book: l.book, accountCode: l.account_code, accountName: names.get(l.account_code) ?? l.account_code, balanceCents: 0, entries: [] };
    const cents = toCents(Number(l.debit)) - toCents(Number(l.credit));
    r.balanceCents += cents;
    r.entries.push({ entryId: Number(l.entry_id), date: l.entry_date, description: l.description ?? "", cents });
    p.rows.set(k, r);
    byParty.set(l.party_id, p);
  }
  // Newest first, and only as far back as explains the balance (older items were paid back).
  for (const p of byParty.values())
    for (const r of p.rows.values()) {
      r.entries.reverse();
      let left = r.balanceCents;
      let n = 0;
      while (n < r.entries.length && left > 0) {
        left -= Math.max(0, r.entries[n].cents);
        n++;
      }
      r.entries = r.entries.slice(0, Math.max(n, 1)).slice(0, 25);
    }
  return byParty;
}

export async function buildPayroll(env: Env, db: SupabaseClient, period: PayPeriod, onlyEmployee?: number): Promise<PayrollSummary> {
  if (!onlyEmployee) await syncStaff(env, db);
  const [rows, emps, chosen, balances, parties] = await Promise.all([
    loadShifts(db, period.from, period.to, onlyEmployee),
    db.from("employees").select("id, full_name, status, party_id, advance_per_payday").order("full_name"),
    db.from("payroll_deductions").select("employee_id, book, account_code, amount").eq("period_from", period.from),
    receivableBalances(env, db, period),
    getParties(env),
  ]);
  dbError(emps.error);
  dbError(chosen.error);
  const partyName = new Map(parties.map((p) => [p.id, p.name]));
  const chosenBy = new Map<number, Map<string, number>>();
  for (const d of chosen.data ?? []) {
    const m = chosenBy.get(d.employee_id) ?? new Map<string, number>();
    m.set(`${d.book}|${d.account_code}`, toCents(Number(d.amount)));
    chosenBy.set(d.employee_id, m);
  }

  const byEmp = new Map<number, typeof rows>();
  for (const r of rows) byEmp.set(r.employeeId, [...(byEmp.get(r.employeeId) ?? []), r]);
  const acct = new Map<string, PayrollSummary["byAccount"][number]>();
  for (const r of rows) {
    if (r.pay.open) continue;
    const k = `${r.book}|${r.accountCode}|${r.profitCenter ?? ""}`;
    const a = acct.get(k) ?? { book: r.book, accountCode: r.accountCode, profitCenter: r.profitCenter, cents: 0 };
    a.cents += r.pay.payCents;
    acct.set(k, a);
  }

  type E = { id: number; full_name: string; status: string; party_id: string | null; advance_per_payday: number | string | null };
  const all = (emps.data ?? []) as E[];
  const employees = all
    .filter((e) => byEmp.has(e.id))
    .map((e) => {
      const summary = summarize(byEmp.get(e.id)!.map((r) => r.pay));
      const owed = e.party_id ? [...(balances.get(e.party_id)?.rows.values() ?? [])] : [];
      const advancePerPaydayCents = e.advance_per_payday === null ? null : toCents(Number(e.advance_per_payday));
      const deductions: DeductionLine[] = planDeductions(owed, chosenBy.get(e.id) ?? new Map(), summary.payCents, advancePerPaydayCents);
      const deductionCents = deductions.reduce((s, d) => s + d.amountCents, 0);
      return { employeeId: e.id, name: e.full_name, status: e.status, partyId: e.party_id, advancePerPaydayCents, summary, deductions, deductionCents, netCents: summary.payCents - deductionCents };
    });

  const linked = new Set(all.map((e) => e.party_id).filter(Boolean));
  return {
    period,
    employees,
    total: summarize(rows.map((r) => r.pay)),
    byAccount: [...acct.values()].sort((a, b) => (a.book + a.accountCode + (a.profitCenter ?? "")).localeCompare(b.book + b.accountCode + (b.profitCenter ?? ""))),
    deductions: employees.flatMap((e) =>
      e.deductions.filter((d) => d.amountCents > 0).map((d) => ({ book: d.book, accountCode: d.accountCode, partyId: e.partyId!, name: partyName.get(e.partyId!) ?? e.name, cents: d.amountCents })),
    ),
    issues: { open: rows.filter((r) => r.pay.open && !r.stale).length, stale: rows.filter((r) => r.stale).length, unscheduled: rows.filter((r) => !r.scheduledStart).length },
    unlinked: employees.filter((e) => !e.partyId).map((e) => e.name),
    notOnClock: onlyEmployee
      ? []
      : [...balances.entries()]
          .filter(([id]) => !linked.has(id))
          .map(([id, p]) => ({ name: partyName.get(id) ?? p.name, cents: [...p.rows.values()].reduce((s, r) => s + r.balanceCents, 0) }))
          .filter((p) => p.cents > 0)
          .sort((a, b) => a.name.localeCompare(b.name)),
  };
}
