// `rig usage mission`: the parsed --since and --mission ARRIVE at the route, --json is verbatim, and the human
// render names each seat, role and the overhead.
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import http from "node:http";
import { usageCommand } from "../src/commands/usage.js";
import { DaemonClient } from "../src/client.js";
import { STATE_FILE, type LifecycleDeps, type DaemonState } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";

function runningDeps(port: number): StatusDeps {
  const state: DaemonState = { pid: 123, port, db: "test.sqlite", startedAt: "2026-03-26T00:00:00Z" };
  const lifecycleDeps: LifecycleDeps = {
    spawn: vi.fn(() => ({ pid: 1, unref: vi.fn() }) as never),
    fetch: vi.fn(async () => ({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(state) : null)),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn((p: string) => p === STATE_FILE),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => true),
  };
  return { lifecycleDeps, clientFactory: (baseUrl) => new DaemonClient(baseUrl) };
}

async function run(args: string[], deps: StatusDeps): Promise<{ logs: string[]; errors: string[]; exitCode: number | undefined }> {
  const logs: string[] = [];
  const errors: string[] = [];
  const origLog = console.log, origErr = console.error, origExit = process.exitCode;
  process.exitCode = undefined;
  console.log = (...a: unknown[]) => logs.push(a.join(" "));
  console.error = (...a: unknown[]) => errors.push(a.join(" "));
  try {
    await usageCommand(deps).parseAsync(["node", "rig", ...args]);
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
  const exitCode = process.exitCode;
  process.exitCode = origExit;
  return { logs, errors, exitCode };
}

const group = (calls: number, totalTokens: number, costUsd: number | null, seats: Array<[string, string, number, number]>, unpricedCalls = 0) => ({
  calls, totalTokens, costUsd, unpricedCalls, coldRewrites: 1, coldRewriteMeasurableCalls: calls,
  tokens: { freshInput: 10, cacheWrite: 20, cacheRead: 30, output: 5, inputUnsplit: 0 },
  bySeat: seats.map(([seat, role, n, tokens]) => ({ seat, role, calls: n, totalTokens: tokens, costUsd: null, unpricedCalls: 0, coldRewrites: 1, coldRewriteMeasurableCalls: n })),
  byRole: seats.map(([, role, n, tokens]) => ({ role, calls: n, totalTokens: tokens, costUsd: null, unpricedCalls: 0, shareOfTokens: tokens / totalTokens, shareOfCost: null })),
});
const MIXED = {
  ...{ since: null },
  missions: [{ mission: "M2", ...group(3, 90, 0.5, [["impl@r", "implementer", 3, 90]], 2) }],
  overhead: group(0, 0, null, []),
  total: group(3, 90, 0.5, [], 2),
  coverage: { piEntryCalls: 1, usageSampleCalls: 2, inputNotSplitSeats: ["lead@r"], notes: ["Input is not split by cache kind for Claude, Codex and every other non-Pi seat (here: lead@r)."] },
};
const PAYLOAD = {
  since: null,
  missions: [{ mission: "M1", ...group(3, 100, 0.6, [["impl@r", "implementer", 2, 60], ["rev@r", "reviewer", 1, 40]]) }],
  overhead: group(1, 10, null, [["lead@r", "lead", 1, 10]]),
  total: group(4, 110, null, []),
  coverage: { piEntryCalls: 4, usageSampleCalls: 0, inputNotSplitSeats: [] as string[], notes: ["Attribution is approximate."] },
};

describe("rig usage mission", () => {
  let server: http.Server;
  let port: number;
  const seen: string[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      seen.push(req.url ?? "");
      res.setHeader("content-type", "application/json");
      if ((req.url ?? "").includes("since=garbage")) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: 'invalid since "garbage"' }));
        return;
      }
      res.end(JSON.stringify((req.url ?? "").includes("mission=M2") ? MIXED : PAYLOAD));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    port = (server.address() as { port: number }).port;
  });
  afterAll(() => server.close());

  it("passes --mission and an absolute --since through, and --json is verbatim", async () => {
    seen.length = 0;
    const { logs, exitCode } = await run(["mission", "--since", "2026-11-01T00:00:00Z", "--mission", "M1", "--json"], runningDeps(port));
    expect(exitCode).toBeUndefined();
    expect(seen[0]).toContain("/api/telemetry/usage/mission");
    expect(seen[0]).toContain("since=2026-11-01T00%3A00%3A00Z");
    expect(seen[0]).toContain("mission=M1");
    expect(JSON.parse(logs.join("\n"))).toEqual(PAYLOAD);
  });

  it("turns a look-back like 2h into an absolute time", async () => {
    seen.length = 0;
    const before = Date.now();
    await run(["mission", "--since", "2h", "--json"], runningDeps(port));
    const since = Date.parse(new URL(`http://x${seen[0]}`).searchParams.get("since")!);
    expect(since).toBeGreaterThanOrEqual(before - 2 * 3_600_000 - 1000);
    expect(since).toBeLessThanOrEqual(Date.now() - 2 * 3_600_000 + 1000);
  });

  it("renders each mission with seats, role shares, the overhead and the notes", async () => {
    const { logs } = await run(["mission"], runningDeps(port));
    const out = logs.join("\n");
    expect(out).toContain("mission M1  3 calls, 100 tokens, $0.60");
    expect(out).toContain("seat impl@r (implementer)  2 calls, 60 tokens");
    expect(out).toContain("role reviewer  1 calls, 40 tokens (40%)");
    expect(out).toContain("overhead  1 calls, 10 tokens, cost unknown");
    expect(out).toContain("fresh input 10 / cache write 20 / cache read 30 / output 5");
    expect(out).toContain("cold rewrites 1/2");
    expect(out).toContain("note: Attribution is approximate.");
  });

  it("shows a priced partial sum with its unpriced calls, and says the input of other seats is not split", async () => {
    const { logs } = await run(["mission", "--mission", "M2"], runningDeps(port));
    const out = logs.join("\n");
    expect(out).toContain("mission M2  3 calls, 90 tokens, $0.50 priced (+2 unpriced calls)");
    expect(out).toContain("total  3 calls, 90 tokens, $0.50 priced (+2 unpriced calls)");
    expect(out).toContain("note: Input is not split by cache kind for Claude, Codex and every other non-Pi seat");
  });

  it("rejects a --since with no unit before any request", async () => {
    seen.length = 0;
    const { errors, exitCode } = await run(["mission", "--since", "2026"], runningDeps(port));
    expect(errors.join("\n")).toContain('invalid --since "2026"');
    expect(exitCode).toBe(1);
    expect(seen).toEqual([]);
  });

  it("reports a route error and sets the exit code", async () => {
    const { errors, exitCode } = await run(["mission", "--since", "garbage"], runningDeps(port));
    expect(errors.join("\n")).toContain('invalid since "garbage"');
    expect(exitCode).toBe(1);
  });
});
