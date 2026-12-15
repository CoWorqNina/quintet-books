import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { DUPLICATE_WINDOW_DAYS, type ExpenseRow, type ExpensesSummary } from "../../shared/expenses";
import { formatPeso } from "../../shared/money";
import { AttachmentLinks } from "../components/inputs";
import { todayManila, useLoad } from "../lib/data";

// Every expense line in a date range, both books, in one table: purchases, petty cash, daily
// report expenses, bills. Entries that look like the same purchase entered twice are flagged.

const fmtDay = (d: string) => new Date(`${d}T00:00:00+08:00`).toLocaleDateString("en-PH", { month: "short", day: "numeric", timeZone: "Asia/Manila" });
const monthStart = (d: string) => `${d.slice(0, 7)}-01`;
function lastMonth(today: string) {
  const d = new Date(`${today.slice(0, 7)}-01T00:00:00Z`);
  d.setUTCDate(0);
  const end = d.toISOString().slice(0, 10);
  return { from: monthStart(end), to: end };
}

export default function Expenses() {
  const today = todayManila();
  const [range, setRange] = useState({ from: monthStart(today), to: today });
  const { data, error } = useLoad<ExpensesSummary>(`/expenses?from=${range.from}&to=${range.to}`);
  const [search, setSearch] = useState("");
  const [book, setBook] = useState("");
  const [account, setAccount] = useState("");
  const [status, setStatus] = useState("");
  const [dupOnly, setDupOnly] = useState(false);

  const accounts = useMemo(() => [...new Map((data?.rows ?? []).map((r) => [r.accountCode, r.accountName])).entries()].sort(), [data]);
  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    let list = (data?.rows ?? []).filter(
      (r) =>
        (!book || r.book === book) &&
        (!account || r.accountCode === account) &&
        (!status || (status === "waiting" ? r.status !== "Approved" : r.status === "Approved")) &&
        (!dupOnly || r.duplicates) &&
        (!q || [r.supplier, r.item, r.reference, r.accountName, `#${r.entryId}`, r.enteredBy].some((v) => v?.toLowerCase().includes(q))),
    );
    // Duplicates only: each group of look-alike entries together, oldest first.
    if (dupOnly) {
      const group = (r: ExpenseRow) => Math.min(r.entryId, ...(r.duplicates ?? []).map((d) => d.entryId));
      list = [...list].sort((a, b) => group(a) - group(b) || a.date.localeCompare(b.date) || a.entryId - b.entryId || a.lineNo - b.lineNo);
    }
    return list;
  }, [data, search, book, account, status, dupOnly]);

  const total = rows.reduce((s, r) => s + r.cents, 0);
  const entries = new Set(rows.map((r) => r.entryId)).size;
  const flagged = new Set((data?.rows ?? []).filter((r) => r.duplicates).map((r) => r.entryId)).size;

  function downloadCsv() {
    const q = (v: string | number | null) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const head = ["Date", "Entry", "Form", "Status", "Book", "Profit center", "Supplier", "Item", "Account", "Quantity", "Unit", "Unit price", "Amount", "Reference", "Entered by", "Possible duplicate of"];
    const lines = rows.map((r) =>
      [r.date, r.entryId, r.form, r.status, r.book, r.profitCenter, r.supplier, r.item, `${r.accountCode} ${r.accountName}`, r.quantity, r.unit, r.unitPrice, r.cents / 100, r.reference, r.enteredBy, (r.duplicates ?? []).map((d) => `#${d.entryId} (${d.why})`).join("; ")].map(q).join(","),
    );
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([[head.map(q).join(","), ...lines].join("\n")], { type: "text/csv" }));
    a.download = `expenses-${range.from}-to-${range.to}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  return (
    <section className="wide">
      <div className="page-head">
        <h1>Expenses</h1>
        <label>
          From <input type="date" value={range.from} max={range.to} onChange={(e) => e.target.value && setRange({ ...range, from: e.target.value })} />
        </label>
        <label>
          To <input type="date" value={range.to} min={range.from} onChange={(e) => e.target.value && setRange({ ...range, to: e.target.value })} />
        </label>
        <button className="secondary small" onClick={() => setRange({ from: monthStart(today), to: today })}>
          This month
        </button>
        <button className="secondary small" onClick={() => setRange(lastMonth(today))}>
          Last month
        </button>
        <span className="spacer" />
        {rows.length > 0 && (
          <button className="secondary small" onClick={downloadCsv}>
            Download (CSV)
          </button>
        )}
      </div>
      <p className="muted small">
        Every expense line in both books: purchases, petty cash, daily report expenses and bills, including entries still waiting for approval (that's the best time to catch a double entry). Cancelled, rejected and reversed entries are left out. <strong>Possible duplicates</strong> are entries with the same receipt or invoice number, the same supplier and total within {DUPLICATE_WINDOW_DAYS} days, or the same account and amount on the same day. Check them against the receipts; a real double is cancelled (if still waiting) or reversed from the Journal.
      </p>
      {error && <p className="error">{error}</p>}
      {data?.truncated && <p className="error small">Too many entries to show at once; choose a shorter date range.</p>}

      <div className="tiles">
        <div className="tile">
          <span className="label">Total (these filters)</span>
          <strong>{formatPeso(total)}</strong>
        </div>
        <div className="tile">
          <span className="label">Entries</span>
          <strong>{entries}</strong>
        </div>
        <div className="tile">
          <span className="label">Possible duplicates</span>
          <strong className={flagged ? "error" : ""}>{flagged}</strong>
          {flagged > 0 && !dupOnly && (
            <button className="link small" onClick={() => setDupOnly(true)}>
              Show them
            </button>
          )}
        </div>
      </div>

      <div className="row-actions">
        <input placeholder="Search supplier, item, receipt no., entry #" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search" style={{ minWidth: "16rem" }} />
        <select value={book} onChange={(e) => setBook(e.target.value)} aria-label="Book">
          <option value="">Both books</option>
          <option>Store</option>
          <option>Commissary</option>
        </select>
        <select value={account} onChange={(e) => setAccount(e.target.value)} aria-label="Account">
          <option value="">All expense accounts</option>
          {accounts.map(([code, name]) => (
            <option key={code} value={code}>
              {code} {name}
            </option>
          ))}
        </select>
        <select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
          <option value="">Approved and waiting</option>
          <option value="waiting">Waiting for approval</option>
          <option value="approved">Approved</option>
        </select>
        <label className="inline-check" style={{ flexDirection: "row", whiteSpace: "nowrap" }}>
          <input type="checkbox" checked={dupOnly} onChange={(e) => setDupOnly(e.target.checked)} /> Possible duplicates only
        </label>
      </div>

      {!data && !error && <p className="muted">Loading…</p>}
      {data && (
        <div className="table-wrap">
          <table className="expenses">
            <thead>
              <tr>
                <th>Date</th>
                <th>Entry</th>
                <th>Supplier</th>
                <th>Item</th>
                <th>Account</th>
                <th className="num">Qty × price</th>
                <th className="num">Amount</th>
                <th>Receipt no.</th>
                <th>Entered by</th>
                <th>Receipt</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => {
                const first = i === 0 || rows[i - 1].entryId !== r.entryId;
                return [
                  first && r.duplicates && (
                    <tr key={`${r.entryId}-dup`} className="dup-note">
                      <td colSpan={10}>
                        ⚠ #{r.entryId} may be the same as{" "}
                        {r.duplicates.map((d, k) => (
                          <span key={d.entryId}>
                            {k > 0 && ", "}
                            <Link to={`/journal?entry=${d.entryId}`}>#{d.entryId}</Link> ({d.why})
                          </span>
                        ))}
                      </td>
                    </tr>
                  ),
                  <tr key={`${r.entryId}-${r.lineNo}`} className={`${r.duplicates ? "dup" : ""}${first ? " first" : ""}`}>
                    <td>{first ? fmtDay(r.date) : ""}</td>
                    <td>
                      {first && (
                        <>
                          <Link to={`/journal?entry=${r.entryId}`}>#{r.entryId}</Link>
                          <div className="muted small">{r.form}</div>
                          {r.status !== "Approved" && <span className="badge warn">{r.status === "Submitted" ? "Waiting" : r.status}</span>}
                          {r.book === "Commissary" && <span className="badge muted-badge">Commissary</span>}
                        </>
                      )}
                    </td>
                    <td>{r.supplier ?? <span className="muted">–</span>}</td>
                    <td>{r.item ?? <span className="muted">–</span>}</td>
                    <td className="small">
                      {r.accountCode} {r.accountName}
                      {r.profitCenter && <span className="muted"> · {r.profitCenter}</span>}
                    </td>
                    <td className="num small">{r.quantity !== null ? `${r.quantity} ${r.unit ?? ""}${r.unitPrice !== null ? ` × ${formatPeso(Math.round(r.unitPrice * 100))}` : ""}` : ""}</td>
                    <td className="num">{formatPeso(r.cents)}</td>
                    <td>{first ? r.reference ?? <span className="muted">–</span> : ""}</td>
                    <td className="small">{first ? r.enteredBy : ""}</td>
                    <td>{first && r.attachments.length > 0 && <AttachmentLinks items={r.attachments.map((a) => ({ ...a, type: "", size: 0 }))} />}</td>
                  </tr>,
                ];
              })}
              {!rows.length && (
                <tr>
                  <td colSpan={10} className="muted">
                    No expenses {dupOnly ? "flagged as possible duplicates " : ""}for these dates and filters.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
