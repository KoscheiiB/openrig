// #26: `rig ps --nodes --json` adds a Claude seat's start-up size from the daemon's startup report, and nothing else
// changes: a daemon without the report, a failed read and the human table all leave the seats as the nodes route gave them.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { psCommand } from "../src/commands/ps.js";
import { STATE_FILE } from "../src/daemon-lifecycle.js";

const RIGS = [{ rigId: "rA", rigName: "alpha", name: "alpha", status: "running" }];
const node = (logicalId: string, extra: Record<string, unknown> = {}) => ({ rigId: "rA", rigName: "alpha", logicalId, nodeId: `n-${logicalId}`, runtime: "claude-code",
  canonicalSessionName: `${logicalId}@alpha`, lifecycleState: "running", sessionStatus: "running", agentActivity: null, hasAssignedWork: false, pendingWorkCount: 0, ...extra });
const report = (logicalId: string) => ({ seat: { nodeId: `n-${logicalId}`, logicalId, rigName: "alpha" }, totalBytes: 1685, estimatedTokens: 422, limitBytes: 1000, overLimit: true,
  topSources: [{ name: "x", bytes: 900 }], sources: [], notes: [] });

let startupReport: { status: number; data: unknown };
let paths: string[];

function deps(): unknown {
  return {
    lifecycleDeps: { spawn: () => ({ pid: 1, unref() {} }), fetch: async () => ({ ok: true }), kill: () => true, readFile: (p: string) => (p === STATE_FILE ? JSON.stringify({ pid: 1, port: 1, db: "x", startedAt: "x" }) : null), writeFile() {}, removeFile() {}, exists: (p: string) => p === STATE_FILE, mkdirp() {}, openForAppend: () => 3, isProcessAlive: () => true },
    clientFactory: () => ({
      get: async (path: string) => {
        paths.push(path);
        if (path.startsWith("/api/ps")) return { status: 200, data: RIGS };
        if (path.startsWith("/api/seat/startup-report")) return startupReport;
        if (path.startsWith("/api/rigs/rA/nodes")) return { status: 200, data: [node("dev.impl"), node("dev.coder", { runtime: "codex" })] };
        return { status: 200, data: [] };
      },
    }),
  };
}

async function run(args: string[]): Promise<string> {
  const out: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => { out.push(a.join(" ")); };
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await psCommand(deps() as any).parseAsync(["node", "rig", ...args]);
    return out.join("\n");
  } finally { console.log = log; process.exitCode = undefined; }
}

describe("rig ps --nodes --json: start-up size", () => {
  let savedSession: string | undefined;
  beforeEach(() => {
    savedSession = process.env.OPENRIG_SESSION_NAME;
    delete process.env.OPENRIG_SESSION_NAME;
    paths = [];
    startupReport = { status: 200, data: { seats: [report("dev.impl")] } };
  });
  afterEach(() => { if (savedSession !== undefined) process.env.OPENRIG_SESSION_NAME = savedSession; });

  it("adds startupContext to a Claude seat the report covers, and not to another runtime's seat", async () => {
    const rows = JSON.parse(await run(["--nodes", "-A", "--json"])) as Array<Record<string, unknown>>;
    expect(rows.find((row) => row["logicalId"] === "dev.impl")?.["startupContext"]).toEqual({ totalBytes: 1685, estimatedTokens: 422, limitBytes: 1000, overLimit: true });
    expect(rows.find((row) => row["logicalId"] === "dev.coder")).not.toHaveProperty("startupContext");
  });

  it("asks the daemon only for the rigs it lists", async () => {
    await run(["--nodes", "-A", "--json"]);
    expect(paths.filter((path) => path.startsWith("/api/seat/startup-report"))).toEqual(["/api/seat/startup-report?rigs=rA"]);
  });

  it("is a field --fields can ask for", async () => {
    const { entries } = JSON.parse(await run(["--nodes", "-A", "--json", "--fields", "logicalId,startupContext"])) as { entries: Array<Record<string, unknown>> };
    expect(entries[0]).toEqual({ logicalId: "dev.impl", startupContext: { totalBytes: 1685, estimatedTokens: 422, limitBytes: 1000, overLimit: true } });
  });

  it("leaves the seats as they were when the daemon has no report, and never reads it for the human table", async () => {
    startupReport = { status: 404, data: { error: "not found" } };
    const rows = JSON.parse(await run(["--nodes", "-A", "--json"])) as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => !("startupContext" in row))).toBe(true);
    paths = [];
    await run(["--nodes", "-A"]);
    expect(paths.some((path) => path.startsWith("/api/seat/startup-report"))).toBe(false);
  });
});
