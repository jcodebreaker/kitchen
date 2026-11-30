import { describe, expect, it } from "vitest";
import { aggregate, aggregateRow, median, type RunResult } from "./aggregate.ts";

const run = (pass: string[], o: { usd?: number; wallSecs?: number; invalid?: string } = {}): RunResult => {
  const keys = ["renew", "search", "check-limit"];
  return {
    summary: { tickets: 3, oraclePass: pass.length, merged: 2, needsYou: 1, rounds: 2, wallSecs: o.wallSecs ?? 60, usd: o.usd ?? 1, invalid: o.invalid },
    tickets: keys.map((key) => ({ key, oracle: pass.includes(key) ? "PASS" : "FAIL" })),
  };
};

describe("median", () => {
  it("is the middle value, or the mean of the middle two", () => {
    expect(median([9, 8, 10])).toBe(9);
    expect(median([9, 10])).toBe(9.5);
    expect(median([3])).toBe(3);
  });
});

describe("aggregate", () => {
  it("is the median and range over the valid runs, and per ticket how many passed", () => {
    const g = aggregate([
      run(["renew", "search", "check-limit"], { usd: 2.1, wallSecs: 300 }),
      run(["renew", "search"], { usd: 1.5, wallSecs: 200 }),
      run(["search"], { usd: 3, wallSecs: 400 }),
      run([], { usd: 0.1, invalid: "API" }),
    ]);
    expect(g).toMatchObject({
      runs: 4,
      valid: 3,
      tickets: 3,
      oraclePass: { median: 2, min: 1, max: 3 },
      usd: { median: 2.1, min: 1.5, max: 3 },
      wallSecs: 300,
    });
    expect(g?.perTicket).toEqual([
      { key: "renew", passed: 2 },
      { key: "search", passed: 3 },
      { key: "check-limit", passed: 1 },
    ]);
    if (!g) throw new Error("no aggregate");
    expect(aggregateRow(g, { date: "2026-11-29", dry: false, kitchen: "abc1234", preset: "cheap", file: "x.json" })).toBe(
      "| 2026-11-29 | median of 3 | abc1234 | cheap | 2/3 (1–3) | 2 | 1 | 2 | 5m 00s | $2.10 ($1.50–$3.00) | renew 2/3, search 3/3, check-limit 1/3 | x.json |",
    );
  });

  it("is null when no run is valid", () => {
    expect(aggregate([run([], { invalid: "API" }), run([], { invalid: "API" })])).toBeNull();
  });
});
