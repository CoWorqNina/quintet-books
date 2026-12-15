// Time clock and payroll rules, shared by the server and the screens.
//
// Pay for one shift starts from the role's day rate (a full shift of shiftHours hours).
// Hourly rate = day rate ÷ shift hours.
//   Late:        every minute after the scheduled start is deducted at twice the hourly rate.
//   Left early:  every minute before the shift's end is deducted at the hourly rate.
//   Overtime:    only the hours a Supervisor or Owner approved, at the hourly rate, and never
//                more than the time actually stayed past the shift.
// Counted in whole minutes. Pay never goes below zero.
// Without a schedule for that day, the shift is counted from the time in (nothing is late).

import type { Book, ProfitCenter } from "./types";

export const LATE_MULTIPLIER = 2;
/** An open shift older than this is treated as a missing time-out, not "still in". */
export const STALE_SHIFT_HOURS = 20;

export interface JobRole {
  code: string;
  name: string;
  group: string;
  dayRate: number; // pesos
  shiftHours: number;
  book: Book;
  accountCode: string;
  profitCenter: ProfitCenter | null;
  trainee: boolean;
  restricted: boolean;
  active: boolean;
}

export interface EmployeeLike {
  status: "Regular" | "Probationary";
  extraRoles: string[];
}

/** The roles an employee can pick on the tablet. */
export function rolesFor(e: EmployeeLike, roles: JobRole[]): JobRole[] {
  return roles.filter((r) => r.active && (r.restricted ? e.extraRoles.includes(r.code) : e.status === "Probationary" ? r.trainee : !r.trainee));
}

export interface DayInput {
  dayRate: number;
  shiftHours: number;
  /** Scheduled start (epoch ms), or null when the person wasn't scheduled. */
  scheduledStart: number | null;
  timeIn: number;
  timeOut: number | null;
  otApprovedHours: number;
}

export interface DayPay {
  open: boolean;
  hourlyCents: number;
  lateMinutes: number;
  lateCents: number;
  earlyMinutes: number;
  earlyCents: number;
  /** Minutes stayed past the end of the shift (whether approved or not). */
  overMinutes: number;
  otHours: number;
  otCents: number;
  rateCents: number;
  payCents: number;
  workedMinutes: number;
}

const MIN = 60_000;

export function calcDay(d: DayInput): DayPay {
  const rateCents = Math.round(d.dayRate * 100);
  const hourlyCents = rateCents / d.shiftHours;
  const start = d.scheduledStart ?? d.timeIn;
  const lateMinutes = Math.max(0, Math.floor((d.timeIn - start) / MIN));
  const lateCents = Math.round((lateMinutes / 60) * hourlyCents * LATE_MULTIPLIER);
  const base = { hourlyCents, lateMinutes, lateCents, rateCents };
  if (d.timeOut === null) {
    return { ...base, open: true, earlyMinutes: 0, earlyCents: 0, overMinutes: 0, otHours: 0, otCents: 0, payCents: 0, workedMinutes: 0 };
  }
  const end = start + d.shiftHours * 60 * MIN;
  const earlyMinutes = Math.max(0, Math.floor((end - d.timeOut) / MIN));
  const earlyCents = Math.round((earlyMinutes / 60) * hourlyCents);
  const overMinutes = Math.max(0, Math.floor((d.timeOut - end) / MIN));
  const otHours = Math.min(Math.max(0, d.otApprovedHours), overMinutes / 60);
  const otCents = Math.round(otHours * hourlyCents);
  const payCents = Math.max(0, rateCents - lateCents - earlyCents + otCents);
  return { ...base, open: false, earlyMinutes, earlyCents, overMinutes, otHours, otCents, payCents, workedMinutes: Math.floor((d.timeOut - d.timeIn) / MIN) };
}

export interface PaySummary {
  days: number;
  rateCents: number;
  lateMinutes: number;
  lateCents: number;
  earlyMinutes: number;
  earlyCents: number;
  otHours: number;
  otCents: number;
  payCents: number;
  open: number;
}

export function summarize(days: DayPay[]): PaySummary {
  const s: PaySummary = { days: 0, rateCents: 0, lateMinutes: 0, lateCents: 0, earlyMinutes: 0, earlyCents: 0, otHours: 0, otCents: 0, payCents: 0, open: 0 };
  for (const d of days) {
    if (d.open) {
      s.open++;
      continue;
    }
    s.days++;
    s.rateCents += d.rateCents;
    s.lateMinutes += d.lateMinutes;
    s.lateCents += d.lateCents;
    s.earlyMinutes += d.earlyMinutes;
    s.earlyCents += d.earlyCents;
    s.otHours += d.otHours;
    s.otCents += d.otCents;
    s.payCents += d.payCents;
  }
  return s;
}

// ---- Dates and Manila time (UTC+8, no daylight saving) ----

const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;
const parts = (date: string) => date.split("-").map(Number) as [number, number, number];

