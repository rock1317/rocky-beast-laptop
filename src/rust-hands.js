// Rocky Rust hands: small native sidecar (native/rocky-hands.exe) for
// capture/mouse/keyboard/windows/takeover, beside the Electron UI/brain.
// Architecture inspired by DeskDive (MIT OR Apache-2.0); original Rocky
// code, no DeskDive source copied. See NOTICE-RUST-HANDS.md.
// Safety: core Safe Loop/approvals unchanged. If the sidecar is missing or
// dies, read-only calls fall back to the old koffi driver; an input call
// that was already sent is never retried (no double click/type).
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const EXT_KEYS = new Set([33, 34, 35, 36, 37, 38, 39, 40, 46,
  0xad, 0xae, 0xaf, 0xb0, 0xb1, 0xb2, 0xb3]);

function findRustHandsExe({ resourcesPath, appPath, env = process.env, fsImpl = fs } = {}) {
  if (env.ROCKY_RUST_HANDS === "0") return null;
  const candidates = [];
  if (env.ROCKY_RUST_HANDS_EXE) candidates.push(env.ROCKY_RUST_HANDS_EXE);
  if (resourcesPath) candidates.push(path.join(resourcesPath, "native", "rocky-hands.exe"));
  if (appPath) candidates.push(path.join(appPath, "native", "rocky-hands.exe"));
  candidates.push(path.join(__dirname, "..", "native", "rocky-hands.exe"));
  if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, "native", "rocky-hands.exe"));
  for (const c of candidates) {
    try { if (c && fsImpl.existsSync(c)) return c; } catch {}
  }
  return null;
}

