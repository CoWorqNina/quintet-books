import { type ClipboardEvent, type FormEvent, type KeyboardEvent, useEffect, useState } from "react";
import { Link, NavLink, Route, Routes } from "react-router-dom";
import { formatPeso } from "../../shared/money";
import {
  addDays,
  formatMinutes,
  formatShiftTime,
  LATE_MULTIPLIER,
  manilaDate,
  manilaTime,
  mondayOf,
  nextPeriod,
  parseShiftTime,
  periodOf,
  previousPeriod,
  type JobRole,
  type PayPeriod,
  type PayrollEmployee,
  type PayrollSummary,
  type ShiftRow,
  type TimeEmployee,
} from "../../shared/timeclock";
import type { AppUser, Party } from "../../shared/types";
import { api } from "../lib/api";
import { useLoad } from "../lib/data";

// The admin team's time clock pages: the day's time log (fix roles and times, approve overtime),
// the weekly schedule, payroll per pay period, staff and codes, tablets, and rates.

const today = () => manilaDate(Date.now());
const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString("en-PH", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Manila" });
const fmtDay = (d: string, o: Intl.DateTimeFormatOptions = { weekday: "short", month: "short", day: "numeric" }) => new Date(`${d}T00:00:00+08:00`).toLocaleDateString("en-PH", { ...o, timeZone: "Asia/Manila" });
const periodLabel = (p: PayPeriod) => `${fmtDay(p.from, { month: "short", day: "numeric" })} – ${fmtDay(p.to, { month: "short", day: "numeric", year: "numeric" })}`;
/** ISO instant → "YYYY-MM-DDTHH:MM" in Manila time, for datetime-local inputs. */
const toLocalInput = (iso: string) => `${manilaDate(Date.parse(iso))}T${manilaTime(Date.parse(iso))}`;

export default function Time({ user }: { user: AppUser }) {
  const manages = ["Owner", "Supervisor", "Admin"].includes(user.role);
  return (
    <section className="wide">
      <h1>Time clock</h1>
      <nav className="tabs">
        <NavLink to="/time" end>
          Time log
        </NavLink>
        <NavLink to="/time/schedule">Schedule</NavLink>
        <NavLink to="/time/payroll">Payroll</NavLink>
        {manages && <NavLink to="/time/staff">Staff</NavLink>}
        {manages && <NavLink to="/time/tablets">Tablets</NavLink>}
        <NavLink to="/time/rates">Roles and rates</NavLink>
      </nav>
      <Routes>
        <Route index element={<TimeLog canEdit={manages} canDelete={user.role === "Owner"} canApproveOt={user.role === "Owner" || user.role === "Supervisor"} />} />
        <Route path="schedule" element={<Schedule canEdit={manages} />} />
        <Route path="payroll" element={<Payroll canRecord={user.role === "Owner" || user.role === "Accountant"} canEdit={manages} />} />
        {manages && <Route path="staff" element={<Staff />} />}
        {manages && <Route path="tablets" element={<Tablets />} />}
        <Route path="rates" element={<Rates canEdit={user.role === "Owner"} />} />
      </Routes>
    </section>
  );
}

function useRoles() {
  return useLoad<JobRole[]>("/time/roles").data ?? [];
}

function RoleSelect({ roles, value, onChange, disabled }: { roles: JobRole[]; value: string; onChange: (code: string) => void; disabled?: boolean }) {
  const groups = [...new Set(roles.map((r) => r.group))];
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled} aria-label="Role">
      {!value && <option value="">Choose…</option>}
      {groups.map((g) => (
        <optgroup key={g} label={g}>
          {roles
            .filter((r) => r.group === g && (r.active || r.code === value))
            .map((r) => (
              <option key={r.code} value={r.code}>
                {r.name}
              </option>
            ))}
        </optgroup>
      ))}
    </select>
  );
}

async function openPhoto(path: string) {
  const w = window.open("", "_blank");
  try {
    const { url } = await api<{ url: string }>(`/time/photo?path=${encodeURIComponent(path)}`);
    if (w) w.location.href = url;
  } catch (e) {
    w?.close();
    alert(e instanceof Error ? e.message : "Photo not found");
  }
}

// ---------- Time log ----------

