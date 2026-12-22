// Tests for src/rust-hands.js (JS wrapper around the rocky-hands.exe Rust
// sidecar). The wrapper is written separately, so: if it is missing, every
// test skips gracefully; result *shapes* are read flexibly (Buffer vs
// {data}, full response vs unwrapped), while the spec'd behaviour is strict:
//   createRustHands({exePath,spawnImpl}) -> {request,capture,ping,status,close,active}
//   wrapDriverWithRust(baseDriver,rustHands,{VK})
//   findRustHandsExe({resourcesPath,appPath,env,fsImpl})
// Protocol: stdin JSON lines {id,cmd,...}; stdout JSON lines; capture =
// JSON header line + raw BGRA bytes. No real exe is spawned: spawnImpl is a
// fake child (EventEmitter + capturing stdin.write + stdout emitter).
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("node:events");
const path = require("node:path");

let mod = null, loadError = null;
try {
  mod = require("../src/rust-hands.js");
} catch (e) {
  // Only "wrapper not written yet" skips; a broken wrapper must fail loudly.
  if (e.code === "MODULE_NOT_FOUND" && /rust-hands/.test(e.message)) loadError = e;
  else throw e;
}
if (!mod) {
  test("src/rust-hands.js", { skip: "wrapper not present yet (written separately)" }, () => {});
  return; // top-level return is fine in CommonJS
}

const tick = () => new Promise((r) => setImmediate(r));
const race = (p, ms) => Promise.race([p, new Promise((_, rej) =>
  setTimeout(() => rej(new Error(`timed out after ${ms}ms`)), ms))]);
const need = (t, name) => {
  if (typeof mod[name] !== "function") { t.skip(`exports.${name} missing`); return false; }
  return true;
};

// --- fake sidecar child ---
const CAPTURE_PAYLOAD = Buffer.from([10, 0, 0, 255, 0x7b, 0x22, 10, 255]); // BGRA, contains \n and {"
function defaultReply(req) {
  switch (req.cmd) {
    case "ping": return { id: req.id, ok: true, pong: true };
    case "stats": return { id: req.id, ok: true, ram_mb: 12.5 };
    case "cursor": return { id: req.id, ok: true, x: 11, y: 22 };
    case "windows": return { id: req.id, ok: true, windows: [] };
    case "last_input": return { id: req.id, ok: true, idle_ms: 0 };
    default: return { id: req.id, ok: true };
  }
}
function makeFakeChild({ auto = true } = {}) {
  const child = new EventEmitter();
  child.pid = 4242;
  child.written = [];      // parsed request objects, in order
  child.killed = false;
  child.stdinEnded = false;
  child.dead = false;
  const stdin = new EventEmitter();
  stdin.write = (chunk, enc, cb) => {
    if (typeof enc === "function") cb = enc;
    if (child.dead) { if (cb) cb(new Error("EPIPE")); return false; }
    const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let req; try { req = JSON.parse(line); } catch { continue; }
      child.written.push(req);
      if (auto) queueMicrotask(() => { if (!child.dead) child.respond(req); });
    }
    if (cb) cb();
    return true;
  };
  stdin.end = () => { child.stdinEnded = true; };
  const stdout = new EventEmitter();
  stdout.setEncoding = () => {}; stdout.resume = () => {}; stdout.pause = () => {};
  const stderr = new EventEmitter();
  stderr.setEncoding = () => {}; stderr.resume = () => {}; stderr.pause = () => {};
  child.stdin = stdin; child.stdout = stdout; child.stderr = stderr;
  child.emitRaw = (buf) => stdout.emit("data", Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
  child.respond = (req, fields) => {
    if (req.cmd === "capture" && !fields) {
      const header = { id: req.id, ok: true, width: 2, height: 1,
        screen_width: 1920, screen_height: 1080,
        bytes: CAPTURE_PAYLOAD.length, capture_ms: 3 };
      child.emitRaw(Buffer.concat([Buffer.from(JSON.stringify(header) + "\n"), CAPTURE_PAYLOAD]));
    } else {
      child.emitRaw(JSON.stringify(fields || defaultReply(req)) + "\n");
    }
  };
  child.die = (code = 1) => {
    if (child.dead) return;
    child.dead = true;
    child.emit("exit", code, null);
    child.emit("close", code, null);
  };
  child.kill = () => { child.killed = true; queueMicrotask(() => child.die(0)); return true; };
  return child;
}
function makeHarness(opts) {
  const calls = [], children = [];
  const spawnImpl = (...args) => {
    calls.push(args);
    const child = makeFakeChild(opts);
    children.push(child);
    return child;
  };
  return { calls, children, spawnImpl };
}
const EXE = path.join("C:", "fake", "native", "rocky-hands.exe");
function create(harness) {
  return mod.createRustHands({ exePath: EXE, spawnImpl: harness.spawnImpl });
}
// Spawn may be eager (in create) or lazy (first ping/request), and a boot
// ping may be sent either way. Normalise: trigger, answer boot requests in
// manual mode, return the child. Tests slice child.written from a base index
// taken after boot so boot traffic never pollutes assertions.
async function boot(harness, rh, { auto }) {
  await tick();
  let pingP = null;
  if (!harness.children.length && typeof rh.ping === "function") {
    pingP = Promise.resolve().then(() => rh.ping()).catch(() => null);
    await tick(); await tick();
  }
  const child = harness.children[0];
  assert.ok(child, "spawnImpl was never called");
  if (!auto) for (const req of [...child.written]) child.respond(req);
  if (pingP) await race(pingP, 2000).catch(() => null);
  await tick();
  return child;
}
async function activeState(rh) {
  if (typeof rh.active === "boolean") return rh.active;
  if (typeof rh.active === "function") return !!rh.active();
  try {
    const s = typeof rh.status === "function" ? await race(rh.status(), 1000) : null;
    if (s && typeof s === "object")
      for (const k of ["active", "ok", "running", "alive", "connected"])
        if (typeof s[k] === "boolean") return s[k];
    if (typeof s === "string")
      return /active|running|alive|ok/i.test(s) && !/inactive|dead|stopped|down/i.test(s);
  } catch { /* fall through */ }
  return null; // undeterminable from the exposed surface
}
async function closeQuiet(rh) {
  try { if (rh && typeof rh.close === "function") await race(rh.close(), 1000); } catch { /* cleanup */ }
}
const markerOf = (res) => res && (res.marker ?? (res.result && res.result.marker) ??
  (res.data && !Buffer.isBuffer(res.data) && res.data.marker));
