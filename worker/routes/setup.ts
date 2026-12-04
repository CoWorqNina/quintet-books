import { Hono } from "hono";
import type { Account } from "../../shared/types";
import { toDbEntry } from "../../shared/entries";
import { toCents } from "../../shared/money";
import { AMORTIZATION_CONTRA, bookedKey, disposal } from "../../shared/monthEnd";
import { checkEntryDate, isOwner, seesEverything, todayManila } from "../access";
import { REQUIRED_ACCOUNTS } from "../../shared/requiredAccounts";
import { type AccountFields, clearCache, createRecords, deleteRecord, getAccounts, getParties, getProducts, TABLES, updateRecord } from "../airtable";
import { badRequest, dbError, forbidden } from "../db";
import type { AppContext } from "../env";
import { logJudgment } from "../judgment";
import { assetDisposals, loadBooked, loadRegisters } from "../monthEnd";
import { serviceClient } from "../supabase";

// Owner setup: adding and deactivating accounts (kept in Airtable) and the registers
// (fixed assets, prepaid and deferred spreads, loans) with their go-live records.
export const setup = new Hono<AppContext>();

// New account under an existing header. It takes its type, statement line, book, profit center
// rule and cash flow group from an account already under that header.
setup.post("/accounts", async (c) => {
  const user = c.get("user");
  if (!isOwner(user)) forbidden("Only an Owner adds accounts.");
  const body = await c.req.json<{ code?: string; name?: string; parentCode?: string; description?: string; reason?: string; statementDay?: number | null; dueDay?: number | null }>();
  const code = body.code?.trim() ?? "";
  const name = body.name?.trim() ?? "";
  if (!/^\d{4}$/.test(code)) badRequest("The account code is four digits.");
  if (!name) badRequest("Name the account.");
  if (!body.reason?.trim()) badRequest("Say why the account is needed (it goes to the Judgment Log).");
  const accounts = await getAccounts(c.env);
  if (accounts.some((a) => a.code === code)) badRequest(`${code} is already used.`);
  if (accounts.some((a) => a.name.toLowerCase() === name.toLowerCase())) badRequest(`There's already an account named ${name}.`);
  const parent = accounts.find((a) => a.code === body.parentCode && a.isHeader);
  if (!parent) badRequest("Choose the header the account goes under.");
  const sibling = accounts.find((a) => a.parentCode === parent.code && !a.isHeader);
  if (!sibling) badRequest(`${parent.code} has no accounts yet to copy settings from; add this one directly in Airtable.`);

  const fields: AccountFields = {
    Code: code,
    Name: name,
    Type: sibling.type,
    "Normal Balance": sibling.normalBalance ?? undefined,
    Book: sibling.book ?? undefined,
    "Profit Center Rule": sibling.profitCenterRule ?? undefined,
    "Sub-ledger": sibling.subLedger ?? undefined,
    "Cash Flow Group": sibling.cashFlowGroup ?? undefined,
    Statement: sibling.statement,
    "Statement Line": sibling.statementLine,
    "Parent Code": parent.code,
    "Is Header": false,
    "Is Cash Account": sibling.isCashAccount,
    Active: true,
    Description: body.description?.trim() || undefined,
    ...(body.statementDay ? { "Statement Day": body.statementDay } : {}),
    ...(body.dueDay ? { "Due Day": body.dueDay } : {}),
  };
  await createRecords(c.env, TABLES.accounts, [fields]);
  clearCache("accounts:");
  await logJudgment(c.env, {
    category: "New account",
    description: `Added ${code} ${name} under ${parent.code} ${parent.name}: ${body.reason.trim()}`,
    decidedBy: user.fullName,
    recordedBy: user.fullName,
  });
  return c.json({ ok: true });
});

