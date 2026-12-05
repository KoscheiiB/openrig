import { describe, expect, it } from "vitest";
import { summarizeStartupContext } from "../src/domain/startup-context-report.js";

const source = (name: string, bytes: number, tokens: number | null = null) => ({ name, kind: name, bytes, tokens });

describe("startup source report (#26)", () => {
  it("sorts the three largest sources and leaves tokens unknown while any is unmeasured", () => {
    const r = summarizeStartupContext([source("common", 9000, 2100), source("worker", 2000, 500), source("hook", 12000, 3100), source("tools", 1000)], null);
    expect(r.topSources.map(s => s.name)).toEqual(["hook", "common", "worker"]);
    expect(r.firstTurnTokens).toBe(null);
    expect(r.totalBytes).toBe(24000);
    expect(r.estimatedTokens).toBe(6000);
    expect(r.limitBytes).toBe(null);
    expect(r.overLimit).toBe(null);
    expect(r).not.toHaveProperty("trim");
  });

  it("sums fully measured tokens", () => {
    expect(summarizeStartupContext([source("hook", 100, 70), source("shared", 200, 50)], null).firstTurnTokens).toBe(120);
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
    expect(summarizeStartupContext([], 10)).toMatchObject({ totalBytes: 0, estimatedTokens: 0, firstTurnTokens: null, overLimit: false });
  });

  it("rejects empty source names, negative sizes, repeated names and invalid limits", () => {
    expect(() => summarizeStartupContext([source("", 1)], null)).toThrow();
    expect(() => summarizeStartupContext([source("a", -1)], null)).toThrow();
    expect(() => summarizeStartupContext([source("a", 1), source("a", 2)], null)).toThrow("duplicate startup source");
    expect(() => summarizeStartupContext([], 0)).toThrow();
    expect(() => summarizeStartupContext([], 1.5)).toThrow();
  });
});
