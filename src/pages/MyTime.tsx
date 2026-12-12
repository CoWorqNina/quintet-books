import { useState } from "react";
import { formatPeso } from "../../shared/money";
import { formatMinutes, formatShiftTime, LATE_MULTIPLIER, manilaDate, nextPeriod, periodOf, previousPeriod, type DayPay, type PayPeriod, type PaySummary } from "../../shared/timeclock";
import { useLoad } from "../lib/data";

// An employee's own time-ins and pay for each pay period. Nothing about anyone else.

type MyTimeData = {
  employee: { fullName: string; status: string };
  period: PayPeriod;
  rows: { workDate: string; roleName: string; scheduledStart: string | null; timeIn: string; timeOut: string | null; stale: boolean; pay: DayPay }[];
  summary: PaySummary;
  deductions: { accountName: string; amountCents: number; balanceCents: number }[];
  netCents: number;
};

const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString("en-PH", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Manila" });
const fmtDay = (d: string, o: Intl.DateTimeFormatOptions = { weekday: "short", month: "short", day: "numeric" }) => new Date(`${d}T00:00:00+08:00`).toLocaleDateString("en-PH", { ...o, timeZone: "Asia/Manila" });

export default function MyTime() {
  const [period, setPeriod] = useState(periodOf(manilaDate(Date.now())));
  const { data, error } = useLoad<MyTimeData>(`/my/time?from=${period.from}`);
  const s = data?.summary;
  const unfinished = period.to >= manilaDate(Date.now());

  return (
    <section>
      <h1>My time and pay</h1>
      {data && (
        <p className="muted">
          {data.employee.fullName} · {data.employee.status}
        </p>
      )}
      <div className="page-head">
        <button className="secondary small" onClick={() => setPeriod(previousPeriod(period))}>
          ‹ Previous
        </button>
        <strong>
          {fmtDay(period.from, { month: "short", day: "numeric" })} – {fmtDay(period.to, { month: "short", day: "numeric", year: "numeric" })}
        </strong>
        <button className="secondary small" onClick={() => setPeriod(nextPeriod(period))}>
          Next ›
        </button>
        <span className="badge info">Payday {fmtDay(period.payday)}</span>
      </div>
      {error && <p className="error">{error}</p>}
      {s && (
        <div className="card narrow-left">
          <table className="lines">
            <tbody>
              <tr>
                <td>
                  Day rates · {s.days} day{s.days === 1 ? "" : "s"}
                </td>
                <td className="num">{formatPeso(s.rateCents)}</td>
              </tr>
              <tr>
                <td>
                  Late · {formatMinutes(s.lateMinutes)}, deducted ×{LATE_MULTIPLIER}
                </td>
                <td className="num danger">{s.lateCents ? `−${formatPeso(s.lateCents)}` : "–"}</td>
              </tr>
              <tr>
                <td>Left early · {formatMinutes(s.earlyMinutes)}</td>
                <td className="num danger">{s.earlyCents ? `−${formatPeso(s.earlyCents)}` : "–"}</td>
              </tr>
              <tr>
                <td>Approved overtime · {s.otHours} h</td>
                <td className="num">{s.otCents ? `+${formatPeso(s.otCents)}` : "–"}</td>
              </tr>
              <tr className="total">
                <td>
                  <strong>Pay for this period</strong>
                </td>
                <td className="num">
                  <strong>{formatPeso(s.payCents)}</strong>
                </td>
              </tr>
              {data.deductions.map((d) => (
                <tr key={d.accountName}>
                  <td>
                    Less: {d.accountName}
                    {d.amountCents < d.balanceCents && <span className="muted small"> · {formatPeso(d.balanceCents - d.amountCents)} left after this</span>}
                  </td>
                  <td className="num danger">−{formatPeso(d.amountCents)}</td>
                </tr>
              ))}
              {data.deductions.length > 0 && (
                <tr className="total">
                  <td>
                    <strong>After deductions</strong>
                  </td>
                  <td className="num">
                    <strong>{formatPeso(data.netCents)}</strong>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          <p className="muted small">
            Before SSS, PhilHealth and Pag-IBIG. {unfinished && "This period isn't over yet, so the amount can still change."} {s.open > 0 && "A shift you haven't timed out of isn't counted yet."}
          </p>
        </div>
      )}
      {data && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Date</th>
                <th>Role</th>
                <th>Scheduled</th>
                <th>Time in</th>
                <th>Time out</th>
                <th className="num">Worked</th>
              </tr>
            </thead>
            <tbody>
              {data.rows.map((r) => (
                <tr key={r.timeIn}>
                  <td>{fmtDay(r.workDate)}</td>
                  <td>{r.roleName}</td>
                  <td>{r.scheduledStart ? formatShiftTime(r.scheduledStart) : "–"}</td>
                  <td>
                    {fmtTime(r.timeIn)} {r.pay.lateMinutes > 0 && <span className="danger">late {formatMinutes(r.pay.lateMinutes)}</span>}
                  </td>
                  <td>
                    {r.timeOut ? fmtTime(r.timeOut) : r.stale ? <span className="danger">No time-out</span> : "Still in"}{" "}
                    {r.pay.earlyMinutes > 0 && <span className="danger">early {formatMinutes(r.pay.earlyMinutes)}</span>}
                  </td>
                  <td className="num">{r.timeOut ? formatMinutes(r.pay.workedMinutes) : "–"}</td>
                </tr>
              ))}
              {!data.rows.length && (
                <tr>
                  <td colSpan={6} className="muted">
                    No time-ins in this period.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
      <p className="muted small">If a time looks wrong, tell your supervisor. Only the admin team can correct it.</p>
    </section>
  );
}
