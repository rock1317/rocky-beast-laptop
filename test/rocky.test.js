const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createRocky,
  toStep,
  needsApproval,
  resolveHost,
  detectTailnetHost,
} = require("../app/rocky");

function fake(overrides = {}) {
  const calls = [];
  const rocky = createRocky({
    token: "t".repeat(64),
    port: 0,
    act: async (steps) => calls.push(steps[0]),
    screenshot: async () => "data:image/jpeg;base64,x",
    stop: () => calls.push({ action: "stop" }),
    approve: async () => false,
    interfaces: {}, // no Tailscale unless a test says so
    ...overrides,
  });
  return { rocky, calls };
}
const post = async (port, body, token = "t".repeat(64)) =>
  fetch(`http://127.0.0.1:${port}/command`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });

test("rocky rejects bad token and bad actions", async () => {
  const { rocky } = fake();
  const port = await rocky.listen();
  assert.equal((await post(port, { action: "stop" }, "wrong")).status, 401);
  assert.equal(
    (await post(port, { action: "shell", text: "calc" })).status,
    400,
  );
  assert.equal(
    (await post(port, { action: "open", text: "evil.exe" })).status,
    400,
  );
  assert.equal(
    (await post(port, { action: "click", x: 2000, y: 1 })).status,
    400,
  );
  rocky.close();
});

test("rocky runs safe steps, screenshots and stop", async () => {
  const { rocky, calls } = fake();
  const port = await rocky.listen();
  const shot = await (await post(port, { action: "screenshot" })).json();
  assert.match(shot.image, /^data:image/);
  await post(port, { action: "open", text: "notepad" });
  await post(port, { action: "type", text: "hello" });
  await post(port, { action: "key", text: "enter" });
  await post(port, { action: "stop" });
  assert.deepEqual(
    calls.map((c) => c.action),
    ["open", "type", "press", "stop"],
  );
  rocky.close();
});

test("rocky auto-detects Tailscale host, else loopback", () => {
  const ifaces = {
    Ethernet: [{ address: "192.168.1.5", family: "IPv4", internal: false }],
    Tailscale: [{ address: "100.81.47.111", family: "IPv4", internal: false }],
    Loopback: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
  };
  assert.equal(detectTailnetHost(ifaces), "100.81.47.111");
  assert.equal(resolveHost(undefined, ifaces), "100.81.47.111");
  assert.equal(detectTailnetHost({}), null);
  assert.equal(resolveHost(undefined, {}), "127.0.0.1");
  const { rocky } = fake({ interfaces: ifaces });
  assert.equal(rocky.host, "100.81.47.111");
});

test("rocky bind host: loopback default, tailnet ok, LAN/public refused", async () => {
  assert.equal(resolveHost(undefined, {}), "127.0.0.1");
  assert.equal(resolveHost("100.81.47.111"), "100.81.47.111");
  assert.equal(resolveHost("0.0.0.0"), "0.0.0.0");
  assert.throws(() => resolveHost("192.168.1.5"), /Refusing/);
  assert.throws(() => resolveHost("8.8.8.8"), /Refusing/);
  assert.throws(() => resolveHost("100.128.0.1"), /Refusing/);
  const { rocky } = fake();
  assert.equal(rocky.host, "127.0.0.1");
  const port = await rocky.listen();
  assert.equal(rocky.server.address().address, "127.0.0.1");
  const health = await fetch(`http://127.0.0.1:${port}/health`, {
    headers: { authorization: `Bearer ${"t".repeat(64)}` },
  });
  assert.equal(health.status, 200);
  rocky.close();
});

test("risky effects need local approval", async () => {
  const { rocky, calls } = fake();
  const port = await rocky.listen();
  const denied = await post(port, {
    action: "click",
    x: 500,
    y: 500,
    effect: "pay",
  });
  assert.equal(denied.status, 403);
  assert.equal(calls.length, 0);
  rocky.close();
  assert.equal(needsApproval(toStep({ action: "key", text: "delete" })), true);
  assert.equal(needsApproval(toStep({ action: "key", text: "enter" })), false);
});

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { parseOpenFolder, resolveFolder } = require("../app/folders");
const { local } = require("../app/commands");

test("pairing: Harshith approves once, token works, denied gets nothing", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rocky-"));
  const { rocky, calls } = fake({
    tokenDir: dir,
    approvePair: async () => true,
  });
  const port = await rocky.listen();
  const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
  assert.equal(health.ok, true);
  assert.equal(health.paired, false);
  const pair = await (
    await fetch(`http://127.0.0.1:${port}/pair`, {
      method: "POST",
      body: JSON.stringify({ name: "Rock" }),
    })
  ).json();
  assert.match(pair.token, /^[0-9a-f]{64}$/);
  const res = await post(port, { action: "open", text: "notepad" }, pair.token);
  assert.equal(res.status, 200);
  assert.equal(calls[0].action, "open");
  // Stored file holds only the hash, never the token itself.
  const saved = fs.readFileSync(
    path.join(dir, "rocky-authorized.json"),
    "utf8",
  );
  assert.ok(!saved.includes(pair.token));
  rocky.close();

  const denied = fake({ approvePair: async () => false });
  const port2 = await denied.rocky.listen();
  const no = await fetch(`http://127.0.0.1:${port2}/pair`, {
    method: "POST",
    body: JSON.stringify({ name: "Rock" }),
  });
  assert.equal(no.status, 403);
  denied.rocky.close();
});