// Deactivate (or reactivate) an account. An account still holding a balance can't be deactivated.
setup.post("/accounts/:code/active", async (c) => {
  const user = c.get("user");
  if (!isOwner(user)) forbidden("Only an Owner changes accounts.");
  const { active, reason } = await c.req.json<{ active: boolean; reason?: string }>();
  if (!reason?.trim()) badRequest("Give a reason.");
  const account = (await getAccounts(c.env)).find((a: Account) => a.code === c.req.param("code"));
  if (!account || account.isHeader) badRequest("Unknown account.");
  if (!active) {
    const db = serviceClient(c.env);
    const [{ data, error }, pending] = await Promise.all([
      db.from("account_period_balances").select("book, debits, credits").eq("account_code", account.code),
      db.from("entry_lines").select("entry_id, entries!inner(status)", { count: "exact", head: true }).eq("account_code", account.code).in("entries.status", ["Draft", "Submitted"]),
    ]);
    dbError(error);
    dbError(pending.error);
    const byBook = new Map<string, number>();
    for (const r of data ?? []) byBook.set(r.book, (byBook.get(r.book) ?? 0) + Math.round(Number(r.debits) * 100) - Math.round(Number(r.credits) * 100));
    if ([...byBook.values()].some((v) => v !== 0)) badRequest(`${account.code} still has a balance. Move it out before deactivating.`);
    if (pending.count) badRequest(`${account.code} is used in entries waiting for approval.`);
  }
  await updateRecord<AccountFields>(c.env, TABLES.accounts, account.id, { Active: active });
  clearCache("accounts:");
  await logJudgment(c.env, {
    category: "Policy decision",
    description: `${active ? "Reactivated" : "Deactivated"} ${account.code} ${account.name}: ${reason.trim()}`,
    decidedBy: user.fullName,
    recordedBy: user.fullName,
  });
  return c.json({ ok: true });
});

// Where an account is used: the ledger (any entry, even cancelled ones keep their lines),
// the registers, reconciliations and Commissary products.
async function accountUses(env: AppContext["Bindings"], code: string): Promise<string[]> {
  const db = serviceClient(env);
  const count = async (table: string, filter: string) => {
    const { count: n, error } = await db.from(table).select("id", { count: "exact", head: true }).or(filter);
    dbError(error);
    return n ?? 0;
  };
  const [lines, assets, spreads, loans, recs, products] = await Promise.all([
    (async () => {
      const { count: n, error } = await db.from("entry_lines").select("entry_id", { count: "exact", head: true }).eq("account_code", code);
      dbError(error);
      return n ?? 0;
    })(),
    count("fixed_assets", `account_code.eq.${code},accum_account_code.eq.${code}`),
    count("spread_schedules", `asset_account.eq.${code},expense_account.eq.${code}`),
    count("loans", `account_code.eq.${code},interest_account.eq.${code}`),
    count("reconciliations", `account_code.eq.${code}`),
    getProducts(env),
  ]);
  const uses: string[] = [];
  if (lines) uses.push(`${lines} entry line${lines > 1 ? "s" : ""}`);
  if (assets + spreads + loans) uses.push("the registers");
  if (recs) uses.push("reconciliations");
  const p = products.filter((x) => x.cogsAccount === code);
  if (p.length) uses.push(`Commissary products (${p.map((x) => x.name).join(", ")})`);
  return uses;
}

