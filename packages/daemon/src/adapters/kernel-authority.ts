import { validateClaudePermissionRules } from "../domain/claude-permission-rules.js";
import { claudeAutoModeForLaunch, validateClaudeAutoMode } from "../domain/claude-auto-mode.js";
import type { NodeBinding } from "../domain/runtime-adapter.js";
import { nonInterruptiveArgs } from "./non-interruptive.js";
import { isValidThresholdPercent } from "../domain/claude-compaction-enforcer.js";
import { SettingsStore } from "../domain/user-settings/settings-store.js";
import { shellQuote } from "./shell-quote.js";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { HOOK_BRIDGE_TIMEOUT_SECONDS } from "../domain/hook-bridge.js";
import { composedSeatPermissionPolicy } from "../domain/claude-continuation-launch.js";
import { durableNodeExecutable } from "../domain/durable-node-executable.js";

import { KERNEL_CLAUDE_ALLOW, TEAM_CLAUDE_ALLOW, TEAM_CLAUDE_ASK, RECEIVING_AGENT_NO_ASK } from "../../assets/claude-permission-policies.cjs";
export { KERNEL_CLAUDE_ALLOW, TEAM_CLAUDE_ALLOW, TEAM_CLAUDE_ASK, RECEIVING_AGENT_NO_ASK };

type LaunchChoice = Pick<NodeBinding, "kernelAuthority" | "teamPermissionDefault" | "nonInterruptive" | "launchPosture" | "permissionMode" | "claudePermissions" | "claudeAutoMode"> & {
  /** Whether OpenRig's managed compaction acts on this Claude launch; read from the policy when absent. */
  managedCompaction?: boolean;
  /** Slice 13: the seat opted in to its hook bridge, so this launch adds the bridge's hooks. */
  hookBridge?: boolean;
  /** #3416 (3): the throttled status line of a seat that opted in, set in this launch's --settings value. */
  statusLine?: Record<string, unknown>;
  /** Where this seat's own login files are, when that isn't the daemon's home: its Claude config folder, its HOME and the
   *  token files OpenRig records for it. Their credential files are denied beside the home folder's. */
  credentialLocations?: CredentialLocations;
  /** #3871: the seat's `claude_remote_control`, sent as `remoteControlAtStartup`; null/absent sends nothing. */
  remoteControl?: boolean | null;
};

/** Slice 13: an opted-in Claude seat's hook bridge, merged into the session's one --settings value beside any hooks
 *  already there. SessionStart and Stop run the waiter as `asyncRewake` command hooks (Claude Code 2.1.322's schema:
 *  "runs in background and wakes the model on exit code 2"), with a timeout past an hour idle, and so does StopFailure,
 *  which Claude Code sends instead of Stop when an API error ends the turn; UserPromptSubmit runs the quick turn marker. Each command is this daemon's node and the bundled script, quoted for the shell. */
export function withHookBridge(args: string[], on: boolean, script = fileURLToPath(new URL("../../assets/claude-hook-bridge.cjs", import.meta.url))): string[] {
  if (!on || !existsSync(script)) return args;
  const node = durableNodeExecutable();
  const command = (mode: string) => [node, script, mode].map(shellQuote).join(" ");
  const waiter = { type: "command", command: command("waiter"), asyncRewake: true, timeout: HOOK_BRIDGE_TIMEOUT_SECONDS };
  const bridge: Record<string, unknown[]> = {
    SessionStart: [{ hooks: [waiter] }],
    Stop: [{ hooks: [waiter] }],
    StopFailure: [{ hooks: [waiter] }],
    UserPromptSubmit: [{ hooks: [{ type: "command", command: command("turn"), timeout: 5 }] }],
  };
  const at = args.indexOf("--settings");
  const settings = at < 0 ? {} : JSON.parse(args[at + 1]!) as Record<string, unknown>;
  const hooks = { ...((settings.hooks ?? {}) as Record<string, unknown[]>) };
  for (const [event, entries] of Object.entries(bridge)) hooks[event] = [...(hooks[event] ?? []), ...entries];
  const value = JSON.stringify({ ...settings, hooks });
  return at < 0 ? [...args, "--settings", value] : [...args.slice(0, at + 1), value, ...args.slice(at + 2)];
}

/** OpenRig's managed compaction acts on Claude seats while its policy is on with a threshold the enforcer accepts (it
 *  treats any other threshold as off). Read fresh at each launch; an unreadable policy reads as off. */