export function addDays(date: string, n: number): string {
  const [y, m, d] = parts(date);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return ymd(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}
/** 0 = Monday … 6 = Sunday */
export function weekday(date: string): number {
  const [y, m, d] = parts(date);
  return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
}
export const mondayOf = (date: string) => addDays(date, -weekday(date));

/** Manila calendar date of an instant. */
export function manilaDate(ms: number): string {
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
}
/** Manila wall-clock "HH:MM" of an instant. */
export function manilaTime(ms: number): string {
  return new Date(ms + 8 * 3600_000).toISOString().slice(11, 16);
}
/** The instant of a Manila date and "HH:MM". */
export function manilaInstant(date: string, hhmm: string): number {
  return Date.parse(`${date}T${hhmm.slice(0, 5)}:00+08:00`);
}

export interface PayPeriod {
  from: string;
  to: string;
  payday: string;
}

/** 1st–15th paid on the 20th; 16th–end of month paid on the 5th of the next month. */
export function periodOf(date: string): PayPeriod {
  const [y, m, d] = parts(date);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  if (d <= 15) return { from: ymd(y, m, 1), to: ymd(y, m, 15), payday: ymd(y, m, 20) };
  const next = new Date(Date.UTC(y, m, 5));
  return { from: ymd(y, m, 16), to: ymd(y, m, last), payday: ymd(next.getUTCFullYear(), next.getUTCMonth() + 1, 5) };
}
export const previousPeriod = (p: PayPeriod) => periodOf(addDays(p.from, -1));
export const nextPeriod = (p: PayPeriod) => periodOf(addDays(p.to, 1));

/**
 * Reads a schedule cell as typed: "7", "7:30", "730", "2pm", "14:00" → "HH:MM"; "off" → "OFF";
 * blank → "". Anything else → null.
 */
export function parseShiftTime(input: string): string | null {
  const v = input.trim().toLowerCase();
  if (!v) return "";
  if (/^(off|rd|day off|-)$/.test(v)) return "OFF";
  const m = v.match(/^(\d{1,2})(?::?(\d{2}))?\s*(a|am|p|pm)?$/);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] ?? 0);
  if (m[3]?.startsWith("p") && h < 12) h += 12;
  if (m[3]?.startsWith("a") && h === 12) h = 0;
  return h > 23 || min > 59 ? null : `${pad(h)}:${pad(min)}`;
}

/** "07:00" → "7:00 AM" */
export function formatShiftTime(hhmm: string): string {
  const [h, m] = hhmm.split(":").map(Number);
  return `${h % 12 || 12}:${pad(m)} ${h < 12 ? "AM" : "PM"}`;
}
export const formatMinutes = (min: number) => (min < 60 ? `${min} min` : `${Math.floor(min / 60)}h ${pad(min % 60)}m`);

// ---- API shapes ----

export interface ShiftRow {
  id: number;
  employeeId: number;
  employeeName: string;
  workDate: string;
  roleCode: string;
  roleName: string;
  book: Book;
  profitCenter: ProfitCenter | null;
  accountCode: string;
  shiftHours: number;
  /** Scheduled start "HH:MM", or null when not scheduled. */
  scheduledStart: string | null;
  timeIn: string; // ISO
  timeOut: string | null;
  /** Open for too long: the time-out was missed and needs fixing. */
  stale: boolean;
  photoIn: string | null;
  photoOut: string | null;
  otHours: number;
  pay: DayPay;
}

export interface TimeEmployee {
  id: number;
  fullName: string;
  status: "Regular" | "Probationary";
  extraRoles: string[];
  active: boolean;
  hasPin: boolean;
  locked: boolean;
  loginEmail: string | null;
  /** Their Employee record in the People list (Airtable record ID). */
  partyId: string | null;
  /** Fixed cash advance deduction per payday, in centavos; null = the whole balance. */
  advancePerPaydayCents: number | null;
}

/** One receivable (food charges, cash advance, shortages…) to take out of an employee's pay. */
export interface DeductionLine {
  book: Book;
  accountCode: string;
  accountName: string;
  /** What the employee owes on this receivable at the end of the period (before this payroll). */
  balanceCents: number;
  /** What this payroll takes out. */
  amountCents: number;
  /** True when the admin team set the amount; otherwise it's the default (as much of the balance as the pay covers). */
  chosen: boolean;
  /** The approved entries behind the balance, newest first: charges and advances (+) and what was paid back (−). */
  entries?: { entryId: number; date: string; description: string; cents: number }[];
}
export interface PayrollEmployee {
  employeeId: number;
  name: string;
  status: string;
  /** Their Employee record in the People list, where food charges and cash advances are tracked. */
  partyId: string | null;
  /** Fixed cash advance deduction per payday, in centavos; null = the whole balance. */
  advancePerPaydayCents: number | null;
  summary: PaySummary;
  deductions: DeductionLine[];
  deductionCents: number;
  /** Pay after deductions, before SSS, PhilHealth, Pag-IBIG and withholding tax. */
  netCents: number;
}

