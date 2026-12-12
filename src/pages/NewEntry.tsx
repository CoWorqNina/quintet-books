import { useEffect, useMemo, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { GO_LIVE_DATE } from "../../shared/config";
import { type DueInstallment, type LoanInfo, type Product, type Row, type TemplateContext, templatesFor, type Values } from "../../shared/templates";
import type { OpenBill } from "../../shared/ledger";
import type { AppUser, Book, JournalEntry } from "../../shared/types";
import { EntryPreview } from "../components/EntryPreview";
import { TemplateForm } from "../components/TemplateForm";
import { api } from "../lib/api";
import { todayManila, useAccounts, useLoad, useParties } from "../lib/data";

interface SavedForm {
  template: number;
  book: Book;
  profitCenter: "GGC" | "The Nest";
  values: Values;
}

/** Correcting an approved entry: loads the form it was built from, then reverses and re-enters it. */
export function CorrectEntry({ user }: { user: AppUser }) {
  const { id } = useParams();
  const { data, error } = useLoad<{ entry: JournalEntry; form: SavedForm | null }>(`/entries/${id}`);
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  if (!data.form || !data.entry.correctable) return <p>Entry #{id} can't be corrected here. Reverse it from the journal and enter it again.</p>;
  return <NewEntry user={user} correcting={{ entry: data.entry, form: data.form }} />;
}

/** Editing an entry still waiting for approval: loads its form, then saves it back in place. */
export function EditEntry({ user }: { user: AppUser }) {
  const { id } = useParams();
  const { data, error } = useLoad<{ entry: JournalEntry; form: SavedForm | null }>(`/entries/${id}`);
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  if (!data.form || !["Draft", "Submitted", "Rejected"].includes(data.entry.status)) {
    return <p>Entry #{id} can't be edited here: only entries waiting for approval, entered with a form, can be.</p>;
  }
  return <NewEntry user={user} editing={{ entry: data.entry, form: data.form }} />;
}

export default function NewEntry({
  user,
  correcting,
  editing,
}: {
  user: AppUser;
  correcting?: { entry: JournalEntry; form: SavedForm };
  editing?: { entry: JournalEntry; form: SavedForm };
}) {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  // Paying a payment request (Payment requests → Pay): the entry is linked to it and approved.
  const requestId = params.get("request") && !correcting && !editing ? Number(params.get("request")) : null;
  const templates = templatesFor(user.role, user.books);
  const pcs = user.profitCenters.filter((p): p is "GGC" | "The Nest" => p === "GGC" || p === "The Nest");
  const saved = correcting?.form ?? editing?.form;
  const [number, setNumber] = useState(saved?.template ?? (Number(params.get("template")) || templates[0]?.number || 0));
  const template = templates.find((t) => t.number === number);
  const books = (template?.books ?? []).filter((b) => user.books.includes(b));
  const linkBook = params.get("book") as Book | null;
  const [book, setBook] = useState<Book>(saved?.book ?? (linkBook && books.includes(linkBook) ? linkBook : books[0]) ?? "Store");
  const [profitCenter, setProfitCenter] = useState<"GGC" | "The Nest">(saved?.profitCenter ?? pcs[0] ?? "GGC");
  const [values, setValues] = useState<Values>(saved?.values ?? { date: todayManila(), ...prefill(params) });
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  useEffect(() => {
    if (template && !template.books.includes(book) && !saved) setBook(books[0] ?? "Store");
  }, [number]); // eslint-disable-line react-hooks/exhaustive-deps

  const accountList = useAccounts();
  const parties = useParties();
  const needsProducts = template?.fields.some((f) => f.type === "rows" && f.columns?.some((c) => c.type === "product"));
  const needsLoans = template?.fields.some((f) => f.type === "loan");
  const products = useLoad<Product[]>(needsProducts ? "/products" : null).data;
  const loans = useLoad<LoanInfo[]>(needsLoans ? "/loans" : null).data;
  const needsBills = template?.fields.some((f) => f.type === "openItems");
  const openBills = useLoad<OpenBill[]>(needsBills ? "/open-bills" : null).data;
  const needsInstallments = template?.fields.some((f) => f.itemsAll);
  const dueInstallments = useLoad<DueInstallment[]>(needsInstallments ? "/due-installments" : null).data;
  const dueToCommissary = useLoad<{ cents: number }>(number === 21 ? "/balances/due-to-commissary" : null).data;

  const ctx: TemplateContext = useMemo(
    () => ({
      book: template?.twoBook ? "Store" : book,
      profitCenter: book === "Commissary" && !template?.twoBook ? "GGC" : profitCenter,
      accounts: new Map(accountList.map((a) => [a.code, a])),
      parties: new Map(parties.map((p) => [p.id, p])),
      products: new Map((products ?? []).map((p) => [p.id, p])),
      loans: new Map((loans ?? []).map((l) => [String(l.id), l])),
      dueToCommissaryCents: dueToCommissary?.cents,
      openBills: openBills ?? [],
      dueInstallments: dueInstallments ?? [],
    }),
    [template, book, profitCenter, accountList, parties, products, loans, dueToCommissary, openBills, dueInstallments],
  );

  if (!template) return <p>Your role has no entry forms here.</p>;
  const built = accountList.length ? template.build(values, ctx) : null;
  const groups = [...new Set(templates.map((t) => t.group))];

  async function submit() {
    setBusy(true);
    setServerError(null);
    try {
      if (correcting) {
        await api(`/entries/${correcting.entry.id}/reverse`, { method: "POST", body: JSON.stringify({ reason, values }) });
      } else if (editing) {
        await api(`/entries/${editing.entry.id}`, { method: "PUT", body: JSON.stringify({ values }) });
      } else {
        await api("/entries", { method: "POST", body: JSON.stringify({ template: number, book: ctx.book, profitCenter, values, paymentRequestId: requestId ?? undefined }) });
      }
      navigate(requestId ? "/payment-requests" : "/journal");
    } catch (e) {
      setServerError(e instanceof Error ? e.message : "Could not save");
    }
    setBusy(false);
  }

  return (
    <section className="form-page">
      <h1>{correcting ? `Correct entry #${correcting.entry.id}` : editing ? `Edit entry #${editing.entry.id}` : requestId ? `Pay request #${requestId}` : "New entry"}</h1>
      {requestId && (
        <p className="notice">
          Filled in from payment request #{requestId}. Check how it was paid (account, transfer fee, amounts) and change anything needed. Saving records the payment, approves it and marks the request
          paid.
        </p>
      )}
      {editing && <p className="muted">Saving updates this entry in place and sends it for approval again.</p>}
      {correcting && (
        <div className="card">
          <p>
            Saving reverses entry #{correcting.entry.id} ({correcting.entry.templateName}, {correcting.entry.entryDate}) and records the
            corrected one below. Both go to an Owner for approval together.
          </p>
          <label>
            Reason for the correction
            <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Wrong supplier, amount was ₱1,250" />
          </label>
        </div>
      )}
      <div className="card grid2">
        <label>
          Transaction type
          <select
            disabled={!!correcting || !!editing}
            value={number}
            onChange={(e) => {
              setNumber(Number(e.target.value));
              setValues({ date: values.date });
            }}
          >
            {groups.map((g) => (
              <optgroup key={g} label={g}>
                {templates
                  .filter((t) => t.group === g)
                  .map((t) => (
                    <option key={t.number} value={t.number}>
                      #{t.number} {t.name}
                    </option>
                  ))}
              </optgroup>
            ))}
          </select>
        </label>
        {!template.twoBook && books.length > 1 && (
          <label>
            Book
            <select value={book} onChange={(e) => setBook(e.target.value as Book)} disabled={!!correcting || !!editing}>
              {books.map((b) => (
                <option key={b}>{b}</option>
              ))}
            </select>
          </label>
        )}
        {ctx.book === "Store" && (!template.twoBook || template.fields.some((f) => f.filter === "payFrom")) && (
          <label>
            Profit center
            <select value={profitCenter} onChange={(e) => setProfitCenter(e.target.value as "GGC" | "The Nest")} disabled={pcs.length < 2 || !!correcting || !!editing}>
              {pcs.map((p) => (
                <option key={p}>{p}</option>
              ))}
            </select>
          </label>
        )}
        {template.twoBook && <p className="muted span2">This posts in both the Store and Commissary books at once.</p>}
      </div>

      <div className="card">
        <TemplateForm
          built={built}
          fields={template.fields}
          values={values}
          onChange={setValues}
          ctx={ctx}
          accountList={accountList}
          parties={parties}
          minDate={GO_LIVE_DATE}
          maxDate={todayManila()}
        />
      </div>

      <div className="card">
        <h2>Entry preview</h2>
        {built?.errors.length ? (
          <ul className="errors">
            {built.errors.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        ) : null}
        {built && <EntryPreview entries={built.entries} accounts={ctx.accounts} />}
        {serverError && <p className="error">{serverError}</p>}
        <button disabled={busy || !built?.entries.length || built.errors.length > 0 || (!!correcting && !reason.trim())} onClick={submit}>
          {busy ? "Submitting…" : correcting ? "Reverse and submit correction" : editing ? "Save changes" : "Submit for approval"}
        </button>
      </div>
    </section>
  );
}

/**
 * Values passed in the link (e.g. from Payables): ?template=14&supplier=rec…&bill=123&amount=8550.00
 * fills the supplier and ticks that bill.
 */
function prefill(params: URLSearchParams): Values {
  const v: Values = {};
  for (const [k, val] of params) if (!["template", "bill", "amount", "book", "items", "lines", "gross", "deductions", "request"].includes(k)) v[k] = val;
  // Rows fields as JSON: lines (Payables → Pay rent): lines=[{"account":"6200","amount":"30000.00","profitCenter":"GGC"}];
  // gross and deductions (Time clock › Payroll → payroll accrual #22): gross=[{"account":"6100","profitCenter":"GGC","amount":"12345.00"}],
  // deductions=[{"employee":"rec…","receivable":"1243","amount":"300.00"}]
  for (const field of ["lines", "gross", "deductions"]) {
    const json = params.get(field);
    if (!json) continue;
    try {
      const rows = JSON.parse(json);
      if (Array.isArray(rows)) v[field] = rows.filter((r) => r && typeof r === "object").slice(0, 20) as Row[];
    } catch {
      // ignore a malformed link
    }
  }
  const bill = params.get("bill");
  if (bill) v.bills = [{ lineId: Number(bill), amount: params.get("amount") ?? "" }];
  // Several at once (Payables → Pay selected): items=bill:123:8550.00,inst:45:3377.29
  const items = params.get("items");
  if (items) {
    v.bills = items.split(",").flatMap((x): Row[] => {
      const [kind, id, amount] = x.split(":");
      if (kind === "bill") return [{ lineId: Number(id), amount: amount ?? "" }];
      if (kind === "inst") return [{ installmentId: Number(id), amount: amount ?? "" }];
      return [];
    });
  }
  return v;
}
