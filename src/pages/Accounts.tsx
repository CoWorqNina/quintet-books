import { Fragment, useEffect, useMemo, useState } from "react";
import { CARDS_PAYABLE } from "../../shared/accounts";
import { REQUIRED_ACCOUNTS } from "../../shared/requiredAccounts";
import type { Account, AppUser } from "../../shared/types";
import { api } from "../lib/api";

export default function Accounts({ user }: { user: AppUser }) {
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [adding, setAdding] = useState<false | string>(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [showInactive, setShowInactive] = useState(false);
  const [version, setVersion] = useState(0);
  const isOwner = user.role === "Owner";

  useEffect(() => {
    api<Account[]>("/accounts")
      .then(setAccounts)
      .catch((e: Error) => setError(e.message));
  }, [version]);

  async function toggle(a: Account) {
    const reason = prompt(`${a.active ? "Deactivate" : "Reactivate"} ${a.code} ${a.name}?\n\nReason (goes to the Judgment Log):`);
    if (!reason?.trim()) return;
    try {
      await api(`/accounts/${a.code}/active`, { method: "POST", body: JSON.stringify({ active: !a.active, reason }) });
      setVersion(version + 1);
    } catch (e) {
      alert(e instanceof Error ? e.message : "Could not change the account");
    }
  }

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!accounts) return accounts;
    return accounts.filter((a) => (showInactive || a.active || a.isHeader) && (!q || a.code.includes(q) || a.name.toLowerCase().includes(q)));
  }, [accounts, filter, showInactive]);
  const hasChildren = (a: Account) => !!accounts?.some((x) => x.parentCode === a.code);

  async function remove(a: Account) {
    const reason = prompt(
      `Remove ${a.code} ${a.name} from the chart for good?\n\nThis only works if it has never been used. Accounts with history are deactivated instead.\n\nReason (goes to the Judgment Log):`,
    );
    if (!reason?.trim()) return;
    try {
      await api(`/accounts/${a.code}/remove`, { method: "POST", body: JSON.stringify({ reason }) });
      setVersion(version + 1);
    } catch (e) {
      alert(e instanceof Error ? e.message : "Could not remove the account");
    }
  }

  return (
    <section>
      <div className="page-head">
        <h1>Chart of Accounts</h1>
        <input placeholder="Search code or name" value={filter} onChange={(e) => setFilter(e.target.value)} />
        <label className="inline">
          <input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} /> Show inactive
        </label>
        {isOwner && (
          <>
            <button className="secondary" onClick={() => setAdding(adding === "card" ? false : "card")}>
              {adding === "card" ? "Close" : "Add credit card"}
            </button>
            <button onClick={() => setAdding(adding === "any" ? false : "any")}>{adding === "any" ? "Close" : "Add account"}</button>
          </>
        )}
      </div>
      {adding && accounts && (
        <AddAccount
          key={adding}
          accounts={accounts}
          card={adding === "card"}
          onDone={() => {
            setAdding(false);
            setVersion(version + 1);
          }}
        />
      )}
      {error && <p className="error">{error}</p>}
      {!accounts && !error && <p className="muted">Loading…</p>}
      {shown && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Code</th>
                <th>Name</th>
                <th>Type</th>
                <th>Book</th>
                <th>Profit center</th>
                <th>Sub-ledger</th>
                <th>Cash flow</th>
                {isOwner && <th />}
              </tr>
            </thead>
            <tbody>
              {shown.map((a) => (
                <Fragment key={a.id}>
                <tr className={a.isHeader ? "header-row" : a.active ? "" : "inactive"}>
                  <td>{a.code}</td>
                  <td>
                    {a.name}
                    {a.description && <div className="muted small">{a.description}</div>}
                    {a.dueDay && (
                      <div className="muted small">
                        Due on the {a.dueDay}
                        {a.statementDay ? ` · statement closes on the ${a.statementDay}` : ""}
                      </div>
                    )}
                  </td>
                  <td>{a.isHeader ? "" : a.type}</td>
                  <td>{a.book}</td>
                  <td>{a.profitCenterRule}</td>
                  <td>{a.subLedger}</td>
                  <td>{a.cashFlowGroup}</td>
                  {isOwner && (
                    <td>
                      <span className="row-links">
                        <button className="link" onClick={() => setEditing(editing === a.code ? null : a.code)}>
                          Edit
                        </button>
                        {!a.isHeader && (
                          <button className="link" onClick={() => toggle(a)}>
                            {a.active ? "Deactivate" : "Reactivate"}
                          </button>
                        )}
                        {!REQUIRED_ACCOUNTS.has(a.code) && !hasChildren(a) && (
                          <button className="link danger" onClick={() => remove(a)}>
                            Remove
                          </button>
                        )}
                      </span>
                    </td>
                  )}
                </tr>
                {editing === a.code && (
                  <tr>
                    <td colSpan={8}>
                      <EditAccount
                        account={a}
                        onDone={(saved) => {
                          setEditing(null);
                          if (saved) setVersion(version + 1);
                        }}
                      />
                    </td>
                  </tr>
                )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/** New account under a header; it copies its settings from an account already under that header. */
function AddAccount({ accounts, card = false, onDone }: { accounts: Account[]; card?: boolean; onDone: () => void }) {
  const headers = accounts.filter((a) => a.isHeader && accounts.some((x) => x.parentCode === a.code && !x.isHeader) && (!card || CARDS_PAYABLE.includes(a.code)));
  const nextCode = (parent: string) => {
    const used = new Set(accounts.map((a) => a.code));
    const kids = accounts.filter((a) => a.parentCode === parent).map((a) => Number(a.code));
    for (let n = kids.length ? Math.max(...kids) + 1 : Number(parent) + 1; n < Number(parent) + 10; n++) if (!used.has(String(n))) return String(n);
    return "";
  };
  const [parentCode, setParentCode] = useState(card ? "2190" : "");
  const [code, setCode] = useState(card ? nextCode("2190") : "");
  const [name, setName] = useState(card ? "Credit Card – CC " : "");
  const [description, setDescription] = useState("");
  const [reason, setReason] = useState(card ? "New card used for business purchases" : "");
  const [stmt, setStmt] = useState("");
  const [due, setDue] = useState("");
  const isCard = CARDS_PAYABLE.includes(parentCode);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const siblings = accounts.filter((a) => a.parentCode === parentCode && !a.isHeader);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await api("/accounts", {
        method: "POST",
        body: JSON.stringify({ parentCode, code, name, description, reason, ...(isCard ? { statementDay: stmt ? Number(stmt) : null, dueDay: due ? Number(due) : null } : {}) }),
      });
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not add the account");
    }
    setBusy(false);
  }

  return (
    <div className="card grid2">
      {card && <h2 className="span2">Add a credit card or SPayLater account</h2>}
      <label>
        Goes under
        <select
          value={parentCode}
          onChange={(e) => {
            setParentCode(e.target.value);
            if (card) setCode(nextCode(e.target.value));
          }}
        >
          <option value="">Choose…</option>
          {headers.map((h) => (
            <option key={h.code} value={h.code}>
              {h.code} {h.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        Code
        <input value={code} onChange={(e) => setCode(e.target.value)} placeholder={siblings.length ? `after ${siblings[siblings.length - 1].code}` : ""} />
      </label>
      <label>
        Name
        <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label>
        Description
        <input value={description} placeholder={card ? "e.g. statement due on the 20th" : ""} onChange={(e) => setDescription(e.target.value)} />
      </label>
      {isCard && <CardDays stmt={stmt} due={due} setStmt={setStmt} setDue={setDue} />}
      <label className="span2">
        Why it's needed (Judgment Log)
        <input value={reason} onChange={(e) => setReason(e.target.value)} />
      </label>
      {siblings[0] && (
        <p className="muted span2">
          Settings copied from {siblings[0].code} {siblings[0].name}: {siblings[0].type}, {siblings[0].book}, {siblings[0].profitCenterRule ?? "no profit center"}, cash flow {siblings[0].cashFlowGroup ?? "n/a"}.
        </p>
      )}
      {error && <p className="error span2">{error}</p>}
      <button disabled={busy || !parentCode || !code || !name || !reason} onClick={save}>
        {busy ? "Adding…" : "Add account"}
      </button>
    </div>
  );
}

/** Change an account's name or description; the change and its reason go to the Judgment Log. */
function EditAccount({ account, onDone }: { account: Account; onDone: (saved: boolean) => void }) {
  const [name, setName] = useState(account.name);
  const [description, setDescription] = useState(account.description ?? "");
  const [stmt, setStmt] = useState(account.statementDay ? String(account.statementDay) : "");
  const [due, setDue] = useState(account.dueDay ? String(account.dueDay) : "");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const card = CARDS_PAYABLE.includes(account.parentCode ?? "");
  const dayOf = (s: string) => (s.trim() ? Number(s) : null);
  const changed =
    name.trim() !== account.name ||
    description.trim() !== (account.description ?? "") ||
    (card && (dayOf(stmt) !== (account.statementDay ?? null) || dayOf(due) !== (account.dueDay ?? null)));

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await api(`/accounts/${account.code}/rename`, {
        method: "POST",
        body: JSON.stringify({ name, description, reason, ...(card ? { statementDay: dayOf(stmt), dueDay: dayOf(due) } : {}) }),
      });
      onDone(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save");
    }
    setBusy(false);
  }

  return (
    <div className="row-card grid2">
      <label>
        Name
        <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label>
        Description
        <input value={description} onChange={(e) => setDescription(e.target.value)} />
      </label>
      {card && <CardDays stmt={stmt} due={due} setStmt={setStmt} setDue={setDue} />}
      <label className="span2">
        Why (Judgment Log)
        <input value={reason} onChange={(e) => setReason(e.target.value)} />
      </label>
      <div className="span2 row-actions">
        <button disabled={busy || !changed || !name.trim() || !reason.trim()} onClick={save}>
          {busy ? "Saving…" : "Save"}
        </button>
        <button type="button" className="link" onClick={() => onDone(false)}>
          Cancel
        </button>
        {error && <span className="error">{error}</span>}
        <span className="muted small">Entries already posted show the new name too; the account code stays the same.</span>
      </div>
    </div>
  );
}

/** Statement (cut-off) day and payment due day of a card or SPayLater: they set when its charges fall due. */
function CardDays({ stmt, due, setStmt, setDue }: { stmt: string; due: string; setStmt: (v: string) => void; setDue: (v: string) => void }) {
  return (
    <>
      <label>
        Statement day (cut-off)
        <input type="number" min={1} max={31} value={stmt} placeholder="e.g. 25" onChange={(e) => setStmt(e.target.value)} />
        <small className="muted">Day of the month the statement closes. Leave blank if unknown (about 20 days before the due day is assumed).</small>
      </label>
      <label>
        Due day
        <input type="number" min={1} max={31} value={due} placeholder="e.g. 5" onChange={(e) => setDue(e.target.value)} />
        <small className="muted">Charges are due on this day after their statement, and show by that date in Payables.</small>
      </label>
    </>
  );
}
