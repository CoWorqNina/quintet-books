import { describe, expect, it } from "vitest";
import { calcDay, manilaDate, manilaInstant, manilaTime, mondayOf, parseShiftTime, periodOf, planDeductions, planStaffSync, rolesFor, summarize, type JobRole } from "./timeclock";

const at = (hhmm: string, date = "2026-12-14") => manilaInstant(date, hhmm);
const cook = { dayRate: 600, shiftHours: 10, scheduledStart: at("07:00"), otApprovedHours: 0 };

describe("one day's pay", () => {
  it("a full shift on time pays the day rate", () => {
    const d = calcDay({ ...cook, timeIn: at("06:55"), timeOut: at("17:00") });
    expect(d.payCents).toBe(60000);
    expect(d.lateMinutes).toBe(0);
    expect(d.hourlyCents).toBe(6000);
  });
  it("late is counted from the scheduled start, at twice the hourly rate, with no grace period", () => {
    const d = calcDay({ ...cook, timeIn: at("07:01"), timeOut: at("17:00") });
    expect(d.lateMinutes).toBe(1);
    expect(d.lateCents).toBe(200); // ₱60/h × 2 × 1/60 h
    const d2 = calcDay({ ...cook, timeIn: at("07:30"), timeOut: at("17:00") });
    expect(d2.lateCents).toBe(6000); // 30 min at ₱120/h
    expect(d2.payCents).toBe(54000);
  });
  it("leaving early is deducted at the hourly rate", () => {
    const d = calcDay({ ...cook, timeIn: at("07:00"), timeOut: at("16:00") });
    expect(d.earlyMinutes).toBe(60);
    expect(d.payCents).toBe(54000);
  });
  it("overtime counts only what was approved, up to the time actually stayed", () => {
    const none = calcDay({ ...cook, timeIn: at("07:00"), timeOut: at("19:00") });
    expect(none.overMinutes).toBe(120);
    expect(none.payCents).toBe(60000);
    const one = calcDay({ ...cook, otApprovedHours: 1, timeIn: at("07:00"), timeOut: at("19:00") });
    expect(one.payCents).toBe(66000);
    const capped = calcDay({ ...cook, otApprovedHours: 5, timeIn: at("07:00"), timeOut: at("18:30") });
    expect(capped.otHours).toBe(1.5);
    expect(capped.otCents).toBe(9000);
  });
  it("₱700 for 12 hours: hourly ₱58.33", () => {
    const d = calcDay({ dayRate: 700, shiftHours: 12, scheduledStart: at("09:00"), otApprovedHours: 1, timeIn: at("09:28"), timeOut: at("22:00") });
    expect(d.lateCents).toBe(5444); // 28 min × ₱58.33 × 2
    expect(d.otCents).toBe(5833);
  });
  it("without a schedule nothing is late and the shift runs from the time in", () => {
    const d = calcDay({ ...cook, scheduledStart: null, timeIn: at("09:00"), timeOut: at("19:00") });
    expect(d.lateMinutes).toBe(0);
    expect(d.payCents).toBe(60000);
  });
  it("a shift that ends after midnight", () => {
    const d = calcDay({ ...cook, scheduledStart: at("14:00"), timeIn: at("14:00"), timeOut: at("00:10", "2026-12-15") });
    expect(d.earlyMinutes).toBe(0);
    expect(d.overMinutes).toBe(10);
  });
  it("pay never goes below zero; open shifts aren't paid yet", () => {
    expect(calcDay({ ...cook, timeIn: at("13:00"), timeOut: at("14:00") }).payCents).toBe(0);
    const open = calcDay({ ...cook, timeIn: at("07:10"), timeOut: null });
    expect(open.open).toBe(true);
    expect(summarize([open]).open).toBe(1);
  });
});

describe("pay periods", () => {
  it("1st–15th paid on the 20th", () => expect(periodOf("2026-12-03")).toEqual({ from: "2026-12-01", to: "2026-12-15", payday: "2026-12-20" }));
  it("16th–end paid on the 5th of the next month, across the year", () => expect(periodOf("2026-12-31")).toEqual({ from: "2026-12-16", to: "2026-12-31", payday: "2027-01-05" }));
  it("February", () => expect(periodOf("2027-02-20").to).toBe("2027-02-28"));
});

describe("dates and times", () => {
  it("Manila time", () => {
    const t = Date.parse("2026-12-14T16:30:00Z");
    expect(manilaDate(t)).toBe("2026-12-15");
    expect(manilaTime(t)).toBe("00:30");
  });
  it("week starts Monday", () => expect(mondayOf("2026-12-13")).toBe("2026-12-07"));
  it("schedule cells", () => {
    expect(parseShiftTime("7")).toBe("07:00");
    expect(parseShiftTime("730")).toBe("07:30");
    expect(parseShiftTime("2pm")).toBe("14:00");
    expect(parseShiftTime("12am")).toBe("00:00");
    expect(parseShiftTime("OFF")).toBe("OFF");
    expect(parseShiftTime(" ")).toBe("");
    expect(parseShiftTime("25:00")).toBeNull();
    expect(parseShiftTime("banana")).toBeNull();
  });
});

