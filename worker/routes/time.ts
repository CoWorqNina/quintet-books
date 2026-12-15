import { Hono } from "hono";
import type { AppUser } from "../../shared/types";
import { addDays, manilaDate, mondayOf, parseShiftTime, periodOf, type TimeEmployee } from "../../shared/timeclock";
import { badRequest, dbError, forbidden } from "../db";
import type { AppContext } from "../env";
import { toCents } from "../../shared/money";
import { getParties } from "../airtable";
import { buildPayroll } from "../payroll";
import { serviceClient } from "../supabase";
import { hashPin, isPhotoPath, isPin, loadRoles, loadShifts, newDeviceToken, syncStaff, type EmployeeRow } from "../timeclock";

// The admin team's side of the time clock: staff and codes, the weekly schedule, the time log
// (fix roles and times, approve overtime), payroll for each pay period, and the tablets.

export const time = new Hono<AppContext>();

/** Admins, Supervisors and Owners run the time clock; the Accountant can look. */
const manages = (u: AppUser) => ["Owner", "Supervisor", "Admin"].includes(u.role);
const approvesOvertime = (u: AppUser) => u.role === "Owner" || u.role === "Supervisor";

time.use("/*", async (c, next) => {
  const u = c.get("user");
  if (!manages(u) && !(u.role === "Accountant" && c.req.method === "GET")) forbidden("Only the admin team manages the time clock.");
  await next();
});

const isDate = (d: unknown): d is string => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d);
const audit = async (db: ReturnType<typeof serviceClient>, user: AppUser, action: string, entity: string, id: string | number, details: object) =>
  dbError((await db.from("audit_log").insert({ user_id: user.id, action, entity, entity_id: String(id), details })).error);

// ---------- Roles and rates ----------

time.get("/roles", async (c) => c.json(await loadRoles(serviceClient(c.env))));

time.patch("/roles/:code", async (c) => {
  const user = c.get("user");
  if (user.role !== "Owner") forbidden("Only an Owner changes rates.");
  const body = await c.req.json<{ dayRate?: number; shiftHours?: number; active?: boolean }>();
  const patch: Record<string, unknown> = {};
  if (body.dayRate !== undefined) {
    if (!(Number(body.dayRate) > 0)) badRequest("Enter the day rate.");
    patch.day_rate = Number(body.dayRate);
  }
  if (body.shiftHours !== undefined) {
    if (!(Number(body.shiftHours) > 0 && Number(body.shiftHours) <= 16)) badRequest("Shift hours are between 1 and 16.");
    patch.shift_hours = Number(body.shiftHours);
  }
  if (body.active !== undefined) patch.active = !!body.active;
  const db = serviceClient(c.env);
  const { error } = await db.from("job_roles").update(patch).eq("code", c.req.param("code"));
  dbError(error);
  await audit(db, user, "Change rate", "job_role", c.req.param("code"), patch);
  return c.json({ ok: true });
});

// ---------- Staff ----------

time.get("/employees", async (c) => {
  const db = serviceClient(c.env);
  await syncStaff(c.env, db, true);
  const { data, error } = await db.from("employees").select("*").order("full_name");
  dbError(error);
  const rows = (data ?? []) as EmployeeRow[];
  const ids = rows.map((e) => e.user_id).filter(Boolean) as string[];
  const emails = new Map<string, string>();
  if (ids.length) {
    const { data: users, error: uErr } = await db.from("app_users").select("id, email").in("id", ids);
    dbError(uErr);
    for (const u of users ?? []) emails.set(u.id, u.email);
  }
  const out: TimeEmployee[] = rows.map((e) => ({
    id: e.id,
    fullName: e.full_name,
    status: e.status,
    extraRoles: e.extra_roles,
    active: e.active,
    hasPin: !!e.pin_hash,
    locked: !!e.locked_until && Date.parse(e.locked_until) > Date.now(),
    loginEmail: e.user_id ? emails.get(e.user_id) ?? null : null,
    partyId: e.party_id ?? null,
    advancePerPaydayCents: e.advance_per_payday === null || e.advance_per_payday === undefined ? null : toCents(Number(e.advance_per_payday)),
  }));
  return c.json(out);
});

