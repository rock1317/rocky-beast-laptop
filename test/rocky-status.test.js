const test = require("node:test");
const assert = require("node:assert/strict");
const {
  status,
  runningApps,
  groupApps,
  isStuck,
  parsePowerStatus,
  parseMemoryStatus,
  cpuPercentBetween,
} = require("../app/rocky-status");

test("groupApps merges same exe, sums RAM, sorts biggest first", () => {
  const apps = groupApps([
    { name: "C:\\Program Files\\Brave\\brave.exe", ramMB: 300.4 },
    { name: "Code.exe", ramMB: 500 },
    { name: "BRAVE.EXE", ramMB: 200.2 },
    { name: "notepad", ramMB: 10 },
  ]);
  assert.deepEqual(apps, [
    { name: "brave", ramMB: 501, processes: 2 },
    { name: "Code", ramMB: 500, processes: 1 },
    { name: "notepad", ramMB: 10, processes: 1 },
  ]);
});

test("groupApps skips junk and caps at the limit", () => {
  const many = Array.from({ length: 40 }, (_, i) => ({
    name: `app${i}.exe`,
    ramMB: i,
  }));
  const apps = groupApps([
    ...many,
    { name: "", ramMB: 999 },
    { name: "ghost.exe", ramMB: NaN },
    { name: "neg.exe", ramMB: -5 },
    null,
    {},
  ]);
  assert.equal(apps.length, 30);
  assert.equal(apps[0].name, "app39");
  assert.deepEqual(groupApps([]), []);
  assert.deepEqual(groupApps(null), []);
  assert.equal(groupApps(many, 5).length, 5);
});

test("isStuck: RAM at 92% is stuck at once, CPU must stay high", () => {
  assert.equal(isStuck({ ramPercent: 92, cpuPercent: 0 }), true);
  assert.equal(isStuck({ ramPercent: 91.9, cpuPercent: 0 }), false);
  assert.equal(
    isStuck({ ramPercent: 50, cpuPercent: 99, cpuSamples: 1 }),
    false,
  );
  assert.equal(
    isStuck({ ramPercent: 50, cpuPercent: 99, cpuSamples: 2 }),
    false,
  );
  assert.equal(
    isStuck({ ramPercent: 50, cpuPercent: 95, cpuSamples: 3 }),
    true,
  );
  assert.equal(
    isStuck({ ramPercent: 50, cpuPercent: 94.9, cpuSamples: 9 }),
    false,
  );
  assert.equal(isStuck({ ramPercent: null, cpuPercent: null }), false);
  assert.equal(isStuck(), false);
});

test("parsePowerStatus reads percent and charging, unknowns stay null", () => {
  // AC online, flag charging (8), 73%
  assert.deepEqual(parsePowerStatus(Buffer.from([1, 8, 73, 0])), {
    batteryPercent: 73,
    charging: true,
  });
  // On battery, not charging, 40%
  assert.deepEqual(parsePowerStatus(Buffer.from([0, 1, 40, 0])), {
    batteryPercent: 40,
    charging: false,
  });
  // No system battery (flag 128): both unknown, never a fake 255%
  assert.deepEqual(parsePowerStatus(Buffer.from([1, 128, 255, 0])), {
    batteryPercent: null,
    charging: null,
  });
  // Unknown flag/percent (255)
  assert.deepEqual(parsePowerStatus(Buffer.from([255, 255, 255, 0])), {
    batteryPercent: null,
    charging: null,
  });
  assert.deepEqual(parsePowerStatus(Buffer.alloc(0)), {
    batteryPercent: null,
    charging: null,
  });
  assert.deepEqual(parsePowerStatus(null), {
    batteryPercent: null,
    charging: null,
  });
});

test("parseMemoryStatus reads total/available/load", () => {
  const buf = Buffer.alloc(64);
  buf.writeUInt32LE(64, 0);
  buf.writeUInt32LE(75, 4); // dwMemoryLoad
  buf.writeBigUInt64LE(BigInt(4096) * 1024n * 1024n, 8); // total 4 GB
  buf.writeBigUInt64LE(BigInt(1024) * 1024n * 1024n, 16); // avail 1 GB
  assert.deepEqual(parseMemoryStatus(buf), {
    ramTotalMB: 4096,
    ramUsedMB: 3072,
    ramPercent: 75,
  });
  assert.equal(parseMemoryStatus(Buffer.alloc(8)), null);
  assert.equal(parseMemoryStatus(Buffer.alloc(64)), null); // total 0
});

test("cpuPercentBetween needs a real interval", () => {
  assert.equal(cpuPercentBetween(null, { idle: 0, total: 100 }), null);
  assert.equal(
    cpuPercentBetween({ idle: 50, total: 100 }, { idle: 50, total: 100 }),
    null,
  );
  // 100 ticks passed, 25 idle -> 75% busy
  assert.equal(
    cpuPercentBetween({ idle: 50, total: 100 }, { idle: 75, total: 200 }),
    75,
  );
  assert.equal(
    cpuPercentBetween({ idle: 0, total: 0 }, { idle: 100, total: 100 }),
    0,
  );
  // Counters going backwards is not a sample
  assert.equal(
    cpuPercentBetween({ idle: 90, total: 100 }, { idle: 10, total: 200 }),
    null,
  );
});

test("status returns the full shape from real counters", () => {
  const first = status();
  assert.ok(first.ramTotalMB > 0);
  assert.ok(first.ramUsedMB >= 0 && first.ramUsedMB <= first.ramTotalMB);
  assert.ok(first.ramPercent >= 0 && first.ramPercent <= 100);
  assert.equal(first.cpuPercent, null); // first sample has no interval
  assert.ok(first.uptimeSec >= 0);
  assert.equal(typeof first.stuck, "boolean");
  assert.equal(first.foreground, null);
  if (process.platform !== "win32") {
    assert.equal(first.batteryPercent, null);
    assert.equal(first.charging, null);
  }
});

test("runningApps is [] off Windows and grouped/sorted on it", () => {
  const apps = runningApps();
  assert.ok(Array.isArray(apps));
  if (process.platform !== "win32") assert.deepEqual(apps, []);
  assert.ok(apps.length <= 30);
  for (let i = 1; i < apps.length; i++)
    assert.ok(apps[i - 1].ramMB >= apps[i].ramMB);
  for (const app of apps) {
    assert.equal(typeof app.name, "string");
    assert.ok(app.processes >= 1);
  }
});
