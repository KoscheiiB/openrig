// `rig brake`: the rig name resolves to its id, --reason and --until ARRIVE at the route, and the text says what is
// held and for how long. The queue whoami notice is what a freshly launched seat reads.
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import http from "node:http";
import { brakeCommand, resolveUntil } from "../src/commands/brake.js";
import { printBrakeNotice } from "../src/commands/queue.js";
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
    await brakeCommand(deps).parseAsync(["node", "rig", ...args]);
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
  const exitCode = process.exitCode;
  process.exitCode = origExit;
  return { logs, errors, exitCode };
}

const held = { id: 1, reason: "allowance low", startedAt: "2026-12-01T10:00:00.000Z", untilAt: null, endedAt: null, endedBy: null, heldSeconds: 120 };
const ended = { ...held, endedAt: "2026-12-01T12:00:00.000Z", endedBy: "off", heldSeconds: 7200 };

describe("rig brake", () => {
  let server: http.Server;
  let port: number;
  const seen: Array<{ method: string; url: string; body: string }> = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        seen.push({ method: req.method ?? "", url: req.url ?? "", body });
        res.setHeader("content-type", "application/json");
        const url = req.url ?? "";
        if (url.startsWith("/api/rigs/summary")) return void res.end(JSON.stringify([{ id: "rig-1", name: "alpha", archivedAt: null }]));
        if (url.startsWith("/api/rigs/missing/")) { res.statusCode = 404; return void res.end(JSON.stringify({ error: "rig_not_found" })); }
        if (url.endsWith("/brake/off")) return void res.end(JSON.stringify({ rigId: "rig-1", active: false, brake: null, history: [ended], ended: true }));
        if (req.method === "POST") return void res.end(JSON.stringify({ rigId: "rig-1", active: true, brake: held, history: [held], fresh: !body.includes("already-on") }));
        res.end(JSON.stringify({ rigId: "rig-1", active: true, brake: held, history: [held, ended] }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    port = (server.address() as { port: number }).port;
  });
  afterAll(() => server.close());

  it("on resolves the rig name and sends the reason and an absolute until time", async () => {
    seen.length = 0;
    const before = Date.now();
    const { logs, exitCode } = await run(["on", "alpha", "--reason", "allowance low", "--until", "2h"], runningDeps(port));
    expect(exitCode).toBeUndefined();
    const post = seen.find((r) => r.method === "POST")!;
    expect(post.url).toBe("/api/rigs/rig-1/brake");
    const sent = JSON.parse(post.body) as { reason: string; until: string };
    expect(sent.reason).toBe("allowance low");
    expect(Date.parse(sent.until)).toBeGreaterThanOrEqual(before + 2 * 3_600_000 - 1000);
    expect(logs.join("\n")).toContain("Brake on for rig alpha: allowance low");
    expect(logs.join("\n")).toContain("rig brake off alpha");
  });

  it("says the reason only was updated when the brake was already on", async () => {
    const { logs } = await run(["on", "alpha", "--reason", "already-on"], runningDeps(port));
    expect(logs.join("\n")).toContain("Brake already on; reason updated");
  });

  it("on without --until sends none", async () => {
    seen.length = 0;
    await run(["on", "alpha", "--reason", "hold"], runningDeps(port));
    expect(JSON.parse(seen.find((r) => r.method === "POST")!.body)).toEqual({ reason: "hold" });
  });

  it("rejects an until time that is neither a time nor a span before any request", async () => {
    seen.length = 0;
    const { errors, exitCode } = await run(["on", "alpha", "--reason", "x", "--until", "soonish"], runningDeps(port));
    expect(errors.join("\n")).toContain('invalid --until "soonish"');
    expect(exitCode).toBe(1);
    expect(seen).toEqual([]);
  });

  it("off says how long the work was held and that each seat is woken once", async () => {
    const { logs } = await run(["off", "alpha"], runningDeps(port));
    expect(logs.join("\n")).toContain("Brake off for rig alpha after 2.0h");
    expect(logs.join("\n")).toContain("woken once");
  });

  it("status lists the earlier brakes with how long they held", async () => {
    const { logs } = await run(["status", "alpha"], runningDeps(port));
    const out = logs.join("\n");
    expect(out).toContain("Brake on for rig alpha: allowance low");
    expect(out).toContain("ended 2026-12-01T12:00:00.000Z (off)  held 2.0h");
  });

  it("--json is the route payload verbatim", async () => {
    const { logs } = await run(["off", "alpha", "--json"], runningDeps(port));
    expect(JSON.parse(logs.join("\n"))).toMatchObject({ ended: true });
  });

  it("reports an unknown rig", async () => {
    const { errors, exitCode } = await run(["off", "missing"], runningDeps(port));
    expect(errors.join("\n")).toContain("missing");
    expect(exitCode).toBe(1);
  });
});

describe("resolveUntil", () => {
  it("takes a span from now or an ISO time, and nothing else", () => {
    expect(resolveUntil("90m", Date.parse("2026-12-01T10:00:00Z"))).toBe("2026-12-01T11:30:00.000Z");
    expect(resolveUntil("2026-12-02T08:00:00Z")).toBe("2026-12-02T08:00:00.000Z");
    expect(resolveUntil("tomorrow-ish")).toBeNull();
    expect(resolveUntil("2026")).toBeNull();
    expect(resolveUntil("1.5")).toBeNull();
  });
});

describe("queue whoami brake notice", () => {
  it("names the reason and says no work is nudged; says nothing without a brake", () => {
    const errors: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => errors.push(a.join(" "));
    try {
      printBrakeNotice({ pending: 1 });
      expect(errors).toEqual([]);
      printBrakeNotice({ brake: { rigId: "rig-1", reason: "allowance low", untilAt: null } });
    } finally {
      console.error = orig;
    }
    expect(errors.join("\n")).toContain("This rig is on brake: allowance low.");
    expect(errors.join("\n")).toContain("No new work is nudged to you");
  });
});
