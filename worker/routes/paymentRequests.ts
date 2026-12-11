import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { formatPeso } from "../../shared/money";
import { type PayableItem, toPay } from "../../shared/payables";
import type { AppUser } from "../../shared/types";
import { isOwner, todayManila } from "../access";
import { getAccounts } from "../airtable";
import { badRequest, dbError, forbidden } from "../db";
import type { AppContext } from "../env";
import { getUserNames } from "../journal";
import { serviceClient } from "../supabase";
import { loadPayables } from "./payables";

// Requests for payment: Admins, Supervisors, Partners and Owners pick payables to be paid; an
// Owner checks the request and pays it, which records the payment entry (and approves it).

export const paymentRequests = new Hono<AppContext>();

type Db = ReturnType<typeof serviceClient>;
const REQUESTERS = ["Owner", "Partner", "Supervisor", "Admin", "Accountant"];
export const mayRequestPayment = (u: AppUser) => REQUESTERS.includes(u.role);

/** Requests whose payment entry was approved become Paid; a rejected or cancelled payment puts them back. */
export async function syncPaying(db: Db) {
  const { data, error } = await db.from("payment_requests").select("id, entry_ids").eq("status", "Paying");
  dbError(error);
  const rows = data ?? [];
  if (!rows.length) return;
  const ids = rows.flatMap((r) => r.entry_ids as number[]);
  const { data: entries, error: e2 } = await db.from("entries").select("id, status").in("id", ids);
  dbError(e2);
  const status = new Map((entries ?? []).map((e) => [e.id, e.status as string]));
  for (const r of rows) {
    const s = (r.entry_ids as number[]).map((id) => status.get(id));
    if (s.length && s.every((x) => x === "Approved")) dbError((await db.from("payment_requests").update({ status: "Paid" }).eq("id", r.id)).error);
    else if (s.every((x) => x === "Rejected" || x === "Cancelled" || x === undefined)) {
      dbError((await db.from("payment_requests").update({ status: "Requested", entry_ids: [], decided_by: null, decided_at: null }).eq("id", r.id)).error);
    }
  }
}

const SELECT = "id, status, kind, pay_to, suggested_paid_from, needed_by, note, total, requested_by, requested_at, decided_by, decided_at, rejection_reason, entry_ids, payment_request_items(item_key, label, pay_to, due_date, amount)";

paymentRequests.get("/", async (c) => {
  const user = c.get("user");
  if (!mayRequestPayment(user)) forbidden();
  const db = serviceClient(c.env);
  await syncPaying(db);
  const open = c.req.query("status") !== "all";
  let q = db.from("payment_requests").select(SELECT).order("requested_at", { ascending: false }).limit(200);
  if (open) q = q.in("status", ["Requested", "Paying"]);
  const [{ data, error }, names, payables, accounts] = await Promise.all([q, getUserNames(db), open ? loadPayables(c.env) : Promise.resolve(null), getAccounts(c.env)]);
  const accountName = (code: string | null) => (code ? `${code} ${accounts.find((a) => a.code === code)?.name ?? ""}`.trim() : null);
  dbError(error);
  const owed = new Map((payables?.items ?? []).map((i) => [i.key, i]));
  return c.json(
    (data ?? []).map((r) => ({
      id: r.id,
      status: r.status,
      kind: r.kind,
      payTo: r.pay_to,
      suggestedPaidFrom: accountName(r.suggested_paid_from),
      neededBy: r.needed_by,
      note: r.note,
      totalCents: Math.round(Number(r.total) * 100),
      requestedBy: names.get(r.requested_by) ?? "Unknown",
      mine: r.requested_by === user.id,
      requestedAt: r.requested_at,
      decidedBy: r.decided_by ? (names.get(r.decided_by) ?? "Unknown") : null,
      decidedAt: r.decided_at,
      rejectionReason: r.rejection_reason,
      entryIds: r.entry_ids,
      items: (r.payment_request_items ?? []).map((i: { item_key: string; label: string | null; pay_to: string | null; due_date: string | null; amount: number }) => {
        const now = owed.get(i.item_key);
        return {
          key: i.item_key,
          label: i.label,
          payTo: i.pay_to,
          dueDate: i.due_date,
          cents: Math.round(Number(i.amount) * 100),
          // Still owed today (open requests): the payable is unpaid, less payments waiting for approval.
          stillOwedCents: payables && r.status === "Requested" ? (now ? now.openCents : 0) : null,
        };
      }),
    })),
  );
});