// Remove an account from the chart for good. Only for accounts never used anywhere; anything
// with history is deactivated instead so old entries keep their account.
// Rename an account (or a header). Posted entries refer to the account by code, so every report
// shows the new name; the change goes to the Judgment Log.
// Edit an account's name and/or description (e.g. a card's holder or statement date).
setup.post("/accounts/:code/rename", async (c) => {
  const user = c.get("user");
  if (!isOwner(user)) forbidden("Only an Owner edits accounts.");
  const body = await c.req.json<{ name?: string; description?: string; reason?: string; statementDay?: number | null; dueDay?: number | null }>();
  const { name: raw, description: rawDesc, reason } = body;
  const name = raw?.trim() ?? "";
  if (!name) badRequest("Enter the name.");
  if (!reason?.trim()) badRequest("Give a reason (it goes to the Judgment Log).");
  const accounts = await getAccounts(c.env);
  const account = accounts.find((a: Account) => a.code === c.req.param("code"));
  if (!account) badRequest("Unknown account.");
  const description = rawDesc === undefined ? undefined : rawDesc.trim();
  const renamed = name !== account.name;
  const described = description !== undefined && description !== (account.description ?? "");
  const day = (v: number | null | undefined, label: string) => {
    if (v === undefined) return undefined;
    if (v === null) return null;
    if (!Number.isInteger(v) || v < 1 || v > 31) badRequest(`${label} is a day of the month (1–31).`);
    return v;
  };
  const statementDay = day(body.statementDay, "Statement day");
  const dueDay = day(body.dueDay, "Due day");
  const stmtChanged = statementDay !== undefined && statementDay !== (account.statementDay ?? null);
  const dueChanged = dueDay !== undefined && dueDay !== (account.dueDay ?? null);
  if (!renamed && !described && !stmtChanged && !dueChanged) badRequest("Nothing changed.");
  if (renamed) {
    const clash = accounts.find((a) => a.code !== account.code && a.name.toLowerCase() === name.toLowerCase());
    if (clash) badRequest(`${clash.code} is already named ${clash.name}.`);
  }
  // The statement line follows the name when it was the account's own line (not a shared group).
  const ownLine = account.statementLine === account.name;
  await updateRecord<AccountFields>(c.env, TABLES.accounts, account.id, {
    ...(renamed ? { Name: name, ...(ownLine ? { "Statement Line": name } : {}) } : {}),
    ...(described ? { Description: description } : {}),
    ...(stmtChanged ? { "Statement Day": statementDay } : {}),
    ...(dueChanged ? { "Due Day": dueDay } : {}),
  });
  // Accounts grouped under a renamed header show under its new name too.
  if (renamed) {
    for (const child of accounts.filter((a) => a.parentCode === account.code && a.statementLine === account.name)) {
      await updateRecord<AccountFields>(c.env, TABLES.accounts, child.id, { "Statement Line": name });
    }
  }
  clearCache("accounts:");
  const changes = [
    ...(renamed ? [`renamed from "${account.name}" to "${name}"`] : []),
    ...(described ? [`description changed to "${description}"`] : []),
    ...(stmtChanged ? [`statement day set to ${statementDay ?? "none"}`] : []),
    ...(dueChanged ? [`due day set to ${dueDay ?? "none"}`] : []),
  ];
  await logJudgment(c.env, {
    category: "Policy decision",
    description: `Account ${account.code} ${changes.join("; ")}: ${reason.trim()}`,
    decidedBy: user.fullName,
    recordedBy: user.fullName,
  });
  return c.json({ ok: true });
});

setup.post("/accounts/:code/remove", async (c) => {
  const user = c.get("user");
  if (!isOwner(user)) forbidden("Only an Owner removes accounts.");
  const { reason } = await c.req.json<{ reason?: string }>();
  if (!reason?.trim()) badRequest("Give a reason (it goes to the Judgment Log).");
  const code = c.req.param("code");
  const accounts = await getAccounts(c.env);
  const account = accounts.find((a: Account) => a.code === code);
  if (!account) badRequest("Unknown account.");
  if (REQUIRED_ACCOUNTS.has(code)) badRequest(`${code} ${account.name} is used by the app's forms and reports, so it can't be removed.`);
  const children = accounts.filter((a) => a.parentCode === code);
  if (children.length) badRequest(`${code} still has ${children.length} account${children.length > 1 ? "s" : ""} under it. Remove or move those first.`);
  const uses = await accountUses(c.env, code);
  if (uses.length) badRequest(`${code} ${account.name} is used in ${uses.join(", ")}. Deactivate it instead so that history keeps its account.`);
  await deleteRecord(c.env, TABLES.accounts, account.id);
  clearCache("accounts:");
  await logJudgment(c.env, {
    category: "Policy decision",
    description: `Removed account ${code} ${account.name} from the chart (never used): ${reason.trim()}`,
    decidedBy: user.fullName,
    recordedBy: user.fullName,
  });
  return c.json({ ok: true });
});