describe("roles on the tablet", () => {
  const r = (code: string, extra: Partial<JobRole> = {}): JobRole => ({ code, name: code, group: "", dayRate: 600, shiftHours: 10, book: "Store", accountCode: "6100", profitCenter: "GGC", trainee: false, restricted: false, active: true, ...extra });
  const roles = [r("COOK"), r("ADMIN", { restricted: true }), r("T-KA", { trainee: true }), r("OLD", { active: false })];
  it("regular staff don't see trainee, restricted or inactive roles", () => expect(rolesFor({ status: "Regular", extraRoles: [] }, roles).map((x) => x.code)).toEqual(["COOK"]));
  it("probationary staff see only trainee roles", () => expect(rolesFor({ status: "Probationary", extraRoles: [] }, roles).map((x) => x.code)).toEqual(["T-KA"]));
  it("a restricted role shows for whoever was given it", () => expect(rolesFor({ status: "Regular", extraRoles: ["ADMIN"] }, roles).map((x) => x.code)).toEqual(["COOK", "ADMIN"]));
});

describe("planDeductions", () => {
  const bal = (accountCode: string, pesos: number, book: "Store" | "Commissary" = "Store") => ({ book, accountCode, accountName: accountCode, balanceCents: pesos * 100 });
  it("takes full balances when the pay covers them, food first and advances last", () => {
    const d = planDeductions([bal("1242", 1000), bal("1243", 300)], new Map(), 500000);
    expect(d.map((x) => [x.accountCode, x.amountCents, x.chosen])).toEqual([["1243", 30000, false], ["1242", 100000, false]]);
  });
  it("stops at the pay when balances are more than it", () => {
    const d = planDeductions([bal("1243", 300), bal("1242", 5000)], new Map(), 100000);
    expect(d.map((x) => x.amountCents)).toEqual([30000, 70000]);
  });
  it("uses a chosen amount, capped at the balance, and skips zero balances", () => {
    const d = planDeductions([bal("1242", 1000), bal("1243", 0), bal("1241", 50)], new Map([["Store|1242", 50000], ["Store|1241", 999999]]), 500000);
    expect(d.map((x) => [x.accountCode, x.amountCents, x.chosen])).toEqual([["1241", 5000, true], ["1242", 50000, true]]);
  });
  it("deducts nothing by default when there is no pay", () => {
    expect(planDeductions([bal("1243", 300)], new Map(), 0)[0].amountCents).toBe(0);
  });
});

describe("planDeductions with a fixed cash advance per payday", () => {
  const bal = (accountCode: string, pesos: number, book: "Store" | "Commissary" = "Store") => ({ book, accountCode, accountName: accountCode, balanceCents: pesos * 100 });
  it("takes the fixed amount, across books, never more than owed", () => {
    const d = planDeductions([bal("1242", 300, "Commissary"), bal("1242", 3000), bal("1243", 200)], new Map(), 500000, 50000);
    expect(d.map((x) => [x.accountCode, x.book, x.amountCents])).toEqual([["1243", "Store", 20000], ["1242", "Commissary", 30000], ["1242", "Store", 20000]]);
    expect(planDeductions([bal("1242", 200)], new Map(), 500000, 50000)[0].amountCents).toBe(20000);
  });
  it("still stops at the pay, and a chosen amount wins", () => {
    expect(planDeductions([bal("1242", 3000)], new Map(), 30000, 50000)[0].amountCents).toBe(30000);
    expect(planDeductions([bal("1242", 3000)], new Map([["Store|1242", 100000]]), 500000, 50000)[0].amountCents).toBe(100000);
  });
});

describe("planStaffSync", () => {
  const people = [
    { id: "recA", name: "Ana Cruz", active: true },
    { id: "recB", name: "Ben Reyes", active: true },
    { id: "recC", name: "Carla Santos", active: true },
    { id: "recD", name: "Dino Lim", active: false },
  ];
  it("adds everyone missing, links records added by name, renames, and deactivates the inactive", () => {
    const staff = [
      { id: 1, full_name: "Ana C.", party_id: "recA", active: true },
      { id: 2, full_name: "ben  reyes", party_id: null, active: true },
      { id: 3, full_name: "Dino Lim", party_id: "recD", active: true },
      { id: 4, full_name: "Gone Person", party_id: "recGone", active: true },
      { id: 5, full_name: "Walk-in Helper", party_id: null, active: true },
    ];
    expect(planStaffSync(people, staff)).toEqual({
      add: [{ partyId: "recC", name: "Carla Santos" }],
      link: [{ id: 2, partyId: "recB", name: "Ben Reyes" }],
      rename: [{ id: 1, name: "Ana Cruz" }],
      deactivate: [3, 4],
    });
  });
  it("does nothing when already in step, and never re-adds someone deactivated here", () => {
    const staff = [
      { id: 1, full_name: "Ana Cruz", party_id: "recA", active: false },
      { id: 2, full_name: "Ben Reyes", party_id: "recB", active: true },
      { id: 3, full_name: "Carla Santos", party_id: "recC", active: true },
      { id: 4, full_name: "Dino Lim", party_id: "recD", active: false },
    ];
    expect(planStaffSync(people, staff)).toEqual({ add: [], link: [], rename: [], deactivate: [] });
  });
});