export function managedCompactionActive(store: Pick<SettingsStore, "resolveClaudeCompactionPolicy"> = new SettingsStore()): boolean {
  try {
    const policy = store.resolveClaudeCompactionPolicy();
    return policy.enabled === true && isValidThresholdPercent(policy.thresholdPercent);
  } catch {
    return false;
  }
}

/** While managed compaction acts on a Claude session, Claude's own idle compaction is turned off in the session's one
 *  --settings value (merged into it, or as the only one), so the session compacts through OpenRig's sequence. Claude
 *  Code before 2.1.290 ignores the key. Higher-precedence managed settings still win. */
function withIdleCompactionOff(args: string[], on: boolean): string[] {
  if (!on) return args;
  const at = args.indexOf("--settings");
  if (at === -1) return [...args, "--settings", JSON.stringify({ idleCompaction: false })];
  const settings = JSON.parse(args[at + 1]!) as Record<string, unknown>;
  return [...args.slice(0, at + 1), JSON.stringify({ ...settings, idleCompaction: false }), ...args.slice(at + 2)];
}

/** Selects a built-in hook policy; keeps native allow/ask settings when the optional hook is absent. */
function claudeCommandSettings(kind: "kernel" | "team"): string[] {
  const allow = kind === "kernel" ? KERNEL_CLAUDE_ALLOW : TEAM_CLAUDE_ALLOW;
  const ask = kind === "kernel" ? [] : TEAM_CLAUDE_ASK;
  const permissions = { allow, ...(ask.length ? { ask } : {}) };
  const hook = fileURLToPath(new URL("../../assets/claude-team-permissions.cjs", import.meta.url));
  if (!existsSync(hook)) return ["--settings", JSON.stringify({ permissions })];
  const command = [durableNodeExecutable(), hook, kind].map(shellQuote).join(" ");
  return ["--settings", JSON.stringify({
    permissions: { allow },
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command, timeout: 5 }] }] },
  })];
}

/** Files that hold a person's Claude login: the user-level settings (where the long-lived token is commonly kept under
 *  `env`), their local override, Claude's credential store and its state file. Relative to the home folder. */
const CLAUDE_CREDENTIAL_FILES = [".claude/settings.json", ".claude/settings.local.json", ".claude/.credentials.json", ".claude.json"];
/** The same files in a seat's own Claude config folder, where Claude keeps them when `CLAUDE_CONFIG_DIR` selects one. */
const CLAUDE_CONFIG_DIR_FILES = ["settings.json", "settings.local.json", ".credentials.json", ".claude.json"];

/** Where a seat's login files are when that isn't the daemon's home. Each is optional: the home folder's own are always denied. */
export interface CredentialLocations {
  /** The seat's HOME; the daemon's when absent. */
  home?: string;
  /** The seat's own Claude config folder (an account home, or `CLAUDE_CONFIG_DIR` in its environment). */
  configDir?: string;
  /** Token files OpenRig records for the seat (`claude_token`, `rig provider --token-file`). */
  tokenFiles?: readonly string[];
}

/** The places a launch's seat keeps its own login files: its config folder, the token file it was given and its HOME, when it has them. */
export function seatCredentialLocations(configDir: string | null | undefined, tokenFile?: string, home?: string): CredentialLocations {
  return { ...(configDir ? { configDir } : {}), ...(home ? { home } : {}), tokenFiles: tokenFile ? [tokenFile] : [] };
}

/**
 * The deny rules a Claude launch carries by default wherever OpenRig composes its permissions (the kernel and team
 * defaults, or the seat's own rules), so a seat asked to print one of those files is refused: the file tools by path,
 * and the shell by any command that names the file, whatever reads it (cat, head, less) and however the home folder is
 * spelled (`~`, `$HOME`, `${HOME}`, either quoted, or its full path). The seat's own Claude config folder and its recorded
 * token files get the same rules by full path. These are rules, not containment: a seat that runs arbitrary code, or
 * reaches the file through a changed directory, can still read it. A seat that needs one of the files lists the same
 * rule in its own `claude_permissions` allow, and that rule is left out.
 */
export function claudeCredentialDenyRules(allow: readonly string[] = [], where: CredentialLocations = {}): string[] {
  const home = where.home ?? os.homedir();
  const named = (file: string) => `Bash(*${file}*)`;
  const rules = [
    ...CLAUDE_CREDENTIAL_FILES.flatMap(file => [
      `Read(~/${file})`,
      ...["~", "$HOME", "${HOME}", '"$HOME"', '"${HOME}"', home].map(prefix => named(`${prefix}/${file}`)),
    ]),
    ...(where.configDir && nodePath.resolve(where.configDir) !== nodePath.join(home, ".claude") ? CLAUDE_CONFIG_DIR_FILES.flatMap(file => {
      const absolute = nodePath.join(where.configDir!, file);
      return [`Read(/${absolute})`, named(absolute)];
    }) : []),
    ...(where.tokenFiles ?? []).flatMap(file => [`Read(/${file})`, named(file)]),
  ];
  return [...new Set(rules)].filter(rule => !allow.includes(rule));
}