function TimeLog({ canEdit, canDelete, canApproveOt }: { canEdit: boolean; canDelete: boolean; canApproveOt: boolean }) {
  const [date, setDate] = useState(today());
  const { data, error, reload } = useLoad<{ date: string; rows: ShiftRow[]; missing: string[] }>(`/time/log?date=${date}`);
  const roles = useRoles();
  const [message, setMessage] = useState<string | null>(null);
  const [editing, setEditing] = useState<number | null>(null);
  const [adding, setAdding] = useState(false);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  useEffect(() => setPicked(new Set()), [date]);

  async function patch(id: number, body: object, done?: string) {
    setMessage(null);
    try {
      await api(`/time/punches/${id}`, { method: "PATCH", body: JSON.stringify(body) });
      if (done) setMessage(done);
      setEditing(null);
      reload();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "Could not save");
    }
  }
  async function remove(rows: ShiftRow[]) {
    if (!rows.length) return;
    const what = rows.length === 1 ? `${rows[0].employeeName}'s shift on ${fmtDay(rows[0].workDate)} (in ${fmtTime(rows[0].timeIn)})` : `these ${rows.length} shifts`;
    if (!confirm(`Delete ${what}? ${rows.length === 1 ? "It's" : "They're"} removed from the time log and payroll. This can't be undone, but the audit log keeps a copy.`)) return;
    setMessage(null);
    try {
      const res = await api<{ deleted: number; payrollRecordedFor: string[] }>("/time/punches/delete", { method: "POST", body: JSON.stringify({ ids: rows.map((r) => r.id) }) });
      setMessage(
        `${res.deleted === 1 ? "Shift" : `${res.deleted} shifts`} deleted.` +
          (res.payrollRecordedFor.length ? ` The payroll for the period ending ${res.payrollRecordedFor.map((d) => fmtDay(d)).join(", ")} was already recorded, and the recorded payroll entry doesn't change by itself. If the pay should change, it needs a correcting entry.` : ""),
      );
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "Could not delete");
    }
    setEditing(null);
    setPicked(new Set());
    reload();
  }

  return (
    <>
      <div className="page-head">
        <button className="secondary small" onClick={() => setDate(addDays(date, -1))}>
          ‹ Previous day
        </button>
        <input type="date" value={date} max={today()} onChange={(e) => e.target.value && setDate(e.target.value)} aria-label="Date" />
        <button className="secondary small" onClick={() => setDate(addDays(date, 1))} disabled={date >= today()}>
          Next day ›
        </button>
        {date !== today() && (
          <button className="link" onClick={() => setDate(today())}>
            Today
          </button>
        )}
        <span className="spacer" />
        {canDelete && picked.size > 0 && (
          <button className="secondary small" onClick={() => remove((data?.rows ?? []).filter((r) => picked.has(r.id)))}>
            Delete {picked.size} selected
          </button>
        )}
        {canEdit && (
          <button className="small" onClick={() => setAdding(!adding)}>
            Add a shift
          </button>
        )}
      </div>
      <p className="muted small">
        {fmtDay(date, { weekday: "long", month: "long", day: "numeric", year: "numeric" })}. Hourly rate = day rate ÷ shift hours. Late: every minute after the scheduled start, deducted at {LATE_MULTIPLIER}× the hourly rate. Left early: deducted at the hourly rate. Overtime: only hours approved by a Supervisor or Owner, at the hourly rate.
      </p>
      {error && <p className="error">{error}</p>}
      {message && <p className="notice">{message}</p>}
      {adding && <AddShift date={date} roles={roles} onDone={() => (setAdding(false), reload())} />}
      {data && (
        <div className="table-wrap">
          <table className="timelog">
            <thead>
              <tr>
                {canDelete && (
                  <th>
                    <input
                      type="checkbox"
                      aria-label="Select all shifts"
                      checked={!!data.rows.length && picked.size === data.rows.length}
                      onChange={(e) => setPicked(new Set(e.target.checked ? data.rows.map((r) => r.id) : []))}
                    />
                  </th>
                )}
                <th>Name</th>
                <th>Role</th>
                <th>Charged to</th>
                <th>Schedule</th>
                <th>In</th>
                <th>Out</th>
                <th className="num">Late ×{LATE_MULTIPLIER}</th>
                <th className="num">Left early</th>
                <th className="num">Stayed past</th>
                <th>OT approved</th>
                <th className="num">Pay</th>
                <th>Photos</th>
                {(canEdit || canDelete) && <th />}
              </tr>
            </thead>
            <tbody>
              {data.rows.map((r) => (
                <tr key={r.id} className={r.stale ? "stale" : undefined}>
                  {canDelete && (
                    <td>
                      <input
                        type="checkbox"
                        aria-label={`Select ${r.employeeName}'s shift`}
                        checked={picked.has(r.id)}
                        onChange={(e) => {
                          const next = new Set(picked);
                          if (e.target.checked) next.add(r.id);
                          else next.delete(r.id);
                          setPicked(next);
                        }}
                      />
                    </td>
                  )}
                  <td>
                    <strong>{r.employeeName}</strong>
                  </td>
                  <td>{canEdit ? <RoleSelect roles={roles} value={r.roleCode} onChange={(code) => patch(r.id, { roleCode: code }, `${r.employeeName}'s role changed; the rate follows it.`)} /> : r.roleName}</td>
                  <td>
                    {r.book === "Commissary" ? "Commissary" : r.profitCenter}
                    {r.accountCode === "6105" && <span className="muted"> · Admin</span>}
                  </td>
                  <td>{r.scheduledStart ? `${formatShiftTime(r.scheduledStart)} · ${r.shiftHours}h` : <span className="badge warn">Not scheduled</span>}</td>
                  {editing === r.id ? (
                    <EditTimes r={r} onSave={(b) => patch(r.id, b, "Times saved.")} onCancel={() => setEditing(null)} />
                  ) : (
                    <>
                      <td>{fmtTime(r.timeIn)}</td>
                      <td>{r.timeOut ? fmtTime(r.timeOut) : r.stale ? <span className="badge error">No time-out</span> : <span className="badge info">Still in</span>}</td>
                    </>
                  )}
                  <td className="num">{r.pay.lateMinutes ? <span className="danger">{formatMinutes(r.pay.lateMinutes)} −{formatPeso(r.pay.lateCents)}</span> : "–"}</td>
                  <td className="num">{r.pay.earlyMinutes ? <span className="danger">{formatMinutes(r.pay.earlyMinutes)} −{formatPeso(r.pay.earlyCents)}</span> : "–"}</td>
                  <td className="num">{r.pay.overMinutes >= 15 ? formatMinutes(r.pay.overMinutes) : "–"}</td>
                  <td>
                    {r.pay.overMinutes >= 15 ? (
                      canApproveOt ? (
                        <OtInput value={r.otHours} max={r.pay.overMinutes / 60} onSave={(h) => patch(r.id, { otHours: h }, `Overtime for ${r.employeeName}: ${h} h approved.`)} />
                      ) : (
                        `${r.otHours} h`
                      )
                    ) : (
                      "–"
                    )}
                  </td>
                  <td className="num">{r.pay.open ? "–" : <strong>{formatPeso(r.pay.payCents)}</strong>}</td>
                  <td>
                    {r.photoIn && (
                      <button className="link" onClick={() => openPhoto(r.photoIn!)}>
                        In
                      </button>
                    )}
                    {r.photoIn && r.photoOut && " · "}
                    {r.photoOut && (
                      <button className="link" onClick={() => openPhoto(r.photoOut!)}>
                        Out
                      </button>
                    )}
                  </td>
                  {(canEdit || canDelete) && (
                    <td>
                      {canEdit && editing !== r.id && (
                        <button className="link" onClick={() => setEditing(r.id)}>
                          Edit times
                        </button>
                      )}
                      {canDelete && (
                        <>
                          {canEdit && editing !== r.id && " · "}
                          <button className="link danger" onClick={() => remove([r])}>
                            Delete
                          </button>
                        </>
                      )}
                    </td>
                  )}
                </tr>
              ))}
              {!data.rows.length && (
                <tr>
                  <td colSpan={13 + (canDelete ? 1 : 0)} className="muted">
                    Nobody timed in on this day.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
      {data && data.missing.length > 0 && (
        <p className="error small">
          Scheduled but no time-in: {data.missing.join(", ")}
        </p>
      )}
      {data?.rows.some((r) => r.stale) && <p className="error small">“No time-out” shifts aren't paid until someone fixes the time out (Edit times).</p>}
    </>
  );
}

function OtInput({ value, max, onSave }: { value: number; max: number; onSave: (h: number) => void }) {
  const [v, setV] = useState(String(value));
  useEffect(() => setV(String(value)), [value]);
  const save = () => {
    const h = Number(v);
    if (Number.isFinite(h) && h !== value) onSave(Math.max(0, h));
  };
  return (
    <input
      className="ot"
      type="number"
      min={0}
      step={0.25}
      max={Math.floor(max * 4) / 4}
      value={v}
      onChange={(e) => setV(e.target.value)}
      onBlur={save}
      onKeyDown={(e) => e.key === "Enter" && save()}
      aria-label="Approved overtime hours"
      title={`Stayed ${formatMinutes(Math.round(max * 60))} past the shift`}
    />
  );
}

function EditTimes({ r, onSave, onCancel }: { r: ShiftRow; onSave: (b: { timeIn: string; timeOut: string | null }) => void; onCancel: () => void }) {
  const [tin, setTin] = useState(toLocalInput(r.timeIn));
  const [tout, setTout] = useState(r.timeOut ? toLocalInput(r.timeOut) : "");
  return (
    <td colSpan={2}>
      <div className="row-actions">
        <input type="datetime-local" value={tin} onChange={(e) => setTin(e.target.value)} aria-label="Time in" />
        <input type="datetime-local" value={tout} onChange={(e) => setTout(e.target.value)} aria-label="Time out" />
        <button className="small" onClick={() => onSave({ timeIn: tin, timeOut: tout || null })}>
          Save
        </button>
        <button className="link" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </td>
  );
}

function AddShift({ date, roles, onDone }: { date: string; roles: JobRole[]; onDone: () => void }) {
  const employees = useLoad<TimeEmployee[]>("/time/employees").data ?? [];
  const [employeeId, setEmployeeId] = useState("");
  const [roleCode, setRoleCode] = useState("");
  const [tin, setTin] = useState(`${date}T07:00`);
  const [tout, setTout] = useState("");
  const [error, setError] = useState<string | null>(null);
  async function submit(e: FormEvent) {
    e.preventDefault();
    try {
      await api("/time/punches", { method: "POST", body: JSON.stringify({ employeeId: Number(employeeId), roleCode, timeIn: tin, timeOut: tout || null }) });
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not add the shift");
    }
  }
  return (
    <form className="card row-actions" onSubmit={submit}>
      <strong>Add a shift someone forgot to clock</strong>
      <select value={employeeId} onChange={(e) => setEmployeeId(e.target.value)} required aria-label="Employee">
        <option value="">Employee…</option>
        {employees
          .filter((x) => x.active)
          .map((x) => (
            <option key={x.id} value={x.id}>
              {x.fullName}
            </option>
          ))}
      </select>
      <RoleSelect roles={roles} value={roleCode} onChange={setRoleCode} />
      <label>
        Time in
        <input type="datetime-local" value={tin} onChange={(e) => setTin(e.target.value)} required />
      </label>
      <label>
        Time out
        <input type="datetime-local" value={tout} onChange={(e) => setTout(e.target.value)} />
      </label>
      <button type="submit" disabled={!employeeId || !roleCode}>
        Add
      </button>
      {error && <span className="error">{error}</span>}
    </form>
  );
}

// ---------- Schedule ----------

type Week = { week: string; days: string[]; rows: { employeeId: number; name: string; cells: string[] }[] };

function Schedule({ canEdit }: { canEdit: boolean }) {
  const [week, setWeek] = useState(mondayOf(today()));
  const { data, error, reload } = useLoad<Week>(`/time/schedule?week=${week}`);
  const [cells, setCells] = useState<Record<string, string>>({});
  const [bad, setBad] = useState<Set<string>>(new Set());
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!data) return;
    const next: Record<string, string> = {};
    data.rows.forEach((r) => r.cells.forEach((v, i) => (next[`${r.employeeId}|${data.days[i]}`] = v === "OFF" ? "OFF" : v ? formatShiftTime(v) : "")));
    setCells(next);
    setBad(new Set());
  }, [data]);

  async function save(updates: { key: string; text: string }[]) {
    const ok: { employeeId: number; date: string; value: string }[] = [];
    const nextBad = new Set(bad);
    const nextCells = { ...cells };
    for (const { key, text } of updates) {
      const v = parseShiftTime(text);
      nextCells[key] = text;
      if (v === null) {
        nextBad.add(key);
        continue;
      }
      nextBad.delete(key);
      nextCells[key] = v === "OFF" ? "OFF" : v ? formatShiftTime(v) : "";
      const [employeeId, date] = key.split("|");
      ok.push({ employeeId: Number(employeeId), date, value: v });
    }
    setCells(nextCells);
    setBad(nextBad);
    if (!ok.length) return;
    try {
      await api("/time/schedule", { method: "PUT", body: JSON.stringify({ cells: ok }) });
      setMessage(null);
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "Could not save the schedule");
    }
  }

  const focusCell = (r: number, c: number) => {
    const el = document.querySelector<HTMLInputElement>(`input.cell[data-r="${r}"][data-c="${c}"]`);
    if (el) {
      el.focus();
      el.select();
    }
  };
  function onKey(e: KeyboardEvent<HTMLInputElement>, r: number, c: number) {
    const el = e.currentTarget;
    const move: Record<string, [number, number] | null> = {
      ArrowDown: [r + 1, c],
      Enter: [r + 1, c],
      ArrowUp: [r - 1, c],
      ArrowRight: el.selectionStart === el.value.length ? [r, c + 1] : null,
      ArrowLeft: el.selectionEnd === 0 ? [r, c - 1] : null,
    };
    const to = move[e.key];
    if (to) {
      e.preventDefault();
      focusCell(...to);
    }
  }
  // Paste a block copied from Excel or Google Sheets, starting at this cell.
  function onPaste(e: ClipboardEvent<HTMLInputElement>, r: number, c: number) {
    const text = e.clipboardData.getData("text");
    if (!/[\t\n]/.test(text) || !data) return;
    e.preventDefault();
    const updates: { key: string; text: string }[] = [];
    text
      .replace(/\r/g, "")
      .replace(/\n$/, "")
      .split("\n")
      .forEach((line, i) =>
        line.split("\t").forEach((v, j) => {
          const row = data.rows[r + i];
          const day = data.days[c + j];
          if (row && day) updates.push({ key: `${row.employeeId}|${day}`, text: v });
        }),
      );
    save(updates);
  }

  async function copyLastWeek() {
    if (!confirm("Replace this week's schedule with last week's?")) return;
    try {
      await api("/time/schedule/copy", { method: "POST", body: JSON.stringify({ week }) });
      reload();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "Could not copy");
    }
  }

  const t = today();
  return (
    <>
      <div className="page-head">
        <button className="secondary small" onClick={() => setWeek(addDays(week, -7))}>
          ‹ Previous week
        </button>
        <strong>Week of {fmtDay(week, { month: "long", day: "numeric", year: "numeric" })}</strong>
        <button className="secondary small" onClick={() => setWeek(addDays(week, 7))}>
          Next week ›
        </button>
        {week !== mondayOf(t) && (
          <button className="link" onClick={() => setWeek(mondayOf(t))}>
            This week
          </button>
        )}
        <span className="spacer" />
        {canEdit && (
          <button className="secondary small" onClick={copyLastWeek}>
            Copy last week
          </button>
        )}
      </div>
      <p className="muted small">
        Type each person's start time like a spreadsheet: 7, 7:30, 2pm or 14:00, or OFF. A blank cell means not scheduled. Arrow keys and Enter move between cells, and you can paste a block from Excel or Google Sheets. Changes save as you go. The shift length comes from the role they pick when they time in.
      </p>
      {error && <p className="error">{error}</p>}
      {message && <p className="error">{message}</p>}
      {data && (
        <div className="table-wrap">
          <table className="sheet">
            <thead>
              <tr>
                <th>Name</th>
                {data.days.map((d) => (
                  <th key={d} className={d === t ? "today" : undefined}>
                    {fmtDay(d, { weekday: "short", day: "numeric" })}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.rows.map((row, r) => (
                <tr key={row.employeeId}>
                  <td>
                    <strong>{row.name}</strong>
                  </td>
                  {data.days.map((d, c) => {
                    const key = `${row.employeeId}|${d}`;
                    const v = cells[key] ?? "";
                    return (
                      <td key={d} className={d === t ? "today" : undefined}>
                        <input
                          className={`cell${v === "OFF" ? " off" : ""}${bad.has(key) ? " bad" : ""}`}
                          data-r={r}
                          data-c={c}
                          value={v}
                          readOnly={!canEdit}
                          title={bad.has(key) ? "Use a time like 7, 7:30, 2pm or 14:00, or OFF" : undefined}
                          aria-label={`${row.name} ${fmtDay(d)}`}
                          onChange={(e) => setCells({ ...cells, [key]: e.target.value })}
                          onBlur={(e) => canEdit && e.target.value !== (data.rows[r].cells[c] === "OFF" ? "OFF" : data.rows[r].cells[c] ? formatShiftTime(data.rows[r].cells[c]) : "") && save([{ key, text: e.target.value }])}
                          onFocus={(e) => e.target.select()}
                          onKeyDown={(e) => onKey(e, r, c)}
                          onPaste={(e) => canEdit && onPaste(e, r, c)}
                        />
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td>On shift</td>
                {data.days.map((d) => (
                  <td key={d} className="num center-text">
                    {data.rows.filter((r) => {
                      const v = cells[`${r.employeeId}|${d}`];
                      return v && v !== "OFF";
                    }).length}
                  </td>
                ))}
              </tr>
            </tfoot>
          </table>
        </div>
      )}
      {data && !data.rows.length && (
        <p className="muted">
          No staff yet. Add them in <Link to="/time/staff">Staff</Link>.
        </p>
      )}
    </>
  );
}

// ---------- Payroll ----------

function Payroll({ canRecord, canEdit }: { canRecord: boolean; canEdit: boolean }) {
  const [period, setPeriod] = useState(periodOf(today()));
  const { data, error, reload } = useLoad<PayrollSummary>(`/time/payroll?from=${period.from}`);
  const [open, setOpen] = useState<number | null>(null);
  const accountNames: Record<string, string> = { "6100": "Salaries & Wages – Store", "6105": "Salaries & Wages – Admin", "6110": "Salaries & Wages – Commissary" };

  function grossLink(book: "Store" | "Commissary") {
    const lines = data!.byAccount.filter((a) => a.book === book && a.cents > 0).map((a) => ({ account: a.accountCode, ...(a.profitCenter ? { profitCenter: a.profitCenter } : {}), amount: (a.cents / 100).toFixed(2) }));
    const deductions = data!.deductions.filter((d) => d.book === book).map((d) => ({ employee: d.partyId, receivable: d.accountCode, amount: (d.cents / 100).toFixed(2) }));
    const params = new URLSearchParams({ template: "22", book, date: data!.period.to, gross: JSON.stringify(lines) });
    if (deductions.length) params.set("deductions", JSON.stringify(deductions));
    return `/entries/new?${params}`;
  }
  function downloadCsv() {
    const s = data!;
    const q = (v: string | number) => `"${String(v).replace(/"/g, '""')}"`;
    const kinds = [...new Set(s.employees.flatMap((e) => e.deductions.map((d) => d.accountName)))].sort();
    const ded = (e: PayrollEmployee, k: string) => e.deductions.filter((d) => d.accountName === k).reduce((t, d) => t + d.amountCents, 0) / 100;
    const head = ["Employee", "Status", "Days", "Day rates", "Late minutes", "Late deduction", "Left early minutes", "Early deduction", "OT hours", "OT pay", "Pay", ...kinds.map((k) => `Less: ${k}`), "Net before government deductions"];
    const rows = s.employees.map((e) => [e.name, e.status, e.summary.days, e.summary.rateCents / 100, e.summary.lateMinutes, e.summary.lateCents / 100, e.summary.earlyMinutes, e.summary.earlyCents / 100, e.summary.otHours, e.summary.otCents / 100, e.summary.payCents / 100, ...kinds.map((k) => ded(e, k)), e.netCents / 100]);
    const totalDed = (k: string) => s.employees.reduce((t, e) => t + ded(e, k), 0);
    const totalNet = s.employees.reduce((t, e) => t + e.netCents, 0) / 100;
    const csv = [`Payroll ${s.period.from} to ${s.period.to}, payday ${s.period.payday}`, head.map(q).join(","), ...rows.map((r) => r.map(q).join(",")), ["Total", "", s.total.days, s.total.rateCents / 100, s.total.lateMinutes, s.total.lateCents / 100, s.total.earlyMinutes, s.total.earlyCents / 100, s.total.otHours, s.total.otCents / 100, s.total.payCents / 100, ...kinds.map(totalDed), totalNet].map(q).join(",")].join("\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    a.download = `payroll-${s.period.from}-to-${s.period.to}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  const bookTotal = (pred: (a: PayrollSummary["byAccount"][number]) => boolean) => (data?.byAccount.filter(pred).reduce((s, a) => s + a.cents, 0) ?? 0);
  return (
    <>
      <div className="page-head">
        <button className="secondary small" onClick={() => setPeriod(previousPeriod(period))}>
          ‹ Previous
        </button>
        <strong>{periodLabel(period)}</strong>
        <button className="secondary small" onClick={() => setPeriod(nextPeriod(period))}>
          Next ›
        </button>
        <span className="badge info">Payday {fmtDay(period.payday)}</span>
        <span className="spacer" />
        {data && data.employees.length > 0 && (
          <button className="secondary small" onClick={downloadCsv}>
            Download summary (CSV)
          </button>
        )}
      </div>
      <p className="muted small">
        Day rates follow the role picked at time-in; fix roles and approve overtime in the Time log. Food charges, cash advances and shortages come from the books, through each person's link to the People list (Staff tab): by default food charges and shortages come off in full and cash advances by each person's fixed amount per payday (set in Staff), as far as the pay covers it. Click a name to change an amount for this payday only. SSS, PhilHealth, Pag-IBIG and withholding tax are added on the payroll accrual (#22).
      </p>
      {error && <p className="error">{error}</p>}
      {data && (
        <>
          {(data.issues.stale > 0 || data.issues.open > 0) && (
            <p className="error small">
              {data.issues.stale > 0 && `${data.issues.stale} shift${data.issues.stale > 1 ? "s have" : " has"} no time-out and ${data.issues.stale > 1 ? "aren't" : "isn't"} counted; fix them in the Time log. `}
              {data.issues.open > 0 && `${data.issues.open} shift${data.issues.open > 1 ? "s are" : " is"} still open.`}
            </p>
          )}
          {data.unlinked.length > 0 && (
            <p className="error small">
              Not linked to the People list, so no food charges or cash advances can be deducted: {data.unlinked.join(", ")}. Link them in <Link to="/time/staff">Staff</Link>.
            </p>
          )}
          {data.notOnClock.length > 0 && (
            <p className="muted small">
              Also owe food charges, cash advances or shortages but aren't on the time clock: {data.notOnClock.map((p) => `${p.name} (${formatPeso(p.cents)})`).join(", ")}.
            </p>
          )}
          <div className="tiles">
            <div className="tile">
              <span className="label">Total wages</span>
              <strong>{formatPeso(data.total.payCents)}</strong>
            </div>
            <div className="tile">
              <span className="label">GGC</span>
              <strong>{formatPeso(bookTotal((a) => a.profitCenter === "GGC"))}</strong>
            </div>
            <div className="tile">
              <span className="label">The Nest</span>
              <strong>{formatPeso(bookTotal((a) => a.profitCenter === "The Nest"))}</strong>
            </div>
            <div className="tile">
              <span className="label">Commissary</span>
              <strong>{formatPeso(bookTotal((a) => a.book === "Commissary"))}</strong>
            </div>
            <div className="tile">
              <span className="label">Deductions</span>
              <strong>{formatPeso(data.deductions.reduce((t, d) => t + d.cents, 0))}</strong>
            </div>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th className="num">Days</th>
                  <th className="num">Day rates</th>
                  <th className="num">Late ×{LATE_MULTIPLIER}</th>
                  <th className="num">Left early</th>
                  <th className="num">Overtime</th>
                  <th className="num">Pay</th>
                  <th className="num">Deductions</th>
                  <th className="num">Net</th>
                </tr>
              </thead>
              <tbody>
                {data.employees.map((e) => [
                  <tr key={e.employeeId}>
                    <td>
                      <button className="link" onClick={() => setOpen(open === e.employeeId ? null : e.employeeId)} aria-expanded={open === e.employeeId}>
                        <strong>{e.name}</strong>
                      </button>{" "}
                      {e.status === "Probationary" && <span className="badge">probationary</span>}
                      {!e.partyId && <span className="badge warn">not linked</span>}
                    </td>
                    <td className="num">{e.summary.days}</td>
                    <td className="num">{formatPeso(e.summary.rateCents)}</td>
                    <td className="num">{e.summary.lateCents ? <span className="danger">{formatMinutes(e.summary.lateMinutes)} −{formatPeso(e.summary.lateCents)}</span> : "–"}</td>
                    <td className="num">{e.summary.earlyCents ? <span className="danger">{formatMinutes(e.summary.earlyMinutes)} −{formatPeso(e.summary.earlyCents)}</span> : "–"}</td>
                    <td className="num">{e.summary.otCents ? `${e.summary.otHours} h +${formatPeso(e.summary.otCents)}` : "–"}</td>
                    <td className="num">{formatPeso(e.summary.payCents)}</td>
                    <td className="num">{e.deductionCents ? <span className="danger">−{formatPeso(e.deductionCents)}</span> : "–"}</td>
                    <td className="num">
                      <strong>{formatPeso(e.netCents)}</strong>
                    </td>
                  </tr>,
                  open === e.employeeId && (
                    <tr key={`${e.employeeId}-d`} className="detail">
                      <td colSpan={9}>
                        <Deductions e={e} from={data.period.from} canEdit={canEdit} onSaved={reload} />
                      </td>
                    </tr>
                  ),
                ])}
                {!data.employees.length && (
                  <tr>
                    <td colSpan={9} className="muted">
                      No shifts in this period.
                    </td>
                  </tr>
                )}
              </tbody>
              {data.employees.length > 0 && (
                <tfoot>
                  <tr className="total">
                    <td>Total</td>
                    <td className="num">{data.total.days}</td>
                    <td className="num">{formatPeso(data.total.rateCents)}</td>
                    <td className="num">−{formatPeso(data.total.lateCents)}</td>
                    <td className="num">−{formatPeso(data.total.earlyCents)}</td>
                    <td className="num">+{formatPeso(data.total.otCents)}</td>
                    <td className="num">{formatPeso(data.total.payCents)}</td>
                    <td className="num">−{formatPeso(data.employees.reduce((t, e) => t + e.deductionCents, 0))}</td>
                    <td className="num">{formatPeso(data.employees.reduce((t, e) => t + e.netCents, 0))}</td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
          {data.byAccount.length > 0 && (
            <div className="card">
              <h2>Record in the books</h2>
              <p className="muted small">
                Gross pay by salary account, and deductions by book (each comes off the receivable in the book it was charged in). {canRecord ? "Each button opens the Payroll Accrual (#22) for that book, dated the last day of the period, with the gross pay and deductions filled in. Add SSS, PhilHealth, Pag-IBIG and withholding, attach the summary CSV, and submit." : "An Owner or the Accountant records it as the Payroll Accrual (#22)."}
              </p>
              <table className="lines">
                <tbody>
                  {data.byAccount.map((a) => (
                    <tr key={`${a.book}${a.accountCode}${a.profitCenter}`}>
                      <td>
                        {a.book} · {a.accountCode} {accountNames[a.accountCode] ?? ""}
                        {a.profitCenter && ` · ${a.profitCenter}`}
                      </td>
                      <td className="num">{formatPeso(a.cents)}</td>
                    </tr>
                  ))}
                  {(["Store", "Commissary"] as const).map((b) => {
                    const cents = data.deductions.filter((d) => d.book === b).reduce((t, d) => t + d.cents, 0);
                    return cents ? (
                      <tr key={`ded-${b}`}>
                        <td>{b} · Less deductions (food charges, cash advances, shortages)</td>
                        <td className="num danger">−{formatPeso(cents)}</td>
                      </tr>
                    ) : null;
                  })}
                </tbody>
              </table>
              {canRecord && (
                <div className="row-actions">
                  {(["Store", "Commissary"] as const)
                    .filter((b) => data.byAccount.some((a) => a.book === b) || data.deductions.some((d) => d.book === b))
                    .map((b) => (
                      <Link key={b} className="button" to={grossLink(b)}>
                        Record {b} payroll (#22)
                      </Link>
                    ))}
                </div>
              )}
              {period.to >= today() && <p className="error small">This period isn't over yet; record it after the {fmtDay(period.to, { month: "short", day: "numeric" })}.</p>}
            </div>
          )}
        </>
      )}
    </>
  );
}

function Deductions({ e, from, canEdit, onSaved }: { e: PayrollEmployee; from: string; canEdit: boolean; onSaved: () => void }) {
  const [message, setMessage] = useState<string | null>(null);
  async function save(d: PayrollEmployee["deductions"][number], text: string | null) {
    setMessage(null);
    const amount = text === null ? null : Number(text.replace(/,/g, ""));
    if (amount !== null && !(amount >= 0)) return setMessage("Enter an amount of zero or more.");
    try {
      await api("/time/payroll/deductions", { method: "PUT", body: JSON.stringify({ from, employeeId: e.employeeId, book: d.book, accountCode: d.accountCode, amount }) });
      onSaved();
    } catch (x) {
      setMessage(x instanceof Error ? x.message : "Could not save");
    }
  }
  if (!e.partyId) return <p className="muted small">Link {e.name} to the People list in Staff to see what they owe.</p>;
  if (!e.deductions.length) return <p className="muted small">{e.name} owes nothing on food charges, cash advances or shortages in the approved entries.</p>;
  return (
    <div className="narrow-left">
      <table className="lines">
        <thead>
          <tr>
            <th>Owes · approved entries</th>
            <th className="num">Balance</th>
            <th className="num">Deduct this payday</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {e.deductions.map((d) => [
            <tr key={`${d.book}${d.accountCode}`}>
              <td>
                {d.accountName} <span className="muted small">· {d.book}</span>
              </td>
              <td className="num">{formatPeso(d.balanceCents)}</td>
              <td className="num">
                {canEdit ? (
                  <input
                    className="rate"
                    inputMode="decimal"
                    defaultValue={(d.amountCents / 100).toFixed(2)}
                    key={`${d.amountCents}`}
                    aria-label={`Deduct for ${d.accountName}`}
                    onBlur={(x) => x.target.value !== (d.amountCents / 100).toFixed(2) && save(d, x.target.value)}
                    onKeyDown={(x) => x.key === "Enter" && x.currentTarget.blur()}
                  />
                ) : (
                  formatPeso(d.amountCents)
                )}
              </td>
              <td>
                {d.chosen ? (
                  canEdit && (
                    <button className="link small" onClick={() => save(d, null)}>
                      Back to default
                    </button>
                  )
                ) : (
                  <span className="muted small">{d.amountCents >= d.balanceCents ? "full balance" : d.accountCode === "1242" && e.advancePerPaydayCents !== null && d.amountCents <= e.advancePerPaydayCents ? "fixed per payday" : "as much as the pay covers"}</span>
                )}
              </td>
            </tr>,
            ...(d.entries ?? []).map((x, i) => (
              <tr key={`${d.book}${d.accountCode}-${x.entryId}-${i}`} className="from-books">
                <td colSpan={2} className="small muted">
                  {fmtDay(x.date, { month: "short", day: "numeric", year: "numeric" })} · Entry #{x.entryId} · {x.description}
                </td>
                <td className={`num small${x.cents < 0 ? " muted" : ""}`}>{x.cents < 0 ? `−${formatPeso(-x.cents)} paid` : formatPeso(x.cents)}</td>
                <td />
              </tr>
            )),
          ])}
        </tbody>
      </table>
      {message && <p className="error small">{message}</p>}
    </div>
  );
}

// ---------- Staff ----------

function Staff() {
  const { data, error, reload } = useLoad<TimeEmployee[]>("/time/employees");
  const people = useLoad<Party[]>("/parties?type=Employee").data ?? [];
  const roles = useRoles();
  const restricted = roles.filter((r) => r.restricted);
  const [message, setMessage] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [status, setStatus] = useState<"Regular" | "Probationary">("Regular");
  const [showInactive, setShowInactive] = useState(false);

  const linked = new Set((data ?? []).map((e) => e.partyId).filter(Boolean));
  const personName = (id: string | null) => people.find((p) => p.id === id)?.name;

  async function call(path: string, method: string, body: object | null, done: string) {
    setMessage(null);
    try {
      await api(path, { method, body: body ? JSON.stringify(body) : undefined });
      setMessage(done);
      reload();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "Could not save");
    }
  }
  async function add(e: FormEvent) {
    e.preventDefault();
    await call("/time/employees", "POST", { fullName: name, status }, `${name} added. Link them to the People list once they're added there, and set their 4-digit code.`);
    setName("");
  }
  function setPin(emp: TimeEmployee) {
    const pin = prompt(`4-digit code for ${emp.fullName} (the one they picked):`);
    if (pin === null) return;
    if (!/^\d{4}$/.test(pin)) return setMessage("The code is exactly 4 numbers.");
    call(`/time/employees/${emp.id}/pin`, "PUT", { pin }, `Code saved for ${emp.fullName}.`);
  }
  function giveLogin(emp: TimeEmployee) {
    const email = prompt(`Email for ${emp.fullName}'s employee login. They'll get an email to set a password, then can see their own time and pay.`);
    if (!email) return;
    call(`/time/employees/${emp.id}/login`, "POST", { email }, `Login set up for ${emp.fullName}.`);
  }
  function link(emp: TimeEmployee, partyId: string) {
    call(`/time/employees/${emp.id}`, "PATCH", { partyId: partyId || null }, partyId ? `${emp.fullName} is linked to ${personName(partyId)}.` : `${emp.fullName} is no longer linked.`);
  }

  const list = (data ?? []).filter((e) => showInactive || e.active);
  return (
    <>
      <form className="row-actions" onSubmit={add}>
        <input placeholder="Someone not in the People list yet" value={name} onChange={(e) => setName(e.target.value)} required aria-label="Name of someone not in the People list" />
        <select value={status} onChange={(e) => setStatus(e.target.value as typeof status)} aria-label="Status">
          <option>Regular</option>
          <option>Probationary</option>
        </select>
        <button type="submit" className="secondary">
          Add
        </button>
        <span className="spacer" />
        <label className="inline-check">
          <input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} /> Show inactive
        </label>
      </form>
      <p className="muted small">
        Everyone in the People list with type Employee is here automatically, under the same name, and goes inactive here when they're made inactive there. That record is also where their staff food charges (#6), cash advances (#26) and shortages are, so payroll can deduct what they owe. To add someone new, add them to the People list (People › Add, type Employee); the box above is only for someone who can't be added there yet. Then set their 4-digit code so their name works on the tablet.
      </p>
      <p className="muted small">Probationary staff see only the trainee roles on the tablet; switch them to Regular when they pass. Codes are never shown, only replaced. The employee login is separate from the tablet code: it's for seeing their own time and pay.</p>
      {error && <p className="error">{error}</p>}
      {message && <p className="notice">{message}</p>}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>People list</th>
              <th>Status</th>
              <th title="Fixed amount taken from each payday until the cash advance is paid off. Empty: the whole balance.">Cash advance / payday</th>
              {restricted.length > 0 && <th>Also allowed</th>}
              <th>Tablet code</th>
              <th>Employee login</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.map((e) => (
              <tr key={e.id} className={e.active ? undefined : "inactive"}>
                <td>
                  <strong>{e.fullName}</strong>
                </td>
                <td>
                  <select value={e.partyId ?? ""} onChange={(x) => link(e, x.target.value)} aria-label={`${e.fullName} in the People list`} className={e.partyId ? undefined : "warn"}>
                    {!e.partyId && <option value="">Not linked</option>}
                    {e.partyId && !people.some((p) => p.id === e.partyId) && <option value={e.partyId}>(inactive in the People list)</option>}
                    {people
                      .filter((p) => p.id === e.partyId || !linked.has(p.id))
                      .map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                  </select>
                </td>
                <td>
                  <select value={e.status} onChange={(x) => call(`/time/employees/${e.id}`, "PATCH", { status: x.target.value }, `${e.fullName} is now ${x.target.value}.`)} aria-label="Status">
                    <option>Regular</option>
                    <option>Probationary</option>
                  </select>
                </td>
                <td>
                  <input
                    className="rate"
                    inputMode="decimal"
                    placeholder="Whole balance"
                    key={`${e.id}-${e.advancePerPaydayCents}`}
                    defaultValue={e.advancePerPaydayCents === null ? "" : (e.advancePerPaydayCents / 100).toFixed(2)}
                    aria-label={`${e.fullName} cash advance per payday`}
                    onKeyDown={(x) => x.key === "Enter" && x.currentTarget.blur()}
                    onBlur={(x) => {
                      const text = x.target.value.replace(/,/g, "").trim();
                      const was = e.advancePerPaydayCents === null ? "" : (e.advancePerPaydayCents / 100).toFixed(2);
                      if (text === was || (text && Number(text).toFixed(2) === was)) return;
                      if (text && !(Number(text) >= 0)) return setMessage("Enter an amount, or leave it empty.");
                      call(`/time/employees/${e.id}`, "PATCH", { advancePerPayday: text ? Number(text) : null }, text ? `${e.fullName}: ${formatPeso(Math.round(Number(text) * 100))} off each payday until their cash advance is paid.` : `${e.fullName}: the whole cash advance balance comes off the next payday.`);
                    }}
                  />
                </td>
                {restricted.length > 0 && (
                  <td>
                    {restricted.map((r) => (
                      <label key={r.code} className="chip">
                        <input
                          type="checkbox"
                          checked={e.extraRoles.includes(r.code)}
                          onChange={(x) => call(`/time/employees/${e.id}`, "PATCH", { extraRoles: x.target.checked ? [...e.extraRoles, r.code] : e.extraRoles.filter((c) => c !== r.code) }, `Saved.`)}
                        />
                        {r.name}
                      </label>
                    ))}
                  </td>
                )}
                <td>
                  {e.hasPin ? "••••" : <span className="badge warn">Not set</span>} {e.locked && <span className="badge error">Locked (wrong tries)</span>}{" "}
                  <button className="link" onClick={() => setPin(e)}>
                    {e.hasPin ? "Change" : "Set code"}
                  </button>
                </td>
                <td>
                  {e.loginEmail ? (
                    <>
                      {e.loginEmail}{" "}
                      <button className="link danger" onClick={() => confirm(`Remove ${e.fullName}'s employee login?`) && call(`/time/employees/${e.id}/login`, "DELETE", null, "Login removed.")}>
                        Remove
                      </button>
                    </>
                  ) : (
                    <button className="link" onClick={() => giveLogin(e)}>
                      Give login
                    </button>
                  )}
                </td>
                <td>
                  <button className="link" onClick={() => call(`/time/employees/${e.id}`, "PATCH", { active: !e.active }, e.active ? `${e.fullName} won't show on the tablet any more.` : `${e.fullName} is active again.`)}>
                    {e.active ? "Deactivate" : "Reactivate"}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

// ---------- Tablets ----------

type Device = { id: string; name: string; createdAt: string; lastSeenAt: string | null; revokedAt: string | null };

function Tablets() {
  const { data, error, reload } = useLoad<Device[]>("/time/devices");
  const url = `${window.location.origin}/clock`;
  async function revoke(d: Device) {
    if (!confirm(`Switch off "${d.name}"? It will stop working as the time clock until an admin sets it up again.`)) return;
    await api(`/time/devices/${d.id}/revoke`, { method: "POST" });
    reload();
  }
  return (
    <>
      <div className="card">
        <h2>Set up a tablet</h2>
        <ol>
          <li>
            On the tablet, open <strong>{url}</strong>.
          </li>
          <li>An Admin, Supervisor or Owner signs in once on that screen. The tablet gets a pass that only works for the time clock, and the admin is signed out right away.</li>
          <li>Add the page to the home screen so it opens full screen.</li>
          <li>
            Lock the tablet to it: on an <strong>iPad</strong>, Settings › Accessibility › Guided Access, then triple-click the side button. On <strong>Android</strong>, Settings › Security › App pinning (or a kiosk browser app).
          </li>
        </ol>
      </div>
      {error && <p className="error">{error}</p>}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Tablet</th>
              <th>Set up</th>
              <th>Last used</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data?.map((d) => (
              <tr key={d.id} className={d.revokedAt ? "inactive" : undefined}>
                <td>{d.name}</td>
                <td>{d.createdAt.slice(0, 10)}</td>
                <td>{d.lastSeenAt ? new Date(d.lastSeenAt).toLocaleString("en-PH", { timeZone: "Asia/Manila" }) : "–"}</td>
                <td>
                  {d.revokedAt ? (
                    <span className="badge muted-badge">Switched off</span>
                  ) : (
                    <button className="link danger" onClick={() => revoke(d)}>
                      Switch off
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {data && !data.length && (
              <tr>
                <td colSpan={4} className="muted">
                  No tablets yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}

// ---------- Roles and rates ----------

function Rates({ canEdit }: { canEdit: boolean }) {
  const { data, error, reload } = useLoad<JobRole[]>("/time/roles");
  const [message, setMessage] = useState<string | null>(null);
  async function patch(r: JobRole, body: object) {
    setMessage(null);
    try {
      await api(`/time/roles/${r.code}`, { method: "PATCH", body: JSON.stringify(body) });
      setMessage(`${r.name} saved. New rates apply to every shift worked as ${r.name}, including this period's.`);
      reload();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "Could not save");
    }
  }
  return (
    <>
      <p className="muted small">The day rate is for a full shift. Hourly rate = day rate ÷ shift hours. {canEdit ? "Only Owners change rates." : "Only an Owner changes rates."}</p>
      {error && <p className="error">{error}</p>}
      {message && <p className="notice">{message}</p>}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Role</th>
              <th>Group</th>
              <th className="num">Day rate</th>
              <th className="num">Shift hours</th>
              <th className="num">Hourly</th>
              <th>Charged to</th>
              <th>Who sees it</th>
              <th>Active</th>
            </tr>
          </thead>
          <tbody>
            {data?.map((r) => (
              <tr key={r.code} className={r.active ? undefined : "inactive"}>
                <td>
                  <strong>{r.name}</strong>
                </td>
                <td>{r.group}</td>
                <td className="num">{canEdit ? <NumberCell value={r.dayRate} onSave={(v) => patch(r, { dayRate: v })} /> : formatPeso(r.dayRate * 100)}</td>
                <td className="num">{canEdit ? <NumberCell value={r.shiftHours} onSave={(v) => patch(r, { shiftHours: v })} /> : r.shiftHours}</td>
                <td className="num">{formatPeso(Math.round((r.dayRate * 100) / r.shiftHours))}</td>
                <td>
                  {r.book === "Commissary" ? "Commissary" : r.profitCenter} · {r.accountCode}
                </td>
                <td>{r.trainee ? "Probationary staff" : r.restricted ? "Only staff given it" : "Regular staff"}</td>
                <td>{canEdit ? <input type="checkbox" checked={r.active} onChange={(e) => patch(r, { active: e.target.checked })} aria-label={`${r.name} active`} /> : r.active ? "Yes" : "No"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function NumberCell({ value, onSave }: { value: number; onSave: (v: number) => void }) {
  const [v, setV] = useState(String(value));
  useEffect(() => setV(String(value)), [value]);
  const save = () => Number(v) !== value && Number(v) > 0 && onSave(Number(v));
  return <input className="money rate" type="number" min={0} step="any" value={v} onChange={(e) => setV(e.target.value)} onBlur={save} onKeyDown={(e) => e.key === "Enter" && save()} />;
}
