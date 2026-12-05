import { Command } from "commander";
import { DaemonClient } from "../client.js";
import { getDaemonStatus, getDaemonUrl, daemonStatusGuard } from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import { rigIdForHandle } from "../rig-handle.js";
import { isBareNumber, parseWindowToHours } from "./usage.js";

interface BrakeView {
  id: number;
  reason: string;
  startedAt: string;
  untilAt: string | null;
  endedAt: string | null;
  endedBy: "off" | "expired" | null;
  heldSeconds: number;
}

interface BrakeStatus {
  rigId: string;
  active: boolean;
  brake: BrakeView | null;
  history: BrakeView[];
  fresh?: boolean;
  ended?: boolean;
}

/** `--until` is an ISO date or time, or a span from now (90m, 2h, 1d). Null when it is neither, or a number with no unit. */
export function resolveUntil(raw: string, nowMs = Date.now()): string | null {
  if (isBareNumber(raw)) return null;
  const hours = parseWindowToHours(raw);
  if (hours !== null) return new Date(nowMs + hours * 3_600_000).toISOString();
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function failureText(res: { status: number; data: unknown }, rig: string): string {
  if (res.status === 404) return `Rig not found: ${rig}. Check the name with: rig ps`;
  return ((res.data ?? {}) as { error?: string }).error ?? `brake request failed (HTTP ${res.status})`;
}

function heldText(seconds: number): string {
  if (seconds < 90) return `${seconds}s`;
  if (seconds < 5400) return `${Math.round(seconds / 60)}m`;
  return `${(seconds / 3600).toFixed(1)}h`;
}

export function brakeCommand(depsOverride?: StatusDeps): Command {
  const cmd = new Command("brake").description(
    "Hold a rig's agent seats: no new-work nudges while it is on, rows stay pending (rows to @external and non-agent seats are not held); off wakes each seat with pending rows once",
  );
  const getDeps = (): StatusDeps =>
    depsOverride ?? { lifecycleDeps: realDeps(), clientFactory: (url: string) => new DaemonClient(url) };

  async function request(rig: string, json: boolean | undefined, call: (client: DaemonClient, rigId: string) => Promise<{ status: number; data: unknown }>): Promise<BrakeStatus | null> {
    const deps = getDeps();
    const status = await getDaemonStatus(deps.lifecycleDeps);
    if (!daemonStatusGuard(status, { json })) return null;
    const client = deps.clientFactory(getDaemonUrl(status));
    const resolved = await rigIdForHandle(client, rig);
    if (!resolved.ok) {
      if (json) console.log(JSON.stringify({ ok: false, code: "rig_ambiguous", message: resolved.message, candidates: resolved.candidates }, null, 2));
      else console.error(resolved.message);
      process.exitCode = 1;
      return null;
    }
    const res = await call(client, resolved.id);
    if (res.status >= 400) {
      if (json) console.log(JSON.stringify(res.data, null, 2));
      else console.error(failureText(res, rig));
      process.exitCode = res.status >= 500 ? 2 : 1;
      return null;
    }
    if (json) console.log(JSON.stringify(res.data, null, 2));
    return res.data as BrakeStatus;
  }

  cmd
    .command("on <rig>")
    .description("Put the brake on a rig, or change the reason or end time of the one already on")
    .requiredOption("--reason <text>", "Why the rig is held; its seats see it in rig queue whoami")
    .option("--until <time>", "End the brake by itself at this ISO time, or after a span (90m, 2h, 1d); left out, an existing end time stays")
    .option("--json", "JSON output for agents")
    .action(async (rig: string, opts: { reason: string; until?: string; json?: boolean }) => {
      let until: string | undefined;
      if (opts.until !== undefined) {
        const resolved = resolveUntil(opts.until);
        if (resolved === null) {
          console.error(`invalid --until "${opts.until}": use an ISO date or time, or a span like 90m, 2h or 1d`);
          process.exitCode = 1;
          return;
        }
        until = resolved;
      }
      const body = await request(rig, opts.json, (client, rigId) =>
        client.post(`/api/rigs/${encodeURIComponent(rigId)}/brake`, { reason: opts.reason, ...(until ? { until } : {}) }));
      if (!body || opts.json) return;
      const b = body.brake!;
      console.log(`${body.fresh ? "Brake on" : "Brake already on; reason updated"} for rig ${rig}: ${b.reason}${b.untilAt ? ` (ends ${b.untilAt})` : ""}`);
      console.log(`  Lift it with: rig brake off ${rig}`);
    });

  cmd
    .command("off <rig>")
    .description("Lift the brake and wake each agent seat that has pending rows once")
    .option("--json", "JSON output for agents")
    .action(async (rig: string, opts: { json?: boolean }) => {
      const body = await request(rig, opts.json, (client, rigId) => client.post(`/api/rigs/${encodeURIComponent(rigId)}/brake/off`, {}));
      if (!body || opts.json) return;
      if (!body.ended) {
        console.log(`Rig ${rig} had no brake on.`);
        return;
      }
      const last = body.history[0];
      console.log(`Brake off for rig ${rig}${last ? ` after ${heldText(last.heldSeconds)}` : ""}. Each agent seat with pending rows is being woken once.`);
    });

  cmd
    .command("status <rig>")
    .description("Show the rig's brake and how long each earlier brake held its work")
    .option("--json", "JSON output for agents")
    .action(async (rig: string, opts: { json?: boolean }) => {
      const body = await request(rig, opts.json, (client, rigId) => client.get(`/api/rigs/${encodeURIComponent(rigId)}/brake`));
      if (!body || opts.json) return;
      console.log(body.active ? `Brake on for rig ${rig}: ${body.brake!.reason}${body.brake!.untilAt ? ` (ends ${body.brake!.untilAt})` : ""}` : `No brake on rig ${rig}.`);
      for (const h of body.history) {
        console.log(`  ${h.startedAt}  ${h.endedAt ? `ended ${h.endedAt} (${h.endedBy})` : "still on"}  held ${heldText(h.heldSeconds)}  ${h.reason}`);
      }
    });

  return cmd;
}