/** Session flags only; never writes a personal/project permission file. */
export function operationalLaunchArgs(runtime: string, choice: LaunchChoice): string[] {
  if (runtime === "codex") {
    // Managed seats leave Codex upgrades to the operator. This is launch-local;
    // it does not write config or accept a rate-limit model switch.
    return ["-c", "check_for_update_on_startup=false", ...nonInterruptiveArgs(runtime,
      choice.kernelAuthority ? { launchPosture: "full_bypass", nonInterruptive: true } : choice)];
  }
  if (runtime === "claude-code") {
    let args = withHookBridge(withIdleCompactionOff(claudeOperationalArgs(choice), choice.managedCompaction ?? managedCompactionActive()), choice.hookBridge === true);
    const rules = choice.claudePermissions !== undefined ? validateClaudePermissionRules(choice.claudePermissions) : undefined;
    if (rules !== undefined || composedSeatPermissionPolicy(args) !== undefined) {
      args = withSettings(args, settings => {
        const permissions = (settings.permissions ?? {}) as { allow?: string[]; ask?: string[]; deny?: string[] };
        // A seat's asks go in Claude's native permissions.ask field, beside any the defaults already list.
        return { ...settings, permissions: { ...permissions,
          ...(rules ? { allow: [...(permissions.allow ?? []), ...rules.allow] } : {}),
          deny: [...(permissions.deny ?? []), ...(rules?.deny ?? []), ...claudeCredentialDenyRules(rules?.allow, choice.credentialLocations)],
          ...(rules?.ask ? { ask: [...(permissions.ask ?? []), ...rules.ask] } : {}) } };
      });
    }
    if (choice.statusLine !== undefined) {
      const statusLine = choice.statusLine;
      args = withSettings(args, settings => ({ ...settings, statusLine }));
    }
    if (typeof choice.remoteControl === "boolean") {
      // Claude Code (2.1.334) reads this key from policy, then --settings, then user settings. A project or local
      // `false` still wins over the launch's `true`.
      const remoteControlAtStartup = choice.remoteControl;
      args = withSettings(args, settings => ({ ...settings, remoteControlAtStartup }));
    }
    const { block } = claudeAutoModeForLaunch(choice.claudeAutoMode);
    if (block !== undefined) {
      const autoMode = validateClaudeAutoMode(block);
      args = withSettings(args, settings => ({ ...settings, autoMode }));
    }
    return args;
  }
  return choice.kernelAuthority ? [] : nonInterruptiveArgs(runtime, choice);
}

/** Adds allow rules to the launch's one --settings value, beside any already there. Native deny and ask rules still win. */
export function withAllowRules(args: string[], rules: readonly string[] | undefined): string[] {
  if (!rules?.length) return args;
  return withSettings(args, settings => {
    const permissions = (settings.permissions ?? {}) as { allow?: string[] };
    return { ...settings, permissions: { ...permissions, allow: [...new Set([...(permissions.allow ?? []), ...rules])] } };
  });
}

/** Rewrites the launch's one --settings value, or adds it. */
function withSettings(args: string[], change: (settings: Record<string, unknown>) => Record<string, unknown>): string[] {
  const at = args.indexOf("--settings");
  const value = JSON.stringify(change(at < 0 ? {} : JSON.parse(args[at + 1]!) as Record<string, unknown>));
  return at < 0 ? [...args, "--settings", value] : [...args.slice(0, at + 1), value, ...args.slice(at + 2)];
}

/** Applies kernel or eligible team defaults before falling back to the explicit launch posture. */
function claudeOperationalArgs(choice: LaunchChoice): string[] {
  if (choice.kernelAuthority) return claudeCommandSettings("kernel");
  if (choice.teamPermissionDefault && !choice.permissionMode && (!choice.launchPosture || choice.launchPosture === "floor")) {
    return claudeCommandSettings("team");
  }
  return nonInterruptiveArgs("claude-code", choice);
}

export function operationalLaunchArg(runtime: string, choice: LaunchChoice): string {
  return operationalLaunchArgs(runtime, choice).map(arg => ` ${shellQuote(arg)}`).join("");
}