/** Receivables are taken in this order when the pay doesn't cover everything: food charges, shortages, others, then cash advances. */
const DEDUCTION_ORDER = ["1243", "1241", "1244", "1242"];
const orderOf = (code: string) => {
  const i = DEDUCTION_ORDER.indexOf(code);
  return i < 0 ? DEDUCTION_ORDER.length - 1 : i;
};

/** Cash advances are paid back a fixed amount each payday (set per employee). */
export const CASH_ADVANCES = "1242";

/**
 * What to deduct from one employee's pay this period. A chosen amount (keyed "book|account") is
 * used as set, but never more than the balance. Anything not chosen defaults to the full balance,
 * except cash advances when the employee has a fixed amount per payday; either way, only as far
 * as the pay still covers it.
 */
export function planDeductions(
  balances: { book: Book; accountCode: string; accountName: string; balanceCents: number; entries?: DeductionLine["entries"] }[],
  chosen: Map<string, number>,
  payCents: number,
  advancePerPaydayCents: number | null = null,
): DeductionLine[] {
  let left = Math.max(0, payCents);
  let advanceLeft = advancePerPaydayCents ?? Infinity;
  return balances
    .filter((b) => b.balanceCents > 0)
    .sort((a, b) => orderOf(a.accountCode) - orderOf(b.accountCode) || a.book.localeCompare(b.book))
    .map((b) => {
      const key = `${b.book}|${b.accountCode}`;
      const set = chosen.get(key);
      const cap = b.accountCode === CASH_ADVANCES ? advanceLeft : Infinity;
      const amountCents = set !== undefined ? Math.min(set, b.balanceCents) : Math.min(b.balanceCents, left, cap);
      left = Math.max(0, left - amountCents);
      if (b.accountCode === CASH_ADVANCES) advanceLeft = Math.max(0, advanceLeft - amountCents);
      return { ...b, amountCents, chosen: set !== undefined };
    });
}

export interface PayrollSummary {
  period: PayPeriod;
  employees: PayrollEmployee[];
  total: PaySummary;
  /** Gross pay by book, salary account and profit center, for the payroll accrual (#22). */
  byAccount: { book: Book; accountCode: string; profitCenter: ProfitCenter | null; cents: number }[];
  /** Deductions by book, receivable and employee, for the payroll accrual (#22). */
  deductions: { book: Book; accountCode: string; partyId: string; name: string; cents: number }[];
  issues: { open: number; stale: number; unscheduled: number };
  /** Employees with shifts this period who aren't linked to the People list, so nothing can be deducted. */
  unlinked: string[];
  /** People who owe food charges, advances or shortages but aren't linked to anyone on the time clock. */
  notOnClock: { name: string; cents: number }[];
}

// ---- Staff follow the People list ----

export interface StaffSyncPlan {
  /** Employees in the People list with no time clock record yet. */
  add: { partyId: string; name: string }[];
  /** Time clock records added by name before, now matched to their People list record. */
  link: { id: number; partyId: string; name: string }[];
  /** Renamed in the People list. */
  rename: { id: number; name: string }[];
  /** Made inactive (or removed) in the People list. */
  deactivate: number[];
}

const sameName = (a: string, b: string) => a.trim().replace(/\s+/g, " ").toLowerCase() === b.trim().replace(/\s+/g, " ").toLowerCase();

/**
 * Keeps the time clock's staff the same as the Employees in the People list: everyone active there
 * is on the time clock (matched by name to a record added by hand, if any), names follow the list,
 * and people made inactive there go inactive here. Records not linked to anyone stay as they are.
 */
export function planStaffSync(
  people: { id: string; name: string; active: boolean }[],
  staff: { id: number; full_name: string; party_id: string | null; active: boolean }[],
): StaffSyncPlan {
  const plan: StaffSyncPlan = { add: [], link: [], rename: [], deactivate: [] };
  const byParty = new Map(staff.filter((s) => s.party_id).map((s) => [s.party_id!, s]));
  const unlinked = staff.filter((s) => !s.party_id);
  const person = new Map(people.map((p) => [p.id, p]));
  for (const p of people) {
    if (!p.active) continue;
    const mine = byParty.get(p.id);
    if (mine) {
      if (mine.full_name !== p.name) plan.rename.push({ id: mine.id, name: p.name });
      continue;
    }
    const i = unlinked.findIndex((s) => sameName(s.full_name, p.name));
    if (i >= 0) {
      plan.link.push({ id: unlinked[i].id, partyId: p.id, name: p.name });
      unlinked.splice(i, 1);
    } else plan.add.push({ partyId: p.id, name: p.name });
  }
  for (const s of staff) if (s.party_id && s.active && !person.get(s.party_id)?.active) plan.deactivate.push(s.id);
  return plan;
}