test("open_folder: allowlist, desktop subfolder, escapes rejected", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rocky-home-"));
  const desktop = path.join(home, "Desktop");
  fs.mkdirSync(path.join(desktop, "harshith iphone"), { recursive: true });
  fs.mkdirSync(path.join(home, "Downloads"));
  const roots = { home, desktop, downloads: path.join(home, "Downloads") };
  assert.equal(
    parseOpenFolder("open the harshith iphone folder on the desktop"),
    "desktop/harshith iphone",
  );
  assert.equal(parseOpenFolder("open downloads"), "downloads");
  assert.deepEqual(local("open the harshith iphone folder on the desktop"), {
    action: "open_folder",
    text: "desktop/harshith iphone",
  });
  assert.equal(
    resolveFolder("desktop/harshith iphone", roots).path,
    fs.realpathSync(path.join(desktop, "harshith iphone")),
  );
  assert.equal(
    resolveFolder("harshith iphone", roots).path,
    fs.realpathSync(path.join(desktop, "harshith iphone")),
  );
  assert.throws(() => resolveFolder("../etc", roots), /Bad folder|not found/);
  assert.throws(() => resolveFolder("C:\\Windows", roots), /inside/);
  assert.throws(() => resolveFolder("desktop/nope", roots), /not found/);

  const opened = [];
  const { rocky } = fake({
    folderRoots: roots,
    openPath: async (target) => {
      opened.push(target);
      return "";
    },
  });
  const port = await rocky.listen();
  const ok = await (
    await post(port, { action: "open_folder", text: "desktop/harshith iphone" })
  ).json();
  assert.equal(ok.ok, true);
  assert.equal(opened.length, 1);
  const bad = await post(port, { action: "open_folder", text: "../../etc" });
  assert.equal(bad.status, 400);
  rocky.close();
});

const { matchWindows, findShortcut } = require("../app/windows-nav");
const { validate } = require("../app/commands");

test("navigation: list, close by title, open_app, click_element, foreground", async () => {
  const windows = [
    { id: "1", title: "harshith iphone", app: "explorer", foreground: true },
    {
      id: "2",
      title: "Machines - Tailscale - Brave",
      app: "brave",
      foreground: false,
    },
    { id: "3", title: "Untitled - Notepad", app: "notepad", foreground: false },
  ];
  // Exact title wins; ambiguous contains is refused, never guessed.
  assert.equal(matchWindows(windows, "harshith iphone")[0].app, "explorer");
  assert.equal(matchWindows(windows, "brave")[0].id, "2");
  assert.throws(() => matchWindows(windows, "e"), /Ambiguous/);
  assert.throws(() => matchWindows(windows, "nope"), /No window/);
  // F-keys / alt+f4 are valid chords now.
  assert.equal(
    validate([{ action: "press", text: "alt+f4" }])[0].text,
    "alt+f4",
  );
  assert.equal(validate([{ action: "press", text: "f5" }])[0].text, "f5");

  const closed = [];
  const { rocky, calls } = fake({
    nav: {
      listWindows: async () => windows,
      foreground: async () => windows[0],
      closeWindows: async (q, opts) => {
        const hit = matchWindows(windows, q);
        closed.push(...hit.map((w) => w.id));
        return hit;
      },
      focusWindow: async (q) => matchWindows(windows, q)[0],
      openApp: async (name) => name,
      findElement: async (label) =>
        label === "Allow" ? { label, x: 700, y: 600 } : null,
    },
  });
  const port = await rocky.listen();
  const list = await (await post(port, { action: "list_windows" })).json();
  assert.equal(list.windows.length, 3);
  assert.equal(list.foreground.title, "harshith iphone");
  const close = await (
    await post(port, { action: "close_window", text: "harshith iphone" })
  ).json();
  assert.equal(close.closed[0].app, "explorer"); // not Brave
  assert.deepEqual(closed, ["1"]);
  const open = await (
    await post(port, { action: "open_app", text: "Muse" })
  ).json();
  assert.equal(open.opened, "Muse");
  const click = await (
    await post(port, { action: "click_element", text: "Allow" })
  ).json();
  assert.equal(click.clicked.x, 700);
  assert.deepEqual(calls.at(-1), {
    action: "click",
    x: 700,
    y: 600,
    effect: "none",
  });
  const missing = await post(port, { action: "click_element", text: "Nope" });
  assert.equal(missing.status, 400);
  rocky.close();
});

