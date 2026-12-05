import { afterAll, describe, it, expect, vi, beforeEach } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { QueueDeps } from "../src/commands/queue.js";
import { createProgram } from "../src/index.js";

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

describe("rig queue status-card", () => {
  let out: string[];
  let errors: string[];
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv("OPENRIG_SESSION_NAME", "lead@rig");
    out = [];
    errors = [];
    vi.spyOn(console, "log").mockImplementation((...args) => out.push(args.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...args) => errors.push(args.join(" ")));
    process.exitCode = undefined;
  });
  afterAll(() => { process.exitCode = initialExitCode; });
  const run = (deps: QueueDeps, ...args: string[]) => createProgram({ queueDeps: deps }).parseAsync(["node", "rig", "queue", "status-card", ...args]);

  it("sends the body read from a file for the named row", async () => {
    const dir = mkdtempSync(join(tmpdir(), "status-card-"));
    const file = join(dir, "card.md");
    writeFileSync(file, "Step 2 of 4\n");
    const { deps, posts } = makeDeps({ status: 200, data: { qitemId: "qitem-1", state: "post-queued" } });
    await run(deps, "qitem-1", "--body-file", file);
    expect(posts).toEqual([{ path: "/api/queue/status-card", body: { qitemId: "qitem-1", body: "Step 2 of 4\n" } }]);
    expect(out).toEqual(["Status card of qitem-1: post-queued"]);
  });

  it("sends clear to remove the note, and refuses clear with a body", async () => {
    const { deps, posts } = makeDeps({ status: 200, data: { qitemId: "qitem-1", state: "note-cleared" } });
    await run(deps, "qitem-1", "--clear");
    expect(posts).toEqual([{ path: "/api/queue/status-card", body: { qitemId: "qitem-1", clear: true } }]);
    expect(out).toEqual(["Status card of qitem-1: note-cleared"]);
    posts.length = 0;
    await run(deps, "qitem-1", "--clear", "--body", "x");
    expect(posts).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  it("sends nothing when no body is given", async () => {
    const { deps, posts } = makeDeps({ status: 200, data: {} });
    await run(deps, "qitem-1");
    expect(posts).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  it("fails with the daemon's error when the caller does not own the thread", async () => {
    const { deps } = makeDeps({ status: 403, data: { error: "not_thread_owner", message: "Only the seat that owns the thread can set its status card" } });
    await run(deps, "qitem-1", "--body", "x");
    expect(process.exitCode).toBe(1);
    expect([...out, ...errors].join("\n")).toContain("not_thread_owner");
  });
});
