import { describe, expect, it } from "vitest";
import { isBalanced } from "./entries";
import type { OpenBill } from "./ledger";
import { getTemplate, type TemplateContext, templatesFor } from "./templates";
import type { Account, Book, Party } from "./types";
import testAccounts from "./test-accounts.json";

const party = (id: string, name: string, type: Party["type"], approved = true): Party => ({
  id, name, type, books: ["Store"], profitCenter: "GGC", active: true, approved,
  approvalStatus: type === "Supplier" ? (approved ? "Approved" : "Pending") : null,
  contactDetails: null, paymentTerms: null, itemsSupplied: null, addedBy: null,
});
const parties = [
  party("recSup", "Davao Poultry", "Supplier"),
  party("recMkt", "Agdao Market", "Supplier"),
  party("recNew", "New Supplier Co", "Supplier", false),
  party("recAna", "Ana", "Employee"),
  party("recUB", "Union Bank", "Lender"),
  party("recKai", "Kai Denila", "Owner"),
];
export const testCtx = (over: Partial<TemplateContext> = {}): TemplateContext => ({
  book: "Store",
  profitCenter: "GGC",
  accounts: new Map((testAccounts as Account[]).map((a) => [a.code, a])),
  parties: new Map(parties.map((p) => [p.id, p])),
  ...over,
});
const ctx = testCtx();
const photo = { path: "p", name: "p.jpg", type: "image/jpeg", size: 1 };
const build = (n: number, values: Record<string, unknown>, c = ctx) => getTemplate(n)!.build(values as never, c);
const lines = (r: ReturnType<typeof build>, i = 0) => r.entries[i].lines.map((l) => [l.account_code, l.debitCents, l.creditCents]);

