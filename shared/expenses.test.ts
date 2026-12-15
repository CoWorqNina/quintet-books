import { describe, expect, it } from "vitest";
import { type ExpenseRow, flagDuplicates } from "./expenses";

let n = 0;
const row = (o: Partial<ExpenseRow>): ExpenseRow => ({
  entryId: ++n, lineNo: 1, date: "2026-12-10", form: "#12 Purchase – Paid", status: "Approved", book: "Store", profitCenter: "GGC",
  supplier: "Davao Poultry", accountCode: "5100", accountName: "Chicken", item: "Whole chicken", quantity: 10, unit: "kg", unitPrice: 200,
  cents: 200000, reference: null, enteredBy: "Staff", attachments: [], dailyReportId: null, ...o,
});
const dups = (rows: ExpenseRow[]) => flagDuplicates(rows).map((r) => (r.duplicates ?? []).map((d) => [d.entryId, d.why]));

describe("flagDuplicates", () => {
  it("same receipt number, written differently", () => {
    const a = row({ entryId: 1, reference: "OR #1234" });
    const b = row({ entryId: 2, reference: "or-1234", cents: 150000, date: "2026-12-20" });
    expect(dups([a, b])).toEqual([[[2, "same receipt / invoice number"]], [[1, "same receipt / invoice number"]]]);
  });
  it("same supplier and total within 3 days, across several lines", () => {
    const rows = [row({ entryId: 1, lineNo: 1, cents: 100000 }), row({ entryId: 1, lineNo: 2, accountCode: "5110", cents: 50000 }), row({ entryId: 2, date: "2026-12-12", cents: 150000 })];
    const out = flagDuplicates(rows);
    expect(out.map((r) => r.duplicates?.map((d) => d.entryId))).toEqual([[2], [2], [1]]);
    expect(out[2].duplicates![0].why).toMatch(/within a few days/);
  });
  it("same account, amount and day, even with no supplier (daily report and a form)", () => {
    const a = row({ entryId: 1, supplier: null, form: "Daily report", dailyReportId: 9, accountCode: "6300", cents: 35000 });
    const b = row({ entryId: 2, supplier: "Hardware", accountCode: "6300", cents: 35000 });
    expect(dups([a, b])).toEqual([[[2, "same account and amount, same day"]], [[1, "same account and amount, same day"]]]);
  });
  it("leaves different purchases alone", () => {
    const rows = [
      row({ entryId: 1 }),
      row({ entryId: 2, date: "2026-12-20" }), // same supplier and amount, 10 days apart
      row({ entryId: 3, supplier: "Other", cents: 199900 }),
      row({ entryId: 4, reference: "12", supplier: "A", cents: 5 }), // too short a reference to compare
      row({ entryId: 5, reference: "12", supplier: "B", cents: 1, date: "2026-12-25" }),
    ];
    expect(flagDuplicates(rows).filter((r) => r.duplicates).map((r) => r.entryId)).toEqual([]);
  });
});