setup.get("/registers", async (c) => {
  if (!seesEverything(c.get("user"))) forbidden();
  const db = serviceClient(c.env);
  const [{ data, error }, retired] = await Promise.all([db.rpc("registers_overview"), assetDisposals(db)]);
  dbError(error);
  // Depreciation / amortization booked by approved entries since go-live, per register item.
  type Reg = { assets: { id: number; accum_account_code: string }[]; spreads: { id: number; asset_account: string }[] };
  const reg = data as Reg;
  const codes = [...new Set([...(reg.assets ?? []).map((a) => a.accum_account_code), ...(reg.spreads ?? []).flatMap((x) => [x.asset_account, AMORTIZATION_CONTRA[x.asset_account] ?? x.asset_account])])];
  const booked = new Map<string, number>();
  if (codes.length) {
    const { data: lines, error: le } = await db.rpc("party_lines", { p_accounts: codes, p_to: todayManila() });
    dbError(le);
    for (const l of (lines ?? []) as { party_id: string | null; debit: number; credit: number }[]) {
      if (l.party_id && /^(asset|spread):/.test(l.party_id)) booked.set(l.party_id, (booked.get(l.party_id) ?? 0) + Number(l.credit) - Number(l.debit));
    }
  }
  const round = (n: number) => Math.round(n * 100) / 100;
  return c.json({
    ...reg,
    assets: (reg.assets ?? []).map((a) => ({ ...a, booked_since_go_live: round(booked.get(`asset:${a.id}`) ?? 0), retired: retired.get(a.id) ?? null })),
    spreads: (reg.spreads ?? []).map((x) => ({ ...x, booked_since_go_live: round(booked.get(`spread:${x.id}`) ?? 0) })),
  });
});

// Retire an asset (broken, lost, sold): a Special entry that books any depreciation still due
// through last month, takes the asset off the books and records the loss (or gain). Approved by
// an Owner. With ?preview=1 it only returns the entry.
setup.post("/registers/assets/:id/retire", async (c) => {
  const user = c.get("user");
  if (!seesEverything(user)) forbidden("Only an Owner or the Accountant retires assets.");
  const id = Number(c.req.param("id"));
  const preview = c.req.query("preview") === "1";
  const body = await c.req.json<{ date?: string; reason?: string; employee?: string; charge?: number; saleAccount?: string; sale?: number }>();
  const date = body.date ?? "";
  if (!preview) checkEntryDate(date);
  const db = serviceClient(c.env);
  const [registers, retired, parties] = await Promise.all([loadRegisters(db), assetDisposals(db), getParties(c.env)]);
  const asset = (registers.assets ?? []).find((a) => a.id === id);
  if (!asset || !asset.in_force) badRequest("Unknown asset.");
  if (asset.entry_id && asset.entry_status !== "Approved") badRequest("The asset's purchase entry isn't approved yet.");
  const done = retired.get(id);
  if (done) badRequest(`Already retired in entry #${done.entryId} (${done.status}).`);
  const employee = body.employee ? parties.find((p) => p.id === body.employee && p.type === "Employee") : undefined;
  if (body.employee && !employee) badRequest("Choose an employee from the list.");
  const booked = await loadBooked(db, date.slice(0, 7) || todayManila().slice(0, 7));
  const accumBooked = -(booked.get(bookedKey(`asset:${id}`, asset.accum_account_code)) ?? 0);
  const r = disposal(
    asset,
    {
      date,
      reason: body.reason ?? "",
      charge: body.charge ? { partyId: employee?.id ?? "", partyName: employee?.name ?? "", cents: toCents(Number(body.charge)) } : null,
      sale: body.sale ? { account: body.saleAccount ?? "", cents: toCents(Number(body.sale)) } : null,
    },
    accumBooked,
  );
  if (preview) return c.json(r);
  if (!r.entry) return c.json({ error: r.errors[0], errors: r.errors }, 400);
  const { data, error } = await db.rpc("create_entries", { p_user: user.id, p_entries: [{ ...toDbEntry(r.entry), form: { disposes_asset: id } }], p_submit: true });
  dbError(error);
  return c.json({ entryIds: data });
});

// Go-live records: assets, spreads and loans that exist on Oct 31, 2026 (matched by the opening balances).
setup.post("/registers", async (c) => {
  const user = c.get("user");
  if (!isOwner(user)) forbidden("Only an Owner records go-live assets, prepaids and loans.");
  const register = await c.req.json<{ type: string; data: Record<string, unknown> }>();
  if (!["asset", "spread", "loan"].includes(register.type)) badRequest("Choose an asset, a spread or a loan.");
  const { data, error } = await serviceClient(c.env).rpc("create_register", { p_user: user.id, p_register: register });
  dbError(error);
  return c.json({ id: data });
});