function bytesOf(res) {
  if (Buffer.isBuffer(res)) return res;
  if (!res || typeof res !== "object") return null;
  for (const k of ["data", "bitmap", "bytes", "bgra", "raw", "buffer", "pixels"]) {
    if (Buffer.isBuffer(res[k])) return res[k];
    if (res[k] instanceof Uint8Array) return Buffer.from(res[k]);
  }
  return null;
}
const dimOf = (res, k) => res && (res[k] ?? (res.header && res.header[k]) ?? (res.meta && res.meta[k]));

test("createRustHands spawns exePath via spawnImpl; ping/status/active work", { timeout: 5000 }, async (t) => {
  if (!need(t, "createRustHands")) return;
  const h = makeHarness({ auto: true });
  const rh = create(h);
  try {
    await boot(h, rh, { auto: true });
    assert.ok(String(h.calls[0][0]).includes("rocky-hands.exe"),
      `spawnImpl first arg should be the exe path, got ${h.calls[0][0]}`);
    if (typeof rh.ping === "function") {
      const res = await race(rh.ping(), 2000);
      assert.ok(res === true || (res && res.ok !== false), `ping should succeed, got ${JSON.stringify(res)}`);
    }
    if (typeof rh.status === "function") assert.notEqual(await rh.status(), undefined);
    const active = await activeState(rh);
    if (active !== null) assert.equal(active, true, "active should be true while sidecar is alive");
  } finally { await closeQuiet(rh); }
});