type EmployeeInput = { fullName?: string; status?: string; extraRoles?: string[]; active?: boolean; partyId?: string | null; advancePerPayday?: number | null };

// Links an employee to their Employee record in the People list (one person, one link).
async function checkParty(env: AppContext["Bindings"], db: ReturnType<typeof serviceClient>, partyId: string | null | undefined, employeeId?: number) {
  if (partyId === undefined || partyId === null) return;
  const party = (await getParties(env)).find((p) => p.id === partyId);
  if (!party || party.type !== "Employee") badRequest("Choose someone from the People list with type Employee.");
  const { data, error } = await db.from("employees").select("id, full_name").eq("party_id", partyId).maybeSingle();
  dbError(error);
  if (data && data.id !== employeeId) badRequest(`${party.name} is already linked to ${data.full_name}.`);
  return party;
}
function employeeColumns(b: EmployeeInput) {
  const cols: Record<string, unknown> = {};
  if (b.fullName !== undefined) {
    if (!b.fullName.trim()) badRequest("Enter the employee's name.");
    cols.full_name = b.fullName.trim();
  }
  if (b.status !== undefined) {
    if (b.status !== "Regular" && b.status !== "Probationary") badRequest("Choose Regular or Probationary.");
    cols.status = b.status;
  }
  if (b.extraRoles !== undefined) {
    if (!Array.isArray(b.extraRoles) || b.extraRoles.some((r) => typeof r !== "string")) badRequest("Unknown role.");
    cols.extra_roles = b.extraRoles;
  }
  if (b.active !== undefined) cols.active = !!b.active;
  if (b.partyId !== undefined) cols.party_id = b.partyId || null;
  if (b.advancePerPayday !== undefined) {
    if (b.advancePerPayday !== null && !(Number(b.advancePerPayday) >= 0)) badRequest("Enter the cash advance deduction per payday, or leave it empty.");
    cols.advance_per_payday = b.advancePerPayday === null ? null : Math.round(Number(b.advancePerPayday) * 100) / 100;
  }
  return cols;
}

time.post("/employees", async (c) => {
  const body = await c.req.json<EmployeeInput>();
  const db = serviceClient(c.env);
  const party = await checkParty(c.env, db, body.partyId);
  const cols = employeeColumns({ status: "Regular", ...body, fullName: body.fullName ?? party?.name ?? "" });
  const { data, error } = await db.from("employees").insert(cols).select("id").single();
  dbError(error);
  await audit(db, c.get("user"), "Add employee", "employee", data!.id, cols);
  return c.json({ id: data!.id });
});

time.patch("/employees/:id", async (c) => {
  const body = await c.req.json<EmployeeInput>();
  const db = serviceClient(c.env);
  await checkParty(c.env, db, body.partyId, Number(c.req.param("id")));
  const cols = employeeColumns(body);
  const { error } = await db.from("employees").update(cols).eq("id", Number(c.req.param("id")));
  dbError(error);
  await audit(db, c.get("user"), "Change employee", "employee", c.req.param("id"), cols);
  return c.json({ ok: true });
});

// The 4-digit code the employee picked. Setting it also clears a lock from wrong tries.
time.put("/employees/:id/pin", async (c) => {
  const { pin } = await c.req.json<{ pin?: string }>();
  if (!isPin(pin)) badRequest("The code is exactly 4 numbers.");
  const db = serviceClient(c.env);
  const { error } = await db.from("employees").update({ pin_hash: await hashPin(pin), failed_pins: 0, locked_until: null }).eq("id", Number(c.req.param("id")));
  dbError(error);
  await audit(db, c.get("user"), "Set time clock code", "employee", c.req.param("id"), {});
  return c.json({ ok: true });
});

