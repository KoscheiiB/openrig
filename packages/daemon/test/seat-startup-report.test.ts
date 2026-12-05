import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { prepareSeatLaunchAdditions } from "../src/domain/seat-launch-additions.js";
import { seatSkillPaths } from "../src/domain/seat-skill-storage.js";
import { seatStartupReport as reportFor } from "../src/domain/seat-startup-report.js";
import type { NodeLaunchRecipe } from "../src/domain/types.js";

// #26: what a Claude seat loads at start, by source, measured when asked.

const roots: string[] = [];
const scratch = (name: string) => { const dir = mkdtempSync(join(tmpdir(), name)); roots.push(dir); return dir; };
const bytes = (n: number) => "x".repeat(n);
let saved: { home: string | undefined; claude: string | undefined };
beforeEach(() => {
  saved = { home: process.env["OPENRIG_HOME"], claude: process.env["CLAUDE_CONFIG_DIR"] };
  process.env["OPENRIG_HOME"] = scratch("startup-report-home-");
});
afterEach(() => {
  for (const [key, value] of [["OPENRIG_HOME", saved.home], ["CLAUDE_CONFIG_DIR", saved.claude]] as const) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const seatStartupReport = (db: ReturnType<typeof createFullTestDb>, nodeId: string, getRecipe: Parameters<typeof reportFor>[2]) => {
  const row = db.prepare("SELECT n.id AS nodeId, n.rig_id AS rigId, r.name AS rigName, n.logical_id AS logicalId, n.runtime AS runtime FROM nodes n JOIN rigs r ON r.id = n.rig_id WHERE n.id = ?").get(nodeId) as Parameters<typeof reportFor>[1];
  return reportFor(db, row, getRecipe);
};

const recipe = (spec: Record<string, unknown>): NodeLaunchRecipe => ({ version: 1, rigRoot: "/spec", rigSpec: { version: "0.2", name: "r", edges: [], pods: [{ id: "dev", label: "Dev", edges: [], members: [{ id: "impl" }] }], ...spec } as never });

function seat(runtime = "claude-code") {
  const outside = scratch("startup-report-outside-");
  const repo = join(outside, "repo");
  const cwd = join(repo, "packages", "app");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(join(repo, ".claude"), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(outside, "CLAUDE.md"), bytes(7000));
  writeFileSync(join(repo, "CLAUDE.md"), bytes(900));
  writeFileSync(join(repo, ".claude", "CLAUDE.md"), bytes(40));
  writeFileSync(join(cwd, "CLAUDE.local.md"), bytes(30));
  const configDir = join(outside, "claude-home");
  mkdirSync(configDir);
  writeFileSync(join(configDir, "CLAUDE.md"), bytes(50));
  process.env["CLAUDE_CONFIG_DIR"] = configDir;
  const db = createFullTestDb();
  const rigRepo = new RigRepository(db);
  const rig = rigRepo.createRig("report");
  const node = rigRepo.addNode(rig.id, "dev.impl", { runtime, cwd });
  return { db, rig, node, outside, cwd };
}

describe("a Claude seat's startup report", () => {
  it("measures each source, names the largest three and flags a seat over its limit with the source to trim", () => {
    const { db, rig, node, outside } = seat();
    const src = join(outside, "src");
    mkdirSync(src);
    writeFileSync(join(src, "shared.md"), bytes(100));
    writeFileSync(join(src, "pod.md"), bytes(200));
    writeFileSync(join(src, "own.md"), bytes(300));
    const prepared = prepareSeatLaunchAdditions(seatSkillPaths({ rigId: rig.id, logicalId: "dev.impl", runtime: "claude-code" }), {
      guidanceFiles: [{ kind: "shared_guidance", ref: "g/shared.md", file: join(src, "shared.md") }, { kind: "pod_guidance", ref: "g/pod.md", file: join(src, "pod.md") }],
      appendSystemPromptFile: join(src, "own.md"), appendSystemPromptRef: "own.md",
    });
    expect(prepared.ok).toBe(true);
    writeFileSync(join(src, "brief.md"), bytes(60));
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', ?, ?, 'claude-code')").run(node.id,
      JSON.stringify([{ path: "brief.md", absolutePath: join(src, "brief.md"), deliveryHint: "send_text" }, { path: "role.md", absolutePath: join(src, "own.md"), deliveryHint: "guidance_merge" }]),
      JSON.stringify([{ type: "send_text", value: "hello", appliesOn: ["fresh_start"] }, { type: "send_text", value: "restore only", appliesOn: ["restore"] }]));

    const result = seatStartupReport(db, node.id, () => recipe({ startupContextLimitBytes: 1500 }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { report } = result;
    expect(Object.fromEntries(report.sources.map((s) => [s.name, s.bytes]))).toEqual({
      "shared_guidance: g/shared.md": 100, "pod_guidance: g/pod.md": 200, "append_system_prompt_file: own.md": 300,
      "project_claude_md: ../../../CLAUDE.md": 7000, "project_claude_md: ../../CLAUDE.md": 900, "project_claude_md: ../../.claude/CLAUDE.md": 40, "project_claude_md: CLAUDE.local.md": 30,
      user_claude_md: 50, "startup_file: brief.md": 60, startup_text: 5,
    });
    expect(report.totalBytes).toBe(8685);
    expect(report.topSources.map((s) => s.name)).toEqual(["project_claude_md: ../../../CLAUDE.md", "project_claude_md: ../../CLAUDE.md", "append_system_prompt_file: own.md"]);
    expect(report).not.toHaveProperty("firstTurnTokens");
    expect(report.estimatedTokens).toBe(Math.ceil(8685 / 4));
    expect(report.estimate).toContain("estimate");
    expect(report).toMatchObject({ limitBytes: 1500, overLimit: true, trim: { source: "project_claude_md: ../../../CLAUDE.md", bytes: 7000 } });
    db.close();
  });

  it("a member's limit replaces the rig's, and no limit reports none", () => {
    const { db, node } = seat();
    const member = (limit?: number) => ({ id: "impl", ...(limit === undefined ? {} : { startupContextLimitBytes: limit }) });
    const pods = (limit?: number) => [{ id: "dev", label: "Dev", edges: [], members: [member(limit)] }];
    const run = (spec: Record<string, unknown>) => { const r = seatStartupReport(db, node.id, () => recipe(spec)); if (!r.ok) throw new Error(r.message); return r.report; };
    expect(run({ startupContextLimitBytes: 10, pods: pods(100000) })).toMatchObject({ limitBytes: 100000, overLimit: false });
    expect(run({ startupContextLimitBytes: 100000, pods: pods(10) })).toMatchObject({ limitBytes: 10, overLimit: true });
    expect(run({})).toMatchObject({ limitBytes: null, overLimit: null });
    expect(seatStartupReport(db, node.id, () => null)).toMatchObject({ ok: true, report: { limitBytes: null } });
    db.close();
  });

  it("a seat with no guidance or additions reports only what Claude reads on its own, and says what isn't measured", () => {
    const { db, node } = seat();
    const result = seatStartupReport(db, node.id, () => null);
    if (!result.ok) throw new Error(result.message);
    expect(result.report.sources.map((s) => s.kind)).toEqual(["project_claude_md", "project_claude_md", "project_claude_md", "project_claude_md", "user_claude_md"]);
    expect(result.report.notMeasured).toContain("auto memory");
    expect(result.report.notMeasured).toContain("hook output");
    expect(result.report.notes.join(" ")).toContain("no saved startup context");
    db.close();
  });

  it("counts the user-level CLAUDE.md once when the walk up from the seat's folder reaches the config folder", () => {
    const { db, node, outside } = seat();
    mkdirSync(join(outside, ".claude"));
    writeFileSync(join(outside, ".claude", "CLAUDE.md"), bytes(77));
    process.env["CLAUDE_CONFIG_DIR"] = join(outside, ".claude");
    const result = seatStartupReport(db, node.id, () => null);
    if (!result.ok) throw new Error(result.message);
    expect(result.report.sources.filter((s) => s.bytes === 77).map((s) => s.name)).toEqual(["user_claude_md"]);
    db.close();
  });

  it("refuses a seat that isn't a Claude Code seat", () => {
    const { db, node } = seat("codex");
    expect(seatStartupReport(db, node.id, () => null)).toMatchObject({ ok: false, code: "startup_report_unsupported" });
    db.close();
  });
});

describe("the startup report routes", () => {
  it("answers for one seat, for every Claude seat, and refuses a seat that isn't one", async () => {
    const outside = scratch("startup-report-route-");
    const cwd = join(outside, "work");
    mkdirSync(cwd);
    writeFileSync(join(cwd, "CLAUDE.md"), bytes(12));
    process.env["CLAUDE_CONFIG_DIR"] = join(outside, "none");
    const db = createFullTestDb();
    const setup = createTestApp(db);
    const rig = setup.rigRepo.createRig("routes");
    setup.rigRepo.addNode(rig.id, "dev.impl", { runtime: "claude-code", cwd });
    setup.rigRepo.addNode(rig.id, "dev.coder", { runtime: "codex", cwd });
    const badSpec = { version: "0.2", name: "routes", edges: [], startupContextLimitBytes: 0, pods: [{ id: "dev", label: "Dev", edges: [], members: [{ id: "bad", agentRef: "local:a", profile: "default", runtime: "claude-code", cwd }] }] };
    setup.rigRepo.addNode(rig.id, "dev.bad", { runtime: "claude-code", cwd, launchRecipe: { version: 1, rigRoot: "/spec", rigSpec: badSpec as never } });

    const one = await setup.app.request("/api/seat/startup-report/dev.impl");
    expect(one.status).toBe(200);
    const oneBody = await one.json();
    expect(oneBody).toMatchObject({ ok: true, report: { seat: { logicalId: "dev.impl", rigName: "routes" }, totalBytes: 12, estimatedTokens: 3 } });
    expect(oneBody).not.toHaveProperty("seat");
    const all = await setup.app.request("/api/seat/startup-report");
    expect(all.status).toBe(200);
    expect((await all.json() as { seats: Array<{ seat: { logicalId: string } }> }).seats.map((r) => r.seat.logicalId).sort()).toEqual(["dev.bad", "dev.impl"]);
    const other = setup.rigRepo.createRig("other");
    setup.rigRepo.addNode(other.id, "dev.else", { runtime: "claude-code", cwd });
    const only = await setup.app.request(`/api/seat/startup-report?rigs=${other.id}`);
    expect((await only.json() as { seats: Array<{ seat: { logicalId: string } }> }).seats.map((r) => r.seat.logicalId)).toEqual(["dev.else"]);
    expect(await (await setup.app.request("/api/seat/startup-report/dev.bad")).json()).toMatchObject({ ok: true, report: { limitBytes: null, overLimit: null } });
    const refused = await setup.app.request("/api/seat/startup-report/dev.coder");
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ ok: false, code: "startup_report_unsupported" });
    expect((await setup.app.request("/api/seat/startup-report/dev.nobody")).status).toBe(404);
    db.close();
  });
});
