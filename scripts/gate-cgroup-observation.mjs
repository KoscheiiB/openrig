import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const root = "/sys/fs/cgroup";
const membership = "/proc/self/cgroup";
const counter = (raw) => {
  if (typeof raw !== "string" || !/^\d+$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) ? n : null;
};
function field(text, key) {
  const rows = text.split(/\r?\n/).filter(line => line.split(/\s+/)[0] === key);
  return rows.length === 1 ? counter(rows[0].split(/\s+/).length === 2 ? rows[0].split(/\s+/)[1] : "") : null;
}
function pressureTotal(text, kind) {
  const rows = text.split(/\r?\n/).filter(line => line.split(/\s+/)[0] === kind);
  if (rows.length !== 1) return null;
  const totals = rows[0].split(/\s+/).filter(part => part.startsWith("total="));
  return totals.length === 1 ? counter(totals[0].slice(6)) : null;
}
function scopePath(raw) {
  const rows = raw.trimEnd().split(/\r?\n/);
  if (rows.length !== 1 || !rows[0].startsWith("0::/")) return null;
  const path = rows[0].slice(3);
  if (path !== "/" && path.slice(1).split("/").some(p => !p || p === "." || p === ".." || p.includes("\\") || p.includes("\0"))) return null;
  return join(root, path);
}

/** Read-only sample of the controller's current cgroup, not exclusive gate usage. */
export function sampleCurrentCgroup({
  platform = process.platform, pid = process.pid,
  read = path => readFileSync(path, "utf8"), stat = path => statSync(path, { bigint: true }),
} = {}) {
  if (platform !== "linux") return null;
  try {
    const path = scopePath(read(membership));
    if (!path) return null;
    const identity = () => {
      const { dev, ino } = stat(path);
      return `${dev}:${ino}`;
    };
    const member = () => read(join(path, "cgroup.procs")).split(/\s+/).includes(String(pid));
    const first = identity();
    if (!member()) return null;
    const optional = name => { try { return read(join(path, name)); } catch { return ""; } };
    const cpu = optional("cpu.stat");
    const pressure = optional("memory.pressure");
    const metrics = {
      cpuUsageUsec: field(cpu, "usage_usec"),
      memoryCurrentBytes: counter(optional("memory.current")),
      memoryPeakBytes: counter(optional("memory.peak")),
      memorySwapCurrentBytes: counter(optional("memory.swap.current")),
      memoryPressureSomeTotalUsec: pressureTotal(pressure, "some"),
      memoryPressureFullTotalUsec: pressureTotal(pressure, "full"),
    };
    if (scopePath(read(membership)) !== path || !member() || identity() !== first) return null;
    return { identity: first, path, metrics };
  } catch { return null; }
}

const delta = (a, b) => a !== null && b !== null && b >= a ? b - a : null;

/** Only compare verified matching scope identities. Peak is lifetime scope peak, not per-leg peak. */
export function compareCgroupSamples(before, after) {
  const scope = "current-cgroup-includes-other-work";
  if (!before || !after) return { scope, status: "unavailable" };
  if (before.identity !== after.identity || before.path !== after.path) return { scope, status: "scope-changed" };
  const a = before.metrics, b = after.metrics;
  return {
    scope, status: "observed", before: a, after: b,
    cpuUsageDeltaUsec: delta(a.cpuUsageUsec, b.cpuUsageUsec),
    memoryPressureSomeDeltaUsec: delta(a.memoryPressureSomeTotalUsec, b.memoryPressureSomeTotalUsec),
    memoryPressureFullDeltaUsec: delta(a.memoryPressureFullTotalUsec, b.memoryPressureFullTotalUsec),
  };
}