test("request/response id matching (out-of-order replies resolve the right promise)", { timeout: 5000 }, async (t) => {
  if (!need(t, "createRustHands")) return;
  const h = makeHarness({ auto: false });
  const rh = create(h);
  try {
    const child = await boot(h, rh, { auto: false });
    const base = child.written.length;
    const pPing = rh.request("ping");
    const pCursor = rh.request("cursor");
    await tick(); await tick();
    let reqs = child.written.slice(base);
    assert.ok(reqs.length >= 1, "request() wrote nothing to stdin");
    for (const r of reqs) assert.ok(r.id !== undefined && r.cmd, `request needs id+cmd: ${JSON.stringify(r)}`);
    const reply = (req) => child.respond(req,
      { id: req.id, ok: true, marker: `${req.cmd}-resp`, x: 11, y: 22 });
    if (reqs.length >= 2) {
      assert.notEqual(reqs[0].id, reqs[1].id, "concurrent requests need distinct ids");
      [...reqs].reverse().forEach(reply); // answer backwards on purpose
    } else {
      reply(reqs[0]); // wrapper serialises: answer, then the second is written
      await tick(); await tick();
      reqs = child.written.slice(base);
      assert.equal(reqs.length, 2, "second request never written");
      reply(reqs[1]);
    }
    assert.equal(markerOf(await race(pPing, 2000)), "ping-resp");
    assert.equal(markerOf(await race(pCursor, 2000)), "cursor-resp");
  } finally { await closeQuiet(rh); }
});

test("capture header+bytes framing survives split chunks and \\n inside BGRA", { timeout: 5000 }, async (t) => {
  if (!need(t, "createRustHands")) return;
  const h = makeHarness({ auto: false });
  const rh = create(h);
  try {
    const child = await boot(h, rh, { auto: false });
    const base = child.written.length;
    assert.equal(typeof rh.capture, "function", "capture() missing");
    const p = rh.capture({ width: 896 });
    await tick(); await tick();
    const req = child.written.slice(base).find((r) => r.cmd === "capture");
    assert.ok(req, `no capture request written: ${JSON.stringify(child.written.slice(base))}`);
    if (req.width !== undefined) assert.equal(req.width, 896);
    const header = { id: req.id, ok: true, width: 2, height: 1,
      screen_width: 1920, screen_height: 1080,
      bytes: CAPTURE_PAYLOAD.length, capture_ms: 3 };
    const frame = Buffer.concat([Buffer.from(JSON.stringify(header) + "\n"), CAPTURE_PAYLOAD]);
    const headerLen = frame.length - CAPTURE_PAYLOAD.length;
    child.emitRaw(frame.subarray(0, 5));                    // split inside header
    await tick();
    child.emitRaw(frame.subarray(5, headerLen + 3));        // rest of header + part of pixels
    await tick();
    child.emitRaw(frame.subarray(headerLen + 3));           // remaining pixels
    const res = await race(p, 2000);
    const bytes = bytesOf(res);
    assert.ok(bytes, `capture result carries no byte buffer: ${JSON.stringify(res)}`);
    assert.deepEqual(bytes, CAPTURE_PAYLOAD);
    if (dimOf(res, "width") !== undefined) assert.equal(dimOf(res, "width"), 2);
    if (dimOf(res, "height") !== undefined) assert.equal(dimOf(res, "height"), 1);
  } finally { await closeQuiet(rh); }
});

test("sidecar death: pending request settles and active flag drops (or respawn)", { timeout: 5000 }, async (t) => {
  if (!need(t, "createRustHands")) return;
  const h = makeHarness({ auto: false });
  const rh = create(h);
  try {
    const child = await boot(h, rh, { auto: false });
    const pending = rh.request("windows");
    await tick(); await tick();
    child.die(1);
    let outcome;
    try { await race(pending, 2000); outcome = "resolved"; }
    catch (e) { outcome = /timed out/.test(e.message) ? "hung" : "rejected"; }
    assert.notEqual(outcome, "hung", "pending request hung after sidecar death");
    if (outcome === "resolved")
      assert.ok(h.calls.length > 1, "request resolved after death without a respawn");
    await tick();
    const active = await activeState(rh);
    if (active !== null && h.calls.length === 1)
      assert.equal(active, false, "active must drop when the sidecar dies (fallback flag)");
  } finally { await closeQuiet(rh); }
});

test("close() stops the child and is idempotent", { timeout: 5000 }, async (t) => {
  if (!need(t, "createRustHands")) return;
  const h = makeHarness({ auto: true });
  const rh = create(h);
  const child = await boot(h, rh, { auto: true });
  assert.equal(typeof rh.close, "function", "close() missing");
  await race(rh.close(), 2000);
  assert.ok(child.killed || child.stdinEnded, "close() neither killed the child nor ended stdin");
  await race(rh.close(), 2000); // second close must not throw/hang
  const active = await activeState(rh);
  if (active !== null) assert.equal(active, false);
});

