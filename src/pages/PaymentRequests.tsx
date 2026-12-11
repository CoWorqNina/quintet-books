import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { formatPeso } from "../../shared/money";
import { api } from "../lib/api";
import { useLoad } from "../lib/data";

interface RequestItem {
  key: string;
  label: string | null;
  payTo: string | null;
  dueDate: string | null;
  cents: number;
  /** Still owed today (open requests); 0 when it was paid some other way meanwhile. */
  stillOwedCents: number | null;
}

interface PaymentRequest {
  id: number;
  status: "Requested" | "Paying" | "Paid" | "Rejected" | "Cancelled";
  kind: "bills" | "rent";
  payTo: string;
  suggestedPaidFrom: string | null;
  neededBy: string | null;
  note: string | null;
  totalCents: number;
  requestedBy: string;
  mine: boolean;
  requestedAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  rejectionReason: string | null;
  entryIds: number[];
  items: RequestItem[];
}

const STATUS_BADGE: Record<PaymentRequest["status"], string> = {
  Requested: "warn",
  Paying: "info",
  Paid: "ok",
  Rejected: "error",
  Cancelled: "muted-badge",
};

/**
 * Requests for payment. Whoever can see Payables asks for payables to be paid; an Owner checks
 * each request and pays it (the payment form opens filled in, and can be changed before saving).
 */
export default function PaymentRequests({ isOwner }: { isOwner: boolean }) {
  const [all, setAll] = useState(false);
  const { data, error, reload } = useLoad<PaymentRequest[]>(`/payment-requests${all ? "?status=all" : ""}`);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const navigate = useNavigate();

  async function act(r: PaymentRequest, verb: "reject" | "cancel") {
    let reason: string | null = null;
    if (verb === "reject") {
      reason = prompt(`Reject payment request #${r.id}? ${r.requestedBy} will see your reason.\n\nReason:`);
      if (!reason?.trim()) return;
    } else if (!confirm(`Cancel payment request #${r.id}?`)) return;
    setBusy(true);
    try {
      await api(`/payment-requests/${r.id}/${verb}`, { method: "POST", body: JSON.stringify({ reason }) });
      setMessage(`Request #${r.id} ${verb === "reject" ? "rejected" : "cancelled"}.`);
      reload();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "Could not update the request");
    }
    setBusy(false);
  }

  async function pay(r: PaymentRequest) {
    setBusy(true);
    try {
      const { params } = await api<{ params: Record<string, string> }>(`/payment-requests/${r.id}/pay`);
      navigate(`/entries/new?${new URLSearchParams(params)}`);
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "Could not open the payment");
      setBusy(false);
    }
  }

  return (
    <section>
      <div className="page-head">
        <h1>Payment requests</h1>
        <span className="spacer" />
        <label className="inline-check">
          <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> Show paid, rejected and cancelled
        </label>
      </div>
      <p className="muted">
        Ask for payables to be paid from <Link to="/payables">Payables</Link>: tick them and click Request payment.{" "}
        {isOwner
          ? "Pay opens the payment form filled in from the request: check how it was paid (account, fees, amounts), then save. The payment is recorded and approved, and the request is marked paid."
          : "An Owner checks each request and pays it."}
      </p>
      {error && <p className="error">{error}</p>}
      {message && <p className="notice">{message}</p>}
      {data && !data.length && <p className="muted">{all ? "No payment requests yet." : "No open payment requests."}</p>}
      {data?.map((r) => {
        const gone = r.items.filter((i) => i.stillOwedCents === 0);
        return (
          <div key={r.id} className="card">
            <div className="row-actions">
              <strong>
                #{r.id} · Pay {r.payTo}
              </strong>
              <span className={`badge ${STATUS_BADGE[r.status]}`}>{r.status === "Paying" ? "Payment waiting for approval" : r.status}</span>
              {r.neededBy && <span className={r.status === "Requested" && r.neededBy < new Date().toISOString().slice(0, 10) ? "error" : "muted"}>needed by {r.neededBy}</span>}
              <span className="spacer" />
              <strong>{formatPeso(r.totalCents)}</strong>
            </div>
            <div className="muted small">
              Requested by {r.requestedBy} on {r.requestedAt.slice(0, 10)}
              {r.suggestedPaidFrom && ` · pay from ${r.suggestedPaidFrom}`}
              {r.decidedBy && ` · ${r.status === "Cancelled" ? "cancelled" : r.status === "Rejected" ? "rejected" : "paid"} by ${r.decidedBy}`}
            </div>
            {r.note && <p>{r.note}</p>}
            {r.rejectionReason && <p className="error">Rejected: {r.rejectionReason}</p>}
            <table className="lines">
              <tbody>
                {r.items.map((i) => (
                  <tr key={i.key}>
                    <td>
                      {i.label}
                      {i.payTo && i.payTo !== r.payTo && <span className="muted"> · {i.payTo}</span>}
                      {i.dueDate && <span className="muted"> · due {i.dueDate}</span>}
                      {i.stillOwedCents === 0 && <span className="badge warn"> already paid</span>}
                    </td>
                    <td className="num">{formatPeso(i.cents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {gone.length > 0 && <p className="error small">Some of these were paid another way since the request. Reject or cancel it, and request what's left again.</p>}
            <div className="row-actions">
              {r.entryIds.map((id) => (
                <Link key={id} to={`/journal?entry=${id}`}>
                  Payment entry #{id}
                </Link>
              ))}
              <span className="spacer" />
              {r.status === "Requested" && (r.mine || isOwner) && (
                <button className="link" disabled={busy} onClick={() => act(r, "cancel")}>
                  Cancel request
                </button>
              )}
              {r.status === "Requested" && isOwner && (
                <>
                  <button className="link danger" disabled={busy} onClick={() => act(r, "reject")}>
                    Reject
                  </button>
                  <button disabled={busy} onClick={() => pay(r)}>
                    Pay
                  </button>
                </>
              )}
            </div>
          </div>
        );
      })}
    </section>
  );
}
