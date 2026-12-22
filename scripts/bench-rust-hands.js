#!/usr/bin/env node
// Bench the Rust hands sidecar (rocky-hands.exe) directly over its stdio
// protocol, and optionally time Rocky's HTTP observe end to end.
//
//   node scripts/bench-rust-hands.js                 read-only: ping/windows/cursor/capture
//   node scripts/bench-rust-hands.js --live          + move/click at the cursor's parked spot
//   node scripts/bench-rust-hands.js --live --input  + type (empty) / drag (1px and back)
//   node scripts/bench-rust-hands.js --n 20 --json
//   node scripts/bench-rust-hands.js --exe path/to/rocky-hands.exe
//   ROCKY_URL=http://host:47615 ROCKY_TOKEN_FILE=token.txt \
//     node scripts/bench-rust-hands.js --rocky-url   time POST /command {action:"observe"}
//
// Safety: nothing destructive. Default run only reads (ping/stats/windows/
// cursor/capture). --live move/click use the exact spot the cursor is parked
// on when the bench starts, so park it on empty desktop first; the cursor is
// left there. --input types "" unless --type-text is given explicitly, and
// drags 1px and back. The Rocky token is read from ROCKY_TOKEN_FILE (or
// ROCKY_TOKEN) and is never printed; observe replies (screenshots) are
// measured by size only, never dumped.
//
// Protocol: stdin JSON lines {id,cmd,...}; stdout JSON line responses.
// capture replies with a JSON header line
// {id,ok,width,height,screen_width,screen_height,bytes,capture_ms}
// followed immediately by `bytes` raw BGRA bytes (which may contain \n).
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { performance } = require("node:perf_hooks");

const APP_ROOT = path.join(__dirname, "..");
const DEFAULT_EXE = path.join(APP_ROOT, "native", "rocky-hands.exe");

function parseArgs(argv) {
  const opts = { live: false, input: false, json: false, n: null, exe: null,
    rockyUrl: null, rockyUrlSet: false, typeText: null, timeoutMs: 10000 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.indexOf("=");
    const key = eq > 0 ? a.slice(0, eq) : a;
    const val = eq > 0 ? a.slice(eq + 1) : null;
    const take = () => (val !== null ? val : argv[++i]);
    switch (key) {
      case "--live": opts.live = true; break;
      case "--input": opts.input = true; break;
      case "--json": opts.json = true; break;
      case "--n": case "--iterations": opts.n = Math.max(1, parseInt(take(), 10) || 1); break;
      case "--exe": opts.exe = take(); break;
      case "--type-text": opts.typeText = take() ?? ""; break;
      case "--timeout-ms": opts.timeoutMs = Math.max(100, parseInt(take(), 10) || 10000); break;
      case "--rocky-url":
        opts.rockyUrlSet = true;
        // Value optional: --rocky-url=http://... or bare flag = use ROCKY_URL.
        opts.rockyUrl = val !== null ? val
          : (argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : null);
        break;
      case "--help": case "-h": opts.help = true; break;
      default: throw new Error(`unknown flag: ${a} (try --help)`);
    }
  }
  if (opts.input && !opts.live) throw new Error("--input needs --live too (input is never sent by default)");
  return opts;
}

const HELP = `bench-rust-hands — time the rocky-hands.exe sidecar directly

  node scripts/bench-rust-hands.js [--live] [--input] [--n N] [--json]
                                   [--exe PATH] [--type-text TEXT]
                                   [--rocky-url[=URL]]

Default: read-only benches (ping, stats, windows, cursor, capture 896,
capture full). If native/rocky-hands.exe is missing, prints pending-live.
--live: also move/click at the cursor's parked spot (park it on empty
desktop first; nothing else is touched).
--live --input: also type ("" unless --type-text given) and a 1px drag.
--rocky-url: also time POST /command {action:"observe"} against
--rocky-url=URL or $ROCKY_URL, token from $ROCKY_TOKEN_FILE or $ROCKY_TOKEN
(never printed).`;

