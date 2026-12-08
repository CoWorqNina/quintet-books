import { describe, expect, it } from "vitest";
import { buildClassification, buildManualEntry, editLines, loanParties, type StoredLine } from "./manual";
import testAccounts from "./test-accounts.json";
import type { Account } from "./types";

const accounts = new Map((testAccounts as Account[]).map((a) => [a.code, a]));
const base = { kind: "Special" as const, book: "Store" as const, date: "2026-11-10", description: "Fix", reason: "Wrong account" };

describe("manual entries", () => {
  it("balanced lines with profit centers on income statement accounts", () => {
    const r = buildManualEntry(
      { ...base, lines: [{ account: "6610", debit: 500, profitCenter: "The Nest" }, { account: "1110", credit: 500 }] },
      accounts,
      new Map(),
    );
    expect(r.errors).toEqual([]);
    expect(r.entry!.lines.map((l) => [l.account_code, l.debitCents, l.creditCents, l.profit_center])).toEqual([
      ["6610", 500_00, 0, "The Nest"],
      ["1110", 0, 500_00, null],
    ]);
  });

  it("rejects unbalanced entries, missing reasons and profit centers", () => {
    const r = buildManualEntry({ ...base, reason: "", lines: [{ account: "6610", debit: 500 }, { account: "1110", credit: 400 }] }, accounts, new Map());
    expect(r.entry).toBeNull();
    expect(r.errors.join(" | ")).toMatch(/reason.*choose.*must be equal/s);
  });

  it("opening balances are balance sheet accounts on Oct 31", () => {
    const r = buildManualEntry(
      { ...base, kind: "Opening", date: "2026-10-31", lines: [{ account: "1110", debit: 1000 }, { account: "6610", credit: 1000, profitCenter: "GGC" }] },
      accounts,
      new Map(),
    );
    expect(r.errors.join()).toMatch(/balance sheet accounts only/);
    const ok = buildManualEntry({ ...base, kind: "Opening", date: "2026-10-31", lines: [{ account: "1110", debit: 1000 }, { account: "3100", credit: 1000 }] }, accounts, new Map());
    expect(ok.entry).toMatchObject({ kind: "Opening", transaction_type: 43 });
  });
});

describe("accrued interest per loan", () => {
  it("opening interest payable must name its loan", () => {
    const input = { ...base, kind: "Opening" as const, date: "2026-10-31", lines: [{ account: "3100", debit: 2500 }, { account: "2250", credit: 2500 }] };
    expect(buildManualEntry(input, accounts, new Map()).errors.join()).toMatch(/which loan|choose the loan/i);
    const loans = new Map(loanParties([{ id: 7, name: "UB loan" }]).map((p) => [p.id, p]));
    const ok = buildManualEntry({ ...input, lines: [input.lines[0], { ...input.lines[1], party: "loan:7" }] }, accounts, loans);
    expect(ok.errors).toEqual([]);
    expect(ok.entry!.lines[1]).toMatchObject({ party_id: "loan:7", party_name: "UB loan" });
  });
});

describe("classification", () => {
  const original = { id: 9, book: "Store" as const, date: "2026-11-03", amountCents: 1500_00, moneyOut: true, description: "Cash out" };
  it("moves money out of suspense into the real accounts", () => {
    const r = buildClassification(
      original,
      { date: "2026-11-12", reason: "Was a staff meal and LPG", lines: [{ account: "6610", amount: 1000, profitCenter: "GGC" }, { account: "1241", amount: 500 }] },
      accounts,
    );
    expect(r.errors).toEqual([]);
    expect(r.entry!.classifies_entry_id).toBe(9);
    expect(r.entry!.lines.map((l) => [l.account_code, l.debitCents, l.creditCents])).toEqual([
      ["6610", 1000_00, 0],
      ["1241", 500_00, 0],
      ["1195", 0, 1500_00],
    ]);
  });
  it("must add up to the original amount", () => {
    const r = buildClassification(original, { date: "2026-11-12", reason: "x", lines: [{ account: "1241", amount: 100 }] }, accounts);
    expect(r.errors.join()).toMatch(/must add up/);
  });
});

describe("correcting an entry waiting for approval", () => {
  const stored = (line_no: number, account_code: string, extra: Partial<StoredLine> = {}): StoredLine => ({
    line_no, account_code, party_id: null, party_name: null, quantity: null, unit: null, unit_price: null,
    template_line: `12.line${line_no}`, settles_line_id: null, due_date: null, ...extra,
  });
  const original = [
    stored(1, "5130", { quantity: 10, unit: "kg", unit_price: 250 }),
    stored(2, "2100", { party_id: "recSup", party_name: "Davao Poultry", settles_line_id: 77, due_date: "2026-12-20" }),
  ];

  it("changes accounts and amounts, keeping each line's party and details; must balance", () => {
    const r = editLines("Store", original, [
      { lineNo: 1, account: "5135", debit: "2400", profitCenter: "The Nest" },
      { lineNo: 2, account: "2100", credit: "2400" },
    ], accounts);
    expect(r.errors).toEqual([]);
    expect(r.lines[0]).toMatchObject({ account_code: "5135", debitCents: 2400_00, profit_center: "The Nest", quantity: 10, template_line: "12.line1" });
    expect(r.lines[1]).toMatchObject({ account_code: "2100", creditCents: 2400_00, party_id: "recSup", settles_line_id: 77, due_date: "2026-12-20" });
  });

  it("a line moved to another account no longer settles its bill; new lines can be added", () => {
    const r = editLines("Store", original, [
      { lineNo: 1, account: "5130", debit: "2000", profitCenter: "GGC" },
      { account: "6740", debit: "15", profitCenter: "GGC" },
      { lineNo: 2, account: "1140", credit: "2015" },
    ], accounts);
    expect(r.errors).toEqual([]);
    expect(r.lines[2].settles_line_id).toBeUndefined();
    expect(r.lines[1].template_line).toBe("edit");
  });

  it("refuses unbalanced lines and repeated original lines", () => {
    expect(editLines("Store", original, [{ lineNo: 1, account: "5130", debit: "2500", profitCenter: "GGC" }, { lineNo: 2, account: "2100", credit: "2400" }], accounts).errors)
      .toContain("Debits ₱2,500.00 and credits ₱2,400.00 must be equal (off by ₱100.00).");
    expect(editLines("Store", original, [{ lineNo: 1, account: "5130", debit: "1", profitCenter: "GGC" }, { lineNo: 1, account: "2100", credit: "1" }], accounts).errors.join()).toMatch(/reload/);
    expect(editLines("Store", original, [{ lineNo: 1, account: "5130", debit: "1" }, { lineNo: 2, account: "2100", credit: "1" }], accounts).errors.join()).toMatch(/choose/);
  });
});
