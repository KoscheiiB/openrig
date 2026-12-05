import { afterAll, describe, it, expect, vi, beforeEach } from "vitest";
import type { QueueDeps } from "../src/commands/queue.js";
import { createProgram } from "../src/index.js";

// `rig queue thread delegate`: what it sends, and what the person reads back.
vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return {
    ...actual,
    getDaemonStatus: vi.fn(async () => ({ state: "running", healthy: true, pid: 1234, port: 7433 })),
    getDaemonUrl: vi.fn(() => "http://localhost:7433"),
  };
});

function makeDeps(response: { status: number; data: unknown }) {
  const posts: Array<{ path: string; body: unknown }> = [];
  const deps = {
    lifecycleDeps: {} as QueueDeps["lifecycleDeps"],
    clientFactory: () => ({
      post: vi.fn(async (urlPath: string, body: unknown) => { posts.push({ path: urlPath, body }); return response; }),
      get: vi.fn(async () => ({ status: 200, data: {} })),
    }) as unknown as ReturnType<QueueDeps["clientFactory"]>,
  } as QueueDeps;
  return { deps, posts };
}

const initialExitCode = process.exitCode;

describe("rig queue thread delegate", () => {
  let out: string[];
  let errors: string[];
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv("OPENRIG_SESSION_NAME", "desk@rig");
    out = [];
    errors = [];
    vi.spyOn(console, "log").mockImplementation((...args) => out.push(args.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...args) => errors.push(args.join(" ")));
    process.exitCode = undefined;
  });
  afterAll(() => { process.exitCode = initialExitCode; });
  const run = (deps: QueueDeps, ...args: string[]) => createProgram({ queueDeps: deps }).parseAsync(["node", "rig", "queue", "thread", "delegate", ...args]);

  it("sends the row and the seat, and says which row to reply to", async () => {
    const { deps, posts } = makeDeps({ status: 200, data: { qitemId: "qitem-1", seat: "helper@rig", threadTs: "1.1", alreadyDelegated: false } });
    await run(deps, "qitem-1", "--to", "helper@rig");
    expect(posts).toEqual([{ path: "/api/queue/thread/delegate", body: { qitemId: "qitem-1", to: "helper@rig" } }]);
    expect(out).toEqual(["Delegated: helper@rig may post updates into the thread of qitem-1 (--reply-to qitem-1)"]);
  });

  it("says when the seat already had the delegation", async () => {
    const { deps } = makeDeps({ status: 200, data: { qitemId: "qitem-1", seat: "helper@rig", alreadyDelegated: true } });
    await run(deps, "qitem-1", "--to", "helper@rig");
    expect(out[0]).toMatch(/^Already delegated/);
  });

  it("fails with the daemon's error when the caller does not own the thread", async () => {
    const { deps } = makeDeps({ status: 403, data: { error: "not_thread_owner", message: "Only the seat that owns the thread can delegate it" } });
    await run(deps, "qitem-1", "--to", "helper@rig");
    expect(process.exitCode).toBe(1);
    expect([...out, ...errors].join("\n")).toContain("not_thread_owner");
  });
});

describe("rig queue thread undelegate", () => {
  let out: string[];
  let errors: string[];
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv("OPENRIG_SESSION_NAME", "desk@rig");
    out = [];
    errors = [];
    vi.spyOn(console, "log").mockImplementation((...args) => out.push(args.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...args) => errors.push(args.join(" ")));
    process.exitCode = undefined;
  });
  afterAll(() => { process.exitCode = initialExitCode; });
  const run = (deps: QueueDeps, ...args: string[]) => createProgram({ queueDeps: deps }).parseAsync(["node", "rig", "queue", "thread", "undelegate", ...args]);

  it("sends the row and the seat to take back", async () => {
    const { deps, posts } = makeDeps({ status: 200, data: { qitemId: "qitem-1", seat: "helper@rig", alreadyRevoked: false } });
    await run(deps, "qitem-1", "--from", "helper@rig");
    expect(posts).toEqual([{ path: "/api/queue/thread/undelegate", body: { qitemId: "qitem-1", from: "helper@rig" } }]);
    expect(out).toEqual(["Revoked: helper@rig may no longer post updates into the thread of qitem-1"]);
  });

  it("says when the seat held no delegation", async () => {
    const { deps } = makeDeps({ status: 200, data: { qitemId: "qitem-1", seat: "helper@rig", alreadyRevoked: true } });
    await run(deps, "qitem-1", "--from", "helper@rig");
    expect(out[0]).toMatch(/^Already revoked/);
  });

  it("fails with the daemon's error when the caller does not own the thread", async () => {
    const { deps } = makeDeps({ status: 403, data: { error: "not_thread_owner", message: "Only the seat that owns the thread can revoke it" } });
    await run(deps, "qitem-1", "--from", "helper@rig");
    expect(process.exitCode).toBe(1);
    expect([...out, ...errors].join("\n")).toContain("not_thread_owner");
  });
});
