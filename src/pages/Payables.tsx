import { Fragment, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { isCardAccount } from "../../shared/accounts";
import { formatPeso } from "../../shared/money";
import { BUCKETS, bucketOf, PAYABLE_KINDS, type PayableItem, type PayableKind, type PayablesSummary, toPay, weeklyPlan } from "../../shared/payables";
import { monthLabel, type RecurringMonth, type RecurringPayment } from "../../shared/recurring";
import { AccountSearch, SearchSelect } from "../components/SearchSelect";
import { MoneyInput } from "../components/inputs";
import { api } from "../lib/api";
import { useAccounts, useLoad, useParties } from "../lib/data";

const peso = (c: number) => formatPeso(c);
const short = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-PH", { month: "short", day: "numeric", timeZone: "UTC" });

/** Everything owed, by when it falls due, against cash on hand: for planning payments. */
export function Payables({
  forms,
  canReschedule = true,
  canSetUp = false,
  canRequest = false,
  canSetDue = false,
}: {
  forms?: number[];
  canReschedule?: boolean;
  canSetUp?: boolean;
  /** May ask an Owner to pay ticked payables (Admin, Supervisor, Partner, Owner). */
  canRequest?: boolean;
  /** May set due dates by hand (Owner, Admin, Supervisor). */
  canSetDue?: boolean;
}) {
  // The forms this user may fill in (all when not given); payment links show only for those.
  const may = (n: number) => !forms || forms.includes(n);
  const canPay = may(44);
  const { data, error, reload } = useLoad<PayablesSummary>("/payables");
  const [kinds, setKinds] = useState<Set<PayableKind>>(new Set(PAYABLE_KINDS.map((k) => k.kind)));
  const [open, setOpen] = useState<Set<string>>(new Set(["overdue", "week"]));
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [requesting, setRequesting] = useState(false);
  const [requestMessage, setRequestMessage] = useState<string | null>(null);
  const items = useMemo(() => (data?.items ?? []).filter((i) => kinds.has(i.kind)), [data, kinds]);
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;

  const today = data.asOf;
  const byBucket = new Map(BUCKETS.map((b) => [b.key, items.filter((i) => bucketOf(i.dueDate, today) === b.key).sort(byDue)]));
  const sum = (list: PayableItem[]) => list.reduce((s, i) => s + toPay(i), 0);
  const overdue = sum(byBucket.get("overdue")!);
  const week = sum(byBucket.get("week")!);
  const month = sum(byBucket.get("month")!);
  const total = sum(items);
  const after30 = data.cashCents - overdue - week - month;
  const plan = weeklyPlan(items, data.cashCents, today);
  const toggleKind = (k: PayableKind) => setKinds((s) => (s.has(k) ? new Set([...s].filter((x) => x !== k)) : new Set([...s, k])));
  const requestedBy = (i: PayableItem) => data.requested?.[i.key];
  const inTransfer = (i: PayableItem) => i.key.startsWith("bill:") || i.key.startsWith("inst:");
  // Ticked to pay now (bills and installments, one transfer) or to request (rent months too).
  const payable = (i: PayableItem) => toPay(i) > 0 && !requestedBy(i) && ((canPay && inTransfer(i)) || (canRequest && (inTransfer(i) || i.key.startsWith("rent:"))));
  const ticked = (data.items ?? []).filter((i) => selected.has(i.key) && payable(i));
  const chosen = ticked.filter(inTransfer);
  const chosenBooks = new Set(chosen.map((i) => i.book));
  const toggleSelect = (k: string) => setSelected((s) => (s.has(k) ? new Set([...s].filter((x) => x !== k)) : new Set([...s, k])));
  const toggleOpen = (k: string) => setOpen((s) => (s.has(k) ? new Set([...s].filter((x) => x !== k)) : new Set([...s, k])));

  return (
    <>
      <div className="page-head">
        <h1>Payables</h1>
        <span className="muted">as of {today} · approved entries</span>
      </div>
      <div className="tiles">
        <div className="tile">
          <span className="muted">Cash & banks now</span>
          <strong>{peso(data.cashCents)}</strong>
        </div>
        <div className="tile">
          <span className="muted">Overdue</span>
          <strong className={overdue ? "error" : ""}>{peso(overdue)}</strong>
        </div>
        <div className="tile">
          <span className="muted">Due in the next 7 days</span>
          <strong>{peso(week)}</strong>
        </div>
        <div className="tile">
          <span className="muted">Due in 8–30 days</span>
          <strong>{peso(month)}</strong>
        </div>
        <div className="tile">
          <span className="muted">Cash left after the next 30 days</span>
          <strong className={after30 < 0 ? "error" : ""}>{peso(after30)}</strong>
          <small className="muted">if nothing comes in</small>
        </div>
        <div className="tile">
          <span className="muted">Total owed (these filters)</span>
          <strong>{peso(total)}</strong>
        </div>
      </div>

      <div className="picker" style={{ marginBottom: "0.5rem" }}>
        {PAYABLE_KINDS.map((k) => {
          const n = (data.items ?? []).filter((i) => i.kind === k.kind);
          return (
            <label key={k.kind} className="chip">
              <input type="checkbox" checked={kinds.has(k.kind)} onChange={() => toggleKind(k.kind)} />
              {k.label} <span className="muted">{peso(sum(n))}</span>
            </label>
          );
        })}
      </div>

      <LoanRepayments items={(data.items ?? []).filter((i) => i.kind === "loan")} today={today} may={may} canSetDue={canSetDue} onSaved={reload} />
      <RecurringSection recurring={data.recurring ?? []} items={(data.items ?? []).filter((i) => i.kind === "rent")} today={today} may={may} canSetUp={canSetUp} onSaved={reload} />

      <div className="card">
        <h2>Cash plan by week</h2>
        <p className="muted">What falls due each week and the cash left after paying it, before any sales or collections come in.</p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th style={{ textAlign: "left" }}>When</th>
                <th>Due</th>
                <th>Cash left after</th>
              </tr>
            </thead>
            <tbody>
              {plan.map((r) => (
                <tr key={r.label}>
                  <td>
                    {r.label}{" "}
                    <span className="muted">
                      {r.from && r.to ? `${short(r.from)} – ${short(r.to)}` : r.from ? `from ${short(r.from)}` : r.to ? `before ${short(today)}` : ""}
                    </span>
                  </td>
                  <td className={`num ${r.label === "Overdue" && r.dueCents ? "error" : ""}`}>{r.dueCents ? peso(r.dueCents) : "—"}</td>
                  <td className={`num ${r.cashAfterCents < 0 ? "error" : ""}`}>{peso(r.cashAfterCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="card">
        <h2>Bills by due date</h2>
        <p className="muted small">
          Tick several to pay them in one transfer (e.g. everything on one owner's cards, SPayLater and card loans, paid to that owner). Store and Commissary bills can go in the same transfer.
          {canRequest && " Or tick them and Request payment: an Owner checks the request and pays it. A payable already requested or paid can't be requested again."}
        </p>
        {requestMessage && <p className="notice">{requestMessage}</p>}
        {ticked.length > 0 && (
          <div className="notice" style={{ position: "sticky", top: 0, zIndex: 2 }}>
            <div className="row-actions">
              <strong>
                {ticked.length} selected · {peso(ticked.reduce((s, i) => s + toPay(i), 0))}
              </strong>
              <span className="spacer" />
              {chosenBooks.size > 1 && <span className="muted small">Store and Commissary together</span>}
              {canRequest && (
                <button type="button" className="secondary" onClick={() => setRequesting(true)}>
                  Request payment
                </button>
              )}
              {canPay && chosen.length === ticked.length && (
                <Link className="button" to={combinedLink(chosen)}>
                  Pay selected in one transfer
                </Link>
              )}
              <button type="button" className="link" onClick={() => setSelected(new Set())}>
                Clear
              </button>
            </div>
            {requesting && (
              <RequestForm
                items={ticked}
                onDone={(msg) => {
                  setRequesting(false);
                  if (msg) {
                    setRequestMessage(msg);
                    setSelected(new Set());
                    reload();
                  }
                }}
              />
            )}
          </div>
        )}
        <div className="table-wrap">
          <table className="payables">
            <thead>
              <tr>
                <th />
                <th style={{ textAlign: "left" }}>Due</th>
                <th style={{ textAlign: "left" }}>Pay to</th>
                <th style={{ textAlign: "left" }}>For</th>
                <th>To pay</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {BUCKETS.map((b) => {
                const list = byBucket.get(b.key)!;
                const isOpen = open.has(b.key);
                return (
                  <Fragment key={b.key}>
                    <tr className="group-row" onClick={() => toggleOpen(b.key)} style={{ cursor: "pointer" }}>
                      <td colSpan={4}>
                        <strong className={b.key === "overdue" && list.length ? "error" : ""}>
                          {isOpen ? "▾" : "▸"} {b.label}
                        </strong>{" "}
                        <span className="muted">
                          {list.length} item{list.length === 1 ? "" : "s"}
                        </span>
                      </td>
                      <td className="num">
                        <strong>{peso(sum(list))}</strong>
                      </td>
                      <td />
                    </tr>
                    {isOpen &&
                      list.map((i) => (
                        <tr key={i.key}>
                          <td>{payable(i) && <input type="checkbox" aria-label="Select" checked={selected.has(i.key)} onChange={() => toggleSelect(i.key)} />}</td>
                          <td className={b.key === "overdue" ? "error" : ""}>
                            <DueDate item={i} canSet={canSetDue} onSaved={reload} />
                            {b.key === "overdue" && i.dueDate && <div className="small">{daysLate(i.dueDate, today)} days late</div>}
                          </td>
                          <td>
                            {i.payee}
                            {i.book === "Commissary" && <span className="badge muted-badge"> Commissary</span>}
                            {i.payee !== i.accountName && (
                              <div className="muted small">
                                {i.accountCode} {i.accountName}
                              </div>
                            )}
                          </td>
                          <td>
                            {i.label}
                            {i.pendingCents > 0 && <div className="small muted">{peso(i.pendingCents)} in a payment waiting for approval</div>}
                            {requestedBy(i) && (
                              <div className="small">
                                <Link to="/payment-requests">
                                  <span className="badge info">Requested #{requestedBy(i)!.requestId}</span>
                                </Link>{" "}
                                <span className="muted">by {requestedBy(i)!.by}</span>
                              </div>
                            )}
                          </td>
                          <td className="num">{peso(toPay(i))}</td>
                          <td>
                            {i.pay && may(i.pay.template) && toPay(i) > 0 && (
                              <span className="row-links">
                                <Link to={payLink(i)}>Pay</Link>
                                {canReschedule && i.key.startsWith("bill:") && <Link to={rescheduleLink(i)}>Reschedule</Link>}
                              </span>
                            )}
                          </td>
                        </tr>
                      ))}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="muted small">
          Card and SPayLater charges fall due on the date entered with the charge; without one they show under "No due date".{canSetDue && " Click a due date (or —) to change it; \"set by hand\" marks one changed here, and clearing it goes back to the original."} Payroll, government contributions, accrued expenses and loans with no schedule show under "No due date"; they can be ticked and paid too. A
          payment waiting for approval is taken off what's left to pay.
        </p>
      </div>
    </>
  );
}

const byDue = (a: PayableItem, b: PayableItem) => (a.dueDate ?? "").localeCompare(b.dueDate ?? "") || a.payee.localeCompare(b.payee);

function daysLate(due: string, today: string) {
  return Math.round((Date.parse(today) - Date.parse(due)) / 86_400_000);
}

function payLink(i: PayableItem) {
  const p = new URLSearchParams({ template: String(i.pay!.template), ...i.pay!.values });
  if (p.has("bill")) p.set("amount", (toPay(i) / 100).toFixed(2));
  if (i.book === "Commissary") p.set("book", "Commissary");
  return `/entries/new?${p}`;
}

/**
 * Opens #44 Combined Payment with the selected bills and loan installments ticked. Store and
 * Commissary items can go together; the Store pays unless every item is the Commissary's.
 */
function combinedLink(items: PayableItem[]) {
  const list = items.map((i) => `${i.key}:${(toPay(i) / 100).toFixed(2)}`).join(",");
  const p = new URLSearchParams({ template: "44", items: list });
  if (items.length && items.every((i) => i.book === "Commissary")) p.set("book", "Commissary");
  return `/entries/new?${p}`;
}

/** Opens #45 Reschedule a Payable with this bill ticked (installments, new due date, added charges). */
function rescheduleLink(i: PayableItem) {
  const p = new URLSearchParams({ template: "45", account: i.accountCode, items: `${i.key}:${(toPay(i) / 100).toFixed(2)}` });
  if (i.book === "Commissary") p.set("book", "Commissary");
  return `/entries/new?${p}`;
}

/** A payable's due date; Owners, Admins and Supervisors can change it (or clear it back to the original). */
function DueDate({ item, canSet, onSaved }: { item: PayableItem; canSet: boolean; onSaved: () => void }) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function save(dueDate: string | null) {
    setBusy(true);
    setError(null);
    try {
      await api("/payables/due-date", { method: "PUT", body: JSON.stringify({ key: item.key, dueDate }) });
      setEditing(false);
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save");
    }
    setBusy(false);
  }
  const text = item.dueDate ? short(item.dueDate) : "—";
  if (!canSet) return <>{text}</>;
  if (!editing)
    return (
      <>
        <button type="button" className="link due-link" title="Change the due date" onClick={() => setEditing(true)}>
          {text}
        </button>
        {item.dueDateSet && <div className="muted small">set by hand</div>}
      </>
    );
  return (
    <span className="due-edit">
      <input type="date" defaultValue={item.dueDate ?? ""} disabled={busy} autoFocus aria-label={`Due date for ${item.label}`} onChange={(e) => e.target.value && save(e.target.value)} onKeyDown={(e) => e.key === "Escape" && setEditing(false)} />
      <span className="row-links small">
        {item.dueDateSet && (
          <button type="button" className="link" disabled={busy} onClick={() => save(null)}>
            Back to original
          </button>
        )}
        <button type="button" className="link" onClick={() => setEditing(false)}>
          Cancel
        </button>
      </span>
      {error && <div className="error small">{error}</div>}
    </span>
  );
}

const dueClass = (due: string | null, today: string) => (due && due < today ? "error" : "");

/** Loan repayments: every unpaid installment, next one per loan first, so none is missed. */
function LoanRepayments({ items, today, may, canSetDue, onSaved }: { items: PayableItem[]; today: string; may: (n: number) => boolean; canSetDue: boolean; onSaved: () => void }) {
  const scheduled = items.filter((i) => i.dueDate).sort(byDue);
  const unscheduled = items.filter((i) => !i.dueDate);
  const next = new Map<string, PayableItem>();
  for (const i of scheduled) if (!next.has(`${i.book}|${i.accountCode}|${i.payee}`)) next.set(`${i.book}|${i.accountCode}|${i.payee}`, i);
  const [all, setAll] = useState(false);
  const shown = all ? scheduled : scheduled.filter((i) => i.dueDate! <= addDaysIso(today, 45) || [...next.values()].includes(i));
  const overdue = scheduled.filter((i) => i.dueDate! < today);
  return (
    <div className="card">
      <div className="page-head">
        <h2>Loan repayments</h2>
        {overdue.length > 0 && <span className="badge error">{overdue.length} overdue · {peso(overdue.reduce((s, i) => s + toPay(i), 0))}</span>}
        <span className="spacer" />
        {scheduled.length > shown.length && (
          <button className="link" onClick={() => setAll(true)}>
            Show all {scheduled.length} installments
          </button>
        )}
      </div>
      {scheduled.length === 0 && unscheduled.length === 0 ? (
        <p className="muted">No loans owed.</p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th style={{ textAlign: "left" }}>Due</th>
                <th style={{ textAlign: "left" }}>Lender</th>
                <th style={{ textAlign: "left" }}>Installment</th>
                <th>Amount</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {shown.map((i) => (
                <tr key={i.key}>
                  <td className={dueClass(i.dueDate, today)}>
                    <DueDate item={i} canSet={canSetDue} onSaved={onSaved} />
                    {i.dueDate! < today && <div className="small">{daysLate(i.dueDate!, today)} days late</div>}
                  </td>
                  <td>
                    {i.payee}
                    {i.book === "Commissary" && <span className="badge muted-badge"> Commissary</span>}
                  </td>
                  <td>{i.label}</td>
                  <td className="num">{peso(toPay(i))}</td>
                  <td>{i.pay && may(i.pay.template) && toPay(i) > 0 && <Link to={payLink(i)}>Pay</Link>}</td>
                </tr>
              ))}
              {unscheduled.map((i) => (
                <tr key={i.key}>
                  <td className="muted">No schedule</td>
                  <td>{i.payee}</td>
                  <td className="muted">{i.label}</td>
                  <td className="num">{peso(toPay(i))}</td>
                  <td>{i.pay && may(i.pay.template) && toPay(i) > 0 && <Link to={payLink(i)}>Pay</Link>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="muted small">Installments come from the loan schedules in Registers → Loans. A loan with no schedule shows its balance only; add its schedule there to get due dates.</p>
    </div>
  );
}

const STATUS_TEXT: Record<RecurringMonth["status"], string> = { paid: "Paid", pending: "Payment waiting for approval", partial: "Partly paid", unpaid: "Not paid" };

/** Rent and other monthly payments: each month's status, with a Pay link for what is still owed. */
function RecurringSection({
  recurring,
  items,
  today,
  may,
  canSetUp,
  onSaved,
}: {
  recurring: { payment: RecurringPayment; months: RecurringMonth[] }[];
  items: PayableItem[];
  today: string;
  may: (n: number) => boolean;
  canSetUp: boolean;
  onSaved: () => void;
}) {
  const [editing, setEditing] = useState<RecurringPayment | "new" | null>(null);
  return (
    <div className="card">
      <div className="page-head">
        <h2>Rent & recurring payments</h2>
        <span className="spacer" />
        {canSetUp && !editing && (
          <button className="secondary small" onClick={() => setEditing("new")}>
            + Add rent or recurring payment
          </button>
        )}
      </div>
      {editing && (
        <RecurringForm
          initial={editing === "new" ? null : editing}
          onDone={(saved) => {
            setEditing(null);
            if (saved) onSaved();
          }}
        />
      )}
      {recurring.length === 0 && !editing && <p className="muted">None set up yet. {canSetUp ? "Add the store and commissary rent so a missed month shows here." : "An Owner sets these up."}</p>}
      {recurring.map(({ payment: r, months }) => {
        const owed = items.filter((i) => i.key.startsWith(`rent:${r.id}:`));
        const recent = months.slice(-4);
        return (
          <div key={r.id} className="recurring">
            <div className="row-actions">
              <strong>{r.name}</strong>
              <span className="muted">
                {r.payee && `${r.payee} · `}
                {peso(r.monthlyCents)} due on the {ordinal(r.dueDay)} · {r.accountCode}
                {r.book === "Commissary" ? " · Commissary" : r.ggcSharePct !== null && r.ggcSharePct < 100 ? ` · ${r.ggcSharePct}% GGC / ${100 - r.ggcSharePct}% The Nest` : ""}
              </span>
              <span className="spacer" />
              {canSetUp && (
                <button className="link" onClick={() => setEditing(r)}>
                  Edit
                </button>
              )}
            </div>
            <div className="picker">
              {recent.map((m) => (
                <span key={m.month} className={`badge ${m.status === "paid" ? "ok" : m.status === "pending" ? "info" : m.dueDate < today ? "error" : "warn"}`} title={STATUS_TEXT[m.status]}>
                  {monthLabel(m.month)}: {m.status === "paid" ? "paid" : m.status === "pending" ? "waiting for approval" : m.dueDate < today ? `overdue since ${short(m.dueDate)}` : `due ${short(m.dueDate)}`}
                </span>
              ))}
            </div>
            {owed.filter((i) => toPay(i) > 0).map((i) => (
              <div key={i.key} className="row-actions small">
                <span className={dueClass(i.dueDate, today)}>
                  {i.label}: {peso(toPay(i))} {i.dueDate && i.dueDate < today ? `· ${daysLate(i.dueDate, today)} days late` : `· due ${short(i.dueDate!)}`}
                </span>
                {i.pay && may(i.pay.template) && <Link to={payLink(i)}>Pay</Link>}
              </div>
            ))}
          </div>
        );
      })}
      <p className="muted small">
        A month counts as paid once payments to its expense account (e.g. 6200 Rent – Store) cover it, oldest month first. Paying with the Pay link fills in the purchase form with the right account and the GGC / The Nest split.
      </p>
    </div>
  );
}

function RecurringForm({ initial, onDone }: { initial: RecurringPayment | null; onDone: (saved: boolean) => void }) {
  const accounts = useAccounts();
  const parties = useParties();
  const [f, setF] = useState({
    name: initial?.name ?? "",
    book: initial?.book ?? "Store",
    accountCode: initial?.accountCode ?? "",
    supplierId: initial?.supplierId ?? "",
    payee: initial?.payee ?? "",
    monthlyAmount: initial ? (initial.monthlyCents / 100).toFixed(2) : "",
    dueDay: initial ? String(initial.dueDay) : "",
    ggcSharePct: initial?.ggcSharePct === null || initial?.ggcSharePct === undefined ? "" : String(initial.ggcSharePct),
    trackFrom: initial?.trackFrom ?? new Date().toISOString().slice(0, 7),
    active: initial?.active ?? true,
    notes: initial?.notes ?? "",
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (patch: Partial<typeof f>) => setF({ ...f, ...patch });
  const expenses = accounts.filter((a) => !a.isHeader && a.active && a.statement === "Income Statement" && a.type !== "Revenue");
  const suppliers = parties.filter((p) => p.type === "Supplier" && p.active);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const body = JSON.stringify({ ...f, monthlyAmount: Number(f.monthlyAmount), dueDay: Number(f.dueDay), ggcSharePct: f.ggcSharePct === "" ? null : Number(f.ggcSharePct) });
      if (initial) await api(`/payables/recurring/${initial.id}`, { method: "PUT", body });
      else await api("/payables/recurring", { method: "POST", body });
      onDone(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save");
    }
    setBusy(false);
  }

  return (
    <div className="notice">
      <div className="grid3">
        <label>
          Name
          <input value={f.name} placeholder="e.g. Store rent" onChange={(e) => set({ name: e.target.value })} />
        </label>
        <label>
          Book
          <select value={f.book} onChange={(e) => set({ book: e.target.value as "Store" | "Commissary" })}>
            <option>Store</option>
            <option>Commissary</option>
          </select>
        </label>
        <label>
          Expense account
          <AccountSearch accounts={expenses} value={f.accountCode} onChange={(code) => set({ accountCode: code })} />
        </label>
        <label>
          Paid to (supplier)
          <SearchSelect
            value={f.supplierId}
            clearable
            placeholder="Search supplier…"
            options={suppliers.map((p) => ({ value: p.id, label: p.name }))}
            onChange={(id) => set({ supplierId: id, payee: suppliers.find((p) => p.id === id)?.name ?? f.payee })}
          />
        </label>
        <label>
          Monthly amount
          <MoneyInput value={f.monthlyAmount} onChange={(v) => set({ monthlyAmount: v })} />
        </label>
        <label>
          Due day of the month
          <input type="number" min="1" max="31" value={f.dueDay} onChange={(e) => set({ dueDay: e.target.value })} />
        </label>
        {f.book === "Store" && (
          <label>
            GGC share %
            <input type="number" min="0" max="100" step="0.01" placeholder="100" value={f.ggcSharePct} onChange={(e) => set({ ggcSharePct: e.target.value })} />
            <small className="muted">The rest goes to The Nest. Blank = all GGC.</small>
          </label>
        )}
        <label>
          Check from month
          <input type="month" value={f.trackFrom} onChange={(e) => set({ trackFrom: e.target.value })} />
          <small className="muted">The first month that should be paid from the books.</small>
        </label>
        <label>
          Notes
          <input value={f.notes} onChange={(e) => set({ notes: e.target.value })} />
        </label>
        {initial && (
          <label className="inline-check">
            <input type="checkbox" checked={f.active} onChange={(e) => set({ active: e.target.checked })} /> Still paying this
          </label>
        )}
      </div>
      {error && <p className="error">{error}</p>}
      <div className="row-actions">
        <button disabled={busy} onClick={save}>
          Save
        </button>
        <button className="link" disabled={busy} onClick={() => onDone(false)}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function ordinal(n: number) {
  const s = n % 100 >= 11 && n % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
  return `${n}${s}`;
}

function addDaysIso(date: string, days: number) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Asks an Owner to pay the ticked payables. */
function RequestForm({ items, onDone }: { items: PayableItem[]; onDone: (message: string | null) => void }) {
  const accounts = useAccounts();
  const [neededBy, setNeededBy] = useState("");
  const [paidFrom, setPaidFrom] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Banks, e-wallets and cash, or an owner's credit card / SPayLater.
  const banks = accounts.filter((a) => (a.isCashAccount || isCardAccount(a)) && !a.isHeader && a.active);
  const rent = items.filter((i) => i.key.startsWith("rent:")).length;

  async function send() {
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ ids: number[] }>("/payment-requests", {
        method: "POST",
        body: JSON.stringify({ items: items.map((i) => ({ key: i.key, amount: toPay(i) / 100 })), neededBy: neededBy || undefined, suggestedPaidFrom: paidFrom || undefined, note }),
      });
      onDone(`Sent payment request${r.ids.length > 1 ? "s" : ""} ${r.ids.map((id) => `#${id}`).join(", ")} to the Owners.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not send the request");
    }
    setBusy(false);
  }

  return (
    <div style={{ marginTop: "0.6rem" }}>
      <div className="grid3">
        <label>
          Needed by
          <input type="date" value={neededBy} onChange={(e) => setNeededBy(e.target.value)} />
        </label>
        <label>
          Pay from (suggestion)
          <AccountSearch accounts={banks} value={paidFrom} onChange={setPaidFrom} placeholder="Optional" />
        </label>
        <label>
          Note to the Owners
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. supplier is waiting for this today" />
        </label>
      </div>
      {rent > 0 && items.length > rent && <p className="muted small">Rent is paid on its own, so this sends one request for the bills and one for each rent month.</p>}
      {error && <p className="error">{error}</p>}
      <div className="row-actions">
        <button disabled={busy} onClick={send}>
          Send request
        </button>
        <button className="link" disabled={busy} onClick={() => onDone(null)}>
          Cancel
        </button>
      </div>
    </div>
  );
}
