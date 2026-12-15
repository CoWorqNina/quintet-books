import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { toDbEntry } from "../../shared/entries";
import { editLines, type EditedLine, type StoredLine } from "../../shared/manual";
import { canUseTemplate, type Field, getTemplate, type Row, SUPERVISOR_APPROVES, type Values } from "../../shared/templates";
import type { AppUser, JournalEntry } from "../../shared/types";
import type { Account, Book } from "../../shared/types";
import { approvesEntries, checkEntryDate, isOwner, scopeQuery, seesEverything } from "../access";
import { getAccounts } from "../airtable";
import { isExpenseAccount } from "../../shared/accounts";
import { badRequest, dbError, forbidden } from "../db";
import type { AppContext } from "../env";
import { canBatchApprove, ENTRY_SELECT, getUserNames, toJournalEntry, withReversals } from "../journal";
import { serviceClient } from "../supabase";
import { payRequest } from "./paymentRequests";
import { templateContext } from "../templateContext";
import { cleanAttachments } from "./attachments";

export const entries = new Hono<AppContext>();

// New entry from a template. The server rebuilds the lines itself from the submitted values.
entries.post("/", async (c) => {
  const user = c.get("user");
  const body = await c.req.json<{ template: number; book?: Book; profitCenter: "GGC" | "The Nest"; values: Values; paymentRequestId?: number }>();
  const template = getTemplate(Number(body.template));
  if (!template) badRequest("Unknown transaction type.");
  if (!canUseTemplate(template, user.role)) forbidden(`Your role can't enter ${template.name}.`);
  const book = template.twoBook ? "Store" : (body.book ?? template.books[0]);
  if (!template.books.includes(book)) badRequest(`${template.name} can't be entered in the ${book} book.`);

  const values = cleanValues(template.fields, body.values ?? {});
  checkEntryDate(String(values.date ?? ""));
  const ctx = await templateContext(c.env, user, template, book, body.profitCenter);
  const { entries: drafts, errors, register } = template.build(values, ctx);
  if (errors.length || !drafts.length) return c.json({ error: errors[0] ?? "Nothing to record.", errors }, 400);
  // A combined payment can post in the other book too; the user needs access to every book it touches.
  const blocked = drafts.find((d) => !user.books.includes(d.book));
  if (blocked && !template.twoBook) forbidden(`You don't have access to the ${blocked.book} book.`);

  const form = { template: template.number, book, profitCenter: ctx.profitCenter, values };
  const p_entries = drafts.map((d) => ({ ...toDbEntry(d), form }));
  const db = serviceClient(c.env);
  if (body.paymentRequestId) {
    // Paying a payment request: the Owner's payment is linked to the request and approved.
    const create = async (): Promise<number[]> => {
      if (register) {
        const { data, error } = await db.rpc("create_entries_with_register", { p_user: user.id, p_entries, p_register: register });
        dbError(error);
        return data.entry_ids;
      }
      const { data, error } = await db.rpc("create_entries", { p_user: user.id, p_entries, p_submit: true });
      dbError(error);
      return data;
    };
    const paid = await payRequest(db, user, Number(body.paymentRequestId), template.number, create);
    return c.json({ entryIds: paid.entryIds, approved: paid.approved });
  }
  if (register) {
    // Asset, prepaid or loan entries create their schedule record in the same transaction.
    const { data, error } = await db.rpc("create_entries_with_register", { p_user: user.id, p_entries, p_register: register });
    dbError(error);
    return c.json({ entryIds: data.entry_ids, registerId: data.register_id });
  }
  const { data, error } = await db.rpc("create_entries", { p_user: user.id, p_entries, p_submit: true });
  dbError(error);
  return c.json({ entryIds: data });
});

/** Keeps only attachments this app uploaded, at the top level and inside line rows. */
export function cleanValues(fields: Field[], raw: Values): Values {
  const values: Values = { ...raw };
  for (const f of fields) {
    if (f.type === "attachment") values[f.name] = cleanAttachments(values[f.name] ? [values[f.name]] : [])[0] ?? null;
    if (f.type === "rows") {
      const rows = Array.isArray(values[f.name]) ? (values[f.name] as Row[]) : [];
      values[f.name] = rows.slice(0, 100).map((r) => {
        const row: Row = { ...r };
        for (const col of f.columns ?? []) {
          if (col.type === "attachment") row[col.name] = cleanAttachments(row[col.name] ? [row[col.name]] : [])[0] ?? null;
        }
        return row;
      });
    }
  }
  return values;
}