// Employee login (email and password) to see their own time and pay. Someone who already has a
// GGC Books login (e.g. an Admin) is linked to it instead of getting a second one.
time.post("/employees/:id/login", async (c) => {
  const user = c.get("user");
  const id = Number(c.req.param("id"));
  const email = (await c.req.json<{ email?: string }>()).email?.trim().toLowerCase() ?? "";
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) badRequest("Enter a valid email.");
  const db = serviceClient(c.env);
  const { data: emp, error } = await db.from("employees").select("id, full_name, user_id").eq("id", id).maybeSingle();
  dbError(error);
  if (!emp) badRequest("Unknown employee.");
  if (emp.user_id) badRequest("This employee already has a login.");
  const { data: existing, error: exErr } = await db.from("app_users").select("id, active").eq("email", email).maybeSingle();
  dbError(exErr);
  let userId = existing?.id as string | undefined;
  if (existing) {
    const { data: taken } = await db.from("employees").select("id").eq("user_id", existing.id).maybeSingle();
    if (taken) badRequest("That login is already linked to another employee.");
  } else {
    const { data: invited, error: inviteError } = await db.auth.admin.inviteUserByEmail(email, { redirectTo: new URL(c.req.url).origin });
    if (inviteError || !invited.user) badRequest(inviteError?.message ?? "Could not send the invitation.");
    userId = invited.user.id;
    dbError((await db.from("app_users").insert({ id: userId, email, full_name: emp.full_name, role: "Employee", active: true })).error);
  }
  dbError((await db.from("employees").update({ user_id: userId }).eq("id", id)).error);
  await audit(db, user, existing ? "Link employee login" : "Invite employee", "employee", id, { email });
  return c.json({ ok: true, invited: !existing });
});

// Remove the employee login (an Employee-only login is switched off; other logins just unlinked).
time.delete("/employees/:id/login", async (c) => {
  const id = Number(c.req.param("id"));
  const db = serviceClient(c.env);
  const { data: emp, error } = await db.from("employees").select("user_id").eq("id", id).maybeSingle();
  dbError(error);
  if (!emp?.user_id) return c.json({ ok: true });
  dbError((await db.from("employees").update({ user_id: null }).eq("id", id)).error);
  dbError((await db.from("app_users").update({ active: false }).eq("id", emp.user_id).eq("role", "Employee")).error);
  await audit(db, c.get("user"), "Remove employee login", "employee", id, {});
  return c.json({ ok: true });
});

// ---------- Schedule ----------

time.get("/schedule", async (c) => {
  await syncStaff(c.env, serviceClient(c.env));
  const week = mondayOf(isDate(c.req.query("week")) ? c.req.query("week")! : manilaDate(Date.now()));
  const days = [0, 1, 2, 3, 4, 5, 6].map((i) => addDays(week, i));
  const db = serviceClient(c.env);
  const [{ data: emps, error }, { data: cells, error: cErr }] = await Promise.all([
    db.from("employees").select("id, full_name").eq("active", true).order("full_name"),
    db.from("shift_schedule").select("employee_id, work_date, start_time").gte("work_date", days[0]).lte("work_date", days[6]),
  ]);
  dbError(error);
  dbError(cErr);
  const map = new Map((cells ?? []).map((s) => [`${s.employee_id}|${s.work_date}`, s.start_time ? String(s.start_time).slice(0, 5) : "OFF"]));
  return c.json({ week, days, rows: (emps ?? []).map((e) => ({ employeeId: e.id, name: e.full_name, cells: days.map((d) => map.get(`${e.id}|${d}`) ?? "") })) });
});