// --- minimal sidecar client (measures the exe, not the JS wrapper) ---
class Sidecar {
  constructor(exePath, timeoutMs) {
    this.timeoutMs = timeoutMs;
    this.nextId = 1;
    this.pending = new Map(); // id -> {resolve,reject,timer,cmd}
    this.chunks = []; this.bufLen = 0; // chunk list: concat-per-chunk is O(n^2) on 8MB frames
    this.raw = null; // {id, header, need} while capture bytes are arriving
    this.stderr = "";
    this.dead = null;
    this.child = spawn(exePath, [], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.child.stdout.on("data", (c) => this._onData(c));
    this.child.stderr.on("data", (c) => { this.stderr = (this.stderr + c).slice(-2000); });
    const die = (err) => {
      if (this.dead) return;
      this.dead = err;
      for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(err); }
      this.pending.clear();
    };
    this.child.on("error", (e) => die(new Error(`sidecar spawn failed: ${e.message}`)));
    this.child.on("exit", (code, sig) =>
      die(new Error(`sidecar exited (code=${code} signal=${sig})${this.stderr ? `: ${this.stderr.trim()}` : ""}`)));
  }
  _take(n) { // consume exactly n bytes from the chunk list
    this.bufLen -= n;
    const first = this.chunks[0];
    if (first.length >= n) {
      const out = first.subarray(0, n);
      if (first.length === n) this.chunks.shift();
      else this.chunks[0] = first.subarray(n);
      return out;
    }
    const parts = [];
    let left = n;
    while (left > 0) {
      const c = this.chunks[0];
      if (c.length <= left) { parts.push(c); this.chunks.shift(); left -= c.length; }
      else { parts.push(c.subarray(0, left)); this.chunks[0] = c.subarray(left); left = 0; }
    }
    return Buffer.concat(parts, n);
  }
  _onData(chunk) {
    this.chunks.push(chunk); this.bufLen += chunk.length;
    for (;;) {
      if (this.raw) {
        if (this.bufLen < this.raw.need) return;
        const data = this._take(this.raw.need); // no copy: bench discards it
        const { id, header } = this.raw;
        this.raw = null;
        this._settle(id, { ...header, data });
        continue;
      }
      let nl = -1, seen = 0;
      for (const c of this.chunks) {
        const i = c.indexOf(0x0a);
        if (i >= 0) { nl = seen + i; break; }
        seen += c.length;
      }
      if (nl < 0) return;
      const line = this._take(nl + 1).toString("utf8").trim();
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; } // ignore non-protocol noise
      const bytes = Number(msg.bytes);
      if (msg.ok !== false && Number.isFinite(bytes) && bytes > 0 &&
          (msg.width !== undefined || msg.capture_ms !== undefined)) {
        this.raw = { id: msg.id, header: msg, need: bytes }; // raw BGRA follows
        continue;
      }
      this._settle(msg.id, msg);
    }
  }
  _settle(id, msg) {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    if (msg && msg.ok === false) p.reject(new Error(`${p.cmd} failed: ${msg.error || "ok:false"}`));
    else p.resolve(msg);
  }
  request(cmd, fields = {}) {
    if (this.dead) return Promise.reject(this.dead);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${cmd} timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer, cmd });
      this.child.stdin.write(JSON.stringify({ id, cmd, ...fields }) + "\n", (err) => {
        if (err) { this.pending.delete(id); clearTimeout(timer); reject(err); }
      });
    });
  }
  close() {
    try { this.child.stdin.end(); } catch { /* already gone */ }
    try { this.child.kill(); } catch { /* already gone */ }
  }
}

// --- stats helpers ---
function summarize(samples) {
  const s = [...samples].sort((a, b) => a - b);
  const avg = s.reduce((a, b) => a + b, 0) / s.length;
  const p50 = s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  const r2 = (v) => Math.round(v * 100) / 100;
  return { n: s.length, avg_ms: r2(avg), p50_ms: r2(p50), min_ms: r2(s[0]), max_ms: r2(s[s.length - 1]) };
}

async function bench(name, count, warmup, fn, results) {
  for (let i = 0; i < warmup; i++) await fn();
  const samples = [];
  let last;
  for (let i = 0; i < count; i++) {
    const t0 = performance.now();
    last = await fn();
    samples.push(performance.now() - t0);
  }
  const row = { name, ...summarize(samples) };
  if (last && typeof last === "object") {
    if (Number.isFinite(last.capture_ms)) row.capture_ms = last.capture_ms;
    if (Number.isFinite(last.bytes)) row.bytes = last.bytes;
    if (last.width && last.height) row.size = `${last.width}x${last.height}`;
    if (last.screen_width && last.screen_height) row.screen = `${last.screen_width}x${last.screen_height}`;
    if (Array.isArray(last.windows)) row.windows = last.windows.length;
  }
  results.push(row);
  return last;
}

function ramMb(stats) {
  if (!stats || typeof stats !== "object") return null;
  for (const v of [stats.ram_mb, stats.ramMB, stats.memory_mb, stats.rss_mb,
                   stats.stats && stats.stats.ram_mb]) {
    if (Number.isFinite(v)) return v;
  }
  return null;
}

