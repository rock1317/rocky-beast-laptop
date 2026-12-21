// Rocky: eyes + hands only (Harshith's model). Rocky feeds live info
// (windows/screen/elements/RAM/apps) to Rock and executes single direct
// commands Rock sends. Rocky does not think or act alone: no Gemini/AI
// agent path exists in this API; Rock is the brain.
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
const { randomBytes, timingSafeEqual, createHash } = require("node:crypto");
const { resolveFolder } = require("./folders");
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
  open_folder: "open_folder",
  open_path: "open_folder",
  list_windows: "list_windows",
  close_window: "close_window",
  close_app: "close_app",
  focus_window: "focus_window",
  open_app: "open_app",
  click_element: "click_element",
  list_elements: "list_elements",
  open_url: "open_url",
  minimize_window: "minimize_window",
  maximize_window: "maximize_window",
  restore_window: "restore_window",
  status: "status",
  live_feed: "live_feed",
  running_apps: "running_apps",
  close_all: "close_all",
  wait_for_window: "wait_for_window",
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

const hashToken = (t) => createHash("sha256").update(String(t)).digest("hex");
function authorized(req, token, pairedHashes = []) {
  const given = String(req.headers.authorization || "").replace(/^Bearer /, "");
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  if (a.length === b.length && timingSafeEqual(a, b)) return true;
  return pairedHashes.includes(hashToken(given));
}
// Paired tokens (Rock) are stored only as SHA-256 hashes. Pairing needs
// Harshith to click Allow on the laptop; the new token is returned once,
// over the encrypted tailnet only. Delete rocky-authorized.json to revoke.
function loadPaired(dir) {
  try {
    const list = JSON.parse(
      fs.readFileSync(path.join(dir, "rocky-authorized.json"), "utf8"),
    );
    return Array.isArray(list)
      ? list.filter((h) => /^[0-9a-f]{64}$/.test(h))
      : [];
  } catch {
    return [];
  }
}
function savePaired(dir, hashes) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "rocky-authorized.json"),
    JSON.stringify(hashes),
    { mode: 0o600 },
  );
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
  if (action === null) {
    const step = { action: body.action, effect: "none" };
    if (
      ["screenshot", "live_feed"].includes(body.action) &&
      body.region !== undefined
    ) {
      const r = body.region;
      const ok =
        r &&
        ["x", "y", "width", "height"].every(
          (k) => Number.isFinite(r[k]) && r[k] >= 0 && r[k] <= 1000,
        ) &&
        r.width > 0 &&
        r.height > 0 &&
        r.x + r.width <= 1000 &&
        r.y + r.height <= 1000;
      if (!ok) throw Error("Bad region (0-1000 grid)");
      step.region = r;
    }
    return step;
  }
  const step = { action, effect: body.effect ?? "none" };
  for (const k of ["x", "y", "dy", "text", "region", "timeout_ms"])
    if (body[k] !== undefined) step[k] = body[k];
  if (
    [
      "list_windows",
      "close_window",
      "close_app",
      "focus_window",
      "open_app",
      "click_element",
      "list_elements",
      "minimize_window",
      "maximize_window",
      "restore_window",
      "status",
      "live_feed",
      "running_apps",
      "close_all",
      "wait_for_window",
    ].includes(action)
  ) {
    if (
      ![
        "list_windows",
        "list_elements",
        "status",
        "live_feed",
        "running_apps",
        "close_all",
      ].includes(action) &&
      (typeof step.text !== "string" || !step.text.trim())
    )
      throw Error("Bad name");
    return step;
  }
  if (action === "open_url") {
    let url;
    try {
      url = new URL(step.text);
    } catch {
      throw Error("Bad URL");
    }
    if (!["http:", "https:"].includes(url.protocol))
      throw Error("Only http/https URLs");
    step.text = url.href;
    return step;
  }
  if (action === "open_folder") {
    if (typeof step.text !== "string" || !step.text.trim())
      throw Error("Bad folder");
    return step; // folders.resolveFolder enforces the allowlist at run time
  }
  validate([step]); // positions 0-1000, listed apps only, valid chords
  return step;
}

const NAV_ACTIONS = new Set([
  "list_windows",
  "close_window",
  "close_app",
  "focus_window",
  "open_app",
  "click_element",
  "list_elements",
  "minimize_window",
  "maximize_window",
  "restore_window",
  "close_all",
  "wait_for_window",
]);
// Sensitive windows: Rocky refuses input/screenshot/elements there.
// Approval cannot override; Harshith does those himself.
const SENSITIVE =
  /password|passcode|otp|one[- ]time code|bank|banking|upi|payment gateway|card number|cvv|1password|bitwarden|keepass|credential/i;