/** Newest entries (up to 500, as many as the Journal shows) with a line on an expense account, optionally in one month. */
async function expenseEntryIds(db: ReturnType<typeof serviceClient>, accounts: Account[], period?: string): Promise<number[]> {
  const codes = accounts.filter(isExpenseAccount).map((a) => a.code);
  if (!codes.length) return [];
  let q = db.from("entry_lines").select("entry_id, entries!inner(period_key)").in("account_code", codes).order("entry_id", { ascending: false }).limit(5000);
  if (period) q = q.eq("entries.period_key", period);
  const { data, error } = await q;
  dbError(error);
  return [...new Set((data ?? []).map((r) => Number(r.entry_id)))].slice(0, 500);
}

// Journal: entries with their lines, filtered by the caller's visibility.
entries.get("/", async (c) => {
  const user = c.get("user");
  const db = serviceClient(c.env);
  const period = c.req.query("period");
  const status = c.req.query("status");
  const reportId = c.req.query("dailyReport");
  const entryId = c.req.query("entry");
  let query = db.from("entries").select(ENTRY_SELECT).order("entry_date", { ascending: false }).order("id", { ascending: false });
  if (period) query = query.eq("period_key", period);
  if (status) query = query.eq("status", status);
  if (reportId) query = query.eq("daily_report_id", Number(reportId));
  if (entryId) query = query.or(`id.eq.${Number(entryId)},reverses_entry_id.eq.${Number(entryId)},classifies_entry_id.eq.${Number(entryId)}`);
  // Expense entries: any with a line on an expense account. Supervisors see all of them, in every
  // book and profit center, on top of what their role shows; "expenses=1" shows only those.
  const expensesOnly = c.req.query("expenses") === "1";
  const accounts = await getAccounts(c.env);
  const ids = expensesOnly || user.role === "Supervisor" ? await expenseEntryIds(db, accounts, period) : [];
  const idList = `(${ids.length ? ids.join(",") : "-1"})`;
  if (user.role === "Supervisor" && !expensesOnly) {
    const q = (v: string) => `"${v}"`;
    query = query.or(`and(book.in.(${user.books.map(q).join(",")}),profit_center.in.(${user.profitCenters.map(q).join(",")})),id.in.${idList}`);
  } else {
    if (user.role !== "Supervisor") query = scopeQuery(query, user);
    if (expensesOnly) query = query.filter("id", "in", idList);
  }
  query = query.limit(500);
  const [{ data, error }, names] = await Promise.all([query, getUserNames(db)]);
  dbError(error);
  const accountMap = new Map(accounts.map((a) => [a.code, a]));
  return c.json(await withReversals(db, (data ?? []).map((r) => toJournalEntry(r, accountMap, names)) as JournalEntry[]));
});

// Approval queue: Submitted entries (Owners see their own too; others never approve their own). Supervisors see
// only the expense and payable entries they may approve, in their books, standing on their own.
entries.get("/approvals", async (c) => {
  const user = c.get("user");
  if (!approvesEntries(user)) forbidden("Only owners and supervisors approve entries.");
  const db = serviceClient(c.env);
  // Owners see (and may approve) their own entries too; Supervisors never approve their own.
  let query = db.from("entries").select(ENTRY_SELECT).eq("status", "Submitted");
  if (!isOwner(user)) {
    query = query.neq("created_by", user.id);
    query = query.eq("kind", "Template").in("transaction_type", SUPERVISOR_APPROVES).in("book", user.books).or("group_id.is.null,transaction_type.eq.44");
  }
  const [{ data, error }, accounts, names] = await Promise.all([
    query.order("entry_date").order("id").limit(500),
    getAccounts(c.env),
    getUserNames(db),
  ]);
  dbError(error);
  const accountMap = new Map(accounts.map((a) => [a.code, a]));
  return c.json((data ?? []).map((r) => toJournalEntry(r, accountMap, names)));
});

