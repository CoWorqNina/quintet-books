import { describe, expect, it } from "vitest";
import { cardDueDate } from "./cards";

describe("card due dates", () => {
  it("bills a charge on the next statement and its due day", () => {
    // Statement closes on the 25th, payment due on the 5th
    expect(cardDueDate("2026-12-04", { statementDay: 25, dueDay: 5 })).toBe("2027-01-05");
    expect(cardDueDate("2026-12-25", { statementDay: 25, dueDay: 5 })).toBe("2027-01-05");
    expect(cardDueDate("2026-12-26", { statementDay: 25, dueDay: 5 })).toBe("2027-02-05");
  });
  it("due day later in the month than the statement", () => {
    expect(cardDueDate("2026-12-01", { statementDay: 28, dueDay: 20 })).toBe("2027-01-20");
  });
  it("without a statement day, assumes it closes about 20 days before the due day", () => {
    expect(cardDueDate("2026-12-01", { dueDay: 20 })).toBe("2027-01-20");
    expect(cardDueDate("2026-12-28", { dueDay: 20 })).toBe("2027-01-20");
    expect(cardDueDate("2027-01-02", { dueDay: 20 })).toBe("2027-02-20");
  });
  it("short months use their last day", () => {
    expect(cardDueDate("2027-01-20", { statementDay: 31, dueDay: 30 })).toBe("2027-02-28");
  });
  it("no due day: no due date", () => {
    expect(cardDueDate("2026-12-04", { statementDay: 25 })).toBeNull();
    expect(cardDueDate("2026-12-04", undefined)).toBeNull();
  });
});
