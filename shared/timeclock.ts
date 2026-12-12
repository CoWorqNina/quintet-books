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
}

export interface PayrollSummary {
  period: PayPeriod;
  employees: { employeeId: number; name: string; status: string; summary: PaySummary }[];
  total: PaySummary;
  /** Gross pay by book, salary account and profit center, for the payroll accrual (#22). */
  byAccount: { book: Book; accountCode: string; profitCenter: ProfitCenter | null; cents: number }[];
  issues: { open: number; stale: number; unscheduled: number };
}
