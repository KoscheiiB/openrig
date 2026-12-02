import { test } from "node:test";
import assert from "node:assert/strict";
import { sampleCurrentCgroup, compareCgroupSamples } from "./gate-cgroup-observation.mjs";
import { runGate } from "./gate-lane-run.mjs";

function fixture() {
  const scope = "/sys/fs/cgroup/test.scope";
  const files = new Map([
    ["/proc/self/cgroup", "0::/test.scope\n"],
    [scope + "/cgroup.procs", "9\n42\n"],
    [scope + "/cpu.stat", "usage_usec 100\nuser_usec 60\nsystem_usec 40\n"],
    [scope + "/memory.current", "2048\n"],
    [scope + "/memory.peak", "4096\n"],
    [scope + "/memory.swap.current", "0\n"],
    [scope + "/memory.pressure", "some avg10=0.10 avg60=0.00 avg300=0.00 total=20\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=5\n"],
  ]);
  let inode = 7n;
  const deps = { platform: "linux", pid: 42,
    read: (path) => { if (!files.has(path)) throw Error("unavailable"); return files.get(path); },
    stat: () => ({ dev: 1n, ino: inode }),
  };
  return { scope, files, deps, sample: () => sampleCurrentCgroup(deps), recreate: () => { inode++; } };
}

test("reads exact current cgroup counters, preserving missing versus measured zero", () => {
  const f = fixture();
  const a = f.sample();
  assert.equal(a.metrics.cpuUsageUsec, 100);
  assert.equal(a.metrics.memoryCurrentBytes, 2048);
  assert.equal(a.metrics.memoryPeakBytes, 4096);
  assert.equal(a.metrics.memorySwapCurrentBytes, 0);
  assert.equal(a.metrics.memoryPressureSomeTotalUsec, 20);
  assert.equal(a.metrics.memoryPressureFullTotalUsec, 5);
  f.files.delete(f.scope + "/memory.swap.current");
  f.files.set(f.scope + "/cpu.stat", "usage_usec 250\n");
  const result = compareCgroupSamples(a, f.sample());
  assert.equal(result.scope, "current-cgroup-includes-other-work");
  assert.equal(result.status, "observed");
  assert.equal(result.cpuUsageDeltaUsec, 150);
  assert.equal(result.after.memorySwapCurrentBytes, null);
  assert.equal(result.before.memorySwapCurrentBytes, 0);
  assert.equal(result.memoryPressureSomeDeltaUsec, 0);
  assert.doesNotMatch(JSON.stringify(result), /test.scope|sys\/fs\/cgroup/);
});

test("refuses foreign membership, namespace mismatch, traversal, missing and non-Linux", () => {
  const f = fixture();
  f.files.set(f.scope + "/cgroup.procs", "9\n");
  assert.equal(f.sample(), null);
  f.files.set("/proc/self/cgroup", "0::/../test.scope\n");
  assert.equal(f.sample(), null);
  assert.equal(sampleCurrentCgroup({ ...f.deps, platform: "darwin" }), null);
  assert.equal(compareCgroupSamples(null, null).status, "unavailable");
});

test("counter reset, malformed or duplicate fields and changed scope do not create false deltas", () => {
  const f = fixture();
  const a = f.sample();
  f.files.set(f.scope + "/cpu.stat", "usage_usec 10\n");
  assert.equal(compareCgroupSamples(a, f.sample()).cpuUsageDeltaUsec, null);
  for (const raw of ["usage_usec 100\nusage_usec 200\n", "usage_usec -1\n", "usage_usec 9007199254740992\n", "usage_usec nope\n"]) {
    f.files.set(f.scope + "/cpu.stat", raw);
    assert.equal(f.sample().metrics.cpuUsageUsec, null);
  }
  f.recreate();
  assert.equal(compareCgroupSamples(a, f.sample()).status, "scope-changed");
});

test("scope identity is checked again after reading counters", () => {
  const f = fixture();
  const read = f.deps.read;
  f.deps.read = (path) => {
    const value = read(path);
    if (path.endsWith("/cpu.stat")) f.recreate();
    return value;
  };
  assert.equal(f.sample(), null);
});

test("real gate records per-leg observations; smoke does not sample and missing metrics do not change verdict", async () => {
  const f = fixture();
  let calls = 0;
  const sampleCgroup = () => { calls++; return f.sample(); };
  const realExec = async () => ({ ok: true, code: 0 });
  const opts = { realExec, sampleCgroup, foreignLoad: { advisory: [] }, startedAt: "t0" };
  const real = await runGate({ ...opts, smoke: false });
  assert.equal(calls, 4);
  assert.equal(real.gate, "pass");
  assert.equal(real.legs[0].cgroupObservation.status, "observed");
  const smoked = await runGate({ ...opts, smoke: true });
  assert.equal(calls, 4);
  assert.ok(smoked.legs.every(leg => !("cgroupObservation" in leg)));
  const unavailable = await runGate({ ...opts, sampleCgroup: () => { throw Error("unreadable"); }, smoke: false });
  assert.equal(unavailable.gate, "pass");
  assert.equal(unavailable.legs[0].cgroupObservation.status, "unavailable");
});