// Saves changed cells: "HH:MM" (or anything parseShiftTime reads), "OFF", or "" to clear.
time.put("/schedule", async (c) => {
  const user = c.get("user");
  const { cells } = await c.req.json<{ cells?: { employeeId: number; date: string; value: string }[] }>();
  if (!Array.isArray(cells) || !cells.length || cells.length > 500) badRequest("Nothing to save.");
  const upserts: { employee_id: number; work_date: string; start_time: string | null; updated_by: string; updated_at: string }[] = [];
  const clears: { employee_id: number; work_date: string }[] = [];
  for (const cell of cells) {
    if (!isDate(cell.date) || !Number.isInteger(cell.employeeId)) badRequest("Unknown cell.");
    const v = parseShiftTime(String(cell.value ?? ""));
    if (v === null) badRequest(`"${cell.value}" isn't a time. Use 7, 7:30, 2pm or 14:00, or OFF.`);
    if (v === "") clears.push({ employee_id: cell.employeeId, work_date: cell.date });
    else upserts.push({ employee_id: cell.employeeId, work_date: cell.date, start_time: v === "OFF" ? null : v, updated_by: user.id, updated_at: new Date().toISOString() });
  }
  const db = serviceClient(c.env);
  if (upserts.length) dbError((await db.from("shift_schedule").upsert(upserts)).error);
  for (const x of clears) dbError((await db.from("shift_schedule").delete().eq("employee_id", x.employee_id).eq("work_date", x.work_date)).error);
  return c.json({ ok: true });
});

// Copies last week's schedule into this week (replacing what's there).
time.post("/schedule/copy", async (c) => {
  const user = c.get("user");
  const { week } = await c.req.json<{ week?: string }>();
  if (!isDate(week)) badRequest("Choose a week.");
  const to = mondayOf(week);
  const from = addDays(to, -7);
  const db = serviceClient(c.env);
  const { data, error } = await db.from("shift_schedule").select("employee_id, work_date, start_time").gte("work_date", from).lte("work_date", addDays(from, 6));
  dbError(error);
  if (!data?.length) badRequest("Last week has no schedule to copy.");
  dbError((await db.from("shift_schedule").delete().gte("work_date", to).lte("work_date", addDays(to, 6))).error);
  dbError((await db.from("shift_schedule").insert(data.map((s) => ({ ...s, work_date: addDays(s.work_date, 7), updated_by: user.id })))).error);
  return c.json({ ok: true });
});

// ---------- Time log ----------

time.get("/log", async (c) => {
  const date = isDate(c.req.query("date")) ? c.req.query("date")! : manilaDate(Date.now());
  const db = serviceClient(c.env);
  const [rows, { data: sched, error }] = await Promise.all([loadShifts(db, date, date), db.from("shift_schedule").select("employee_id, employees(full_name, active)").eq("work_date", date).not("start_time", "is", null)]);
  dbError(error);
  const worked = new Set(rows.map((r) => r.employeeId));
  type S = { employee_id: number; employees: { full_name: string; active: boolean } | null };
  const missing = date <= manilaDate(Date.now()) ? ((sched ?? []) as unknown as S[]).filter((s) => s.employees?.active && !worked.has(s.employee_id)).map((s) => s.employees!.full_name) : [];
  return c.json({ date, rows, missing });
});

/** "2026-12-14T07:05" typed in Manila time → ISO instant. */
function manilaInput(v: unknown, label: string): string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v)) badRequest(`Enter the ${label}.`);
  return new Date(Date.parse(`${v}:00+08:00`)).toISOString();
}

// Add a shift someone forgot to clock (no photo).
time.post("/punches", async (c) => {
  const user = c.get("user");
  const b = await c.req.json<{ employeeId?: number; roleCode?: string; timeIn?: string; timeOut?: string | null }>();
  const timeIn = manilaInput(b.timeIn, "time in");
  const timeOut = b.timeOut ? manilaInput(b.timeOut, "time out") : null;
  if (timeOut && timeOut <= timeIn) badRequest("The time out must be after the time in.");
  const db = serviceClient(c.env);
  const roles = await loadRoles(db);
  if (!roles.some((r) => r.code === b.roleCode)) badRequest("Choose the role.");
  const row = { employee_id: Number(b.employeeId), work_date: manilaDate(Date.parse(timeIn)), role_code: b.roleCode, time_in: timeIn, time_out: timeOut, edited_by: user.id, edited_at: new Date().toISOString() };
  const { data, error } = await db.from("time_punches").insert(row).select("id").single();
  dbError(error);
  await audit(db, user, "Add shift", "time_punch", data!.id, row);
  return c.json({ id: data!.id });
});

