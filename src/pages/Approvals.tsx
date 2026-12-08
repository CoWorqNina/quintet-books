import { useState } from "react";
import { Link } from "react-router-dom";
import { formatPeso, sumCents, toCents } from "../../shared/money";
import type { JournalEntry } from "../../shared/types";
import { EntryCard } from "../components/EntryCard";
import { LineEditor } from "../components/LineEditor";
import { api } from "../lib/api";
import { useAccounts, useLoad } from "../lib/data";

/** canEdit: Owners correct the lines of an entry waiting for approval directly. */
export default function Approvals({ canEdit = false }: { canEdit?: boolean }) {
  const { data, error, reload } = useLoad<JournalEntry[]>("/entries/approvals");
  const accounts = useAccounts();
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [editing, setEditing] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  // A daily report's entries are approved together, as one report.
  const reports = new Map<number, JournalEntry[]>();
  for (const e of data ?? []) if (e.dailyReportId) reports.set(e.dailyReportId, [...(reports.get(e.dailyReportId) ?? []), e]);
  const standalone = (data ?? []).filter((e) => !e.dailyReportId);
  const batchable = standalone.filter((e) => e.canBatchApprove);
  const oneByOne = standalone.filter((e) => !e.canBatchApprove);

  async function approve(ids: number[]) {
    setBusy(true);
    setMessage(null);
    try {
      const r = await api<{ approved: number }>("/entries/approve", { method: "POST", body: JSON.stringify({ ids }) });
      setMessage(`Approved ${r.approved} ${r.approved === 1 ? "entry" : "entries"}.`);
      setSelected(new Set());
      reload();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "Could not approve");
    }
    setBusy(false);
  }

  async function reject(entry: JournalEntry) {
    const reason = prompt(`Reject entry #${entry.id}? The encoder will see your reason.\n\nReason:`);
    if (!reason?.trim()) return;
    try {
      await api(`/entries/${entry.id}/reject`, { method: "POST", body: JSON.stringify({ reason }) });
      reload();
    } catch (e) {
      alert(e instanceof Error ? e.message : "Could not reject");
    }
  }

  const toggle = (id: number) =>
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const selectedTotal = sumCents(batchable.filter((e) => selected.has(e.id)).map((e) => toCents(e.totalDebit)));

  const actions = (e: JournalEntry, approveButton = true) => (
    <>
      {canEdit && editing !== e.id && (
        <button className="link" disabled={busy} onClick={() => setEditing(e.id)}>
          Edit lines
        </button>
      )}
      <button className="link danger" disabled={busy} onClick={() => reject(e)}>
        Reject
      </button>
      {approveButton && (
        <button className="small" disabled={busy} onClick={() => approve([e.id])}>
          Approve
        </button>
      )}
    </>
  );
  /** The entry, or its line editor while it is being corrected. */
  const card = (e: JournalEntry, opts: { select?: React.ReactNode; approveButton?: boolean } = {}) =>
    editing === e.id ? (
      <div key={e.id} className="entry-card">
        <div className="entry-head">
          <strong>
            {e.entryDate} · #{e.id}
          </strong>
          <span>{e.templateName}</span>
          <span className="badge info">Correcting</span>
        </div>
        <LineEditor
          entry={e}
          accounts={accounts}
          onDone={(saved) => {
            setEditing(null);
            if (saved) {
              setMessage(`Entry #${e.id} corrected.`);
              reload();
            }
          }}
        />
      </div>
    ) : (
      <EntryCard key={e.id} entry={e} select={opts.select} actions={actions(e, opts.approveButton ?? true)} />
    );

  return (
    <section>
      <h1>Approvals</h1>
      <p className="muted">
        Entries waiting for approval. {canEdit ? "Owners may approve their own entries. Use Edit lines to correct an entry before approving it; debits must still equal credits." : "You never see your own entries here."}
      </p>
      {error && <p className="error">{error}</p>}
      {message && <p className="notice">{message}</p>}
      {data && !data.length && <p className="muted">Nothing waiting for approval.</p>}

      {reports.size > 0 && (
        <>
          <h2>Daily reports ({reports.size})</h2>
          {[...reports.entries()].map(([id, list]) => (
            <div key={id} className="card">
              <div className="page-head">
                <h3>
                  Daily report {list[0].entryDate} · {list[0].profitCenter ?? ""}
                </h3>
                <span className="muted">
                  {list.length} {list.length === 1 ? "entry" : "entries"} · by {list[0].createdBy}
                </span>
                <span className="spacer" />
                <Link to={`/daily-reports/${id}/edit`}>Edit report</Link>
                <button disabled={busy || editing !== null} onClick={() => approve(list.map((e) => e.id))}>
                  Approve report
                </button>
              </div>
              {list.map((e) => card(e, { approveButton: false }))}
            </div>
          ))}
        </>
      )}

      {batchable.length > 0 && (
        <>
          <div className="page-head sticky">
            <h2>Routine entries ({batchable.length})</h2>
            <button className="link" onClick={() => setSelected(new Set(batchable.map((e) => e.id)))}>
              Select all
            </button>
            <button className="link" onClick={() => setSelected(new Set())}>
              Clear
            </button>
            <button disabled={busy || !selected.size} onClick={() => approve([...selected])}>
              Approve {selected.size || ""} selected {selected.size ? `(${formatPeso(selectedTotal)})` : ""}
            </button>
          </div>
          {batchable.map((e) => card(e, { select: <input type="checkbox" checked={selected.has(e.id)} onChange={() => toggle(e.id)} /> }))}
        </>
      )}

      {oneByOne.length > 0 && (
        <>
          <h2>Approve one by one ({oneByOne.length})</h2>
          <p className="muted">Entries without receipts and non-routine entries need individual review.</p>
          {oneByOne.map((e) => card(e))}
        </>
      )}
    </section>
  );
}
