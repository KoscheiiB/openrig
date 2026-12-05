import fs from "node:fs";
import nodePath from "node:path";
import os from "node:os";
import type Database from "better-sqlite3";
import { seatLaunchAdditions } from "./seat-launch-additions.js";
import { seatSkillPaths } from "./seat-skill-storage.js";
import { seatRuntimeHome } from "./seat-runtime-home.js";
import { summarizeStartupContext, type StartupContextReport, type StartupSource } from "./startup-context-report.js";
import type { NodeInventoryEntry, NodeLaunchRecipe, StartupAction } from "./types.js";
import type { ResolvedStartupFile } from "./runtime-adapter.js";

export interface SeatStartupReport extends StartupContextReport {
  seat: { nodeId: string; rigId: string; rigName: string; logicalId: string; runtime: string; cwd: string | null };
  sources: StartupSource[];
  estimate: string;
  notMeasured: string;
  notes: string[];
}

export type SeatStartupReportResult =
  | { ok: true; report: SeatStartupReport }
  | { ok: false; code: "startup_report_unsupported"; message: string };

const ESTIMATE_LABEL = "estimate: bytes / 4, rounded up; not a measurement of the model's first turn";
const NOT_MEASURED = "not measured: hook output, tool and skill listings, MCP tool definitions, Claude's built-in system prompt, .claude/rules files, @ imports inside CLAUDE.md files and auto memory";
const PROJECT_FILES = ["CLAUDE.md", nodePath.join(".claude", "CLAUDE.md"), "CLAUDE.local.md"];

const sizeOf = (file: string): number | undefined => {
  try { const stat = fs.statSync(file); return stat.isFile() ? stat.size : undefined; } catch { return undefined; }
};

/** Claude's project instruction files for a seat started in `cwd`: in that folder and every folder above it, up to but
 *  not including `/`, `CLAUDE.md`, `.claude/CLAUDE.md` and `CLAUDE.local.md`. */
function projectInstructionFiles(cwd: string): string[] {
  const found: string[] = [];
  for (let dir = nodePath.resolve(cwd); dir !== nodePath.dirname(dir); dir = nodePath.dirname(dir)) {
    for (const name of PROJECT_FILES) {
      const file = nodePath.join(dir, name);
      if (sizeOf(file) !== undefined) found.push(file);
    }
  }
  return found;
}

export function limitFromRecipe(recipe: NodeLaunchRecipe | null, logicalId: string): number | null {
  const spec = recipe?.rigSpec;
  if (!spec) return null;
  const [podId, ...rest] = logicalId.split(".");
  const member = spec.pods.find((pod) => pod.id === podId)?.members.find((m) => m.id === rest.join("."));
  return member?.startupContextLimitBytes ?? spec.startupContextLimitBytes ?? null;
}

/**
 * What a Claude seat loads at start, by source. The bytes of the files OpenRig put in its prompt at launch (guidance and
 * `append_system_prompt_file`) are the sizes recorded when the prompt was built; the agent file, the project instruction
 * files Claude reads from its cwd up to `/`, the user-level `CLAUDE.md` and the startup files and text OpenRig sends it
 * are read when the report is asked for, so an edit since the seat started shows there.
 */
export function seatStartupReport(
  db: Database.Database,
  seat: Pick<NodeInventoryEntry, "nodeId" | "rigId" | "rigName" | "logicalId" | "runtime">,
  getRecipe: (nodeId: string) => NodeLaunchRecipe | null,
): SeatStartupReportResult {
  if (seat.runtime !== "claude-code") {
    return { ok: false, code: "startup_report_unsupported", message: `The startup report is for Claude Code seats; this seat runs ${seat.runtime ?? "no runtime"}.` };
  }
  const notes: string[] = [];
  const sources: StartupSource[] = [];
  const add = (name: string, kind: string, bytes: number | undefined) => {
    if (bytes !== undefined && !sources.some((source) => source.name === name)) sources.push({ name, kind, bytes });
  };

  const paths = seatSkillPaths({ rigId: seat.rigId, logicalId: seat.logicalId, runtime: "claude-code" });
  const additions = seatLaunchAdditions(paths);
  if (additions?.promptSources) {
    for (const source of additions.promptSources) add(`${source.kind}: ${source.file}`, source.kind, source.bytes);
  } else if (additions?.appendSystemPromptFile) {
    add("append_system_prompt_file", "append_system_prompt_file", sizeOf(additions.appendSystemPromptFile));
  }
  if (additions?.agent) {
    const agentCopy = nodePath.join(paths.pluginDir, "agents", `${additions.agent.slice(additions.agent.indexOf(":") + 1)}.md`);
    add(`agent_file: ${additions.agent}`, "agent_file", sizeOf(agentCopy));
  }

  let userFile: string | undefined;
  try {
    const home = seatRuntimeHome(db, seat.nodeId, "claude-code").home;
    userFile = nodePath.join(home ?? process.env["CLAUDE_CONFIG_DIR"] ?? nodePath.join(os.homedir(), ".claude"), "CLAUDE.md");
  } catch {
    notes.push("the seat's stored account home is invalid, so its user-level CLAUDE.md wasn't looked for");
  }

  const stored = db.prepare("SELECT cwd FROM nodes WHERE id = ?").get(seat.nodeId) as { cwd: string | null } | undefined;
  const cwd = stored?.cwd && nodePath.isAbsolute(stored.cwd) ? stored.cwd : undefined;
  if (cwd) {
    for (const file of projectInstructionFiles(cwd)) {
      if (file === userFile) continue;
      add(`project_claude_md: ${nodePath.relative(cwd, file)}`, "project_claude_md", sizeOf(file));
    }
  } else {
    notes.push("the seat's working folder isn't an absolute path, so its project instruction files weren't looked for");
  }
  if (userFile) add("user_claude_md", "user_claude_md", sizeOf(userFile));

  const context = db.prepare("SELECT resolved_files_json, startup_actions_json FROM node_startup_context WHERE node_id = ?").get(seat.nodeId) as
    { resolved_files_json: string; startup_actions_json: string } | undefined;
  if (context) {
    try {
      for (const file of JSON.parse(context.resolved_files_json) as ResolvedStartupFile[]) {
        if (file.deliveryHint === "send_text") add(`startup_file: ${file.path}`, "startup_file", sizeOf(file.absolutePath));
      }
      const text = (JSON.parse(context.startup_actions_json) as StartupAction[]).filter((action) => action.type === "send_text" && action.appliesOn.includes("fresh_start"))
        .reduce((sum, action) => sum + Buffer.byteLength(action.value), 0);
      if (text > 0) add("startup_text", "startup_text", text);
    } catch { notes.push("the seat's saved startup context couldn't be read, so its startup files and text aren't counted"); }
  } else {
    notes.push("the seat has no saved startup context, so its startup files and text aren't counted");
  }

  const summary = summarizeStartupContext(sources, limitFromRecipe(getRecipe(seat.nodeId), seat.logicalId));
  return {
    ok: true,
    report: { seat: { nodeId: seat.nodeId, rigId: seat.rigId, rigName: seat.rigName, logicalId: seat.logicalId, runtime: seat.runtime, cwd: stored?.cwd ?? null }, sources, ...summary, estimate: ESTIMATE_LABEL, notMeasured: NOT_MEASURED, notes },
  };
}
