// Rocky: Rock's sub-control API inside Opensky (Harshith's fork).
// Starts automatically with Opensky: binds the laptop's Tailscale address
// (100.64.0.0/10, auto-detected) so Rock can reach Rocky through the
// tailnet, falling back to localhost when Tailscale is off. ROCKY_HOST may
// override. Public/LAN addresses are refused. Every request
// needs the bearer token. The token lives in a file in the app's userData
// folder (mode 0600) or ROCKY_TOKEN; never log it.
const http = require("node:http");
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");
const { randomBytes, timingSafeEqual } = require("node:crypto");
const { validate } = require("./commands");
const { effects } = require("./controls/cost");

const RISKY = new Set(effects.filter((e) => e !== "none"));
// One action at a time, small bodies, no shell, no arbitrary programs:
// "open" only accepts Opensky's listed apps/folders via validate().
const ACTIONS = {
  screenshot: null,
  stop: null,
  click: "click",
  double_click: "double_click",
  right_click: "right_click",
  move: "move",
  scroll: "scroll",
  type: "type",
  key: "press",
  open: "open",
  wait: "wait",
};

// Only loopback, all-interfaces (explicit fallback), or a Tailscale
// CGNAT address (100.64.0.0/10) may be bound. Anything else (a LAN or
// public IP) is refused so Rocky is never exposed by a typo.
function isTailnet(value) {
  const parts = String(value).split(".").map(Number);
  return (
    parts.length === 4 &&
    parts.every((p) => Number.isInteger(p) && p >= 0 && p <= 255) &&
    parts[0] === 100 &&
    parts[1] >= 64 &&
    parts[1] <= 127
  );
}

// Find this machine's Tailscale IPv4 (100.64.0.0/10) among its network
// interfaces, so no .bat file or env var is needed. Null when Tailscale
// is off/not installed.
function detectTailnetHost(interfaces = os.networkInterfaces()) {
  for (const addrs of Object.values(interfaces || {}))
    for (const addr of addrs || [])
      if (!addr.internal && addr.family === "IPv4" && isTailnet(addr.address))
        return addr.address;
  return null;
}

function resolveHost(host, interfaces) {
  if (host === undefined || host === null || String(host).trim() === "")
    return detectTailnetHost(interfaces) || "127.0.0.1";
  const value = String(host).trim();
  if (["127.0.0.1", "::1", "0.0.0.0"].includes(value)) return value;
  if (isTailnet(value)) return value;
  throw Error(`Refusing to bind Rocky to ${value}`);
}

function loadToken(dir) {
  if (process.env.ROCKY_TOKEN) return process.env.ROCKY_TOKEN;
  const file = path.join(dir, "rocky-token");
  try {
    const saved = fs.readFileSync(file, "utf8").trim();
    if (saved.length >= 32) return saved;
  } catch {}
  const token = randomBytes(32).toString("hex");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, token, { mode: 0o600 });
  return token;
}

function authorized(req, token) {
  const given = String(req.headers.authorization || "").replace(/^Bearer /, "");
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

// A step needs Harshith's on-screen approval when Rock declares a risky
// effect (pay/delete/send/move/run/agree) or presses Delete. Rock cannot
// approve itself: approval is the injected local dialog only.
function needsApproval(step) {
  if (RISKY.has(step.effect)) return true;
  return step.action === "press" && /(^|\+)delete$/.test(step.text || "");
}

function toStep(body) {
  if (!body || typeof body !== "object") throw Error("Bad command");
  const action = ACTIONS[body.action];
  if (action === undefined) throw Error("Unsupported action");
  if (!effects.includes(body.effect ?? "none")) throw Error("Bad effect");
  if (action === null) return { action: body.action, effect: "none" };
  const step = { action, effect: body.effect ?? "none" };
  for (const k of ["x", "y", "dy", "text"]) if (body[k] !== undefined) step[k] = body[k];
  validate([step]); // positions 0-1000, listed apps only, valid chords
  return step;
}

// deps: { act(steps), screenshot() -> dataURL, stop(), approve(step)->bool,
//         log(line), tokenDir, port, host }
function createRocky(deps) {
  let host = resolveHost(deps.host ?? process.env.ROCKY_HOST, deps.interfaces);
  const token = deps.token || loadToken(deps.tokenDir);
  let busy = false;
  const log = deps.log || (() => {});

  async function run(body) {
    const step = toStep(body);
    if (step.action === "stop") {
      deps.stop();
      log("rocky stop");
      return { ok: true, action: "stop" };
    }
    if (busy) throw Object.assign(Error("Busy"), { status: 409 });
    busy = true;
    try {
      if (step.action === "screenshot") {
        const image = await deps.screenshot();
        log("rocky screenshot");
        return { ok: true, action: "screenshot", image };
      }
      if (needsApproval(step)) {
        const allowed = await deps.approve(step);
        log(`rocky approval ${step.action} ${step.effect} ${allowed ? "allowed" : "denied"}`);
        if (!allowed)
          throw Object.assign(Error("Denied by Harshith"), { status: 403 });
      }
      const result = await deps.act([step]);
      log(`rocky ${step.action} done`); // never log typed text
      return { ok: true, action: step.action, result: result ?? null };
    } finally {
      busy = false;
    }
  }

  const server = http.createServer((req, res) => {
    const send = (status, value) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (!authorized(req, token)) return send(401, { ok: false, error: "Unauthorized" });
    if (req.method === "GET" && req.url === "/health")
      return send(200, { ok: true, service: "rocky", busy });
    if (req.method !== "POST" || req.url !== "/command")
      return send(404, { ok: false, error: "Not found" });
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 65536) req.destroy();
    });
    req.on("end", async () => {
      try {
        send(200, await run(JSON.parse(raw || "{}")));
      } catch (error) {
        send(error.status || 400, { ok: false, error: error.message });
      }
    });
  });
  const listen = () =>
    new Promise((resolve, reject) => {
      const attempt = (bindHost, isFallback) => {
        const onError = (error) => {
          if (!isFallback && bindHost !== "127.0.0.1") {
            log(`rocky bind ${bindHost} failed, falling back to 127.0.0.1`);
            host = "127.0.0.1";
            attempt(host, true);
          } else reject(error);
        };
        server.once("error", onError);
        server.listen(deps.port ?? 47615, bindHost, () => {
          server.removeListener("error", onError);
          log(`rocky listening on ${bindHost}:${server.address().port}`);
          resolve(server.address().port);
        });
      };
      attempt(host, false);
    });
  const close = () => {
    server.closeAllConnections?.();
    server.close();
  };
  return { server, listen, close, run, needsApproval, get host() { return host; } };
}

module.exports = { createRocky, loadToken, toStep, needsApproval, resolveHost, detectTailnetHost };