// Fix the role (the rate follows it) or the times; approve overtime (Supervisors and Owners).
time.patch("/punches/:id", async (c) => {
  const user = c.get("user");
  const id = Number(c.req.param("id"));
  const b = await c.req.json<{ roleCode?: string; timeIn?: string; timeOut?: string | null; otHours?: number }>();
  const db = serviceClient(c.env);
  const { data: cur, error } = await db.from("time_punches").select("time_in, time_out").eq("id", id).maybeSingle();
  dbError(error);
  if (!cur) badRequest("Unknown shift.");
  const patch: Record<string, unknown> = {};
  if (b.roleCode !== undefined) {
    if (!(await loadRoles(db)).some((r) => r.code === b.roleCode)) badRequest("Unknown role.");
    patch.role_code = b.roleCode;
  }
  if (b.timeIn !== undefined) {
    patch.time_in = manilaInput(b.timeIn, "time in");
    patch.work_date = manilaDate(Date.parse(patch.time_in as string));
  }
  if (b.timeOut !== undefined) patch.time_out = b.timeOut ? manilaInput(b.timeOut, "time out") : null;
  const tIn = (patch.time_in as string) ?? cur.time_in;
  const tOut = patch.time_out !== undefined ? (patch.time_out as string | null) : cur.time_out;
  if (tOut && Date.parse(tOut) <= Date.parse(tIn)) badRequest("The time out must be after the time in.");
  if (Object.keys(patch).length) Object.assign(patch, { edited_by: user.id, edited_at: new Date().toISOString() });
  if (b.otHours !== undefined) {
    if (!approvesOvertime(user)) forbidden("Only a Supervisor or Owner approves overtime.");
    const h = Number(b.otHours);
    if (!(h >= 0 && h <= 16)) badRequest("Overtime is between 0 and 16 hours.");
    Object.assign(patch, { ot_hours: Math.round(h * 4) / 4, ot_approved_by: h > 0 ? user.id : null });
  }
  if (!Object.keys(patch).length) return c.json({ ok: true });
  dbError((await db.from("time_punches").update(patch).eq("id", id)).error);
  await audit(db, user, b.otHours !== undefined && Object.keys(patch).length <= 2 ? "Approve overtime" : "Change shift", "time_punch", id, patch);
  return c.json({ ok: true });
});

// Owners delete shifts: a time-in made by mistake, a duplicate, a test. Logged in the audit trail
// with the whole row. If the pay period's payroll is already recorded, the answer says so, since
// the booked payroll no longer matches the time log.
time.post("/punches/delete", async (c) => {
  const user = c.get("user");
  if (user.role !== "Owner") forbidden("Only an Owner deletes shifts.");
  const { ids } = await c.req.json<{ ids?: unknown }>();
  if (!Array.isArray(ids) || !ids.length || ids.length > 200 || !ids.every((i) => Number.isInteger(i) && i > 0)) badRequest("Choose the shifts to delete.");
  const db = serviceClient(c.env);
  const { data, error } = await db.from("time_punches").delete().in("id", ids as number[]).select("*");
  dbError(error);
  const rows = data ?? [];
  for (const r of rows) await audit(db, user, "Delete shift", "time_punch", r.id, r);
  const periodEnds = [...new Set(rows.map((r) => periodOf(String(r.work_date)).to))];
  let recorded: string[] = [];
  if (periodEnds.length) {
    const { data: paid, error: pErr } = await db.from("entries").select("entry_date").eq("transaction_type", 22).eq("status", "Approved").in("entry_date", periodEnds);
    dbError(pErr);
    recorded = [...new Set((paid ?? []).map((e) => String(e.entry_date)))];
  }
  return c.json({ deleted: rows.length, payrollRecordedFor: recorded });
});