entries.post("/approve", async (c) => {
  const user = c.get("user");
  if (!approvesEntries(user)) forbidden("Only owners and supervisors approve entries.");
  const { ids } = await c.req.json<{ ids: number[] }>();
  if (!Array.isArray(ids) || !ids.length) badRequest("Choose entries to approve.");
  const db = serviceClient(c.env);
  if (!isOwner(user)) await checkSupervisorMay(db, user, ids, "approve");
  if (ids.length > 1) {
    // Batch approval is only for routine template entries; the rest are approved one by one.
    // A daily report's entries are approved together, as one report.
    const { data, error } = await db.from("entries").select("id, kind, transaction_type, unsupported, daily_report_id").in("id", ids);
    dbError(error);
    const oneByOne = (data ?? []).filter((r) => !r.daily_report_id && !canBatchApprove(r));
    if (oneByOne.length) badRequest(`Entries ${oneByOne.map((r) => r.id).join(", ")} must be approved one by one.`);
  }
  const { data, error } = await db.rpc("approve_entries", { p_user: user.id, p_ids: ids });
  dbError(error);
  return c.json({ approved: data });
});

entries.post("/:id/reject", async (c) => {
  const user = c.get("user");
  if (!approvesEntries(user)) forbidden("Only owners and supervisors reject entries.");
  if (!isOwner(user)) await checkSupervisorMay(serviceClient(c.env), user, [Number(c.req.param("id"))], "reject");
  const { reason } = await c.req.json<{ reason?: string }>();
  if (!reason?.trim()) badRequest("Give a reason for rejecting.");
  dbError(
    (await serviceClient(c.env).rpc("reject_entry", { p_user: user.id, p_id: Number(c.req.param("id")), p_reason: reason.trim() }))
      .error,
  );
  return c.json({ ok: true });
});

// Cancel a standalone entry that isn't approved yet (daily report entries are cancelled with their report).
entries.post("/:id/cancel", async (c) => {
  const user = c.get("user");
  const id = Number(c.req.param("id"));
  const db = serviceClient(c.env);
  const { data: row, error } = await db
    .from("entries")
    .select("id, created_by, profit_center, daily_report_id")
    .eq("id", id)
    .maybeSingle();
  dbError(error);
  if (!row) throw new HTTPException(404, { message: "Entry not found." });
  if (row.daily_report_id) badRequest("This entry belongs to a daily report; cancel the report instead.");
  const allowed =
    seesEverything(user) ||
    row.created_by === user.id ||
    (user.role === "Supervisor" && user.profitCenters.includes(row.profit_center));
  if (!allowed) forbidden();
  dbError((await db.rpc("cancel_entry", { p_user: user.id, p_id: id })).error);
  return c.json({ ok: true });
});

// Edit an entry still waiting for approval (Draft, Submitted or Rejected): rebuilt from the
// corrected form and resubmitted. Its creator, or an Owner / the Accountant. Daily report
// entries are edited through their report; two-book entries and entries that create an asset,
// prepaid or loan record are cancelled and entered again instead.
entries.put("/:id{[0-9]+}", async (c) => {
  const user = c.get("user");
  const id = Number(c.req.param("id"));
  const db = serviceClient(c.env);
  const { data: row, error } = await db
    .from("entries")
    .select("id, status, kind, created_by, group_id, daily_report_id, form")
    .eq("id", id)
    .maybeSingle();
  dbError(error);
  if (!row) throw new HTTPException(404, { message: "Entry not found." });
  if (!seesEverything(user) && row.created_by !== user.id) forbidden("You can only edit entries you made.");
  if (!["Draft", "Submitted", "Rejected"].includes(row.status)) badRequest("Only entries waiting for approval can be edited; approved ones are corrected from the Journal.");
  if (row.daily_report_id) badRequest("This entry belongs to a daily report: edit the daily report instead.");
  const form = row.form as { template: number; book: Book; profitCenter: "GGC" | "The Nest" } | null;
  const template = form && row.kind === "Template" ? getTemplate(form.template) : undefined;
  if (!form || !template) badRequest("This entry has no saved form to edit; cancel it and enter it again.");
  if (!canUseTemplate(template, user.role)) forbidden(`Your role can't enter ${template.name}.`);
  if (row.group_id) {
    const { count } = await db.from("entries").select("id", { count: "exact", head: true }).eq("group_id", row.group_id);
    if ((count ?? 0) > 1) badRequest("This entry posts to both books; cancel it and enter it again.");
  }

  const body = await c.req.json<{ values: Values }>();
  const values = cleanValues(template.fields, body.values ?? {});
  checkEntryDate(String(values.date ?? ""));
  const ctx = await templateContext(c.env, user, template, form.book, form.profitCenter);
  const { entries: drafts, errors, register } = template.build(values, ctx);
  if (errors.length || !drafts.length) return c.json({ error: errors[0] ?? "Nothing to record.", errors }, 400);
  if (register || drafts.length !== 1) badRequest("This kind of entry can't be edited; cancel it and enter it again.");

  dbError((await db.rpc("update_entry", { p_user: user.id, p_entry_id: id, p_entry: toDbEntry(drafts[0]), p_submit: true })).error);
  dbError((await db.from("entries").update({ form: { ...form, values } }).eq("id", id)).error);
  return c.json({ ok: true });
});