test("open_app: Start Menu shortcut by name, paths refused", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rocky-start-"));
  fs.mkdirSync(path.join(root, "Sub"));
  fs.writeFileSync(path.join(root, "Muse.lnk"), "");
  fs.writeFileSync(path.join(root, "Sub", "Brave.lnk"), "");
  assert.equal(findShortcut("Muse", [root]).name, "Muse");
  assert.equal(findShortcut("brave", [root]).name, "Brave");
  assert.throws(() => findShortcut("C:\\evil.exe", [root]), /not a path/);
  assert.throws(() => findShortcut("nope", [root]), /not found/);
});

const { matchElement, closeAllWindows } = require("../app/windows-nav");
const { isSensitive } = require("../app/rocky");

test("improvements: elements, url, window modes, status, close_all, safety", async () => {
  const els = [
    { label: "Play video", role: "link", x: 300, y: 350 },
    { label: "Play", role: "button", x: 100, y: 100 },
  ];
  assert.equal(matchElement(els, "play").x, 100);
  assert.throws(
    () => matchElement([...els, els[0]], "play video"),
    /Ambiguous/,
  );
  assert.equal(isSensitive({ title: "Enter password", app: "brave" }), true);
  assert.equal(isSensitive({ title: "YouTube - Brave", app: "brave" }), false);
  // close_all keeps Muse/Rocky/Tailscale/explorer shell
  const closed = closeAllWindows([
    { title: "YouTube", app: "brave", bounds: { width: 800 } },
    { title: "Muse", app: "Muse.Root", bounds: { width: 800 } },
    { title: "Tailscale", app: "tailscale-ipn", bounds: { width: 800 } },
  ]);
  assert.deepEqual(
    closed.map((w) => w.app),
    ["brave"],
  );

  let front = { title: "YouTube - Brave", app: "brave" };
  const urls = [];
  const { rocky } = fake({
    approve: async () => true,
    openUrl: async (u) => urls.push(u),
    system: {
      status: async () => ({ ramPercent: 50, stuck: false }),
      runningApps: async () => [{ name: "brave", ramMB: 300, processes: 4 }],
    },
    nav: {
      listWindows: async () => [front],
      foreground: async () => front,
      listElements: async () => ({ elements: els, source: "uia" }),
      findElement: async (l) => matchElement(els, l),
      showWindow: async (q, mode) => ({ title: q, mode }),
      closeAllWindows: async () => closed,
      waitForWindow: async (q) => ({ title: q }),
      openApp: async (n) => n,
    },
  });
  const port = await rocky.listen();
  assert.equal(
    (await (await post(port, { action: "list_elements" })).json()).elements
      .length,
    2,
  );
  const click = await (
    await post(port, { action: "click_element", text: "Play" })
  ).json();
  assert.equal(click.clicked.x, 100);
  assert.equal(
    (await post(port, { action: "open_url", text: "youtube.com" })).status,
    400,
  );
  assert.equal(
    (await post(port, { action: "open_url", text: "file:///etc/passwd" }))
      .status,
    400,
  );
  await post(port, { action: "open_url", text: "https://youtube.com" });
  assert.deepEqual(urls, ["https://youtube.com/"]);
  assert.equal(
    (
      await (
        await post(port, { action: "minimize_window", text: "Brave" })
      ).json()
    ).window.mode,
    "minimize",
  );
  assert.equal(
    (await (await post(port, { action: "status" })).json()).status.ramPercent,
    50,
  );
  assert.equal(
    (await (await post(port, { action: "running_apps" })).json()).apps[0].name,
    "brave",
  );
  assert.equal(
    (await (await post(port, { action: "close_all" })).json()).closed.length,
    1,
  );
  assert.equal(
    (
      await (
        await post(port, { action: "wait_for_window", text: "Brave" })
      ).json()
    ).window.title,
    "Brave",
  );
  assert.equal(
    (
      await post(port, {
        action: "screenshot",
        region: { x: 900, y: 0, width: 200, height: 100 },
      })
    ).status,
    400,
  );
  // Sensitive foreground blocks input, no approval override
  front = { title: "Bank login password", app: "brave" };
  assert.equal((await post(port, { action: "type", text: "x" })).status, 403);
  assert.equal((await post(port, { action: "screenshot" })).status, 403);
  rocky.close();
});

test("live_feed: eyes only snapshot, no acting", async () => {
  const front = { title: "YouTube - Brave", app: "brave" };
  const { rocky, calls } = fake({
    system: {
      status: async () => ({ ramPercent: 40 }),
      runningApps: async () => [{ name: "brave", ramMB: 1 }],
    },
    nav: {
      listWindows: async () => [front],
      foreground: async () => front,
      listElements: async () => ({ elements: [{ label: "Play", x: 1, y: 2 }] }),
    },
  });
  const port = await rocky.listen();
  const r = await (await post(port, { action: "live_feed" })).json();
  assert.equal(r.feed.foreground.title, "YouTube - Brave");
  assert.equal(r.feed.elements[0].label, "Play");
  assert.match(r.feed.screen, /^data:image/);
  assert.equal(calls.length, 0); // eyes only: nothing acted
  rocky.close();
});