// --- wrapDriverWithRust ---
const VK = { enter: 13, tab: 9, escape: 27, left: 37, right: 39,
  ctrl: 17, shift: 16, alt: 18, a: 65, c: 67, l: 76 };
function fakeBase() {
  const calls = [];
  const rec = (method) => async (...args) => { calls.push({ method, args }); return { via: "base", method }; };
  return { calls, click: rec("click"), type: rec("type"), key: rec("key"),
    move: rec("move"), drag: rec("drag"), scroll: rec("scroll"),
    cursor: rec("cursor"), windows: rec("windows"), screenshot: rec("screenshot"),
    openApp: rec("openApp"), lastInputAt: rec("lastInputAt") };
}
function fakeRust({ active = true, fail = false } = {}) {
  const requests = [];
  return { active, requests,
    async request(cmd, fields = {}) {
      requests.push({ cmd, fields });
      if (fail) throw new Error("sidecar dead");
      return { ok: true, cmd, ...fields, x: 11, y: 22, windows: [] };
    },
    async capture(opts) { requests.push({ cmd: "capture", fields: opts });
      return { ok: true, width: 896, height: 504, data: Buffer.alloc(4) }; },
    async ping() { return { ok: true }; },
    status() { return { active: this.active }; },
    async close() {} };
}
const flatPoints = (points) => (points || []).flatMap((p) =>
  Array.isArray(p) ? p : (p && typeof p === "object" ? [p.x, p.y] : [p]));

test("wrapDriverWithRust maps click/type/key/drag/move to sidecar commands", { timeout: 5000 }, async (t) => {
  if (!need(t, "wrapDriverWithRust")) return;
  const base = fakeBase(), rust = fakeRust();
  const d = mod.wrapDriverWithRust(base, rust, { VK });

  await d.click(10, 20, "right", 2);
  let r = rust.requests.at(-1);
  assert.equal(r.cmd, "click");
  assert.deepEqual({ x: r.fields.x, y: r.fields.y, button: r.fields.button, count: r.fields.count },
    { x: 10, y: 20, button: "right", count: 2 });

  await d.type("hi\n");
  r = rust.requests.at(-1);
  assert.equal(r.cmd, "type");
  const typed = r.fields.text_b64 !== undefined
    ? Buffer.from(r.fields.text_b64, "base64").toString("utf8") : r.fields.text;
  assert.equal(typed, "hi\n", "type must carry the text (text_b64 per protocol)");

  await d.key("ctrl+c");
  r = rust.requests.at(-1);
  assert.equal(r.cmd, "key");
  assert.deepEqual(r.fields.codes, [VK.ctrl, VK.c]);
  if (r.fields.ext !== undefined) assert.ok(Array.isArray(r.fields.ext));

  await d.key("left"); // extended key: code maps through VK, ext flags it
  r = rust.requests.at(-1);
  assert.equal(r.cmd, "key");
  assert.deepEqual(r.fields.codes, [VK.left]);
  if (Array.isArray(r.fields.ext) && r.fields.ext.length)
    assert.ok(r.fields.ext[0] === 1 || r.fields.ext[0] === true,
      `left arrow should be marked extended, ext=${JSON.stringify(r.fields.ext)}`);

  if (typeof d.drag === "function") {
    await d.drag([{ x: 1, y: 2 }, { x: 3, y: 4 }]);
    r = rust.requests.at(-1);
    assert.equal(r.cmd, "drag");
    assert.deepEqual(flatPoints(r.fields.points), [1, 2, 3, 4]);
  }
  if (typeof d.move === "function") {
    await d.move(5, 6);
    r = rust.requests.at(-1);
    assert.equal(r.cmd, "move");
    assert.deepEqual({ x: r.fields.x, y: r.fields.y }, { x: 5, y: 6 });
  }
  assert.equal(base.calls.length, 0, `base driver used while rust active: ${JSON.stringify(base.calls)}`);

  // Base-only methods still pass through when the wrapper exposes them.
  if (typeof d.openApp === "function") {
    await d.openApp("Notepad");
    assert.ok(base.calls.some((c) => c.method === "openApp"), "openApp should reach the base driver");
  }
});

