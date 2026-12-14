// #44 Combined Payment: one transfer paying several payables at once (e.g. everything on an
// owner's cards, SPayLater and card loans, paid to that owner).

import { credit, debit, type LineDraft } from "../entries";
import {
  ALL_BOOKS,
  attachmentsOf,
  type BuildResult,
  checkAccount,
  dateField,
  type Field,
  formatPeso,
  installmentsFor,
  makeEntry,
  OWNERS_ACCOUNTANT,
  requireFields,
  result,
  rowsOf,
  settleLines,
  str,
  type Template,
  mainSourceField,
  otherSources,
  otherSourcesField,
  transferFeeField,
  transferFeeLines,
} from "./common";
import { isCardAccount } from "../accounts";
import { ACCRUED_INTEREST } from "./loans";
import { cardDueFields, paidLine } from "./purchases";
import { DUE_FROM_STORE, DUE_TO_COMMISSARY } from "./commissary";
import type { Book } from "../types";

export const combinedItems: Field = {
  name: "bills",
  label: "Payables paid",
  type: "openItems",
  required: true,
  itemsAll: true,
  help:
    "Tick everything this one transfer pays: card and SPayLater charges, supplier bills, reimbursements, loan installments. Store and Commissary items can go together: the other book gets its own linked entry recording what one book owes the other",
};

