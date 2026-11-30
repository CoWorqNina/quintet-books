import { describe, expect, it } from "vitest";
import { matches } from "./SearchSelect";

const card = { value: "2196", label: "2196 Credit Card – CC Patrick Cuartero", group: "Credit Cards Payable" };

describe("account search", () => {
  it("matches words in any order", () => {
    expect(matches(card, "patrick card")).toBe(true);
    expect(matches(card, "CUARTERO cc")).toBe(true);
    expect(matches(card, "2196")).toBe(true);
  });
  it("treats a typed hyphen like the dash in names", () => {
    expect(matches(card, "card - cc")).toBe(true);
  });
  it("needs every word", () => {
    expect(matches(card, "patrick bdo")).toBe(false);
  });
  it("searches the statement line too", () => {
    expect(matches(card, "payable patrick")).toBe(true);
  });
});
