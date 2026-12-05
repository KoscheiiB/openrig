import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { StartupOrchestrator } from "../src/domain/startup-orchestrator.js";
import { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import { AppliedLaunchObservationStore } from "../src/domain/applied-launch-observation-store.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { observeClaudePaneProcess } from "../src/domain/native-process-lineage.js";
import { operationalLaunchArgs, claudeCredentialDenyRules, seatCredentialLocations } from "../src/adapters/kernel-authority.js";
import { shellQuote } from "../src/adapters/shell-quote.js";
import type { NodeBinding, RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

const dbs: ReturnType<typeof createFullTestDb>[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); vi.unstubAllEnvs(); });
function fixture(runtime: string, name = "kernel") {
  vi.stubEnv("OPENRIG_YOLO", "0");
  const db = createFullTestDb(); dbs.push(db);
  const rigRepo = new RigRepository(db), rig = rigRepo.createRig(name);
  const node = rigRepo.addNode(rig.id, "operator.agent", { runtime, cwd: "/inert/kernel" });
  const store = new NativePermissionStore(db), registry = new SessionRegistry(db);
  const session = registry.registerSession(node.id, "operator.agent@kernel");
  const binding = { id: "binding", nodeId: node.id, cwd: "/inert/kernel", tmuxSession: session.sessionName,
    launchPosture: "floor" } as NodeBinding;
  return { db, rigRepo, rig, node, store, registry, session, binding };
}
function transport() {
  const send = vi.fn(async () => ({ ok: false as const, message: "inert transport: no native execution" }));
  const tmux = { sendShellCommand: send, sendText: send } as unknown as TmuxAdapter;
  const fsOps = { readFile: () => { throw new Error("missing"); }, exists: () => false,
    writeFile: vi.fn(() => { throw new Error("unexpected permission write"); }), mkdirp: vi.fn(), copyFile: vi.fn() };
  return { send, tmux, fsOps };
}
function assertGrant(command: string, runtime: string) {
  if (runtime === "claude-code") {
    expect(command).toContain("--permission-mode acceptEdits");
    expect(command).toContain("Bash(rig:*)"); expect(command).toContain("Bash(tmux:*)");
    expect(command).toContain('"Skill"'); expect(command).not.toContain("--dangerously-skip-permissions");
    expect(command).not.toContain("skipDangerousModePermissionPrompt");
    const args = operationalLaunchArgs("claude-code", { kernelAuthority: true });
    expect(command).toContain(args.map(arg => ` ${shellQuote(arg)}`).join(""));
    const settings = JSON.parse(args[1]);
    expect(Object.keys(settings)).toEqual(["permissions", "hooks"]);
    expect(Object.keys(settings.permissions)).toEqual(["allow", "deny"]); // no reset of user ask
    expect(settings.permissions.deny).toEqual(claudeCredentialDenyRules());
    expect(settings.permissions.allow).toEqual(expect.arrayContaining([
      "Read(~/**)", "WebFetch", "Bash(claude auth status:*)", "Bash(codex login status:*)",
      "Bash(command -v:*)", "Bash(python3:*)", "Bash(cd:*)", "Bash(sort:*)", "Bash(wc:*)",
    ]));
    expect(settings.permissions.allow).not.toContain("Bash");
    expect(settings.hooks.PreToolUse[0].matcher).toBe("Bash");
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toContain("claude-team-permissions.cjs");
  } else {
    expect(command).toContain("-s danger-full-access -a never");
    expect(command).toContain("notice.hide_full_access_warning=true");
    expect(command).toContain("notice.hide_gpt5_1_migration_prompt=true");
  }
}
const modes = ["fresh", "resume", "fork"] as const;
const variants = ["rig.yaml", "rig-claude-only.yaml", "rig-codex-only.yaml"];
describe("kernel operational launch default", () => {
  for (const variant of variants) for (const mode of modes) {
    it(`${variant} ${mode}: all shipped agent seats reach the real command builder without shared permission writes`, async () => {
      const spec = parse(readFileSync(join(__dirname, "../specs/rigs/launch/kernel", variant), "utf8"));
      for (const pod of spec.pods) for (const member of pod.members) {
        if (member.runtime === "terminal") continue;
        const f = fixture(member.runtime, spec.name), t = transport();
        const b = f.store.apply(f.binding, member.runtime);
        const adapter = member.runtime === "claude-code" ? new ClaudeCodeAdapter(t) : new CodexRuntimeAdapter(t);
        await adapter.launchHarness(b, { name: "seat", ...(mode === "resume" ? { resumeToken: "original" } : {}),
          ...(mode === "fork" ? { forkSource: { kind: "native_id" as const, value: "original" } } : {}) });
        assertGrant(t.send.mock.calls[0]![1], member.runtime);
        expect(b.kernelAuthority).toBe(true);
        expect(f.store.resolve(f.node.id, member.runtime).source).toBe("kernel_default");
        expect(t.fsOps.writeFile).not.toHaveBeenCalled();
      }
    });
  }
  it.each(["codex", "claude-code"])("%s other rigs with kernel-like cwd/pane keep the floor, even with a stale marker", async runtime => {
    const f = fixture(runtime, "project"), t = transport();
    const b = f.store.apply({ ...f.binding, kernelAuthority: true }, runtime);
    expect(b.kernelAuthority).toBe(false); expect(b.launchPosture).toBe("floor");
    const adapter = runtime === "codex" ? new CodexRuntimeAdapter(t) : new ClaudeCodeAdapter(t);
    await adapter.launchHarness(b, { name: "seat" }); const cmd = t.send.mock.calls[0]![1];
    if (runtime === "claude-code") {
      expect(cmd).toContain("claude-team-permissions.cjs");
      expect(cmd).not.toContain("Bash(tmux:*)");
    }
    expect(cmd).not.toContain("notice.");
    expect(cmd).toContain(runtime === "codex" ? "-s workspace-write" : "--permission-mode acceptEdits");
  });
  it.each(["codex", "claude-code"])("%s explicit choices and authored policies precede the default", runtime => {
    const f = fixture(runtime);
    f.store.write(f.node.id, { runtime: runtime as "codex" | "claude-code", mode: runtime === "codex" ? "floor" : "plan" }, "operator", "deliberate choice");
    expect(f.store.apply(f.binding, runtime).kernelAuthority).toBe(false);
    expect(f.store.resolve(f.node.id, runtime).source).toBe("explicit");
    f.store.write(f.node.id, null, "operator", "inherit");
    f.rigRepo.setRigPermissionPolicy(f.rig.id, "builtin:locked");
    expect(f.store.apply(f.binding, runtime).kernelAuthority).toBe(false);
    f.rigRepo.setRigPermissionPolicy(f.rig.id, null);
    f.db.prepare("UPDATE nodes SET permission_policy='builtin:locked' WHERE id=?").run(f.node.id);
    expect(f.store.apply(f.binding, runtime).kernelAuthority).toBe(false);
    f.db.prepare("UPDATE nodes SET permission_policy=NULL WHERE id=?").run(f.node.id);
    expect(f.store.apply(f.binding, runtime).kernelAuthority).toBe(true);
  });
  it.each(["claude-code", "codex"])("%s unavailable kernel lookup keeps the floor without a kernel grant", runtime => {
    const f = fixture(runtime);
    const prepare = f.db.prepare.bind(f.db);
    const lookup = vi.spyOn(f.db, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("SELECT r.name")) throw new Error("kernel metadata unavailable");
      return prepare(sql);
    });
    try {
      expect(f.store.apply(f.binding, runtime)).toMatchObject({ kernelAuthority: false, launchPosture: "floor" });
      expect(f.store.resolve(f.node.id, runtime)).toMatchObject({ source: "system_default", launchPosture: "floor" });
    } finally { lookup.mockRestore(); }
  });
  it("named Codex profiles remain selected and terminal/Pi never receive a kernel native grant", () => {
    const f = fixture("codex");
    f.db.prepare("UPDATE nodes SET codex_config_profile='operator-choice' WHERE id=?").run(f.node.id);
    expect(f.store.apply(f.binding, "codex").kernelAuthority).toBe(false);
    for (const runtime of ["terminal", "pi"]) expect(f.store.apply(f.binding, runtime).kernelAuthority).toBe(false);
  });
  for (const runtime of ["claude-code", "codex"]) for (const mode of modes) {
    it(`${runtime} startup recomputes the kernel default on ${mode}`, async () => {
      const f = fixture(runtime);
      const launchHarness = vi.fn(async () => ({ ok: false as const, error: "inert boundary" }));
      const adapter = { runtime, project: async () => ({ projected: [], skipped: [], failed: [] }),
        deliverStartup: async () => ({ delivered: [], failed: [] }), launchHarness } as unknown as RuntimeAdapter;
      const orchestrator = new StartupOrchestrator({ db: f.db, sessionRegistry: f.registry, eventBus: new EventBus(f.db), tmuxAdapter: {} as TmuxAdapter });
      await orchestrator.startNode({ rigId: f.rig.id, nodeId: f.node.id, sessionId: f.session.id,
        binding: { ...f.binding, kernelAuthority: false }, adapter, plan: { entries: [] } as never,
        resolvedStartupFiles: [], startupActions: [], isRestore: mode === "resume",
        ...(mode === "resume" ? { resumeToken: "retained", resumeType: runtime === "codex" ? "codex_id" : "claude_id" } : {}),
        ...(mode === "fork" ? { forkSource: { kind: "native_id" as const, value: "parent" } } : {}) });
      expect(launchHarness).toHaveBeenCalledWith(expect.objectContaining({ kernelAuthority: true,
        launchPosture: runtime === "codex" ? "full_bypass" : "floor" }), expect.anything());
    });
  }
  it.each(["codex", "claude-code"])("legacy restore threads %s kernel choice into the real resume adapter", async runtime => {
    const f = fixture(runtime), t = transport();
    const actual = runtime === "codex" ? new CodexResumeAdapter(t.tmux) : new ClaudeResumeAdapter(t.tmux);
    const resume = vi.fn((...args: unknown[]) => (actual.resume as (...args: unknown[]) => unknown)(...args));
    const ctx = { db: f.db, rigRepo: f.rigRepo, sessionRegistry: f.registry, appliedLaunchStore: new AppliedLaunchObservationStore(f.db),
      claudeResume: { canResume: () => runtime === "claude-code", resume }, codexResume: { canResume: () => runtime === "codex", resume } };
    await (RestoreOrchestrator.prototype as any).attemptResume.call(ctx, f.node.id, "seat", runtime === "codex" ? "codex_id" : "claude_id", "original", "/inert", null, "model", "floor");
    assertGrant(t.send.mock.calls[0]![1], runtime);
  });
  it.each(["--settings", "--settings --unknown"])("strict identity rejects malformed settings value: %s", async settings => {
    const row = { pid: 10, ppid: 1, pgid: 10, tpgid: 10, executableName: "claude", startedAt: "start",
      command: `claude --session-id native-id ${settings}` };
    expect(await observeClaudePaneProcess({ target: "seat", tmux: { getPanePid: async () => 10 },
      expectedToken: "native-id", listProcesses: async () => [row] })).toBeNull();
  });
  it("launch-only settings do not obscure exact Claude process identity; unrelated args still fail", async () => {
    const root = { pid: 10, ppid: 1, pgid: 10, tpgid: 10, executableName: "claude", startedAt: "start" };
    const input = { target: "seat", tmux: { getPanePid: async () => 10 }, expectedToken: "native-id" };
    for (const settings of ['--settings \'{"permissions":{"allow":["Bash(rig:*)"]}}\'', "--settings=/inert/settings.json"]) {
      const command = `claude --permission-mode acceptEdits ${settings} --session-id native-id`;
      expect(await observeClaudePaneProcess({ ...input, listProcesses: async () => [{ ...root, command }] })).not.toBeNull();
      expect(await observeClaudePaneProcess({ ...input, listProcesses: async () => [{ ...root, command: command + " --unknown" }] })).toBeNull();
      expect(await observeClaudePaneProcess({ ...input, expectedToken: "other", listProcesses: async () => [{ ...root, command }] })).toBeNull();
    }
  });
});

