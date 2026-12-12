import { Hono } from "hono";
import { manilaDate, periodOf, summarize } from "../../shared/timeclock";
import { dbError } from "../db";
import type { AppContext } from "../env";
import { serviceClient } from "../supabase";
import { loadShifts } from "../timeclock";

// An employee's own time and pay, for whoever is signed in. Nothing about anyone else.
export const my = new Hono<AppContext>();

async function myEmployee(c: { env: AppContext["Bindings"]; get: (k: "user") => AppContext["Variables"]["user"] }) {
  const { data, error } = await serviceClient(c.env).from("employees").select("id, full_name, status").eq("user_id", c.get("user").id).maybeSingle();
  dbError(error);
  return data;
}

my.get("/profile", async (c) => {
  const e = await myEmployee(c);
  if (!e) return c.json({ error: "Your login isn't linked to an employee." }, 404);
  return c.json({ employeeId: e.id, fullName: e.full_name, status: e.status });
});

my.get("/time", async (c) => {
  const e = await myEmployee(c);
  if (!e) return c.json({ error: "Your login isn't linked to an employee." }, 404);
  const from = c.req.query("from");
  const period = periodOf(from && /^\d{4}-\d{2}-\d{2}$/.test(from) ? from : manilaDate(Date.now()));
  const rows = await loadShifts(serviceClient(c.env), period.from, period.to, e.id);
  return c.json({
    employee: { fullName: e.full_name, status: e.status },
    period,
    rows: rows.map((r) => ({ workDate: r.workDate, roleName: r.roleName, scheduledStart: r.scheduledStart, timeIn: r.timeIn, timeOut: r.timeOut, stale: r.stale, pay: r.pay })),
    summary: summarize(rows.map((r) => r.pay)),
  });
});
