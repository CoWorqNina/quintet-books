/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";
import { SUPERVISOR_APPROVES, TEMPLATES, templatesFor } from "./templates";

const nums = (role: Parameters<typeof templatesFor>[0]) => templatesFor(role, ["Store", "Commissary"]).map((t) => t.number);

describe("role access", () => {
  it("Admins can fill in every form", () => {
    expect(nums("Admin").sort()).toEqual(TEMPLATES.map((t) => t.number).sort());
  });
  it("Supervisors can enter every kind of entry they approve, including paying bills", () => {
    for (const n of SUPERVISOR_APPROVES) expect(nums("Supervisor")).toContain(n);
    expect(nums("Supervisor")).toEqual(expect.arrayContaining([14, 18, 44]));
  });
  it("Supervisors still can't enter payroll or loans", () => {
    expect(nums("Supervisor")).not.toContain(22);
    expect(nums("Supervisor")).not.toContain(34);
  });
  it("the app's list matches the database rule", () => {
    const files = import.meta.glob("../supabase/migrations/0014_supervisor_approvals_admin.sql", { query: "?raw", import: "default", eager: true });
    const sql = Object.values(files)[0] as string;
    const list = sql.match(/p_type in \(([\d,\s]+)\)/)![1].split(",").map((s: string) => Number(s.trim()));
    expect(list).toEqual(SUPERVISOR_APPROVES);
  });
});
