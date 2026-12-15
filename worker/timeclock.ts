import type { SupabaseClient } from "@supabase/supabase-js";
import { calcDay, manilaInstant, planStaffSync, rolesFor, STALE_SHIFT_HOURS, type JobRole, type ShiftRow } from "../shared/timeclock";
import { getParties } from "./airtable";
import type { Env } from "./env";
import { badRequest, dbError } from "./db";

// ---- Codes and tablet passes ----

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const ITERATIONS = 20_000;

async function pbkdf2(pin: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256));
}

/** Salted hash of a 4-digit code: "pbkdf2$<iterations>$<salt>$<hash>". */
export async function hashPin(pin: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2$${ITERATIONS}$${b64(salt)}$${b64(await pbkdf2(pin, salt, ITERATIONS))}`;
}

export async function pinMatches(pin: string, stored: string | null): Promise<boolean> {
  const [kind, iter, salt, hash] = (stored ?? "").split("$");
  if (kind !== "pbkdf2" || !salt || !hash) return false;
  const got = await pbkdf2(pin, unb64(salt), Number(iter));
  const want = unb64(hash);
  let diff = got.length ^ want.length;
  for (let i = 0; i < got.length && i < want.length; i++) diff |= got[i] ^ want[i];
  return diff === 0;
}

export const isPin = (pin: unknown): pin is string => typeof pin === "string" && /^\d{4}$/.test(pin);

/** A new tablet pass (shown to the tablet once) and the hash that is stored. */
export async function newDeviceToken(): Promise<{ token: string; hash: string }> {
  const token = b64(crypto.getRandomValues(new Uint8Array(32))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return { token, hash: await sha256(token) };
}
export async function sha256(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
}

// ---- Photos (private "attachments" bucket, under timeclock/) ----

const PHOTO_RE = /^timeclock\/\d{4}\/\d{2}\/[0-9a-f-]{36}\.jpg$/;
export const isPhotoPath = (p: unknown): p is string => typeof p === "string" && PHOTO_RE.test(p);

export async function uploadPhoto(db: SupabaseClient, file: unknown): Promise<string> {
  if (!(file instanceof File) || !["image/jpeg", "image/png", "image/webp"].includes(file.type)) badRequest("Take a photo first.");
  if (file.size > 3 * 1024 * 1024) badRequest("The photo is too large.");
  const now = new Date();
  const path = `timeclock/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, "0")}/${crypto.randomUUID()}.jpg`;
  const { error } = await db.storage.from("attachments").upload(path, await file.arrayBuffer(), { contentType: file.type });
  if (error) {
    console.error("Photo upload failed", error);
    badRequest("The photo couldn't be saved. Please try again.");
  }
  return path;
}

// ---- Loading ----

type RoleRow = { code: string; name: string; grp: string; day_rate: number; shift_hours: number; book: JobRole["book"]; account_code: string; profit_center: JobRole["profitCenter"]; trainee: boolean; restricted: boolean; active: boolean };
export const toRole = (r: RoleRow): JobRole => ({
  code: r.code,
  name: r.name,
  group: r.grp,
  dayRate: Number(r.day_rate),
  shiftHours: Number(r.shift_hours),
  book: r.book,
  accountCode: r.account_code,
  profitCenter: r.profit_center,
  trainee: r.trainee,
  restricted: r.restricted,
  active: r.active,
});

export async function loadRoles(db: SupabaseClient): Promise<JobRole[]> {
  const { data, error } = await db.from("job_roles").select("*").order("sort");
  dbError(error);
  return ((data ?? []) as RoleRow[]).map(toRole);
}

export type EmployeeRow = { id: number; full_name: string; status: "Regular" | "Probationary"; extra_roles: string[]; pin_hash: string | null; failed_pins: number; locked_until: string | null; user_id: string | null; active: boolean; party_id?: string | null; advance_per_payday?: number | string | null };

export function tabletRoles(e: EmployeeRow, roles: JobRole[]) {
  return rolesFor({ status: e.status, extraRoles: e.extra_roles }, roles);
}

/** Scheduled start ("HH:MM", or null for a day off) by "employeeId|date"; days without a row are absent. */
export async function loadSchedule(db: SupabaseClient, from: string, to: string, employeeId?: number): Promise<Map<string, string | null>> {
  let q = db.from("shift_schedule").select("employee_id, work_date, start_time").gte("work_date", from).lte("work_date", to);
  if (employeeId) q = q.eq("employee_id", employeeId);
  const { data, error } = await q;
  dbError(error);
  return new Map((data ?? []).map((s) => [`${s.employee_id}|${s.work_date}`, s.start_time ? String(s.start_time).slice(0, 5) : null]));
}

export type PunchRow = { id: number; employee_id: number; work_date: string; role_code: string; time_in: string; time_out: string | null; photo_in: string | null; photo_out: string | null; ot_hours: number };

export const isStale = (p: { time_in: string; time_out: string | null }, now = Date.now()) => !p.time_out && now - Date.parse(p.time_in) > STALE_SHIFT_HOURS * 3600_000;

/** Shifts worked between two dates (by work date), with each day's pay. */
export async function loadShifts(db: SupabaseClient, from: string, to: string, employeeId?: number): Promise<ShiftRow[]> {
  let q = db.from("time_punches").select("id, employee_id, work_date, role_code, time_in, time_out, photo_in, photo_out, ot_hours").gte("work_date", from).lte("work_date", to).order("time_in");
  if (employeeId) q = q.eq("employee_id", employeeId);
  const [{ data, error }, roles, schedule, names] = await Promise.all([q, loadRoles(db), loadSchedule(db, from, to, employeeId), employeeNames(db)]);
  dbError(error);
  const byCode = new Map(roles.map((r) => [r.code, r]));
  return ((data ?? []) as PunchRow[]).map((p) => shiftRow(p, byCode.get(p.role_code)!, schedule.get(`${p.employee_id}|${p.work_date}`) ?? null, names.get(p.employee_id) ?? "Unknown"));
}

export function shiftRow(p: PunchRow, role: JobRole, scheduledStart: string | null, name: string): ShiftRow {
  const stale = isStale(p);
  const pay = calcDay({
    dayRate: role.dayRate,
    shiftHours: role.shiftHours,
    scheduledStart: scheduledStart ? manilaInstant(p.work_date, scheduledStart) : null,
    timeIn: Date.parse(p.time_in),
    timeOut: p.time_out ? Date.parse(p.time_out) : null,
    otApprovedHours: Number(p.ot_hours),
  });
  return {
    id: p.id,
    employeeId: p.employee_id,
    employeeName: name,
    workDate: p.work_date,
    roleCode: role.code,
    roleName: role.name,
    book: role.book,
    profitCenter: role.profitCenter,
    accountCode: role.accountCode,
    shiftHours: role.shiftHours,
    scheduledStart,
    timeIn: p.time_in,
    timeOut: p.time_out,
    stale,
    photoIn: p.photo_in,
    photoOut: p.photo_out,
    otHours: Number(p.ot_hours),
    pay,
  };
}

export async function employeeNames(db: SupabaseClient): Promise<Map<number, string>> {
  const { data, error } = await db.from("employees").select("id, full_name");
  dbError(error);
  return new Map((data ?? []).map((e) => [e.id as number, e.full_name as string]));
}

/** The shift someone is in right now (open and recent), if any. */
export async function openShift(db: SupabaseClient, employeeId: number): Promise<PunchRow | null> {
  const { data, error } = await db
    .from("time_punches")
    .select("id, employee_id, work_date, role_code, time_in, time_out, photo_in, photo_out, ot_hours")
    .eq("employee_id", employeeId)
    .is("time_out", null)
    .order("time_in", { ascending: false })
    .limit(1);
  dbError(error);
  const p = (data?.[0] as PunchRow | undefined) ?? null;
  return p && !isStale(p) ? p : null;
}

// ---- Staff follow the People list ----

let lastSync = 0;

/**
 * Brings the time clock's staff in step with the Employees in the People list (see
 * planStaffSync). Runs at most once a minute per Worker; pass force after a change.
 */
export async function syncStaff(env: Env, db: SupabaseClient, force = false) {
  if (!force && Date.now() - lastSync < 60_000) return;
  lastSync = Date.now();
  // Never in the way of timing in: if the People list can't be read, keep the staff as they are.
  try {
    await applyStaffSync(env, db);
  } catch (e) {
    console.error("Staff sync with the People list failed", e);
  }
}

async function applyStaffSync(env: Env, db: SupabaseClient) {
  const [people, { data, error }] = await Promise.all([getParties(env), db.from("employees").select("id, full_name, party_id, active")]);
  dbError(error);
  const plan = planStaffSync(
    people.filter((p) => p.type === "Employee"),
    (data ?? []) as { id: number; full_name: string; party_id: string | null; active: boolean }[],
  );
  if (plan.add.length) {
    const { error: e } = await db.from("employees").upsert(plan.add.map((p) => ({ full_name: p.name, party_id: p.partyId, status: "Regular" })), { onConflict: "party_id", ignoreDuplicates: true });
    dbError(e);
  }
  for (const l of plan.link) dbError((await db.from("employees").update({ party_id: l.partyId, full_name: l.name }).eq("id", l.id).is("party_id", null)).error);
  for (const r of plan.rename) dbError((await db.from("employees").update({ full_name: r.name }).eq("id", r.id)).error);
  if (plan.deactivate.length) dbError((await db.from("employees").update({ active: false }).in("id", plan.deactivate)).error);
}
