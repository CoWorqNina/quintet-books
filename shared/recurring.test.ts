import { describe, expect, it } from "vitest";
import { dueDateIn, recurringLines, recurringMonths, type RecurringPayment } from "./recurring";

const rent: RecurringPayment = {
  id: "rec1", name: "Store rent", book: "Store", accountCode: "6200", payee: "Lessor", supplierId: "recL",
  monthlyCents: 50000_00, dueDay: 5, ggcSharePct: 60, trackFrom: "2026-11", active: true, notes: null,
};

describe("recurring payments", () => {
  it("due day falls on the month's last day in short months", () => {
    expect(dueDateIn("2027-02", 30)).toBe("2027-02-28");
    expect(dueDateIn("2026-12", 5)).toBe("2026-12-05");
  });

  it("a missed month stays unpaid and overdue; months run through next month", () => {
    const m = recurringMonths(rent, [{ date: "2026-11-04", cents: 50000_00, pending: false }], "2026-12-08");
    expect(m.map((x) => [x.month, x.status, x.openCents])).toEqual([
      ["2026-11", "paid", 0],
      ["2026-12", "unpaid", 50000_00],
      ["2027-01", "unpaid", 50000_00],
    ]);
  });

  it("payments cover months in order: early payment, partial, and waiting for approval", () => {
    const m = recurringMonths(rent, [
      { date: "2026-10-28", cents: 50000_00, pending: false }, // November's, paid early
      { date: "2026-12-06", cents: 20000_00, pending: false },
      { date: "2026-12-07", cents: 30000_00, pending: true },
      { date: "2026-12-07", cents: 10000_00, pending: false },
    ], "2026-12-08");
    expect(m.map((x) => [x.status, x.paidCents, x.pendingCents, x.openCents])).toEqual([
      ["paid", 50000_00, 0, 0],
      ["pending", 30000_00, 20000_00, 0],
      ["partial", 0, 10000_00, 40000_00],
    ]);
  });

  it("payments from before the tracked period are ignored; reversals take back", () => {
    const m = recurringMonths(rent, [
      { date: "2026-10-10", cents: 50000_00, pending: false },
      { date: "2026-11-05", cents: 50000_00, pending: false },
      { date: "2026-11-06", cents: -50000_00, pending: false },
    ], "2026-11-20");
    expect(m[0].status).toBe("unpaid");
  });

  it("payment lines split a shared Store cost between GGC and The Nest", () => {
    expect(recurringLines(rent, "2026-12", 50000_00)).toEqual([
      { account: "6200", description: "Store rent – December 2026", amount: "30000.00", profitCenter: "GGC" },
      { account: "6200", description: "Store rent – December 2026", amount: "20000.00", profitCenter: "The Nest" },
    ]);
    expect(recurringLines({ ...rent, book: "Commissary", accountCode: "6210" }, "2026-12", 30000_00)).toEqual([
      { account: "6210", description: "Store rent – December 2026", amount: "30000.00" },
    ]);
  });
});
