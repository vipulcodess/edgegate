import { describe, expect, it } from "vitest";
import {
  formatCompactNumber,
  formatLatency,
  formatPercent,
  formatUsd,
} from "./format";

describe("dashboard formatting helpers", () => {
  it("formats USD amounts across micro and macro scales", () => {
    expect(formatUsd(0)).toBe("$0.00");
    expect(formatUsd(0.00042)).toBe("$0.0004");
    expect(formatUsd(0.425)).toBe("$0.425");
    expect(formatUsd(12.345)).toBe("$12.35");
  });

  it("formats percentages and latencies cleanly", () => {
    expect(formatPercent(0)).toBe("0.0%");
    expect(formatPercent(0.4256)).toBe("42.6%");
    expect(formatLatency(14)).toBe("14 ms");
    expect(formatLatency(1450)).toBe("1.45 s");
    expect(formatCompactNumber(15400)).toBe("15.4K");
  });
});