describe("credential deny rules", () => {
  const settingsOf = (choice: Parameters<typeof operationalLaunchArgs>[1]) => {
    const args = operationalLaunchArgs("claude-code", choice);
    return JSON.parse(args[args.indexOf("--settings") + 1]!);
  };
  it("covers the user-level settings and credential files for file tools and shell reads, in every home spelling", () => {
    const rules = claudeCredentialDenyRules([], { home: "/home/seat" });
    for (const file of [".claude/settings.json", ".claude/settings.local.json", ".claude/.credentials.json", ".claude.json"]) {
      expect(rules).toContain(`Read(~/${file})`);
      for (const home of ["~", "$HOME", "${HOME}", '"$HOME"', '"${HOME}"', "/home/seat"]) expect(rules).toContain(`Bash(*${home}/${file}*)`);
    }
    expect(rules).toHaveLength(28);
  });
  it("names the files of a seat whose Claude config folder is not the default, and its recorded token files", () => {
    const where = seatCredentialLocations("/accounts/work", "/tokens/work.token");
    const rules = claudeCredentialDenyRules([], { ...where, home: "/home/seat" });
    for (const file of [".credentials.json", ".claude.json", "settings.json", "settings.local.json"]) {
      expect(rules).toContain(`Read(//accounts/work/${file})`);
      expect(rules).toContain(`Bash(*/accounts/work/${file}*)`);
    }
    expect(rules).toContain("Read(//tokens/work.token)");
    expect(rules).toContain("Bash(*/tokens/work.token*)");
    expect(rules).toHaveLength(28 + 8 + 2);
  });
  it("names a seat's own HOME spelling when it has one", () => {
    const rules = claudeCredentialDenyRules([], seatCredentialLocations(undefined, undefined, "/homes/seat"));
    expect(rules).toContain("Bash(*/homes/seat/.claude/settings.json*)");
    expect(rules).not.toContain(`Bash(*${os.homedir()}/.claude/settings.json*)`);
  });
  it("adds nothing for a config folder that is the default one", () => {
    const rules = claudeCredentialDenyRules([], { ...seatCredentialLocations("/home/seat/.claude"), home: "/home/seat" });
    expect(rules).toEqual(claudeCredentialDenyRules([], { home: "/home/seat" }));
  });
  it("puts a launch's config folder and token file into its --settings", () => {
    const deny = settingsOf({ kernelAuthority: true, credentialLocations: seatCredentialLocations("/accounts/work", "/tokens/work.token") }).permissions.deny;
    expect(deny).toContain("Read(//accounts/work/.credentials.json)");
    expect(deny).toContain("Bash(*/tokens/work.token*)");
  });
  it("leaves out a recorded token file the seat lists in its own allow", () => {
    expect(claudeCredentialDenyRules(["Read(//tokens/work.token)"], seatCredentialLocations(undefined, "/tokens/work.token")))
      .not.toContain("Read(//tokens/work.token)");
  });
  it("is part of every Claude launch that carries composed permissions, with or without the seat's own rules", () => {
    expect(settingsOf({ teamPermissionDefault: true }).permissions.deny).toEqual(claudeCredentialDenyRules());
    expect(settingsOf({ kernelAuthority: true }).permissions.deny).toEqual(claudeCredentialDenyRules());
    expect(settingsOf({ claudePermissions: { allow: ["Read(./x)"], deny: ["Read(../peer/**)"] } }).permissions)
      .toMatchObject({ allow: ["Read(./x)"], deny: ["Read(../peer/**)", ...claudeCredentialDenyRules(["Read(./x)"])] });
  });
  it("leaves out a rule the seat lists in its own allow", () => {
    const rules = claudeCredentialDenyRules(["Read(~/.claude.json)"]);
    expect(rules).not.toContain("Read(~/.claude.json)");
    expect(rules).toContain("Read(~/.claude/settings.json)");
    expect(settingsOf({ claudePermissions: { allow: ["Read(~/.claude.json)"], deny: [] } }).permissions.deny)
      .not.toContain("Read(~/.claude.json)");
  });
  it("leaves a launch with no composed permissions as it was", () => {
    expect(operationalLaunchArgs("claude-code", {})).toEqual([]);
    expect(operationalLaunchArgs("claude-code", { launchPosture: "full_bypass", nonInterruptive: true }).join(" ")).not.toContain("deny");
  });
  it("is not added to a Codex launch", () => {
    expect(operationalLaunchArgs("codex", { kernelAuthority: true }).join(" ")).not.toContain(".credentials.json");
  });
});