// Correct the lines of an entry waiting for approval directly (Owners and the Accountant), instead
// of rejecting it or reversing it after approval. Debits must still equal credits; the change is
// kept in the audit log. Daily report entries can be corrected this way too.
entries.put("/:id{[0-9]+}/lines", async (c) => {
  const user = c.get("user");
  if (!seesEverything(user)) forbidden("Only an Owner or the Accountant corrects entry lines.");
  const id = Number(c.req.param("id"));
  const body = await c.req.json<{ lines: EditedLine[]; description?: string }>();
  const db = serviceClient(c.env);
  const { data: row, error } = await db.from("entries").select("id, status, book, entry_date, description, source_document, reason, unsupported, entry_lines(*)").eq("id", id).maybeSingle();
  dbError(error);
  if (!row) throw new HTTPException(404, { message: "Entry not found." });
  if (!["Draft", "Submitted", "Rejected"].includes(row.status)) badRequest("Only entries waiting for approval are corrected here; approved ones are reversed from the Journal.");
  const accounts = new Map((await getAccounts(c.env)).map((a) => [a.code, a]));
  const { lines, errors } = editLines(row.book, (row.entry_lines ?? []) as StoredLine[], Array.isArray(body.lines) ? body.lines.slice(0, 200) : [], accounts);
  if (errors.length) return c.json({ error: errors[0], errors }, 400);
  const description = body.description?.trim() || row.description;
  const entry = toDbEntry({
    kind: "Template", transaction_type: null, book: row.book, profit_center: null, entry_date: row.entry_date,
    description, source_document: row.source_document, reason: row.reason, unsupported: row.unsupported, lines,
  });
  // update_entry keeps the entry's attachments when none are passed.
  const { attachments: _a, ...p_entry } = entry as typeof entry & { attachments?: unknown };
  dbError((await db.rpc("update_entry", { p_user: user.id, p_entry_id: id, p_entry, p_submit: true })).error);
  return c.json({ ok: true });
});

/** A Supervisor acts only on expense and payable entries in their books, made by someone else (standalone, or a combined payment across both books). */
async function checkSupervisorMay(db: ReturnType<typeof serviceClient>, user: AppUser, ids: number[], verb: string) {
  const cols = "id, kind, transaction_type, book, group_id, created_by";
  const { data, error } = await db.from("entries").select(cols).in("id", ids);
  dbError(error);
  let rows = data ?? [];
  if (rows.length !== new Set(ids).size) badRequest("Unknown entry.");
  // Linked entries are approved together, so every entry in the group must pass (e.g. a combined
  // payment's Store and Commissary entries). Only combined payments may be grouped for Supervisors.
  const groups = [...new Set(rows.map((r) => r.group_id).filter((g): g is string => !!g))];
  if (groups.length) {
    const more = await db.from("entries").select(cols).in("group_id", groups);
    dbError(more.error);
    rows = [...new Map([...rows, ...(more.data ?? [])].map((r) => [r.id, r])).values()];
  }
  const not = rows.filter(
    (r) =>
      r.kind !== "Template" ||
      !SUPERVISOR_APPROVES.includes(r.transaction_type) ||
      !user.books.includes(r.book) ||
      (r.group_id !== null && r.transaction_type !== 44) ||
      r.created_by === user.id,
  );
  if (not.length) forbidden(`Entries ${not.map((r) => r.id).join(", ")} need an Owner to ${verb} them (Supervisors ${verb} expenses and payables made by others).`);
}