// Short-lived link to a time-in / time-out photo.
time.get("/photo", async (c) => {
  const path = c.req.query("path");
  if (!isPhotoPath(path)) badRequest("Unknown photo.");
  const { data, error } = await serviceClient(c.env).storage.from("attachments").createSignedUrl(path, 600);
  if (error || !data) badRequest("Photo not found.");
  return c.json({ url: data.signedUrl });
});

// ---------- Payroll ----------

time.get("/payroll", async (c) => {
  const period = periodOf(isDate(c.req.query("from")) ? c.req.query("from")! : manilaDate(Date.now()));
  return c.json(await buildPayroll(c.env, serviceClient(c.env), period));
});

// How much to deduct from one employee's pay this period for one receivable. amount null goes
// back to the default (as much of the balance as the pay covers).
time.put("/payroll/deductions", async (c) => {
  const b = await c.req.json<{ from?: string; employeeId?: number; book?: string; accountCode?: string; amount?: number | null }>();
  if (!isDate(b.from) || periodOf(b.from).from !== b.from) badRequest("Choose a pay period.");
  if (!Number.isInteger(b.employeeId) || (b.book !== "Store" && b.book !== "Commissary") || !/^124\d$/.test(b.accountCode ?? "")) badRequest("Choose the employee and what to deduct.");
  const db = serviceClient(c.env);
  const key = { period_from: b.from, employee_id: b.employeeId, book: b.book, account_code: b.accountCode };
  if (b.amount === null || b.amount === undefined) {
    let q = db.from("payroll_deductions").delete();
    for (const [k, v] of Object.entries(key)) q = q.eq(k, v as string | number);
    dbError((await q).error);
  } else {
    if (!(Number(b.amount) >= 0)) badRequest("Enter an amount of zero or more.");
    dbError((await db.from("payroll_deductions").upsert({ ...key, amount: Math.round(Number(b.amount) * 100) / 100, updated_by: c.get("user").id, updated_at: new Date().toISOString() })).error);
  }
  await audit(db, c.get("user"), "Set payroll deduction", "employee", b.employeeId!, { ...key, amount: b.amount ?? null });
  return c.json({ ok: true });
});

// ---------- Tablets ----------

time.get("/devices", async (c) => {
  const { data, error } = await serviceClient(c.env).from("clock_devices").select("id, name, created_at, last_seen_at, revoked_at").order("created_at", { ascending: false });
  dbError(error);
  return c.json((data ?? []).map((d) => ({ id: d.id, name: d.name, createdAt: d.created_at, lastSeenAt: d.last_seen_at, revokedAt: d.revoked_at })));
});

// Sets up a tablet as the time clock: it gets a pass that works only for the time clock.
time.post("/devices", async (c) => {
  const user = c.get("user");
  if (!manages(user)) forbidden();
  const name = ((await c.req.json<{ name?: string }>()).name ?? "").trim() || "Time clock tablet";
  const { token, hash } = await newDeviceToken();
  const db = serviceClient(c.env);
  const { data, error } = await db.from("clock_devices").insert({ name: name.slice(0, 80), token_hash: hash, created_by: user.id }).select("id").single();
  dbError(error);
  await audit(db, user, "Set up time clock tablet", "clock_device", data!.id, { name });
  return c.json({ token });
});

time.post("/devices/:id/revoke", async (c) => {
  const db = serviceClient(c.env);
  dbError((await db.from("clock_devices").update({ revoked_at: new Date().toISOString() }).eq("id", c.req.param("id"))).error);
  await audit(db, c.get("user"), "Switch off time clock tablet", "clock_device", c.req.param("id"), {});
  return c.json({ ok: true });
});