export const combinedPayment: Template = {
  number: 44,
  name: "Combined Payment (several payables, one transfer)",
  group: "Purchases",
  roles: [...OWNERS_ACCOUNTANT, "Supervisor"],
  books: ALL_BOOKS,
  batchApproval: true,
  fields: [
    dateField,
    { name: "payTo", label: "Paid to", type: "text", required: true, help: "Who received the transfer, e.g. the owner whose cards and card loans this pays" },
    combinedItems,
    { name: "paidFrom", label: "Paid from / charged to", type: "account", filter: "paymentOrCard", required: true, help: "A bank or e-wallet, cash on hand for deposit, or an owner's credit card or SPayLater" },
    ...cardDueFields(),
    mainSourceField,
    transferFeeField,
    otherSourcesField,
    { name: "reference", label: "Transfer reference", type: "text" },
    { name: "proof", label: "Transfer proof", type: "attachment" },
  ],
  build(v, ctx): BuildResult {
    const errors: string[] = [];
    requireFields(this.fields, v, ctx, errors);
    const bank = checkAccount(str(v.paidFrom), "paymentOrCard", "Paid from", ctx, errors);
    const fee = transferFeeLines(v, ctx, "44.fee", errors, bank);
    const onCard = isCardAccount(bank);
    const rows = rowsOf(v.bills);
    const payer = ctx.book;
    const other: Book = payer === "Store" ? "Commissary" : "Store";
    // Bills: one line per bill, naming the bill it settles (part payments allowed). Each bill is
    // settled in its own book; unknown bills stay with the payer so the "no longer open" error shows.
    const billBook = new Map((ctx.openBills ?? []).map((b) => [b.lineId, b.book]));
    const billRows = rows.filter((r) => !r.installmentId);
    if (onCard) {
      const own = billRows.find((r) => (ctx.openBills ?? []).find((b) => b.lineId === Number(r.lineId))?.accountCode === bank!.code);
      if (own) errors.push(`${bank!.name} can't pay its own charges; untick them or choose another account.`);
    }
    const billsIn = (book: Book) =>
      settleLines(
        combinedItems,
        { ...v, bills: billRows.filter((r) => (billBook.get(Number(r.lineId)) ?? payer) === book) },
        { ...ctx, openBills: (ctx.openBills ?? []).filter((b) => b.book === book) },
        errors,
        "44.bill",
      );
    const bills = { [payer]: billsIn(payer), [other]: billsIn(other) } as Record<Book, ReturnType<typeof settleLines>>;
    // Loan installments: always the full scheduled amount, split from the schedule row.
    const due = installmentsFor(ctx);
    const picked = [...new Set(rows.filter((r) => r.installmentId).map((r) => Number(r.installmentId)))];
    const loanLines: Record<Book, LineDraft[]> = { Store: [], Commissary: [] };
    const ids: number[] = [];
    for (const id of picked) {
      const inst = due.find((i) => i.id === id);
      if (!inst) {
        errors.push("A ticked loan installment is no longer unpaid; reload the list.");
        continue;
      }
      const earlier = due.filter((i) => i.loanId === inst.loanId && i.seq < inst.seq && !picked.includes(i.id));
      if (earlier.length) errors.push(`${inst.loanName}: pay installment ${earlier[0].seq} before ${inst.seq}.`);
      const principal = Math.round(inst.principal * 100);
      const interest = Math.round(inst.interest * 100);
      const accrued = inst.interestRecorded ? interest : 0;
      const memo = `${inst.loanName} – installment ${inst.seq} of ${inst.count}, due ${inst.dueDate}`;
      loanLines[inst.book].push(
        debit(inst.accountCode, principal, "44.principal", { memo }),
        debit(ACCRUED_INTEREST, accrued, "44.accrued", { party_id: `loan:${inst.loanId}`, party_name: inst.loanName, memo }),
        debit(inst.interestAccount, interest - accrued, "44.interest", { profit_center: "GGC", memo }),
      );
      ids.push(inst.id);
    }
    const sum = (ls: LineDraft[]) => ls.reduce((s, l) => s + l.debitCents, 0);
    const payerCents = bills[payer].totalCents + sum(loanLines[payer]);
    const otherCents = bills[other].totalCents + sum(loanLines[other]);
    const total = payerCents + otherCents;
    const countIn = (book: Book) => bills[book].lines.length + loanLines[book].length / 3;
    const count = countIn(payer) + countIn(other);
    const split = otherSources(v, ctx, total, "44.paid", errors, str(v.paidFrom));
    if (!count && !errors.some((e) => e.startsWith(combinedItems.label))) errors.push(`${combinedItems.label} is required.`);
    const payTo = str(v.payTo);
    const items = (n: number) => `${n} item${n === 1 ? "" : "s"}`;
    // The other book's items, paid by this book's transfer: what one book owes the other changes
    // (the Store's Due to Commissary 2180 / the Commissary's Due from Store 1280), as in #19.
    const storePays = payer === "Store";
    // Store paying: debit 2180 (owes the Commissary less) / Commissary credits 1280.
    // Commissary paying: debit 1280 (the Store owes it more) / Store credits 2180.
    const payerInter = otherCents ? [storePays ? debit(DUE_TO_COMMISSARY, otherCents, "44.due_to") : debit(DUE_FROM_STORE, otherCents, "44.due_from")] : [];
    const otherInter = storePays ? credit(DUE_FROM_STORE, otherCents, "44.due_from") : credit(DUE_TO_COMMISSARY, otherCents, "44.due_to");
    const attachments = attachmentsOf(v.proof);
    const source_document = str(v.reference) || null;
    const entry = makeEntry(
      ctx,
      v,
      44,
      `Combined payment to ${payTo || "…"}: ${items(count)} (${formatPeso(total)})${otherCents ? `, incl. ${formatPeso(otherCents)} for the ${other}` : ""}`,
      [
        ...bills[payer].lines,
        ...loanLines[payer],
        ...payerInter,
        ...fee.lines,
        ...split.feeLines,
        // Charged to a card: a new bill on that card, due on its next due day (paid later with #18).
        onCard ? paidLine(ctx, str(v.paidFrom), split.mainCents + fee.feeCents, "44.paid", payTo || null, null, v) : credit(str(v.paidFrom), split.mainCents + fee.feeCents, "44.paid", { party_name: payTo || null }),
        ...split.credits,
      ],
      { source_document, attachments },
    );
    const otherEntry = otherCents
      ? makeEntry(
          ctx,
          v,
          44,
          `Paid by the ${payer} (combined payment to ${payTo || "…"}): ${items(countIn(other))} (${formatPeso(otherCents)})`,
          [...bills[other].lines, ...loanLines[other], otherInter],
          { source_document, attachments, book: other },
        )
      : null;
    return { ...result(errors, entry, otherEntry), register: ids.length ? { type: "loan_payments", data: { installment_ids: ids } } : undefined };
  },
};
