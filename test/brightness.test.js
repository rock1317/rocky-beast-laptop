// Brightness: pure logic + fallback ordering. Native WMI/dxva2 calls need
// Windows and are NOT exercised here (unverified until live laptop test).
const test = require("node:test"), assert = require("node:assert");
const fs = require("node:fs"), path = require("node:path");
const {
  createBrightness, BrightnessError, FALLBACK_HINT,
  clampPercent, rawToPercent, percentToRaw, guidBytes, formatHResult, VTABLE,
} = require("../src/brightness");

test("clampPercent clamps, rounds, rejects non-numbers", () => {
  assert.equal(clampPercent(50), 50);
  assert.equal(clampPercent(150), 100);
  assert.equal(clampPercent(-5), 0);
  assert.equal(clampPercent(49.6), 50);
  assert.throws(() => clampPercent(NaN), BrightnessError);
  assert.throws(() => clampPercent("50"), BrightnessError);
  assert.throws(() => clampPercent(undefined), BrightnessError);
});

test("dxva2 raw <-> percent mapping honours min/max", () => {
  assert.equal(rawToPercent(50, 0, 100), 50);
  assert.equal(rawToPercent(50, 10, 90), 50);
  assert.equal(rawToPercent(10, 10, 90), 0);
  assert.equal(rawToPercent(90, 10, 90), 100);
  assert.equal(percentToRaw(50, 10, 90), 50);
  assert.equal(percentToRaw(0, 10, 90), 10);
  assert.equal(percentToRaw(100, 10, 90), 90);
  assert.equal(percentToRaw(150, 0, 100), 100);
});

test("guidBytes uses COM wire layout (first fields little-endian)", () => {
  assert.deepEqual(
    [...guidBytes("4590f811-1d3a-11d0-891f-00aa004b2e24")],
    [0x11, 0xf8, 0x90, 0x45, 0x3a, 0x1d, 0xd0, 0x11, 0x89, 0x1f, 0x00, 0xaa, 0x00, 0x4b, 0x2e, 0x24]);
  assert.deepEqual(
    [...guidBytes("{dc12a687-737f-11cf-884d-00aa004b2e24}")],
    [0x87, 0xa6, 0x12, 0xdc, 0x7f, 0x73, 0xcf, 0x11, 0x88, 0x4d, 0x00, 0xaa, 0x00, 0x4b, 0x2e, 0x24]);
  assert.throws(() => guidBytes("not-a-guid"), BrightnessError);
});

test("formatHResult and vtable indices", () => {
  assert.equal(formatHResult(-2147024891), "0x80070005"); // E_ACCESSDENIED
  assert.equal(formatHResult(0), "0x00000000");
  assert.deepEqual({ ...VTABLE }, {
    release: 2, locatorConnectServer: 3, servicesGetObject: 6,
    servicesExecQuery: 20, servicesExecMethod: 24, enumNext: 4,
    objectGet: 4, objectPut: 5, objectSpawnInstance: 15, objectGetMethod: 19,
  });
});

test("platform guard: no koffi load, clear error with fallback hint", async () => {
  let loaded = false;
  const b = createBrightness({ platform: "linux", loadKoffi: () => { loaded = true; throw Error("nope"); } });
  await assert.rejects(b.getBrightness(), (e) =>
    e instanceof BrightnessError && /needs Windows/.test(e.message) && e.message.includes(FALLBACK_HINT));
  await assert.rejects(b.setBrightness(50), BrightnessError);
  assert.equal(loaded, false);
});

test("setBrightness rejects NaN before touching native", async () => {
  let calls = 0;
  const native = {
    wmiGetBrightness: () => 50, dxva2GetBrightness: () => 50,
    wmiSetBrightness: () => { calls++; return 50; },
    dxva2SetBrightness: () => { calls++; return 50; },
  };
  const b = createBrightness({ platform: "win32", native });
  await assert.rejects(b.setBrightness(NaN), BrightnessError);
  assert.equal(calls, 0);
});