/**
 * Request payment of payables from the Payables list. Supplier bills, card charges, reimbursements
 * and loan installments go in one request (one transfer); each rent month is its own request.
 */
paymentRequests.post("/", async (c) => {
  const user = c.get("user");
  if (!mayRequestPayment(user)) forbidden("Your role can't request payments.");
  const body = await c.req.json<{ items?: { key: string; amount?: number }[]; payTo?: string; suggestedPaidFrom?: string; neededBy?: string; note?: string }>();
  const wanted = Array.isArray(body.items) ? body.items.slice(0, 100) : [];
  if (!wanted.length) badRequest("Tick the payables to request.");
  if (new Set(wanted.map((w) => w.key)).size !== wanted.length) badRequest("Each payable appears once.");
  if (body.neededBy && !/^\d{4}-\d{2}-\d{2}$/.test(body.neededBy)) badRequest("Enter a valid date for when it's needed.");
  const payables = await loadPayables(c.env);
  const byKey = new Map(payables.items.map((i) => [i.key, i]));
  const picked: { item: PayableItem; cents: number }[] = [];
  for (const w of wanted) {
    const item = byKey.get(w.key);
    if (!item || !/^(bill|inst|rent):/.test(item.key)) badRequest("One of the ticked payables is already paid or can't be requested; reload Payables.");
    const already = payables.requested[item!.key];
    if (already) badRequest(`${item!.label} is already in payment request #${already.requestId} (by ${already.by}).`);
    const left = toPay(item!);
    if (left <= 0) badRequest(`${item!.label} is already in a payment waiting for approval.`);
    // Installments and rent months are paid in full; bills can be paid in part.
    const cents = item!.key.startsWith("bill:") && w.amount !== undefined ? Math.round(Number(w.amount) * 100) : left;
    if (!(cents > 0) || cents > left) badRequest(`${item!.label}: request at most ${formatPeso(left)}.`);
    picked.push({ item: item!, cents });
  }
  const groups = [
    { kind: "bills" as const, list: picked.filter((p) => !p.item.key.startsWith("rent:")) },
    ...picked.filter((p) => p.item.key.startsWith("rent:")).map((p) => ({ kind: "rent" as const, list: [p] })),
  ].filter((g) => g.list.length);
  const db = serviceClient(c.env);
  const ids: number[] = [];
  for (const g of groups) {
    const payees = [...new Set(g.list.map((p) => p.item.payee))];
    const { data, error } = await db
      .from("payment_requests")
      .insert({
        kind: g.kind,
        pay_to: body.payTo?.trim() || (payees.length === 1 ? payees[0] : payees.slice(0, 3).join(", ") + (payees.length > 3 ? "…" : "")),
        suggested_paid_from: body.suggestedPaidFrom || null,
        needed_by: body.neededBy || null,
        note: body.note?.trim() || null,
        total: g.list.reduce((s, p) => s + p.cents, 0) / 100,
        requested_by: user.id,
      })
      .select("id")
      .single();
    dbError(error);
    const items = await db.from("payment_request_items").insert(
      g.list.map((p) => ({ request_id: data!.id, item_key: p.item.key, label: p.item.label, pay_to: p.item.payee, due_date: p.item.dueDate, amount: p.cents / 100 })),
    );
    if (items.error) {
      // Someone requested one of these a moment ago: undo this request.
      await db.from("payment_requests").delete().eq("id", data!.id);
      dbError(items.error);
    }
    ids.push(data!.id);
  }
  return c.json({ ids });
});

async function loadRequest(db: Db, id: number) {
  const { data, error } = await db.from("payment_requests").select("id, status, kind, requested_by, pay_to, suggested_paid_from, payment_request_items(item_key, amount)").eq("id", id).maybeSingle();
  dbError(error);
  if (!data) throw new HTTPException(404, { message: "Payment request not found." });
  return data;
}

