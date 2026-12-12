import { describe, expect, it } from "vitest";
import { hashPin, isPhotoPath, isPin, isStale, newDeviceToken, pinMatches, sha256 } from "./timeclock";

describe("time clock codes and passes", () => {
  it("codes are stored salted and hashed, and only the right code matches", async () => {
    const h = await hashPin("4821");
    expect(h).not.toContain("4821");
    expect(h).not.toBe(await hashPin("4821")); // different salt each time
    expect(await pinMatches("4821", h)).toBe(true);
    expect(await pinMatches("4822", h)).toBe(false);
    expect(await pinMatches("4821", null)).toBe(false);
  });
  it("a code is exactly 4 digits", () => {
    expect(isPin("0123")).toBe(true);
    expect(isPin("123")).toBe(false);
    expect(isPin("12a4")).toBe(false);
  });
  it("tablet passes are random and only their hash is kept", async () => {
    const a = await newDeviceToken();
    const b = await newDeviceToken();
    expect(a.token).not.toBe(b.token);
    expect(a.token.length).toBeGreaterThan(40);
    expect(a.hash).toBe(await sha256(a.token));
  });
  it("only time clock photo paths are served", () => {
    expect(isPhotoPath("timeclock/2026/12/0b6a1f2e-1111-4a4a-9c9c-123456789abc.jpg")).toBe(true);
    expect(isPhotoPath("2026/12/0b6a1f2e-1111-4a4a-9c9c-123456789abc.jpg")).toBe(false);
    expect(isPhotoPath("timeclock/../secret.jpg")).toBe(false);
  });
  it("a shift left open for more than 20 hours is a missed time-out", () => {
    const now = Date.parse("2026-12-15T10:00:00Z");
    expect(isStale({ time_in: "2026-12-14T23:30:00Z", time_out: null }, now)).toBe(false);
    expect(isStale({ time_in: "2026-12-14T01:00:00Z", time_out: null }, now)).toBe(true);
  });
});
