import { useMemo, useState } from "react";
import { bookAllowed } from "../../shared/accounts";
import type { EditedLine } from "../../shared/manual";
import { formatPeso, toCents } from "../../shared/money";
import type { Account, JournalEntry } from "../../shared/types";
import { api } from "../lib/api";
import { MoneyInput } from "./inputs";
import { AccountSearch } from "./SearchSelect";

const amount = (v: unknown) => (v === "" || v === null || v === undefined ? 0 : toCents(Number(v)));

/**
 * Corrects the lines of an entry waiting for approval in place: accounts, amounts, profit
 * centers and memos; lines added or removed. Saving needs debits equal to credits.
 */
export function LineEditor({ entry, accounts, onDone }: { entry: JournalEntry; accounts: Account[]; onDone: (saved: boolean) => void }) {
  const [lines, setLines] = useState<EditedLine[]>(
    entry.lines.map((l) => ({
      lineNo: l.lineNo,
      account: l.accountCode,
      debit: l.debit ? l.debit.toFixed(2) : "",
      credit: l.credit ? l.credit.toFixed(2) : "",
      profitCenter: l.profitCenter ?? "",
      memo: l.memo ?? "",
    })),
  );
  const [description, setDescription] = useState(entry.description ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const byCode = useMemo(() => new Map(accounts.map((a) => [a.code, a])), [accounts]);
  const usable = useMemo(() => accounts.filter((a) => !a.isHeader && a.active && bookAllowed(a, entry.book)), [accounts, entry.book]);
  const set = (i: number, patch: Partial<EditedLine>) => setLines(lines.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const dr = lines.reduce((s, l) => s + amount(l.debit), 0);
  const cr = lines.reduce((s, l) => s + amount(l.credit), 0);
  const off = dr - cr;

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await api(`/entries/${entry.id}/lines`, { method: "PUT", body: JSON.stringify({ lines, description }) });
      onDone(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save");
    }
    setBusy(false);
  }

  return (
    <div className="line-editor">
      <label>
        Description
        <input value={description} onChange={(e) => setDescription(e.target.value)} />
      </label>
      <div className="table-wrap">
        <table className="rows-table">
          <thead>
            <tr>
              <th>Account</th>
              <th>Debit</th>
              <th>Credit</th>
              <th>Profit center</th>
              <th>Memo</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {lines.map((l, i) => {
              const a = byCode.get(l.account);
              const needsPc = a?.statement === "Income Statement" && entry.book === "Store" && !["GGC", "The Nest", "Shared"].includes(a.profitCenterRule ?? "");
              return (
                <tr key={i}>
                  <td style={{ minWidth: "16rem" }}>
                    <AccountSearch accounts={usable} value={l.account} onChange={(code) => set(i, { account: code })} />
                  </td>
                  <td>
                    <MoneyInput value={l.debit as string} onChange={(v) => set(i, { debit: v, credit: v ? "" : l.credit })} />
                  </td>
                  <td>
                    <MoneyInput value={l.credit as string} onChange={(v) => set(i, { credit: v, debit: v ? "" : l.debit })} />
                  </td>
                  <td>
                    {needsPc ? (
                      <select value={l.profitCenter ?? ""} onChange={(e) => set(i, { profitCenter: e.target.value })}>
                        <option value="">Choose…</option>
                        <option>GGC</option>
                        <option>The Nest</option>
                        {!a?.profitCenterRule?.startsWith("GGC or The Nest") && <option>Shared</option>}
                      </select>
                    ) : (
                      <span className="muted">{a?.statement === "Income Statement" ? (entry.book === "Commissary" ? "GGC" : a.profitCenterRule) : ""}</span>
                    )}
                  </td>
                  <td>
                    <input value={l.memo ?? ""} onChange={(e) => set(i, { memo: e.target.value })} />
                  </td>
                  <td>
                    {lines.length > 2 && (
                      <button className="link danger" onClick={() => setLines(lines.filter((_, j) => j !== i))}>
                        Remove
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr>
              <td>
                <button className="link" onClick={() => setLines([...lines, { account: "", debit: "", credit: "", profitCenter: "", memo: "" }])}>
                  + Add line
                </button>
              </td>
              <td className="num">{formatPeso(dr)}</td>
              <td className="num">{formatPeso(cr)}</td>
              <td colSpan={3} className={off ? "error" : "muted"}>
                {off ? `Not balanced: off by ${formatPeso(Math.abs(off))}` : "Balanced"}
              </td>
            </tr>
          </tfoot>
        </table>
      </div>
      {entry.dailyReportId && (
        <p className="muted small">This entry belongs to a daily report. If the report itself is edited later, its entries are rebuilt from the report and this correction is replaced.</p>
      )}
      {error && <p className="error">{error}</p>}
      <div className="row-actions">
        <button disabled={busy || !!off} onClick={save}>
          Save correction
        </button>
        <button className="link" disabled={busy} onClick={() => onDone(false)}>
          Cancel
        </button>
      </div>
    </div>
  );
}
