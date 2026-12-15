import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import { manilaDate, manilaInstant } from "../../shared/timeclock";
import { badRequest, dbError } from "../db";
import type { Env } from "../env";
import { serviceClient } from "../supabase";
import { isPin, loadRoles, loadSchedule, openShift, pinMatches, sha256, syncStaff, tabletRoles, uploadPhoto, type EmployeeRow } from "../timeclock";

// The shared time clock tablet. It has no login: it sends the pass it was given when an admin
// set it up (X-Clock-Device). The pass works only for these routes: list names, check a code,
// and record a time in or out with a photo. Nothing about hours, pay or the books.

type ClockContext = { Bindings: Env; Variables: { deviceId: string } };
export const clock = new Hono<ClockContext>();

const MAX_TRIES = 5;
const LOCK_MINUTES = 5;

const requireDevice = createMiddleware<ClockContext>(async (c, next) => {
  const token = c.req.header("X-Clock-Device") ?? "";
  if (token.length < 20) return c.json({ error: "This device isn't set up as the time clock.", setup: true }, 401);
  const db = serviceClient(c.env);
  const { data, error } = await db.from("clock_devices").select("id, last_seen_at").eq("token_hash", await sha256(token)).is("revoked_at", null).maybeSingle();
  dbError(error);
  if (!data) return c.json({ error: "This device isn't set up as the time clock.", setup: true }, 401);
  if (!data.last_seen_at || Date.now() - Date.parse(data.last_seen_at) > 10 * 60_000) {
    await db.from("clock_devices").update({ last_seen_at: new Date().toISOString() }).eq("id", data.id);
  }
  c.set("deviceId", data.id);
  await next();
});
clock.use("/*", requireDevice);

// Names for the first screen, and who is timed in (nothing else).
// Everyone active is listed (the staff follow the People list); someone with no code yet is
// shown so they know to ask for one.
clock.get("/staff", async (c) => {
  const db = serviceClient(c.env);
  await syncStaff(c.env, db);
  const [{ data, error }, open] = await Promise.all([
    db.from("employees").select("id, full_name, pin_hash").eq("active", true).order("full_name"),
    db.from("time_punches").select("employee_id, time_in").is("time_out", null),
  ]);
  dbError(error);
  dbError(open.error);
  const inNow = new Set((open.data ?? []).filter((p) => Date.now() - Date.parse(p.time_in) < 20 * 3600_000).map((p) => p.employee_id));
  return c.json((data ?? []).map((e) => ({ id: e.id, name: e.full_name, timedIn: inNow.has(e.id), hasCode: !!e.pin_hash })));
});

/** Checks the code; too many wrong codes lock that name for a few minutes. */
async function checkCode(env: Env, employeeId: number, pin: unknown): Promise<EmployeeRow> {
  const db = serviceClient(env);
  const { data, error } = await db.from("employees").select("*").eq("id", employeeId).eq("active", true).maybeSingle();
  dbError(error);
  const e = data as EmployeeRow | null;
  if (!e || !e.pin_hash) badRequest("Ask an admin to set up your code.");
  if (e.locked_until && Date.parse(e.locked_until) > Date.now()) {
    const mins = Math.ceil((Date.parse(e.locked_until) - Date.now()) / 60_000);
    throw new HTTPException(429, { message: `Too many wrong codes. Try again in ${mins} minute${mins === 1 ? "" : "s"}, or ask an admin.` });
  }
  if (!isPin(pin) || !(await pinMatches(pin, e.pin_hash))) {
    const failed = e.failed_pins + 1;
    const lock = failed >= MAX_TRIES;
    await db.from("employees").update({ failed_pins: lock ? 0 : failed, locked_until: lock ? new Date(Date.now() + LOCK_MINUTES * 60_000).toISOString() : null }).eq("id", e.id);
    if (lock) throw new HTTPException(429, { message: `Too many wrong codes. Try again in ${LOCK_MINUTES} minutes, or ask an admin.` });
    badRequest("That code doesn't match. Try again.");
  }
  if (e.failed_pins || e.locked_until) await db.from("employees").update({ failed_pins: 0, locked_until: null }).eq("id", e.id);
  return e;
}

async function scheduledToday(env: Env, employeeId: number) {
  const today = manilaDate(Date.now());
  const s = await loadSchedule(serviceClient(env), today, today, employeeId);
  return s.get(`${employeeId}|${today}`) ?? null;
}

// After the code: is this a time in or a time out, and which roles can they pick?
clock.post("/verify", async (c) => {
  const body = await c.req.json<{ employeeId?: number; pin?: string }>();
  const e = await checkCode(c.env, Number(body.employeeId), body.pin);
  const db = serviceClient(c.env);
  const [open, roles, scheduledStart] = await Promise.all([openShift(db, e.id), loadRoles(db), scheduledToday(c.env, e.id)]);
  return c.json({
    name: e.full_name,
    action: open ? "out" : "in",
    scheduledStart,
    openRole: open ? roles.find((r) => r.code === open.role_code)?.name ?? open.role_code : null,
    roles: open ? [] : tabletRoles(e, roles).map((r) => ({ code: r.code, name: r.name, group: r.group, shiftHours: r.shiftHours })),
  });
});

// Records the time in or out, with the photo.
clock.post("/punch", async (c) => {
  const form = await c.req.formData();
  const e = await checkCode(c.env, Number(form.get("employeeId")), form.get("pin"));
  const db = serviceClient(c.env);
  const [open, roles] = await Promise.all([openShift(db, e.id), loadRoles(db)]);
  const now = Date.now();
  const nowIso = new Date(now).toISOString();

  if (open) {
    const photo = await uploadPhoto(db, form.get("photo"));
    const { data, error } = await db.from("time_punches").update({ time_out: nowIso, photo_out: photo }).eq("id", open.id).is("time_out", null).select("id");
    dbError(error);
    if (!data?.length) badRequest("You've already timed out.");
    const role = roles.find((r) => r.code === open.role_code)!;
    const scheduled = await loadSchedule(db, open.work_date, open.work_date, e.id);
    const start = scheduled.get(`${e.id}|${open.work_date}`);
    const startMs = start ? manilaInstant(open.work_date, start) : Date.parse(open.time_in);
    return c.json({
      action: "out",
      name: e.full_name,
      at: nowIso,
      roleName: role.name,
      shiftHours: role.shiftHours,
      workedMinutes: Math.floor((now - Date.parse(open.time_in)) / 60_000),
      overMinutes: Math.max(0, Math.floor((now - startMs - role.shiftHours * 3600_000) / 60_000)),
    });
  }

  const roleCode = String(form.get("roleCode") ?? "");
  const role = tabletRoles(e, roles).find((r) => r.code === roleCode);
  if (!role) badRequest("Choose your role for today.");
  const photo = await uploadPhoto(db, form.get("photo"));
  const workDate = manilaDate(now);
  const { error } = await db.from("time_punches").insert({ employee_id: e.id, work_date: workDate, role_code: role.code, time_in: nowIso, photo_in: photo, device_id: c.get("deviceId") });
  dbError(error);
  const start = await scheduledToday(c.env, e.id);
  return c.json({
    action: "in",
    name: e.full_name,
    at: nowIso,
    roleName: role.name,
    scheduledStart: start,
    lateMinutes: start ? Math.max(0, Math.floor((now - manilaInstant(workDate, start)) / 60_000)) : 0,
  });
});