async function benchSidecar(opts, out) {
  const exe = opts.exe || process.env.ROCKY_HANDS_EXE || DEFAULT_EXE;
  out.exe = exe;
  if (!fs.existsSync(exe)) {
    out.status = "pending-live";
    out.note = `sidecar not found at ${exe} — build rust-hands and place rocky-hands.exe in native/, then rerun on the laptop`;
    return;
  }
  out.exe_bytes = fs.statSync(exe).size;
  const n = (dflt) => opts.n || dflt;
  const sc = new Sidecar(exe, opts.timeoutMs);
  try {
    await bench("ping", n(50), 2, () => sc.request("ping"), out.results);
    const stats = await sc.request("stats").catch((e) => ({ error: e.message }));
    out.ram_mb = ramMb(stats);
    if (stats && stats.error) out.stats_error = stats.error;
    await bench("windows", n(20), 1, () => sc.request("windows"), out.results);
    const cursor = await bench("cursor", n(50), 2, () => sc.request("cursor"), out.results);
    await bench("capture_896", n(10), 1, () => sc.request("capture", { width: 896 }), out.results);
    await bench("capture_full", n(10), 1, () => sc.request("capture", {}), out.results);

    if (!opts.live) {
      out.note = "read-only run; add --live (cursor parked on empty desktop) for move/click, --live --input for type/drag";
      return;
    }
    // Safe coords = wherever the user parked the cursor. Move is to that same
    // spot, click lands there, cursor ends where it started.
    const x = Math.round(cursor.x), y = Math.round(cursor.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("cursor reply had no x/y; cannot pick safe coords");
    out.safe_coords = { x, y };
    await bench("move", n(20), 1, () => sc.request("move", { x, y }), out.results);
    await bench("click", n(10), 0, () => sc.request("click", { x, y, button: "left", count: 1 }), out.results);
    if (opts.input) {
      const text = opts.typeText ?? "";
      await bench("type", n(10), 0,
        () => sc.request("type", { text_b64: Buffer.from(text, "utf8").toString("base64") }), out.results);
      out.type_chars = [...text].length;
      await bench("drag", n(10), 0,
        () => sc.request("drag", { points: [x, y, x + 1, y, x, y] }), out.results);
      await sc.request("move", { x, y }).catch(() => {}); // leave cursor parked
    }
  } finally {
    sc.close();
  }
}

// Placeholder end-to-end check: time Rocky's observe over HTTP. Token comes
// from ROCKY_TOKEN_FILE (preferred) or ROCKY_TOKEN and is never printed.
async function benchRockyUrl(opts, out) {
  const base = String(opts.rockyUrl || process.env.ROCKY_URL || "").replace(/\/+$/, "");
  let token = "";
  if (process.env.ROCKY_TOKEN_FILE) {
    try { token = fs.readFileSync(process.env.ROCKY_TOKEN_FILE, "utf8").trim(); }
    catch { /* reported below as missing */ }
  }
  if (!token) token = process.env.ROCKY_TOKEN || "";
  if (!base || !token) {
    out.rocky_url = { status: "pending-live",
      note: "set ROCKY_URL and ROCKY_TOKEN_FILE (or ROCKY_TOKEN) to time observe via POST /command" };
    return;
  }
  const count = opts.n || 5;
  const samples = [];
  let lastStatus = null, lastBytes = null, lastOk = null;
  for (let i = 0; i < count; i++) {
    const t0 = performance.now();
    const res = await fetch(`${base}/command`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ action: "observe" }),
      signal: AbortSignal.timeout(Math.max(opts.timeoutMs, 30000)),
    });
    const body = await res.text(); // measured, never printed (holds screenshot)
    samples.push(performance.now() - t0);
    lastStatus = res.status;
    lastBytes = Buffer.byteLength(body);
    try { lastOk = JSON.parse(body).ok ?? null; } catch { lastOk = null; }
  }
  out.rocky_url = { status: "ok", observe: { ...summarize(samples),
    http_status: lastStatus, reply_bytes: lastBytes, reply_ok: lastOk } };
}

function printHuman(out) {
  if (out.status === "pending-live") console.log(`pending-live: ${out.note}`);
  else if (out.exe) {
    console.log(`exe: ${out.exe} (${(out.exe_bytes / 1048576).toFixed(2)} MB)`);
    if (out.ram_mb !== null && out.ram_mb !== undefined) console.log(`ram_mb (stats): ${out.ram_mb}`);
    if (out.safe_coords) console.log(`safe coords (parked cursor): ${out.safe_coords.x},${out.safe_coords.y}`);
  }
  for (const r of out.results) {
    const extra = [r.size && `size=${r.size}`, r.screen && `screen=${r.screen}`,
      r.bytes !== undefined && `bytes=${r.bytes}`,
      r.capture_ms !== undefined && `capture_ms=${r.capture_ms}`,
      r.windows !== undefined && `windows=${r.windows}`].filter(Boolean).join(" ");
    console.log(`${r.name.padEnd(14)} n=${String(r.n).padEnd(3)} avg=${r.avg_ms}ms p50=${r.p50_ms}ms min=${r.min_ms}ms max=${r.max_ms}ms${extra ? "  " + extra : ""}`);
  }
  if (out.note && out.status !== "pending-live") console.log(out.note);
  if (out.rocky_url) {
    const r = out.rocky_url;
    if (r.status === "pending-live") console.log(`rocky-url pending-live: ${r.note}`);
    else console.log(`observe (http) n=${r.observe.n} avg=${r.observe.avg_ms}ms p50=${r.observe.p50_ms}ms ` +
      `http=${r.observe.http_status} reply_bytes=${r.observe.reply_bytes} ok=${r.observe.reply_ok}`);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { console.log(HELP); return; }
  const out = { results: [] };
  await benchSidecar(opts, out);
  if (opts.rockyUrlSet) await benchRockyUrl(opts, out);
  if (opts.json) console.log(JSON.stringify(out, null, 2));
  else printHuman(out);
}

if (require.main === module) {
  main().catch((e) => { console.error(`bench-rust-hands: ${e.message}`); process.exitCode = 1; });
}
module.exports = { parseArgs, summarize, ramMb, Sidecar };
