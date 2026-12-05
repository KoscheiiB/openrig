import fs from "node:fs";
import nodePath from "node:path";
import os from "node:os";
import { seatLaunchAdditions } from "./seat-launch-additions.js";
import { seatSkillPaths } from "./seat-skill-storage.js";
import { seatRuntimeHome } from "./seat-runtime-home.js";
import { summarizeStartupContext, type StartupContextReport, type StartupSource } from "./startup-context-report.js";
import type { NodeLaunchRecipe, StartupAction } from "./types.js";
import type { ResolvedStartupFile } from "./runtime-adapter.js";

type Db = { prepare(sql: string): { get(...params: unknown[]): unknown } };

export interface SeatStartupReport extends StartupContextReport {
  seat: { nodeId: string; rigId: string; rigName: string | null; logicalId: string; runtime: string; cwd: string | null };
  sources: StartupSource[];
  /** The daemon records no per-seat first-turn context usage, so `firstTurnTokens` stays null and `estimatedTokens` is a
   *  labelled estimate from bytes. */
  estimate: string;
  notes: string[];
}

export type SeatStartupReportResult =
  | { ok: true; report: SeatStartupReport }
  | { ok: false; code: "startup_report_unsupported" | "seat_not_found"; message: string };

const ESTIMATE_LABEL = "estimate: bytes / 4, rounded up; not a measurement of the model's first turn";
const NOT_MEASURED = "not measured: hook output, tool and skill listings, MCP tool definitions and Claude's built-in system prompt";

const sizeOf = (file: string): number | undefined => {
  try { const stat = fs.statSync(file); return stat.isFile() ? stat.size : undefined; } catch { return undefined; }
};

/** Claude's project instruction files for a seat started in `cwd`: in each folder from there up to the repository root
 *  (the folder holding `.git`; only `cwd` when there is none), `CLAUDE.md`, `.claude/CLAUDE.md` and `CLAUDE.local.md`. */
function projectInstructionFiles(cwd: string): string[] {
  const found: string[] = [];
  let dir = nodePath.resolve(cwd);
  for (;;) {
    for (const name of ["CLAUDE.md", nodePath.join(".claude", "CLAUDE.md"), "CLAUDE.local.md"]) {
      if (sizeOf(nodePath.join(dir, name)) !== undefined) found.push(nodePath.join(dir, name));
    }
    if (fs.existsSync(nodePath.join(dir, ".git"))) break;
    const parent = nodePath.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return found;
}

function limitFromRecipe(recipe: NodeLaunchRecipe | null, logicalId: string): number | null {
  const spec = recipe?.rigSpec;
  if (!spec) return null;
  const [podId, ...rest] = logicalId.split(".");
  const member = spec.pods.find((pod) => pod.id === podId)?.members.find((m) => m.id === rest.join("."));
  return member?.startupContextLimitBytes ?? spec.startupContextLimitBytes ?? null;
}

/**
 * What a Claude seat loads at start, by source, measured now: the files OpenRig put in its prompt at launch (guidance,
 * `append_system_prompt_file`, agent), the project instruction files Claude reads from its cwd up to the repository
 * root, the user-level `CLAUDE.md`, and the startup files and text OpenRig sends it. Bytes are read from disk when the
 * report is asked for, so an edit since the seat started shows.
 */
export function seatStartupReport(db: Db, nodeId: string, getRecipe: (nodeId: string) => NodeLaunchRecipe | null): SeatStartupReportResult {
  const row = db.prepare("SELECT id, rig_id, logical_id, runtime, cwd FROM nodes WHERE id = ?").get(nodeId) as
    { id: string; rig_id: string; logical_id: string; runtime: string | null; cwd: string | null } | undefined;
  if (!row) return { ok: false, code: "seat_not_found", message: `no seat has the node ${nodeId}` };
  if (row.runtime !== "claude-code") {
    return { ok: false, code: "startup_report_unsupported", message: `The startup report is for Claude Code seats; this seat runs ${row.runtime ?? "no runtime"}.` };
  }
  const rigName = (db.prepare("SELECT name FROM rigs WHERE id = ?").get(row.rig_id) as { name: string } | undefined)?.name ?? null;
  const notes = [NOT_MEASURED];
  const sources: StartupSource[] = [];
  const add = (name: string, kind: string, bytes: number | undefined, path?: string) => {
    if (bytes !== undefined && !sources.some((source) => source.name === name)) sources.push({ name, kind, ...(path ? { path } : {}), bytes, tokens: null });
  };

  const paths = seatSkillPaths({ rigId: row.rig_id, logicalId: row.logical_id, runtime: "claude-code" });
  const additions = seatLaunchAdditions(paths);
  if (additions?.promptSources) {
    for (const source of additions.promptSources) add(`${source.kind}: ${source.file}`, source.kind, source.bytes, source.file);
  } else if (additions?.appendSystemPromptFile) {
    add("append_system_prompt_file", "append_system_prompt_file", sizeOf(additions.appendSystemPromptFile));
  }
  if (additions?.agent) {
    const agentCopy = nodePath.join(paths.pluginDir, "agents", `${additions.agent.slice(additions.agent.indexOf(":") + 1)}.md`);
    add(`agent_file: ${additions.agent}`, "agent_file", sizeOf(agentCopy));
  }

  const cwd = row.cwd && nodePath.isAbsolute(row.cwd) ? row.cwd : undefined;
  if (cwd) {
    for (const file of projectInstructionFiles(cwd)) {
      const relative = nodePath.relative(cwd, file);
      add(`project_claude_md: ${relative}`, "project_claude_md", sizeOf(file), relative);
    }
  } else {
    notes.push("the seat's working folder isn't an absolute path, so its project instruction files weren't looked for");
  }

  let configDir: string | undefined;
  try { configDir = seatRuntimeHome(db as never, nodeId, "claude-code").home; } catch { /* the default below */ }
  const userFile = nodePath.join(configDir ?? process.env["CLAUDE_CONFIG_DIR"] ?? nodePath.join(os.homedir(), ".claude"), "CLAUDE.md");
  add("user_claude_md", "user_claude_md", sizeOf(userFile), userFile);

  const context = db.prepare("SELECT resolved_files_json, startup_actions_json FROM node_startup_context WHERE node_id = ?").get(nodeId) as
    { resolved_files_json: string; startup_actions_json: string } | undefined;
  if (context) {
    try {
      for (const file of JSON.parse(context.resolved_files_json) as ResolvedStartupFile[]) {
        if (file.deliveryHint === "send_text") add(`startup_file: ${file.path}`, "startup_file", sizeOf(file.absolutePath), file.path);
      }
      const text = (JSON.parse(context.startup_actions_json) as StartupAction[]).filter((action) => action.type === "send_text" && action.appliesOn.includes("fresh_start"))
        .reduce((sum, action) => sum + Buffer.byteLength(action.value), 0);
      if (text > 0) add("startup_text", "startup_text", text);
    } catch { notes.push("the seat's saved startup context couldn't be read, so its startup files and text aren't counted"); }
  } else {
    notes.push("the seat has no saved startup context, so its startup files and text aren't counted");
  }

  const limit = limitFromRecipe(getRecipe(nodeId), row.logical_id);
  const summary = summarizeStartupContext(sources, limit);
  return {
    ok: true,
    report: { seat: { nodeId: row.id, rigId: row.rig_id, rigName, logicalId: row.logical_id, runtime: row.runtime, cwd: row.cwd }, sources, ...summary, estimate: ESTIMATE_LABEL, notes },
  };
}
