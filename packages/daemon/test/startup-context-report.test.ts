import { describe, expect, it } from "vitest";
import { summarizeStartupContext } from "../src/domain/startup-context-report.js";

const source = (name: string, bytes: number) => ({ name, kind: name, bytes });

describe("startup source report (#26)", () => {
  it("sorts the three largest sources and totals the rest", () => {
    const r = summarizeStartupContext([source("common", 9000), source("worker", 2000), source("hook", 12000), source("tools", 1000)], null);
    expect(r.topSources.map(s => s.name)).toEqual(["hook", "common", "worker"]);
    expect(r.totalBytes).toBe(24000);
    expect(r.estimatedTokens).toBe(6000);
    expect(r.limitBytes).toBe(null);
    expect(r.overLimit).toBe(null);
    expect(r).not.toHaveProperty("trim");
  });

  it("flags a total over the byte limit and names the largest source to trim", () => {
    const sources = [source("a", 600), source("b", 500), source("c", 10)];
    expect(summarizeStartupContext(sources, 1000)).toMatchObject({ overLimit: true, trim: { source: "a", kind: "a", bytes: 600 } });
    const within = summarizeStartupContext(sources, 1110);
    expect(within.overLimit).toBe(false);
    expect(within).not.toHaveProperty("trim");
  });

  it("breaks a tie on size by name, and reports an empty seat as measured at zero", () => {
    expect(summarizeStartupContext([source("b", 5), source("a", 5)], null).topSources.map(s => s.name)).toEqual(["a", "b"]);
    expect(summarizeStartupContext([], 10)).toMatchObject({ totalBytes: 0, estimatedTokens: 0, overLimit: false });
  });
});
