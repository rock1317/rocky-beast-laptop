#!/usr/bin/env node
// Rocky bridge: executes Beast Laptop space commands on the laptop via Rocky.
// Space actions (listqueuedcommands/completecommand/reportstatus/reportrunningapps)
// are agent tools, not callable from a script. So this script does the Rocky half:
// it reads a JSON queue file written by the cron agent, executes each command,
// and writes results JSON for the agent to push back into the space.
//
// Usage:
//   node rocky-bridge.js health
//   node rocky-bridge.js run <queue.json> <results.json>
// Queue file: [{"id":1,"kind":"files|brave|claude|iphone_file|click|type|stop|close_all|rocky","payload":""}]
// Results file: [{"id":1,"ok":true,"detail":"..."}]
const fs = require("fs");
const http = require("http");

const HOST = process.env.ROCKY_HOST || "100.81.47.111";
const PORT = 47615;
const TOKEN_FILE =
  process.env.ROCKY_TOKEN_FILE ||
  require("path").join(__dirname, "private", "rocky-token");

function proxy() {
  const p = process.env.HTTPS_PROXY || process.env.https_proxy || "";
  if (!p) return null;
  const u = new URL(p);
  return { host: u.hostname, port: 3130 }; // Tailscale tunnel proxy port
}

function request(method, path, body, token) {
  // curl handles the tunnel proxy correctly; token goes via stdin config, never argv.
  const { execFile } = require("child_process");
  return new Promise((resolve, reject) => {
    const px = proxy();
    const args = ["-sS", "--max-time", "30", "-X", method];
    if (token) args.push("-K", "-");
    if (px) args.push("--proxy", `http://${px.host}:${px.port}`);
    args.push("-H", "Content-Type: application/json");
    if (body) args.push("-d", JSON.stringify(body));
    args.push(`http://${HOST}:${PORT}${path}`);
    const child = execFile("curl", args, { timeout: 40000 }, (err, stdout) => {
      if (err && !stdout) return reject(err);
      try {
        resolve({ json: JSON.parse(stdout) });
      } catch {
        resolve({ json: { ok: false, error: stdout.slice(0, 200) } });
      }
    });
    if (token) child.stdin.end(`header = "Authorization: Bearer ${token}"\n`);
    else child.stdin.end();
  });
}

// Map a space command to a Rocky command. Returns null for unsupported.
function toRocky(cmd) {
  const payload = (cmd.payload || "").trim();
  switch (cmd.kind) {
    case "files":
      return { action: "open_folder", text: "home" };
    case "iphone_file":
      return { action: "open_folder", text: "desktop/harshith iphone" };
    case "brave":
      return { action: "open_app", text: "Brave" };
    case "claude":
      return { action: "open_app", text: "Muse" };
    case "stop":
      return { action: "stop" };
    case "close_all":
      return { action: "close_all" }; // approval popup on laptop
    case "type":
      return payload ? { action: "type", text: payload } : null;
    case "click": {
      const m = payload.match(/(\d+)\s*,\s*(\d+)/);
      return m ? { action: "click", x: +m[1], y: +m[2] } : null;
    }
    case "rocky":
      return parseRocky(payload);
    default:
      return null;
  }
}

// Free-form Rocky text: only safe local patterns; rest needs agent judgement.
function parseRocky(text) {
  const t = text.toLowerCase();
  let m;
  if ((m = t.match(/open (?:the )?(.+?) folder(?: on the desktop)?$/)))
    return { action: "open_folder", text: `desktop/${m[1].trim()}` };
  if (/^open (downloads|documents|pictures|desktop|videos)$/.test(t))
    return { action: "open_folder", text: t.slice(5) };
  if ((m = text.match(/^open (https?:\/\/\S+)$/i)))
    return { action: "open_url", text: m[1] };
  if ((m = t.match(/^(?:open|go to) (youtube\.com|google\.com|github\.com)$/)))
    return { action: "open_url", text: "https://" + m[1] };
  if ((m = t.match(/^close (.+)$/)))
    return { action: "close_window", text: m[1].trim() };
  if ((m = t.match(/^minimize (.+)$/)))
    return { action: "minimize_window", text: m[1].trim() };
  if ((m = t.match(/^maximize (.+)$/)))
    return { action: "maximize_window", text: m[1].trim() };
  if (/^close all$/.test(t)) return { action: "close_all" };
  if ((m = t.match(/^open (.+)$/)))
    return { action: "open_app", text: m[1].trim() };
  if ((m = text.match(/^type (.+)$/i))) return { action: "type", text: m[1] };
  if (/^stop$/.test(t)) return { action: "stop" };
  return null; // agent handles with screenshot + judgement
}

async function main() {
  const [mode, queueFile, resultsFile] = process.argv.slice(2);
  if (["status", "running_apps", "live_feed"].includes(mode)) {
    const token = fs.readFileSync(TOKEN_FILE, "utf8").trim();
    const r = await request("POST", "/command", { action: mode }, token);
    console.log(JSON.stringify(r.json));
    return;
  }
  if (mode === "health") {
    const r = await request("GET", "/health");
    console.log(JSON.stringify(r.json));
    return;
  }
  if (mode === "run") {
    const token = fs.readFileSync(TOKEN_FILE, "utf8").trim();
    const queue = JSON.parse(fs.readFileSync(queueFile, "utf8"));
    const results = [];
    for (const cmd of queue) {
      const rocky = toRocky(cmd);
      if (!rocky) {
        results.push({
          id: cmd.id,
          ok: false,
          detail: "needs agent judgement",
        });
        continue;
      }
      try {
        const r = await request("POST", "/command", rocky, token);
        results.push({
          id: cmd.id,
          ok: !!r.json.ok,
          detail: r.json.error || rocky.action,
        });
      } catch (e) {
        results.push({ id: cmd.id, ok: false, detail: String(e.message || e) });
      }
    }
    fs.writeFileSync(resultsFile, JSON.stringify(results, null, 2));
    console.log(JSON.stringify(results));
    return;
  }
  console.error(
    "usage: rocky-bridge.js health | status | running_apps | live_feed | run <queue.json> <results.json>",
  );
  process.exit(1);
}

main().catch((e) => {
  console.error(String(e.message || e));
  process.exit(1);
});
