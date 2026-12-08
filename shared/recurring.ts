// Recurring payments (rent first): monthly amounts the business must not miss. Each month falls
// due on its due day; the ledger decides what is paid. Payments to the expense account (approved,
// then waiting for approval) cover months in order from the first tracked month, so paying ahead
// covers the next month and a missed month stays overdue.

import type { Book } from "./types";

export interface RecurringPayment {
  id: string;
  name: string;
  book: Book;
  accountCode: string;
  payee: string;
  /** The payee in Parties, to prefill the payment form. */
  supplierId: string | null;
  monthlyCents: number;
  dueDay: number;
  /** Store book: the GGC part of a shared cost (the rest is The Nest). Null = all GGC. */
  ggcSharePct: number | null;
  /** First month checked, YYYY-MM. */
  trackFrom: string;
  active: boolean;
  notes: string | null;
}

/** A movement on the expense account: debits pay, credits (reversals, refunds) take back. */
export interface RecurringMovement {
  date: string;
  cents: number;
  pending: boolean;
}

export interface RecurringMonth {
  month: string;
  dueDate: string;
  amountCents: number;
  paidCents: number;
  pendingCents: number;
  /** Still to pay: not paid and not in a payment waiting for approval. */
  openCents: number;
  status: "paid" | "pending" | "partial" | "unpaid";
}

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
export const isMonth = (m: string) => MONTH.test(m);

export function nextMonth(m: string): string {
  const [y, mo] = m.split("-").map(Number);
  return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, "0")}`;
}

export function previousMonth(m: string): string {
  const [y, mo] = m.split("-").map(Number);
  return mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, "0")}`;
}

/** The due date in a month: the due day, or the month's last day when it is shorter. */
export function dueDateIn(month: string, dueDay: number): string {
  const [y, mo] = month.split("-").map(Number);
  const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return `${month}-${String(Math.min(Math.max(1, dueDay), last)).padStart(2, "0")}`;
}

/** Payments count from 15 days before the first tracked month (rent is often paid a little early). */
export function countFrom(r: Pick<RecurringPayment, "trackFrom">): string {
  return `${previousMonth(r.trackFrom)}-16`;
}

/**
 * Each month from the first tracked one through next month, with what covers it. Approved
 * payments fill months first, then payments waiting for approval.
 */
export function recurringMonths(r: RecurringPayment, movements: RecurringMovement[], today: string): RecurringMonth[] {
  if (!isMonth(r.trackFrom) || r.monthlyCents <= 0) return [];
  const from = countFrom(r);
  const inRange = movements.filter((m) => m.date >= from);
  let approved = Math.max(0, inRange.filter((m) => !m.pending).reduce((s, m) => s + m.cents, 0));
  let pending = Math.max(0, inRange.filter((m) => m.pending).reduce((s, m) => s + m.cents, 0));
  const last = nextMonth(today.slice(0, 7));
  const out: RecurringMonth[] = [];
  for (let month = r.trackFrom; month <= last; month = nextMonth(month)) {
    const amount = r.monthlyCents;
    const paid = Math.min(amount, approved);
    approved -= paid;
    const waiting = Math.min(amount - paid, pending);
    pending -= waiting;
    const open = amount - paid - waiting;
    out.push({
      month,
      dueDate: dueDateIn(month, r.dueDay),
      amountCents: amount,
      paidCents: paid,
      pendingCents: waiting,
      openCents: open,
      status: open === 0 ? (waiting ? "pending" : "paid") : paid || waiting ? "partial" : "unpaid",
    });
  }
  return out;
}

export function monthLabel(month: string): string {
  const [y, mo] = month.split("-").map(Number);
  return new Date(Date.UTC(y, mo - 1, 1)).toLocaleDateString("en-PH", { month: "long", year: "numeric", timeZone: "UTC" });
}

/** The expense lines a month's payment is entered with (split GGC / The Nest for a shared Store cost). */
export function recurringLines(r: RecurringPayment, month: string, cents: number) {
  const description = `${r.name} – ${monthLabel(month)}`;
  const amount = (c: number) => (c / 100).toFixed(2);
  if (r.book === "Commissary") return [{ account: r.accountCode, description, amount: amount(cents) }];
  const pct = r.ggcSharePct ?? 100;
  const ggc = Math.round((cents * pct) / 100);
  return [
    ...(ggc ? [{ account: r.accountCode, description, amount: amount(ggc), profitCenter: "GGC" }] : []),
    ...(cents - ggc ? [{ account: r.accountCode, description, amount: amount(cents - ggc), profitCenter: "The Nest" }] : []),
  ];
}