function isSensitive(win) {
  return !!win && SENSITIVE.test(`${win.title || ""} ${win.app || ""}`);
}

// deps: { act(steps), screenshot() -> dataURL, stop(), approve(step)->bool,
//         log(line), tokenDir, port, host }
function createRocky(deps) {
  let host = resolveHost(deps.host ?? process.env.ROCKY_HOST, deps.interfaces);
  const token = deps.token || loadToken(deps.tokenDir);
  let paired = deps.tokenDir ? loadPaired(deps.tokenDir) : [];
  let pairPending = false;
  let lastPairAt = 0;
  let busy = false;
  const log = deps.log || (() => {});

  const foreground = async () => {
    try {
      return deps.nav ? await deps.nav.foreground() : null;
    } catch {
      return null;
    }
  };
  const actionLog = (action, ok) => {
    log(`rocky ${action} ${ok ? "done" : "failed"}`);
    if (!deps.tokenDir) return;
    try {
      fs.appendFileSync(
        path.join(deps.tokenDir, "rocky-actions.log"),
        JSON.stringify({ at: new Date().toISOString(), action, ok }) + "\n",
      );
    } catch {}
  };
  async function guardSensitive(step) {
    if (
      [
        "list_windows",
        "status",
        "live_feed",
        "running_apps",
        "stop",
        "close_all",
        "wait_for_window",
      ].includes(step.action)
    )
      return;
    const front = await foreground();
    if (isSensitive(front))
      throw Object.assign(
        Error(
          "Blocked: sensitive window (password/banking). Harshith does this himself.",
        ),
        { status: 403 },
      );
  }
  async function runNav(step) {
    const nav = deps.nav;
    if (step.action === "list_windows")
      return { windows: await nav.listWindows() };
    if (step.action === "close_window")
      return { closed: await nav.closeWindows(step.text) };
    if (step.action === "close_app")
      return { closed: await nav.closeWindows(step.text, { all: true }) };
    if (step.action === "focus_window")
      return { focused: await nav.focusWindow(step.text) };
    if (step.action === "open_app") {
      let app = await nav.openApp(step.text);
      if (!nav.waitForWindow) return { opened: app, verified: false };
      try {
        await nav.waitForWindow(step.text, 6000);
      } catch {
        app = await nav.openApp(step.text);
        await nav.waitForWindow(step.text, 6000);
      }
      return { opened: app, verified: true };
    }
    if (step.action === "list_elements") return await nav.listElements();
    if (
      step.action.endsWith("_window") &&
      step.action !== "close_window" &&
      step.action !== "focus_window"
    )
      return {
        window: await nav.showWindow(
          step.text,
          step.action.replace("_window", ""),
        ),
      };
    if (step.action === "close_all")
      return { closed: await nav.closeAllWindows() };
    if (step.action === "wait_for_window")
      return { window: await nav.waitForWindow(step.text, step.timeout_ms) };
    // click_element: label first, coordinates only from the found control
    const found = await nav.findElement(step.text);
    if (!found)
      throw Error(
        `No visible control labelled "${step.text}". Take a screenshot or list_windows first.`,
      );
    await deps.act([
      { action: "click", x: found.x, y: found.y, effect: step.effect },
    ]);
    return { clicked: found };
  }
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
      await guardSensitive(step);
      if (step.action === "live_feed") {
        // Eyes only: one snapshot for Rock (brain). No thinking/acting here.
        const sys = deps.system || require("./rocky-status");
        const front = await foreground();
        const sensitive = isSensitive(front);
        const feed = {
          at: new Date().toISOString(),
          foreground: front,
          sensitive,
          windows: deps.nav ? await deps.nav.listWindows() : [],
          status: await sys.status(),
          apps: await sys.runningApps(),
          elements:
            !sensitive && deps.nav?.listElements
              ? (await deps.nav.listElements()).elements
              : [],
          screen: sensitive ? null : await deps.screenshot(step.region),
        };
        actionLog(step.action, true);
        return { ok: true, action: "live_feed", feed, foreground: front };
      }
      if (step.action === "status" || step.action === "running_apps") {
        const sys = deps.system || require("./rocky-status");
        const out =
          step.action === "status"
            ? {
                status: {
                  ...(await sys.status()),
                  foreground: await foreground(),
                },
              }
            : { apps: await sys.runningApps() };
        actionLog(step.action, true);
        return {
          ok: true,
          action: step.action,
          ...out,
          foreground: await foreground(),
        };
      }
      if (step.action === "open_url") {
        if (!deps.openUrl) throw Error("open_url not available");
        await deps.openUrl(step.text);
        actionLog(step.action, true);
        return {
          ok: true,
          action: "open_url",
          url: step.text,
          foreground: await foreground(),
        };
      }
      if (step.action === "screenshot") {
        const image = await deps.screenshot(step.region);
        log("rocky screenshot");
        return {
          ok: true,
          action: "screenshot",
          image,
          foreground: await foreground(),
        };
      }
      if (step.action === "open_folder") {
        const folder = (
          deps.resolveFolder || ((t) => resolveFolder(t, deps.folderRoots))
        )(step.text);
        if (folder.sensitive || RISKY.has(step.effect)) {
          const allowed = await deps.approve({
            ...step,
            effect: step.effect === "none" ? "move" : step.effect,
          });
          log(`rocky approval open_folder ${allowed ? "allowed" : "denied"}`);
          if (!allowed)
            throw Object.assign(Error("Denied by Harshith"), { status: 403 });
        }
        const error = await deps.openPath(folder.path);
        if (error) throw Error("Could not open folder");
        log("rocky open_folder done");
        return {
          ok: true,
          action: "open_folder",
          folder: folder.path,
          foreground: await foreground(),
        };
      }
      if (deps.nav && NAV_ACTIONS.has(step.action)) {
        if (
          step.action === "close_all" ||
          needsApproval(step) ||
          RISKY.has(step.effect)
        ) {
          const allowed = await deps.approve(step);
          if (!allowed)
            throw Object.assign(Error("Denied by Harshith"), { status: 403 });
        }
        const out = await runNav(step);
        actionLog(step.action, true);
        return {
          ok: true,
          action: step.action,
          ...out,
          foreground: await foreground(),
        };
      }
      if (NAV_ACTIONS.has(step.action))
        throw Error("Navigation not available on this platform");
      if (needsApproval(step)) {
        const allowed = await deps.approve(step);
        log(
          `rocky approval ${step.action} ${step.effect} ${allowed ? "allowed" : "denied"}`,
        );
        if (!allowed)
          throw Object.assign(Error("Denied by Harshith"), { status: 403 });
      }
      const result = await deps.act([step]);
      actionLog(step.action, true); // never log typed text
      return {
        ok: true,
        action: step.action,
        result: result ?? null,
        foreground: await foreground(),
      };
    } finally {
      busy = false;
    }
  }

  const server = http.createServer((req, res) => {
    const send = (status, value) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    // Health is minimal and public on the tailnet so Rock can check
    // Rocky is alive before pairing. Commands always need a token.
    if (req.method === "GET" && req.url === "/health")
      return send(200, {
        ok: true,
        service: "rocky",
        model: "eyes+hands, Rock is brain",
        busy,
        paired: paired.length > 0,
      });
    if (req.method === "POST" && req.url === "/pair") {
      if (pairPending || Date.now() - lastPairAt < 30000)
        return send(429, { ok: false, error: "Pairing busy, wait" });
      pairPending = true;
      lastPairAt = Date.now();
      let raw = "";
      req.on("data", (c) => {
        raw += c;
        if (raw.length > 4096) req.destroy();
      });
      req.on("end", async () => {
        try {
          const name = String(JSON.parse(raw || "{}").name || "Rock").slice(
            0,
            40,
          );
          const allowed = deps.approvePair
            ? await deps.approvePair(name)
            : false;
          log(`rocky pair ${allowed ? "allowed" : "denied"}`);
          if (!allowed)
            return send(403, { ok: false, error: "Denied by Harshith" });
          const fresh = randomBytes(32).toString("hex");
          paired = [...paired, hashToken(fresh)];
          if (deps.tokenDir) savePaired(deps.tokenDir, paired);
          send(200, { ok: true, token: fresh });
        } catch (e) {
          send(400, { ok: false, error: e.message });
        } finally {
          pairPending = false;
        }
      });
      return;
    }
    if (!authorized(req, token, paired))
      return send(401, { ok: false, error: "Unauthorized" });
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
  return {
    server,
    listen,
    close,
    run,
    needsApproval,
    get host() {
      return host;
    },
  };
}

module.exports = {
  createRocky,
  isSensitive,
  loadToken,
  toStep,
  needsApproval,
  resolveHost,
  detectTailnetHost,
};