describe("cash and bank templates", () => {
  it("#7 card payout: bank net, fees, clearing gross", () => {
    const r = build(7, { date: "2026-11-03", bank: "1140", gross: 11477, fees: 286.93, reference: "SB123" });
    expect(r.errors).toEqual([]);
    expect(lines(r)).toEqual([
      ["1140", 11190_07, 0],
      ["6555", 286_93, 0],
      ["1181", 0, 11477_00],
    ]);
  });

  it("#8 platform payout splits commission, deductions and withholding tax", () => {
    const r = build(8, { date: "2026-11-07", platform: "Grab", receivedIn: "1140", gross: 10000, commission: 2500, deductions: 100, withholding: 50, reference: "W45", proof: photo });
    expect(r.errors).toEqual([]);
    expect(isBalanced(r.entries[0])).toBe(true);
    expect(r.entries[0].lines.find((l) => l.account_code === "1140")!.debitCents).toBe(7350_00);
    // the sales are recorded here, on payout: Sales – Grab, tagged to the profit center
    expect(r.entries[0].lines.at(-1)).toMatchObject({ account_code: "4140", creditCents: 10000_00, profit_center: "GGC" });
    expect(build(8, { date: "2026-11-07", platform: "Grab", receivedIn: "1140", gross: 100, reference: "x" }).errors).toContain(
      "Weekly platform statement is required.",
    );
  });

  it("#9 deposits go to any bank or e-wallet: The Nest's cash into GoTyme", () => {
    const r = build(9, { date: "2026-11-03", bank: "1170", amount: 5000, reference: "x", proof: photo }, testCtx({ profitCenter: "The Nest" }));
    expect(r.errors).toEqual([]);
    expect(lines(r)).toEqual([
      ["1170", 5000_00, 0],
      ["1156", 0, 5000_00],
    ]);
    expect(build(9, { date: "2026-11-03", bank: "1110", amount: 1, reference: "x", proof: photo }).errors.join()).toMatch(/can't be used here/);
  });

  it("#10 transfer needs two different accounts", () => {
    const t = build(10, { date: "2026-11-03", from: "1110", to: "1110", amount: 5, fromReference: "a", toReference: "b" });
    expect(t.errors).toContain("Sending and receiving accounts must differ.");
  });

  it("#5 pop-up sales record the event and gross up discounts", () => {
    const r = build(5, { date: "2026-11-08", event: "Abreeza bazaar", channel: "cash", amount: 950, discounts: 50, discountAccount: "4181" });
    expect(r.errors).toEqual([]);
    expect(r.entries[0].lines.find((l) => l.template_line === "5.sales")).toMatchObject({ creditCents: 1000_00, party_name: "Abreeza bazaar" });
  });

  it("#39 money out of a bank goes to Suspense; #40 bank charges", () => {
    expect(lines(build(39, { date: "2026-11-03", direction: "out", account: "1140", amount: 99, description: "Unknown debit" }))).toEqual([
      ["1195", 99_00, 0],
      ["1140", 0, 99_00],
    ]);
    expect(lines(build(40, { date: "2026-11-03", bank: "1145", amount: 15, description: "Transfer fee", proof: photo }, testCtx({ book: "Commissary" })))).toEqual([
      ["6740", 15_00, 0],
      ["1145", 0, 15_00],
    ]);
  });
});

describe("purchase templates", () => {
  const chicken = { account: "5130", description: "Wings", quantity: 20, unit: "kg", unitPrice: 210, amount: 4200 };
  const oil = { account: "5150", description: "Oil", quantity: 2, unit: "tin", unitPrice: 1450, amount: 2900 };

  it("#11 petty cash expense rules", () => {
    expect(build(11, { date: "2026-11-03", description: "Chicken", lines: [{ account: "5130", amount: 500 }], receipt: photo }).errors).toContain(
      "Line 1: ingredients need quantity, unit and unit price.",
    );
    const ok = build(11, { date: "2026-11-03", description: "Tissue", lines: [{ account: "6610", amount: 80 }], noReceiptApproved: true });
    expect(ok.errors).toEqual([]);
    expect(ok.entries[0].unsupported).toBe(true);
    expect(build(11, { date: "2026-11-03", description: "x", lines: [{ account: "4100", amount: 80 }], receipt: photo }).errors.join()).toMatch(
      /can't be used here/,
    );
  });

  it("#12 paid purchase with several items, tagged per profit center", () => {
    const r = build(12, {
      date: "2026-11-03", supplier: "recSup", paidFrom: "1140", reference: "OR 77", receipt: photo,
      lines: [chicken, { ...oil, profitCenter: "The Nest" }],
    });
    expect(r.errors).toEqual([]);
    expect(lines(r)).toEqual([
      ["5130", 4200_00, 0],
      ["5150", 2900_00, 0],
      ["1140", 0, 7100_00],
    ]);
    expect(r.entries[0].lines[1]).toMatchObject({ profit_center: "The Nest", quantity: 2, unit: "tin", unit_price: 1450, party_name: "Davao Poultry" });
  });

  it("#12 one entry for a market run with several suppliers, each line tagged to its supplier", () => {
    const r = build(12, {
      date: "2026-11-09", paidFrom: "1110", receipt: photo,
      lines: [{ ...chicken, supplier: "recSup" }, { ...oil, supplier: "recMkt" }],
    });
    expect(r.errors).toEqual([]);
    expect(r.entries[0].description).toBe("Purchases from 2 suppliers: Davao Poultry, Agdao Market");
    expect(r.entries[0].lines.map((l) => [l.account_code, l.party_name, l.debitCents, l.creditCents])).toEqual([
      ["5130", "Davao Poultry", 4200_00, 0],
      ["5150", "Agdao Market", 2900_00, 0],
      ["1110", undefined, 0, 7100_00],
    ]);
    // a line with no supplier, and none above
    expect(build(12, { date: "2026-11-09", paidFrom: "1110", lines: [chicken] }).errors).toContain("Line 1: choose the supplier (on the line, or above for all lines).");
  });

  it("purchases are expensed to cost of sales; inventory categories are only for the month-end count", () => {
    expect(build(12, { date: "2026-11-09", supplier: "recSup", paidFrom: "1110", lines: [{ ...chicken, account: "1321" }] }).errors.join()).toMatch(/can't be used here/);
    expect(build(12, { date: "2026-11-09", supplier: "recSup", paidFrom: "1110", lines: [{ ...chicken, account: "5199" }] }).errors.join()).toMatch(/can't be used here/);
  });

  it("#12 refuses suppliers waiting for approval", () => {
    const r = build(12, { date: "2026-11-03", supplier: "recNew", paidFrom: "1140", reference: "x", receipt: photo, lines: [chicken] });
    expect(r.errors).toContain("Supplier: New Supplier Co is waiting for owner approval.");
  });

  it("#13 credit purchase in the Commissary book posts to Accounts Payable per supplier, tagged GGC", () => {
    const r = build(13, { date: "2026-11-03", supplier: "recSup", reference: "INV-9", deliveryDate: "2026-11-03", invoice: photo, lines: [{ ...chicken, profitCenter: "The Nest" }] }, testCtx({ book: "Commissary" }));
    expect(r.errors).toEqual([]);
    expect(r.entries[0].book).toBe("Commissary");
    expect(r.entries[0].lines[0].profit_center).toBe("GGC");
    expect(r.entries[0].lines[1]).toMatchObject({ account_code: "2100", creditCents: 4200_00, party_id: "recSup" });
  });

  const bill = (lineId: number, accountCode: string, openCents: number, over: Partial<OpenBill> = {}): OpenBill => ({
    lineId, entryId: lineId, book: "Store", accountCode, partyId: accountCode === "2100" ? "recSup" : null, party: "Davao Poultry",
    date: "2026-10-30", dueDate: null, description: "Credit purchase", memo: `Invoice ${lineId}`, reference: null,
    amountCents: openCents, openCents, pendingCents: 0, ...over,
  });
  const billsCtx = testCtx({ openBills: [bill(11, "2100", 4200_00), bill(12, "2100", 1000_00), bill(13, "2100", 500_00, { partyId: "recOther" }), bill(21, "2191", 3000_00), bill(22, "2191", 700_00)] });

  it("#12 can be charged to an owner's card: the card owes it, named after the supplier", () => {
    const r = build(12, { date: "2026-11-03", supplier: "recSup", paidFrom: "2191", reference: "OR 78", receipt: photo, lines: [chicken] });
    expect(r.errors).toEqual([]);
    expect(r.entries[0].lines[1]).toMatchObject({ account_code: "2191", creditCents: 4200_00, party_name: "Davao Poultry", memo: "Davao Poultry – OR 78" });
    expect(build(12, { date: "2026-11-03", supplier: "recSup", paidFrom: "2113", reference: "x", receipt: photo, lines: [chicken] }).errors.join()).toMatch(/can't be used here/);
  });

  it("a card / SPayLater charge falls due on the card's due day after its statement, or on the date entered", () => {
    const withDays = testCtx();
    const sp = { ...withDays.accounts.get("2161")!, statementDay: 25, dueDay: 5 };
    withDays.accounts.set("2161", sp);
    const r = build(12, { date: "2026-12-04", supplier: "recSup", paidFrom: "2161", receipt: photo, lines: [chicken] }, withDays);
    expect(r.errors).toEqual([]);
    expect(r.entries[0].lines[1]).toMatchObject({ account_code: "2161", due_date: "2027-01-05" });
    const typed = build(12, { date: "2026-12-04", supplier: "recSup", paidFrom: "2161", cardDueDate: "2026-12-28", receipt: photo, lines: [chicken] }, withDays);
    expect(typed.entries[0].lines[1]).toMatchObject({ due_date: "2026-12-28" });
    // #30 and a bank payment: no due date on a bank line
    expect(build(30, { date: "2026-12-04", description: "Tongs", amount: 450, paidBy: "account", paidFrom: "2161", receipt: photo }, withDays).entries[0].lines[1]).toMatchObject({ due_date: "2027-01-05" });
    expect(build(12, { date: "2026-12-04", supplier: "recSup", paidFrom: "1140", receipt: photo, lines: [chicken] }, withDays).entries[0].lines[1].due_date).toBeUndefined();
  });

  it("#14 pays the supplier's ticked invoices, each line naming the invoice; part payments allowed", () => {
    const r = build(14, { date: "2026-11-03", supplier: "recSup", bills: [{ lineId: 11, amount: 4200 }, { lineId: 12, amount: 400 }], paidFrom: "1140" }, billsCtx);
    expect(r.errors).toEqual([]);
    expect(lines(r)).toEqual([
      ["2100", 4200_00, 0],
      ["2100", 400_00, 0],
      ["1140", 0, 4600_00],
    ]);
    expect(r.entries[0].lines.map((l) => l.settles_line_id)).toEqual([11, 12, undefined]);
    expect(r.entries[0].lines[0]).toMatchObject({ party_id: "recSup", memo: "Invoice 11" });
    // another supplier's invoice, more than unpaid, or nothing ticked
    expect(build(14, { date: "2026-11-03", supplier: "recSup", bills: [{ lineId: 13, amount: 500 }], paidFrom: "1140" }, billsCtx).errors).toContain("A ticked bill is no longer open; reload the list.");
    expect(build(14, { date: "2026-11-03", supplier: "recSup", bills: [{ lineId: 12, amount: 1000.01 }], paidFrom: "1140" }, billsCtx).errors.join()).toMatch(/more than the/);
    expect(build(14, { date: "2026-11-03", supplier: "recSup", bills: [], paidFrom: "1140" }, billsCtx).errors).toContain("Bills paid is required.");
  });

  it("#14 and #18 can include a transfer fee; not when paid by card", () => {
    const r = build(14, { date: "2026-11-03", supplier: "recSup", bills: [{ lineId: 11, amount: 4200 }], paidFrom: "1140", transferFee: 25 }, billsCtx);
    expect(lines(r)).toEqual([
      ["2100", 4200_00, 0],
      ["6740", 25_00, 0],
      ["1140", 0, 4225_00],
    ]);
    expect(build(14, { date: "2026-11-03", supplier: "recSup", bills: [{ lineId: 11, amount: 4200 }], paidFrom: "2191", transferFee: 25 }, billsCtx).errors).toContain(
      "A transfer fee applies only when paying from a bank or e-wallet.",
    );
    expect(lines(build(18, { date: "2026-11-04", person: "2191", bills: [{ lineId: 21, amount: 3000 }], paidFrom: "1150", transferFee: 10 }, billsCtx))).toEqual([
      ["2191", 3000_00, 0],
      ["6740", 10_00, 0],
      ["1150", 0, 3010_00],
    ]);
  });

  it("a payment can be drawn from several accounts, each with its own fee", () => {
    const r = build(18, {
      date: "2026-11-04", person: "2191", paidFrom: "1140", transferFee: 15,
      bills: [{ lineId: 21, amount: 3000 }, { lineId: 22, amount: 700 }],
      otherSources: [{ account: "1150", amount: 1200, fee: 10 }],
    }, billsCtx);
    expect(r.errors).toEqual([]);
    expect(lines(r)).toEqual([
      ["2191", 3000_00, 0],
      ["2191", 700_00, 0],
      ["6740", 15_00, 0],
      ["6740", 10_00, 0],
      ["1140", 0, 2515_00],
      ["1150", 0, 1210_00],
    ]);
    // the other accounts can't cover everything, or repeat the main account
    expect(build(18, { date: "2026-11-04", person: "2191", paidFrom: "1140", bills: [{ lineId: 22, amount: 700 }], otherSources: [{ account: "1150", amount: 700 }] }, billsCtx).errors.join()).toMatch(/leave some for the main/);
    expect(build(18, { date: "2026-11-04", person: "2191", paidFrom: "1140", bills: [{ lineId: 22, amount: 700 }], otherSources: [{ account: "1140", amount: 100 }] }, billsCtx).errors.join()).toMatch(/each account appears once/);
  });

  it("#14 paid with a card moves the debt to the card", () => {
    const r = build(14, { date: "2026-11-03", supplier: "recSup", bills: [{ lineId: 11, amount: 4200 }], paidFrom: "2191" }, billsCtx);
    expect(r.errors).toEqual([]);
    expect(r.entries[0].lines[1]).toMatchObject({ account_code: "2191", creditCents: 4200_00, party_name: "Davao Poultry" });
  });

  it("#18 pays ticked card charges from a bank", () => {
    const r = build(18, { date: "2026-11-04", person: "2191", bills: [{ lineId: 21, amount: 3000 }, { lineId: 22, amount: 700 }], paidFrom: "1140", reference: "EWB Nov 4" }, billsCtx);
    expect(r.errors).toEqual([]);
    expect(lines(r)).toEqual([
      ["2191", 3000_00, 0],
      ["2191", 700_00, 0],
      ["1140", 0, 3700_00],
    ]);
    expect(r.entries[0].lines.map((l) => l.settles_line_id)).toEqual([21, 22, undefined]);
    // a supplier invoice can't be ticked against a card
    expect(build(18, { date: "2026-11-04", person: "2191", bills: [{ lineId: 11, amount: 1 }], paidFrom: "1140" }, billsCtx).errors).toContain("A ticked bill is no longer open; reload the list.");
  });

  it("#44 combined payment: card charges and card-loan installments in one transfer", () => {
    const inst = (id: number, seq: number, interestRecorded = false) => ({
      id, loanId: 7, loanName: "BDO loan (Chiller, Kai card)", lender: "BDO", accountCode: "2220", interestAccount: "7520", book: "Store" as const,
      seq, count: 12, dueDate: `2026-1${seq - 6}-16`, principal: 1800, interest: 74.58, interestRecorded,
    });
    const c44 = testCtx({ openBills: [bill(21, "2191", 3000_00), bill(22, "2191", 700_00)], dueInstallments: [inst(71, 7, true), inst(72, 8)] });
    const r = build(44, { date: "2026-11-16", payTo: "Kai", paidFrom: "1140", bills: [{ lineId: 21, amount: 3000 }, { installmentId: 71, amount: 1874.58 }, { installmentId: 72, amount: 1874.58 }] }, c44);
    expect(r.errors).toEqual([]);
    expect(lines(r)).toEqual([
      ["2191", 3000_00, 0],
      ["2220", 1800_00, 0],
      ["2250", 74_58, 0],
      ["2220", 1800_00, 0],
      ["7520", 74_58, 0],
      ["1140", 0, 6749_16],
    ]);
    expect(r.entries[0].lines[0].settles_line_id).toBe(21);
    expect(r.register).toEqual({ type: "loan_payments", data: { installment_ids: [71, 72] } });
    // a transfer fee goes to Bank Charges and comes out of the same bank
    const withFee = build(44, { date: "2026-11-16", payTo: "Kai", paidFrom: "1140", transferFee: 15, bills: [{ lineId: 22, amount: 700 }] }, c44);
    expect(withFee.errors).toEqual([]);
    expect(lines(withFee)).toEqual([
      ["2191", 700_00, 0],
      ["6740", 15_00, 0],
      ["1140", 0, 715_00],
    ]);
    expect(withFee.entries[0].lines[1].profit_center).toBe("GGC");
    // cash on hand for deposit can pay too; petty cash can't
    const cash = build(44, { date: "2026-11-16", payTo: "Ckylhen", paidFrom: "1110", bills: [{ lineId: 22, amount: 700 }] }, c44);
    expect(cash.errors).toEqual([]);
    expect(lines(cash).at(-1)).toEqual(["1110", 0, 700_00]);
    expect(build(44, { date: "2026-11-16", payTo: "x", paidFrom: "1120", bills: [{ lineId: 22, amount: 700 }] }, c44).errors.join()).toMatch(/can't be used here/);
    // installments are paid in order
    expect(build(44, { date: "2026-11-16", payTo: "Kai", paidFrom: "1140", bills: [{ installmentId: 72, amount: 1874.58 }] }, c44).errors.join()).toMatch(/pay installment 7 before 8/);
  });

  it("#44 can be charged to an owner's card: the card owes it, due on its due day; never the card's own charges", () => {
    const c44 = testCtx({ openBills: [bill(21, "2191", 3000_00), bill(23, "2100", 1200_00)] });
    const sp = { ...c44.accounts.get("2161")!, statementDay: 25, dueDay: 5 };
    c44.accounts.set("2161", sp);
    const r = build(44, { date: "2026-12-14", payTo: "Davao Poultry", paidFrom: "2161", bills: [{ lineId: 23, amount: 1200 }] }, c44);
    expect(r.errors).toEqual([]);
    expect(lines(r)).toEqual([
      ["2100", 1200_00, 0],
      ["2161", 0, 1200_00],
    ]);
    expect(r.entries[0].lines[1]).toMatchObject({ party_name: "Davao Poultry", due_date: "2027-01-05" });
    expect(build(44, { date: "2026-12-14", payTo: "x", paidFrom: "2161", transferFee: 15, bills: [{ lineId: 23, amount: 1200 }] }, c44).errors.join()).toMatch(/transfer fee applies only/);
    expect(build(44, { date: "2026-12-14", payTo: "Kai", paidFrom: "2191", bills: [{ lineId: 21, amount: 3000 }] }, c44).errors.join()).toMatch(/can't pay its own charges/);
  });

  it("#44 pays Store and Commissary bills in one transfer: a linked entry in the other book", () => {
    const cBill = (lineId: number, openCents: number) => bill(lineId, "2100", openCents, { book: "Commissary", memo: `Commissary invoice ${lineId}` });
    const mixed = testCtx({ openBills: [bill(11, "2100", 4200_00), cBill(31, 2500_00), cBill(32, 800_00)] });
    const values = { date: "2026-12-05", payTo: "Davao Poultry", paidFrom: "1140", bills: [{ lineId: 11, amount: 4200 }, { lineId: 31, amount: 2500 }, { lineId: 32, amount: 800 }] };
    const r = build(44, values, mixed);
    expect(r.errors).toEqual([]);
    expect(r.entries.map((e) => e.book)).toEqual(["Store", "Commissary"]);
    // the Store pays everything and owes the Commissary less
    expect(lines(r)).toEqual([
      ["2100", 4200_00, 0],
      ["2180", 3300_00, 0],
      ["1140", 0, 7500_00],
    ]);
    // the Commissary's bills are settled in its own book, against what the Store owes it
    const com = r.entries[1];
    expect(com.profit_center).toBe("GGC");
    expect(com.lines.map((l) => [l.account_code, l.debitCents, l.creditCents, l.settles_line_id ?? null])).toEqual([
      ["2100", 2500_00, 0, 31],
      ["2100", 800_00, 0, 32],
      ["1280", 0, 3300_00, null],
    ]);
    expect(r.entries[0].description).toMatch(/3 items \(₱7,500\.00\), incl\. ₱3,300\.00 for the Commissary/);

    // paid from the Commissary instead: it is owed by the Store for the Store's bill
    const fromCom = build(44, { ...values, paidFrom: "1145" }, { ...mixed, book: "Commissary" });
    expect(fromCom.errors).toEqual([]);
    expect(fromCom.entries.map((e) => e.book)).toEqual(["Commissary", "Store"]);
    expect(lines(fromCom)).toEqual([
      ["2100", 2500_00, 0],
      ["2100", 800_00, 0],
      ["1280", 4200_00, 0],
      ["1145", 0, 7500_00],
    ]);
    expect(fromCom.entries[1].lines.map((l) => [l.account_code, l.debitCents, l.creditCents])).toEqual([
      ["2100", 4200_00, 0],
      ["2180", 0, 4200_00],
    ]);

    // one book only: no linked entry
    expect(build(44, { ...values, bills: [{ lineId: 31, amount: 2500 }] }, { ...mixed, book: "Commissary" }).entries).toHaveLength(1);
    // a bill from the other book still can't be over-paid
    expect(build(44, { ...values, bills: [{ lineId: 31, amount: 9999 }] }, mixed).errors.join()).toMatch(/more than the ₱2,500\.00 unpaid/);
  });

  it("#45 reschedules a card charge into installments, with an added interest charge", () => {
    const r = build(45, {
      date: "2026-11-12", account: "2191", reason: "6-month installment, EWB ref 778",
      bills: [{ lineId: 21, amount: 3000 }],
      installments: [
        { dueDate: "2026-12-04", amount: 1050, label: "" },
        { dueDate: "2027-01-04", amount: 1050 },
        { dueDate: "2027-02-04", amount: 1050 },
      ],
      charges: [{ account: "6740", description: "Installment fee", amount: 150 }],
    }, billsCtx);
    expect(r.errors).toEqual([]);
    expect(r.entries[0].lines.map((l) => [l.account_code, l.debitCents, l.creditCents, l.settles_line_id ?? null, l.due_date ?? null])).toEqual([
      ["2191", 3000_00, 0, 21, null],
      ["6740", 150_00, 0, null, null],
      ["2191", 0, 1050_00, null, "2026-12-04"],
      ["2191", 0, 1050_00, null, "2027-01-04"],
      ["2191", 0, 1050_00, null, "2027-02-04"],
    ]);
    expect(r.entries[0].lines[2].memo).toMatch(/installment 1 of 3/);
    // the schedule has to match the bill plus charges
    const off = build(45, { date: "2026-11-12", account: "2191", bills: [{ lineId: 21, amount: 3000 }], installments: [{ dueDate: "2026-12-04", amount: 2999 }] }, billsCtx);
    expect(off.errors.join()).toMatch(/adds up to ₱2,999.00, but the bills plus charges are ₱3,000.00/);
  });

  it("#45 changes a supplier bill's due date (one installment) and keeps the supplier", () => {
    const r = build(45, { date: "2026-11-12", account: "2100", bills: [{ lineId: 11, amount: 4200 }], installments: [{ dueDate: "2026-11-30", amount: 4200, label: "Invoice 11, moved to Nov 30" }] }, billsCtx);
    expect(r.errors).toEqual([]);
    expect(r.entries[0].lines[1]).toMatchObject({ account_code: "2100", creditCents: 4200_00, party_id: "recSup", due_date: "2026-11-30", memo: "Invoice 11, moved to Nov 30" });
  });

  it("#15-#17 advance, delivery, personal funds", () => {
    expect(lines(build(15, { date: "2026-11-03", supplier: "recSup", amount: 1000, paidFrom: "1150", reference: "GC1" }))).toEqual([
      ["1260", 1000_00, 0],
      ["1150", 0, 1000_00],
    ]);
    expect(lines(build(16, { date: "2026-11-04", supplier: "recSup", reference: "DR1", receipt: photo, lines: [{ ...chicken, amount: 1000, quantity: 5, unitPrice: 200 }] }))).toEqual([
      ["5130", 1000_00, 0],
      ["1260", 0, 1000_00],
    ]);
    const p = build(17, { date: "2026-11-04", person: "2113", supplier: "S&R", receipt: photo, lines: [{ account: "6610", amount: 1500 }] });
    expect(p.errors).toEqual([]);
    expect(lines(p)).toEqual([
      ["6610", 1500_00, 0],
      ["2113", 0, 1500_00],
    ]);
    expect(build(17, { date: "2026-11-04", person: "2191", supplier: "S&R", receipt: photo, lines: [{ account: "6610", amount: 1 }] }).errors.join()).toMatch(/can't be used here/);
  });

  it("#30 small items under ₱3,000 only, paid or on credit", () => {
    expect(build(30, { date: "2026-11-03", description: "Fryer", amount: 3000, paidBy: "account", paidFrom: "1120", receipt: photo }).errors.join()).toMatch(
      /Asset Purchase/,
    );
    expect(lines(build(30, { date: "2026-11-03", description: "Tongs", amount: 450, paidBy: "account", paidFrom: "1120", receipt: photo }))).toEqual([
      ["6620", 450_00, 0],
      ["1120", 0, 450_00],
    ]);
    expect(build(30, { date: "2026-11-03", description: "Tongs", amount: 450, paidBy: "account", paidFrom: "2161", receipt: photo }).entries[0].lines[1]).toMatchObject({
      account_code: "2161",
      creditCents: 450_00,
      memo: "Tongs",
    });
    const credit = build(30, { date: "2026-11-03", description: "Scale", amount: 2500, paidBy: "credit", supplier: "recSup", receipt: photo });
    expect(credit.entries[0].lines[1]).toMatchObject({ account_code: "2100", party_name: "Davao Poultry" });
  });
});

describe("employee templates", () => {
  it("#26 advance, #27 collection, #28 write-off (one-by-one approval)", () => {
    expect(lines(build(26, { date: "2026-11-03", employee: "recAna", amount: 500, paidFrom: "1120", proof: photo }))).toEqual([
      ["1242", 500_00, 0],
      ["1120", 0, 500_00],
    ]);
    expect(lines(build(27, { date: "2026-11-03", employee: "recAna", receivable: "1241", amount: 49.8, receivedInto: "1110", proof: photo }))).toEqual([
      ["1110", 49_80, 0],
      ["1241", 0, 49_80],
    ]);
    const w = build(28, { date: "2026-11-30", employee: "recAna", amount: 49.8, reason: "Below threshold" });
    expect(lines(w)).toEqual([
      ["7140", 49_80, 0],
      ["1241", 0, 49_80],
    ]);
    expect(getTemplate(28)!.batchApproval).toBe(false);
    expect(build(26, { date: "2026-11-03", employee: "recSup", amount: 1, paidFrom: "1120", proof: photo }).errors).toContain(
      "Employee: choose an active employee.",
    );
  });

  it("Commissary entries can only use Commissary accounts", () => {
    const c = testCtx({ book: "Commissary" as Book });
    expect(build(26, { date: "2026-11-03", employee: "recAna", amount: 1, paidFrom: "1140", proof: photo }, c).errors.join()).toMatch(/can't be used here/);
    expect(build(26, { date: "2026-11-03", employee: "recAna", amount: 1, paidFrom: "1145", proof: photo }, c).errors).toEqual([]);
  });
});

describe("Commissary templates (both books)", () => {
  const products = new Map([
    ["recMar", { id: "recMar", name: "Marinated Chicken", unit: "kg", cogsAccount: "5130", active: true }],
    ["recSau", { id: "recSau", name: "Cheese Sauce", unit: "tub", cogsAccount: "5140", active: true }],
    ["recBad", { id: "recBad", name: "Mystery", unit: "pc", cogsAccount: "6610", active: true }],
  ]);
  const c = testCtx({ products });

  it("#20 bills the Store per product and keeps Due from/Due to equal", () => {
    const r = build(20, {
      date: "2026-11-04", billedTo: "GGC", reference: "DS-12", slip: photo,
      lines: [{ product: "recMar", quantity: 10, unitPrice: 280 }, { product: "recSau", quantity: 2, unitPrice: 150.5 }],
    }, c);
    expect(r.errors).toEqual([]);
    const [comm, store] = r.entries;
    expect(comm.book).toBe("Commissary");
    expect(lines(r, 0)).toEqual([
      ["1280", 3101_00, 0],
      ["4190", 0, 2800_00],
      ["4190", 0, 301_00],
    ]);
    expect(store.book).toBe("Store");
    expect(lines(r, 1)).toEqual([
      ["5130", 2800_00, 0],
      ["5140", 301_00, 0],
      ["2180", 0, 3101_00],
    ]);
    expect(store.lines[0]).toMatchObject({ profit_center: "GGC", quantity: 10, unit: "kg", memo: "Marinated Chicken" });
  });

  it("#20 billing The Nest tags the Store COGS The Nest", () => {
    const r = build(20, { date: "2026-11-04", billedTo: "The Nest", reference: "DS-13", slip: photo, lines: [{ product: "recMar", quantity: 1, unitPrice: 280 }] }, c);
    expect(r.entries[1].lines[0].profit_center).toBe("The Nest");
    expect(r.entries[1].profit_center).toBe("The Nest");
  });

  it("#20 refuses products not mapped to a COGS account", () => {
    const r = build(20, { date: "2026-11-04", billedTo: "GGC", reference: "x", slip: photo, lines: [{ product: "recBad", quantity: 1, unitPrice: 1 }] }, c);
    expect(r.errors.join()).toMatch(/no valid COGS account/);
  });

  it("#19 Store pays a Commissary cost: both books move", () => {
    const r = build(19, { date: "2026-11-05", description: "LPG for Commissary", paidFrom: "1120", receipt: photo, lines: [{ account: "5170", amount: 1100, quantity: 1, unit: "tank", unitPrice: 1100 }] }, c);
    expect(r.errors).toEqual([]);
    expect(lines(r, 0)).toEqual([
      ["2180", 1100_00, 0],
      ["1120", 0, 1100_00],
    ]);
    expect(lines(r, 1)).toEqual([
      ["5170", 1100_00, 0],
      ["1280", 0, 1100_00],
    ]);
    expect(r.entries[1].lines[0].profit_center).toBe("GGC");
    expect(build(19, { date: "2026-11-05", description: "x", paidFrom: "1145", receipt: photo, lines: [{ account: "5170", amount: 1 }] }, c).errors.join()).toMatch(
      /Store paid from/,
    );
  });

  it("#21 settlement must clear the full balance", () => {
    const due = testCtx({ dueToCommissaryCents: 3101_00 });
    expect(build(21, { date: "2026-11-30", amount: 3000, paidFrom: "1140", reference: "T1" }, due).errors.join()).toMatch(/clears the full balance/);
    const r = build(21, { date: "2026-11-30", amount: 3101, paidFrom: "1140", reference: "T1" }, due);
    expect(r.errors).toEqual([]);
    expect(lines(r, 0)).toEqual([
      ["2180", 3101_00, 0],
      ["1140", 0, 3101_00],
    ]);
    expect(lines(r, 1)).toEqual([
      ["1145", 3101_00, 0],
      ["1280", 0, 3101_00],
    ]);
  });
});

describe("payroll templates", () => {
  const accrual = {
    date: "2026-11-15",
    gross: [
      { account: "6100", profitCenter: "GGC", amount: 30000 },
      { account: "6100", profitCenter: "The Nest", amount: 8000 },
      { account: "6510", profitCenter: "GGC", amount: 6000 },
    ],
    sssEr: 2500, philhealthEr: 900, pagibigEr: 400, erNest: 600,
    sssEe: 1250, philhealthEe: 900, pagibigEe: 400,
    deductions: [{ employee: "recAna", receivable: "1243", amount: 207 }],
    summary: photo,
  };

  it("#22 accrues gross pay by profit center and holds contributions and deductions as payables", () => {
    const r = build(22, accrual);
    expect(r.errors).toEqual([]);
    expect(isBalanced(r.entries[0])).toBe(true);
    expect(lines(r)).toEqual([
      ["6100", 30000_00, 0],
      ["6100", 8000_00, 0],
      ["6510", 6000_00, 0],
      ["6120", 3200_00, 0],
      ["6120", 600_00, 0],
      ["2141", 0, 3750_00],
      ["2142", 0, 1800_00],
      ["2143", 0, 800_00],
      ["1243", 0, 207_00],
      ["2130", 0, 41243_00],
    ]);
    expect(r.entries[0].lines.slice(0, 5).map((l) => l.profit_center)).toEqual(["GGC", "The Nest", "GGC", "GGC", "The Nest"]);
    expect(r.entries[0].lines[8]).toMatchObject({ party_name: "Ana" });
  });

  it("#22 is dated on the 15th or month-end, and Commissary salaries stay in the Commissary book", () => {
    expect(build(22, { ...accrual, date: "2026-11-14" }).errors).toContain("Payroll is recorded on the 15th or the last day of the month.");
    expect(build(22, { ...accrual, date: "2026-11-30" }).errors).toEqual([]);
    const comm = build(22, { ...accrual, gross: [{ account: "6100", amount: 1 }] }, testCtx({ book: "Commissary" }));
    expect(comm.errors.join()).toMatch(/can't be used here/);
  });

  it("#23-#25 payment, remittance, 13th month", () => {
    expect(lines(build(23, { date: "2026-11-20", period: "Nov 1–15", amount: 41243, paidFrom: "1140" }))).toEqual([
      ["2130", 41243_00, 0],
      ["1140", 0, 41243_00],
    ]);
    expect(lines(build(24, { date: "2026-12-10", sss: 3750, philhealth: 1800, pagibig: 800, paidFrom: "1140", reference: "Nov 2026", proof: photo }))).toEqual([
      ["2141", 3750_00, 0],
      ["2142", 1800_00, 0],
      ["2143", 800_00, 0],
      ["1140", 0, 6350_00],
    ]);
    expect(lines(build(25, { date: "2026-12-15", amount: 50000, paidFrom: "1140", list: photo }))).toEqual([
      ["2135", 50000_00, 0],
      ["1140", 0, 50000_00],
    ]);
  });
});

describe("assets, prepaids and loans", () => {
  it("#29 asset purchase: part paid, rest to the supplier, and an asset record", () => {
    const r = build(29, {
      date: "2026-11-05", name: "Fryer", assetClass: "1520", tag: "GGC", cost: 45000, paidNow: 15000, paidFrom: "1140",
      supplier: "recSup", inUseDate: "2026-11-06", receipt: photo,
    });
    expect(r.errors).toEqual([]);
    expect(lines(r)).toEqual([
      ["1520", 45000_00, 0],
      ["1140", 0, 15000_00],
      ["2100", 0, 30000_00],
    ]);
    expect(r.register).toMatchObject({ type: "asset", data: { accum_account_code: "1592", useful_life_months: 18, profit_center: "GGC", cost: 45000 } });
    expect(build(29, { date: "2026-11-05", name: "x", assetClass: "1520", tag: "GGC", cost: 2000, paidNow: 2000, paidFrom: "1140", inUseDate: "2026-11-05", receipt: photo }).errors.join()).toMatch(/Small Item/);
    expect(build(29, { date: "2026-11-05", name: "Reno", assetClass: "1510", tag: "GGC", cost: 9000, paidNow: 9000, paidFrom: "1140", inUseDate: "2026-11-05", receipt: photo }).register?.data.profit_center).toBe("Shared");
  });

  it("#31 prepaid spreads over the months covered", () => {
    const r = build(31, { date: "2026-11-05", item: "Insurance", amount: 12000, start: "2026-11-01", end: "2027-10-31", paidFrom: "1140", proof: photo });
    expect(r.errors).toEqual([]);
    expect(lines(r)).toEqual([
      ["1430", 12000_00, 0],
      ["1140", 0, 12000_00],
    ]);
    expect(r.register).toMatchObject({ type: "spread", data: { months: 12, start_month: "2026-11-01", expense_account: "6823" } });
    expect(build(31, { date: "2026-11-05", item: "x", amount: 5000, start: "2026-11-01", end: "2026-11-30", paidFrom: "1140", proof: photo }).errors.join()).toMatch(/one-month/);
  });

  it("#33 loan proceeds net of fees with the schedule from the lender's installment", () => {
    const r = build(33, {
      date: "2026-11-10", name: "UB loan", lender: "recUB", account: "2230", interestAccount: "7530", principal: 400000, fees: 2000,
      receivedIn: "1140", months: 24, firstDue: "2026-12-10", installment: 19386.67, proof: photo,
    });
    expect(r.errors).toEqual([]);
    expect(lines(r)).toEqual([
      ["1140", 398000_00, 0],
      ["7160", 2000_00, 0],
      ["2230", 0, 400000_00],
    ]);
    const inst = r.register!.data.installments as { principal: number; interest: number }[];
    expect(inst).toHaveLength(24);
    expect(inst[0]).toMatchObject({ principal: 16666.67, interest: 2720 });
    expect(inst[23]).toMatchObject({ principal: 16666.59, interest: 2720.08 });
    expect(r.register!.data).toMatchObject({ method: "straight-line", installment_amount: 19386.67 });
    expect(build(33, { date: "2026-11-10", name: "x", lender: "recUB", account: "2230", interestAccount: "7530", principal: 100.01, receivedIn: "1140", months: 2, firstDue: "2026-12-10", installment: 60, proof: photo }).errors.join()).toMatch(/don't add up to the installment/);
    const taken = testCtx({ loans: new Map([["1", { id: 1, name: "Old", accountCode: "2230", interestAccount: "7530", book: "Store", next: null }]]) });
    expect(build(33, { date: "2026-11-10", name: "x", lender: "recUB", account: "2230", interestAccount: "7530", principal: 1000, receivedIn: "1140", months: 2, firstDue: "2026-12-10", installment: 500, proof: photo }, taken).errors.join()).toMatch(/already holds/);
  });

  it("#34 installment: split from the schedule row; accrued interest clears 2250, otherwise it's expensed", () => {
    const next = { id: 70, seq: 8, dueDate: "2026-11-12", principal: 16666.67, interest: 2720, interestRecorded: true };
    const loans = new Map([["7", { id: 7, name: "UB loan", accountCode: "2230", interestAccount: "7530", book: "Store" as Book, next }]]);
    const r = build(34, { date: "2026-12-10", loan: "7", paidFrom: "1140", reference: "UB-1" }, testCtx({ loans }));
    expect(r.errors).toEqual([]);
    expect(lines(r)).toEqual([
      ["2230", 16666_67, 0],
      ["2250", 2720_00, 0],
      ["1140", 0, 19386_67],
    ]);
    const notYet = new Map([["7", { ...loans.get("7")!, next: { ...next, interestRecorded: false } }]]);
    expect(lines(build(34, { date: "2026-11-12", loan: "7", paidFrom: "1140", reference: "UB-1" }, testCtx({ loans: notYet })))).toEqual([
      ["2230", 16666_67, 0],
      ["7530", 2720_00, 0],
      ["1140", 0, 19386_67],
    ]);
    expect(r.entries[0].lines[1].party_id).toBe("loan:7");
    expect(r.register).toEqual({ type: "loan_payment", data: { installment_id: 70 } });
  });

  it("#34 can be charged to an owner's card: a bill on the card named after the loan", () => {
    const next = { id: 70, seq: 8, dueDate: "2026-11-12", principal: 16666.67, interest: 2720, interestRecorded: true };
    const loans = new Map([["7", { id: 7, name: "UB loan", accountCode: "2230", interestAccount: "7530", book: "Store" as Book, next }]]);
    const r = build(34, { date: "2026-12-10", loan: "7", paidFrom: "2191", reference: "UB-1", cardDueDate: "2027-01-10" }, testCtx({ loans }));
    expect(r.errors).toEqual([]);
    expect(r.entries[0].lines.at(-1)).toMatchObject({ account_code: "2191", creditCents: 19386_67, party_name: "UB loan", due_date: "2027-01-10" });
  });

  it("#35 and #37 owner money in is a loan, money out an advance", () => {
    const i = build(35, { date: "2026-11-03", owner: "recKai", amount: 50000, bank: "1140", reference: "x" });
    expect(lines(i)).toEqual([
      ["1140", 50000_00, 0],
      ["2260", 0, 50000_00],
    ]);
    const o = build(37, { date: "2026-11-03", owner: "recKai", amount: 1000, bank: "1140", reference: "x" });
    expect(o.entries[0].lines[0]).toMatchObject({ account_code: "1250", party_name: "Kai Denila" });
  });
});

describe("Partner role", () => {
  it("submits expenses and their payables only: no payments, payroll, loans or owner money", () => {
    const nums = templatesFor("Partner", ["Store"]).map((t) => t.number);
    expect(nums).toEqual(expect.arrayContaining([12, 13, 17, 30]));
    for (const n of [7, 9, 10, 14, 18, 22, 23, 33, 34, 35, 37, 44]) expect(nums).not.toContain(n);
  });
});
