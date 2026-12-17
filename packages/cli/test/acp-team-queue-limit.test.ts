import { describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "../src/client.js";
import { daemonTeamQueue } from "../src/commands/acp.js";

describe("rig acp serve's team queue reads", () => {
  it("filters its own session and sent rows by tag in the daemon and asks for no more than the page cap", async () => {
    const paths: string[] = [];
    const client = { get: vi.fn(async (path: string) => { paths.push(path); return { status: 200, data: [] }; }) } as unknown as DaemonClient;
    const queue = daemonTeamQueue(client);
    await queue.sessionAsks("person@external", "s1");
    await queue.sent("caller@rig");
    const queries = paths.map((path) => new URLSearchParams(path.split("?")[1]));
    expect(queries.map((q) => q.get("tag"))).toEqual(["acp-session:s1", "acp-serve"]);
    for (const q of queries) expect(Number(q.get("limit"))).toBeLessThanOrEqual(1000);
  });
});