test("WMI success is used, dxva2 not called; set percent clamped", async () => {
  const seen = [];
  const native = {
    wmiGetBrightness: () => 42,
    dxva2GetBrightness: () => { throw Error("should not be called"); },
    wmiSetBrightness: (p) => { seen.push(p); return p; },
    dxva2SetBrightness: () => { throw Error("should not be called"); },
  };
  const b = createBrightness({ platform: "win32", native });
  assert.equal(await b.getBrightness(), 42);
  assert.equal(await b.setBrightness(150), 100);
  assert.equal(await b.setBrightness(-5), 0);
  assert.deepEqual(seen, [100, 0]);
});

test("WMI failure falls back to dxva2 for get and set", async () => {
  const native = {
    wmiGetBrightness: () => { throw Error("no active instance"); },
    dxva2GetBrightness: () => 66,
    wmiSetBrightness: () => { throw Error("no active instance"); },
    dxva2SetBrightness: (p) => p,
  };
  const b = createBrightness({ platform: "win32", native });
  assert.equal(await b.getBrightness(), 66);
  assert.equal(await b.setBrightness(30), 30);
});

test("both paths failing throws one error naming both + fallback hint", async () => {
  const native = {
    wmiGetBrightness: () => { throw Error("wmi down"); },
    dxva2GetBrightness: () => { throw Error("dxva2 down"); },
    wmiSetBrightness: () => { throw Error("wmi down"); },
    dxva2SetBrightness: () => { throw Error("dxva2 down"); },
  };
  const b = createBrightness({ platform: "win32", native });
  await assert.rejects(b.getBrightness(), (e) =>
    e instanceof BrightnessError && /wmi down/.test(e.message) &&
    /dxva2 down/.test(e.message) && e.message.includes(FALLBACK_HINT));
  await assert.rejects(b.setBrightness(50), /Could not set brightness to 50%/);
});

test("calls are serialised in order", async () => {
  const order = [];
  const native = {
    wmiGetBrightness: () => { order.push("get"); return 10; },
    dxva2GetBrightness: () => 10,
    wmiSetBrightness: (p) => { order.push(`set${p}`); return p; },
    dxva2SetBrightness: (p) => p,
  };
  const b = createBrightness({ platform: "win32", native });
  const results = await Promise.all([b.setBrightness(20), b.getBrightness(), b.setBrightness(80)]);
  assert.deepEqual(results, [20, 10, 80]);
  assert.deepEqual(order, ["set20", "get", "set80"]);
});

test("source: no shell/PowerShell/process spawning, koffi is lazy", () => {
  const src = fs.readFileSync(path.join(__dirname, "../src/brightness.js"), "utf8");
  assert.doesNotMatch(src, /child_process|execSync|spawnSync|powershell\.exe|cmd\.exe/i);
  assert.doesNotMatch(src, /^const .*require\("koffi"\)/m);
  assert.match(src, /require\("koffi"\)/); // inside factory default only
  assert.match(src, /root\\\\wmi/);
  assert.match(src, /WmiSetBrightness/);
});

test("every koffi func signature in brightness.js parses", () => {
  let ffi;
  try { ffi = require("koffi"); } catch { return; }
  const src = fs.readFileSync(path.join(__dirname, "../src/brightness.js"), "utf8");
  const sigs = [...src.matchAll(/\.func\("([^"]+)"\)/g)].map((m) => m[1]);
  assert.ok(sigs.length >= 12, `expected >=12 signatures, got ${sigs.length}`);
  for (const s of new Set(sigs)) assert.doesNotThrow(() => ffi.proto(s), s);
  // COM vtable proto shapes + EnumDisplayMonitors callback shape
  assert.doesNotThrow(() => ffi.proto("__stdcall", null, "int32_t",
    ["void *", "void *", "void *", "void *", "void *", "int32_t", "void *", "void *", "_Out_ void **"]));
  assert.doesNotThrow(() => ffi.pointer(ffi.proto("__stdcall", null, "int",
    ["void *", "void *", "void *", "intptr_t"])));
});