test("wrapDriverWithRust falls back to base when rust inactive or failing", { timeout: 5000 }, async (t) => {
  if (!need(t, "wrapDriverWithRust")) return;
  { // death fallback flag: active=false -> base, sidecar untouched
    const base = fakeBase(), rust = fakeRust({ active: false });
    const d = mod.wrapDriverWithRust(base, rust, { VK });
    const res = await d.click(10, 20);
    assert.equal(rust.requests.length, 0);
    assert.deepEqual(base.calls.map((c) => c.method), ["click"]);
    assert.deepEqual(base.calls[0].args.slice(0, 2), [10, 20]);
    if (res && res.via) assert.equal(res.via, "base");
    await d.type("x");
    assert.deepEqual(base.calls.map((c) => c.method), ["click", "type"]);
  }
  { // Sidecar error mid-call: either base retry, or the error propagates.
    // What must never happen is both/neither ambiguity — a click that may
    // have landed must not silently re-fire on the base driver, and a
    // swallowed error must mean the base actually did it.
    const base = fakeBase(), rust = fakeRust({ active: true, fail: true });
    const d = mod.wrapDriverWithRust(base, rust, { VK });
    let threw = false;
    try { await d.click(30, 40); } catch { threw = true; }
    const baseClicked = base.calls.some((c) => c.method === "click" &&
      c.args[0] === 30 && c.args[1] === 40);
    assert.ok(threw !== baseClicked,
      `mid-call failure must retry on base XOR propagate (threw=${threw}, baseClicked=${baseClicked})`);
  }
});

test("wrapped driver falls back after the real sidecar child dies", { timeout: 5000 }, async (t) => {
  if (!need(t, "createRustHands") || !need(t, "wrapDriverWithRust")) return;
  const h = makeHarness({ auto: true });
  const rh = create(h);
  try {
    const child = await boot(h, rh, { auto: true });
    const base = fakeBase();
    const d = mod.wrapDriverWithRust(base, rh, { VK });
    await d.click(10, 20); // via rust while alive
    assert.equal(base.calls.length, 0);
    child.die(1);
    await tick(); await tick();
    await race(d.click(30, 40), 3000);
    const active = await activeState(rh);
    if (active === false) {
      assert.ok(base.calls.some((c) => c.method === "click" && c.args[0] === 30),
        "after death, click must fall back to the base driver");
    } else {
      // Respawn design: click succeeded through a fresh sidecar instead.
      assert.ok(h.calls.length > 1, "click after death neither fell back nor respawned");
    }
  } finally { await closeQuiet(rh); }
});

// --- findRustHandsExe ---
const fakeFs = (exists) => ({
  existsSync: exists,
  statSync: (p) => { if (!exists(p)) throw new Error("ENOENT"); return { isFile: () => true }; },
  accessSync: (p) => { if (!exists(p)) throw new Error("ENOENT"); },
});

test("findRustHandsExe honours env override", { timeout: 5000 }, async (t) => {
  if (!need(t, "findRustHandsExe")) return;
  const custom = "/custom/rocky-hands.exe";
  const found = mod.findRustHandsExe({
    resourcesPath: "/res", appPath: "/app",
    env: { ROCKY_HANDS_EXE: custom, ROCKY_HANDS_PATH: custom, ROCKY_RUST_HANDS_EXE: custom },
    fsImpl: fakeFs(() => true),
  });
  assert.ok(found && String(found).endsWith("rocky-hands.exe"), `env override ignored: ${found}`);
  assert.ok(String(found).includes("custom"), `env override should win, got ${found}`);
});

test("findRustHandsExe finds bundled exe and returns falsy when absent", { timeout: 5000 }, async (t) => {
  if (!need(t, "findRustHandsExe")) return;
  const found = mod.findRustHandsExe({
    resourcesPath: "/res", appPath: "/app", env: {},
    fsImpl: fakeFs((p) => String(p).includes("rocky-hands.exe")),
  });
  assert.ok(found && String(found).endsWith("rocky-hands.exe"), `bundled exe not found: ${found}`);
  assert.ok(String(found).startsWith("/res") || String(found).startsWith("/app"),
    `exe should live under resourcesPath/appPath, got ${found}`);
  const missing = mod.findRustHandsExe({
    resourcesPath: "/res", appPath: "/app", env: {}, fsImpl: fakeFs(() => false),
  });
  assert.ok(!missing, `absent exe should be falsy, got ${missing}`);
});