function createRustHands({ exePath, spawnImpl = spawn, timeoutMs = 10000, log = () => {} } = {}) {
  let child = null, dead = !exePath, nextId = 1, queue = Promise.resolve();
  let buffer = Buffer.alloc(0), pending = null; // one in-flight (ordered input)
  let info = { active: false, exe: exePath || null, pid: null, ram_mb: null, version: null };

  function failPending(error) {
    if (pending) { const p = pending; pending = null; clearTimeout(p.timer); p.reject(error); }
  }
  function onData(chunk) {
    buffer = Buffer.concat([buffer, chunk]);
    if (!pending) return;
    if (pending.needBytes == null) {
      const nl = buffer.indexOf(0x0a);
      if (nl < 0) return;
      const line = buffer.subarray(0, nl).toString("utf8");
      buffer = buffer.subarray(nl + 1);
      let header;
      try { header = JSON.parse(line); } catch { return failPending(Error("Rust hands bad response")); }
      if (!header.ok) {
        const p = pending; pending = null; clearTimeout(p.timer);
        return p.reject(Error(header.error || "Rust hands error"));
      }
      if (pending.capture) {
        pending.header = header;
        pending.needBytes = header.bytes || 0;
      } else {
        const p = pending; pending = null; clearTimeout(p.timer);
        return p.resolve(header);
      }
    }
    if (pending && pending.needBytes != null && buffer.length >= pending.needBytes) {
      const frame = buffer.subarray(0, pending.needBytes);
      buffer = buffer.subarray(pending.needBytes);
      const p = pending; pending = null; clearTimeout(p.timer);
      p.resolve({ ...p.header, bitmap: Buffer.from(frame) });
    }
  }
  function start() {
    if (child || dead) return !dead;
    try {
      child = spawnImpl(exePath, [], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    } catch (e) { dead = true; log("rust-hands spawn failed", String(e.message || e)); return false; }
    info.pid = child.pid || null;
    child.stdout.on("data", onData);
    if (child.stderr) child.stderr.on("data", d => log("rust-hands", String(d).slice(0, 200)));
    const onExit = () => {
      const wasActive = info.active;
      dead = true; info.active = false; child = null;
      failPending(Error("Rust hands exited"));
      if (wasActive) log("rust-hands exited; falling back to old driver");
    };
    child.on("exit", onExit);
    child.on("error", onExit);
    if (child.stdin) child.stdin.on("error", () => {});
    return true;
  }
  function request(cmd, fields = {}, { capture = false } = {}) {
    const run = () => new Promise((resolve, reject) => {
      if (dead || !start()) return reject(Error("Rust hands unavailable"));
      const id = nextId++;
      const timer = setTimeout(() => {
        // A hung sidecar must not block Rocky: kill it, fall back after.
        try { child && child.kill(); } catch {}
        dead = true; info.active = false;
        failPending(Error(`Rust hands timeout: ${cmd}`));
      }, timeoutMs);
      pending = { resolve, reject, timer, capture, needBytes: null, header: null };
      try {
        child.stdin.write(JSON.stringify({ id, cmd, ...fields }) + "\n");
      } catch (e) { failPending(e); }
    });
    const result = queue.then(run, run);
    queue = result.catch(() => {});
    return result;
  }
  async function ping() {
    const r = await request("ping");
    info = { ...info, active: true, pid: r.pid || info.pid,
      ram_mb: r.ram_mb ?? null, version: r.version || null };
    return r;
  }
  return {
    request,
    ping,
    capture: (opts = {}) => request("capture", {
      width: opts.width || 0,
      crop_x: opts.crop?.x || 0, crop_y: opts.crop?.y || 0,
      crop_w: opts.crop?.w || 0, crop_h: opts.crop?.h || 0,
    }, { capture: true }),
    status: () => ({ ...info, active: info.active && !dead }),
    get active() { return info.active && !dead; },
    close() { try { child && child.kill(); } catch {} dead = true; info.active = false; },
  };
}

// Override the hot driver methods with Rust; everything else (UIA elements,
// invokeElement, openApp/Uri/Folder, brightness) stays on the old driver.
function wrapDriverWithRust(base, rust, { VK = {} } = {}) {
  if (!rust) return base;
  const readOnly = (fn, fallback) => async (...args) => {
    if (!rust.active) return fallback(...args);
    try { return await fn(...args); }
    catch { return fallback(...args); } // safe: no side effect to duplicate
  };
  const input = (fn, fallback) => async (...args) => {
    if (!rust.active) return fallback(...args);
    return fn(...args); // sent once; error surfaces, never retried
  };
  const keyCodes = name => {
    const parts = String(name).toLowerCase().replace(/\s+/g, "_")
      .replace(/page-down/g, "page_down").replace(/page-up/g, "page_up").split("+");
    const codes = parts.map(p => VK[p]);
    if (codes.some(c => c == null)) throw Error(`Unsupported shortcut: ${name}`);
    return { codes, ext: codes.map(c => (EXT_KEYS.has(c) ? 1 : 0)) };
  };
  return {
    ...base,
    _rustHands: () => rust.status(),
    windows: readOnly(async () => (await rust.request("windows")).windows || [], base.windows),
    cursor: readOnly(async () => {
      const r = await rust.request("cursor"); return { x: r.x, y: r.y };
    }, base.cursor),
    lastInputAt: readOnly(async () => {
      const r = await rust.request("last_input");
      return Date.now() - (r.age_ms || 0);
    }, base.lastInputAt),
    move: input((x, y) => rust.request("move", { x: Math.round(x), y: Math.round(y) }), base.move),
    click: input(async (x, y, button = "left", count = 1) => {
      const r = await rust.request("click",
        { x: Math.round(x), y: Math.round(y), button, count });
      return { cursor_restored: !!r.cursor_restored };
    }, base.click),
    drag: input(points => rust.request("drag",
      { points: (points || []).flatMap(p => [Math.round(p.x), Math.round(p.y)]) }), base.drag),
    dragMany: input(async lines => {
      let strokes = 0, points = 0;
      for (const line of lines || []) {
        await rust.request("drag",
          { points: line.flatMap(p => [Math.round(p.x), Math.round(p.y)]) });
        strokes++; points += line.length;
      }
      return { strokes, points };
    }, base.dragMany),
    scroll: input(dy => rust.request("scroll", { dy: Math.round(dy) }), base.scroll),
    volumeSet: input(percent => rust.request("volume_set", { percent: Math.round(percent) }),
      async percent => { for (let i=0;i<50;i++) await base.key("volume_down");
        for (let i=0;i<Math.round(percent/2);i++) await base.key("volume_up"); }),
    type: input(text => rust.request("type",
      { text_b64: Buffer.from(String(text), "utf8").toString("base64") }), base.type),
    key: input(name => rust.request("key", keyCodes(name)), base.key),
    closeWindow: input(async w => {
      await rust.request("close_window", { window_id: String(w.id) });
      return { closed: w.title };
    }, base.closeWindow),
    windowAction: input(async (kind, w) => {
      await rust.request("window_action", { kind, window_id: String(w.id) });
      return { window: w.title };
    }, base.windowAction),
    power: input(async kind => {
      await rust.request("power", { kind });
      return kind === "lock" ? { locked: true } : { sleeping: true };
    }, base.power),
  };
}

module.exports = { createRustHands, wrapDriverWithRust, findRustHandsExe, EXT_KEYS };