paymentRequests.post("/:id{[0-9]+}/reject", async (c) => {
  const user = c.get("user");
  if (!isOwner(user)) forbidden("Only an Owner rejects payment requests.");
  const { reason } = await c.req.json<{ reason?: string }>();
  if (!reason?.trim()) badRequest("Give a reason for rejecting.");
  const db = serviceClient(c.env);
  const r = await loadRequest(db, Number(c.req.param("id")));
  if (r.status !== "Requested") badRequest(`This request is ${r.status}.`);
  dbError((await db.from("payment_requests").update({ status: "Rejected", rejection_reason: reason.trim(), decided_by: user.id, decided_at: new Date().toISOString() }).eq("id", r.id).eq("status", "Requested")).error);
  return c.json({ ok: true });
});

paymentRequests.post("/:id{[0-9]+}/cancel", async (c) => {
  const user = c.get("user");
  const db = serviceClient(c.env);
  const r = await loadRequest(db, Number(c.req.param("id")));
  if (r.requested_by !== user.id && !isOwner(user)) forbidden("Only whoever asked, or an Owner, cancels a request.");
  if (r.status !== "Requested") badRequest(`This request is ${r.status}.`);
  dbError((await db.from("payment_requests").update({ status: "Cancelled", decided_by: user.id, decided_at: new Date().toISOString() }).eq("id", r.id).eq("status", "Requested")).error);
  return c.json({ ok: true });
});

/** The payment form for a request, filled in from today's payables (amounts can still be changed there). */
paymentRequests.get("/:id{[0-9]+}/pay", async (c) => {
  if (!isOwner(c.get("user"))) forbidden("Only an Owner pays a request.");
  const db = serviceClient(c.env);
  const r = await loadRequest(db, Number(c.req.param("id")));
  if (r.status !== "Requested") badRequest(`This request is ${r.status}.`);
  const items = (r.payment_request_items ?? []) as { item_key: string; amount: number }[];
  const params: Record<string, string> = { request: String(r.id) };
  if (r.kind === "rent") {
    const now = (await loadPayables(c.env)).items.find((i) => i.key === items[0]?.item_key);
    if (!now?.pay) badRequest("This rent month is already paid (or no longer due); reject or cancel the request.");
    Object.assign(params, { template: String(now!.pay!.template), ...now!.pay!.values });
    if (now!.book === "Commissary") params.book = "Commissary";
  } else {
    params.template = "44";
    params.payTo = r.pay_to;
    params.items = items.map((i) => `${i.item_key}:${Number(i.amount).toFixed(2)}`).join(",");
  }
  if (r.suggested_paid_from) params.paidFrom = r.suggested_paid_from;
  params.date = todayManila();
  return c.json({ params });
});

/**
 * Called when an Owner submits the payment entry for a request: links the entries to the request
 * and approves them (the Owner checked the request and the payment just now).
 */
export async function payRequest(db: Db, user: AppUser, requestId: number, templateNumber: number, create: () => Promise<number[]>) {
  if (!isOwner(user)) forbidden("Only an Owner pays a payment request.");
  const r = await loadRequest(db, requestId);
  if (r.status !== "Requested") badRequest(`Payment request #${r.id} is ${r.status}.`);
  if ((r.kind === "rent" ? 12 : 44) !== templateNumber) badRequest(`Payment request #${r.id} is paid with #${r.kind === "rent" ? 12 : 44}.`);
  // Claim the request first so two Owners can't pay it twice.
  const claim = await db.from("payment_requests").update({ status: "Paying", decided_by: user.id, decided_at: new Date().toISOString() }).eq("id", r.id).eq("status", "Requested").select("id");
  dbError(claim.error);
  if (!claim.data?.length) badRequest(`Payment request #${r.id} was just taken by someone else; reload.`);
  let entryIds: number[];
  try {
    entryIds = await create();
  } catch (e) {
    await db.from("payment_requests").update({ status: "Requested", decided_by: null, decided_at: null }).eq("id", r.id);
    throw e;
  }
  dbError((await db.from("payment_requests").update({ entry_ids: entryIds }).eq("id", r.id)).error);
  const approved = await db.rpc("approve_entries", { p_user: user.id, p_ids: entryIds });
  // If approval fails (e.g. a closed month), the payment stays waiting for approval as usual.
  if (!approved.error) dbError((await db.from("payment_requests").update({ status: "Paid" }).eq("id", r.id)).error);
  return { entryIds, approved: !approved.error };
}
