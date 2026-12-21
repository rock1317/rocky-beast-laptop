// Rocky navigation (fork): see windows before acting on them.
// Windows only. Lists top-level windows with title/app/bounds, closes a
// window by exact match (WM_CLOSE, never a blind X click), finds a
// visible control by its label text, and opens installed apps by their
// Start Menu shortcut name. No shell, no arbitrary exe paths.
const fs = require("node:fs");
const path = require("node:path");

const norm = (s) =>
  String(s || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/\.exe$/, "");

// Pick windows matching a query: exact title/app first, then contains.
// Ambiguous contains matches are an error, never a guess.
function matchWindows(windows, query) {
  const q = norm(query);
  if (!q) throw Error("Bad window name");
  const exact = windows.filter((w) => norm(w.title) === q || norm(w.app) === q);
  if (exact.length) return exact;
  const part = windows.filter(
    (w) => norm(w.title).includes(q) || norm(w.app).includes(q),
  );
  if (!part.length) throw Error(`No window matching "${query}"`);
  const apps = new Set(part.map((w) => norm(w.app)));
  if (apps.size > 1)
    throw Error(
      `Ambiguous: "${query}" matches ${[...apps].join(", ")}. Use list_windows and a fuller title.`,
    );
  return part;
}

// Start Menu shortcuts: the only way open_app launches anything new.
// Rock gives a name like "Muse"; we find the .lnk Harshith's Windows
// already installed and open that. Paths/exe names are refused.
function startMenuRoots(env = process.env) {
  return [
    env.ProgramData &&
      path.join(env.ProgramData, "Microsoft/Windows/Start Menu/Programs"),
    env.APPDATA &&
      path.join(env.APPDATA, "Microsoft/Windows/Start Menu/Programs"),
  ].filter(Boolean);
}
function listShortcuts(roots, depth = 0, out = []) {
  if (depth > 4) return out;
  for (const root of roots) {
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = path.join(root, e.name);
      if (e.isDirectory()) listShortcuts([full], depth + 1, out);
      else if (/\.lnk$/i.test(e.name))
        out.push({ name: e.name.replace(/\.lnk$/i, ""), path: full });
    }
  }
  return out;
}
function findShortcut(name, roots = startMenuRoots()) {
  if (/[\\/:*?"<>|]/.test(String(name)) || /\.exe$/i.test(String(name)))
    throw Error("Give an app name, not a path");
  const q = norm(name);
  const all = listShortcuts(roots);
  const exact = all.filter((s) => norm(s.name) === q);
  const part = exact.length
    ? exact
    : all.filter((s) => norm(s.name).includes(q));
  if (!part.length) throw Error(`App "${name}" not found in Start Menu`);
  const names = new Set(part.map((s) => norm(s.name)));
  if (names.size > 1)
    throw Error(
      `Ambiguous app "${name}": ${[...names].slice(0, 5).join(", ")}`,
    );
  return part[0];
}

// --- Win32 layer (koffi, same pattern as controls/front.js) ---
let api;
function win32() {
  if (api) return api;
  const ffi = require("koffi");
  const user = ffi.load("user32.dll");
  const kernel = ffi.load("kernel32.dll");
  api = {
    foreground: user.func("void *GetForegroundWindow()"),
    top: user.func("void *GetTopWindow(void *)"),
    next: user.func("void *GetWindow(void *, uint32_t)"),
    visible: user.func("int IsWindowVisible(void *)"),
    iconic: user.func("int IsIconic(void *)"),
    title: user.func("int GetWindowTextW(void *, void *, int)"),
    className: user.func("int GetClassNameW(void *, void *, int)"),
    rect: user.func("int GetWindowRect(void *, void *)"),
    owner: user.func(
      "uint32_t GetWindowThreadProcessId(void *, _Out_ uint32_t *)",
    ),
    post: user.func("int PostMessageW(void *, uint32_t, uintptr_t, intptr_t)"),
    focus: user.func("int SetForegroundWindow(void *)"),
    show: user.func("int ShowWindow(void *, int)"),
    zoomed: user.func("int IsZoomed(void *)"),
    metric: user.func("int GetSystemMetrics(int)"),
    open: kernel.func("void *OpenProcess(uint32_t, int, uint32_t)"),
    closeHandle: kernel.func("int CloseHandle(void *)"),
    image: kernel.func(
      "int QueryFullProcessImageNameW(void *, uint32_t, void *, _Inout_ uint32_t *)",
    ),
  };
  return api;
}
const textOf = (fn, hwnd) => {
  const buf = Buffer.alloc(1024);
  const len = fn(hwnd, buf, 512);
  return len > 0 ? buf.toString("utf16le", 0, len * 2) : "";
};
function appOf(w, hwnd) {
  const pid = [0];
  if (!w.owner(hwnd, pid) || !pid[0]) return { pid: 0, app: "" };
  const proc = w.open(0x1000, 0, pid[0]);
  if (!proc) return { pid: pid[0], app: "" };
  try {
    const buf = Buffer.alloc(2048);
    const size = [1024];
    if (!w.image(proc, 0, buf, size)) return { pid: pid[0], app: "" };
    const exe = buf
      .toString("utf16le", 0, size[0] * 2)
      .split("\\")
      .at(-1);
    return { pid: pid[0], app: exe.replace(/\.exe$/i, "") };
  } finally {
    w.closeHandle(proc);
  }
}
function boundsOf(w, hwnd) {
  const buf = Buffer.alloc(16);
  if (!w.rect(hwnd, buf)) return null;
  const [l, t, r, b] = [0, 4, 8, 12].map((o) => buf.readInt32LE(o));
  return { x: l, y: t, width: r - l, height: b - t };
}
// Walk the Z-order from the top window. Visible, titled, real windows
// only; Opensky's own bar/overlay are excluded by pid.
function listWindows() {
  const w = win32();
  const front = w.foreground();
  const out = [];
  let hwnd = w.top(null);
  for (let i = 0; hwnd && i < 500; i++, hwnd = w.next(hwnd, 2)) {
    if (!w.visible(hwnd)) continue;
    const title = textOf(w.title, hwnd);
    if (!title) continue;
    const { pid, app } = appOf(w, hwnd);
    if (pid === process.pid) continue;
    out.push({
      id: String(hwnd),
      title,
      app,
      pid,
      bounds: boundsOf(w, hwnd),
      foreground: hwnd === front,
      minimized: !!w.iconic(hwnd),
      maximized: !!w.zoomed(hwnd),
      _hwnd: hwnd,
    });
  }
  return out;
}
const publicWindow = ({ _hwnd, ...rest }) => rest;

// Close by WM_CLOSE to the matched window only. close_app closes every
// window of the matched app. Returns what was closed; caller verifies
// with list_windows/foreground afterwards.
function closeWindows(query, { all = false } = {}) {
  const windows = listWindows();
  const matched = matchWindows(windows, query);
  const targets = all ? matched : [matched[0]];
  const w = win32();
  for (const t of targets) w.post(t._hwnd, 0x0010, 0, 0); // WM_CLOSE
  return targets.map(publicWindow);
}
function focusWindow(query) {
  const [target] = matchWindows(listWindows(), query);
  const w = win32();
  if (w.iconic(target._hwnd)) w.show(target._hwnd, 9); // SW_RESTORE
  w.focus(target._hwnd);
  return publicWindow(target);
}
// Minimize / maximize / restore by name — ShowWindow, never a blind click.
const SHOW = { minimize: 6, maximize: 3, restore: 9 };
function showWindow(query, mode) {
  if (!(mode in SHOW)) throw Error("Bad window mode");
  const [target] = matchWindows(listWindows(), query);
  win32().show(target._hwnd, SHOW[mode]);
  return { ...publicWindow(target), mode };
}
// Close every user window except the keepers that hold the connection
// (Muse, Opensky/Rocky, Tailscale) and Windows shell pieces.
const KEEP_APPS = new Set([
  "muse",
  "muse.root",
  "opensky",
  "tailscale-ipn",
  "explorer", // shell; folder windows close via close_window instead
  "textinputhost",
  "shellexperiencehost",
  "startmenuexperiencehost",
  "searchapp",
  "applicationframehost",
  "systemsettings",
]);
function closeAllWindows(windows = listWindows()) {
  const targets = windows.filter(
    (w) => !KEEP_APPS.has(norm(w.app)) && w.bounds?.width > 50,
  );
  if (targets.some((t) => t._hwnd)) {
    const w = win32();
    for (const t of targets) if (t._hwnd) w.post(t._hwnd, 0x0010, 0, 0);
  }
  return targets.map(publicWindow);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitForWindow(query, timeoutMs = 10000, list = null) {
  const deadline = Date.now() + Math.min(Math.max(timeoutMs, 0), 30000);
  for (;;) {
    try {
      return matchWindows(list ? await list() : listWindows(), query)[0];
    } catch (e) {
      if (!/No window/.test(e.message) || Date.now() >= deadline) throw e;
      await sleep(400);
    }
  }
}
// Visible control by label: walk child windows of the foreground window
// (and top-level windows) reading their text. Returns 0-1000 centre for
// the normal click path, or null when no control carries that label.
function findElement(label) {
  const w = win32();
  const q = norm(label);
  const sw = w.metric(0) || 1920;
  const sh = w.metric(1) || 1080;
  const roots = [w.foreground(), ...listWindows().map((x) => x._hwnd)];
  const seen = new Set();
  const queue = roots.filter(Boolean);
  for (let i = 0; i < queue.length && i < 2000; i++) {
    const hwnd = queue[i];
    const key = String(hwnd);
    if (seen.has(key)) continue;
    seen.add(key);
    if (w.visible(hwnd)) {
      const text = textOf(w.title, hwnd);
      if (text && norm(text) === q) {
        const b = boundsOf(w, hwnd);
        if (b && b.width > 0 && b.height > 0)
          return {
            label: text,
            x: Math.round(((b.x + b.width / 2) / sw) * 1000),
            y: Math.round(((b.y + b.height / 2) / sh) * 1000),
            bounds: b,
          };
      }
    }
    let child = w.top(hwnd);
    for (let j = 0; child && j < 500; j++, child = w.next(child, 2))
      queue.push(child);
  }
  return null;
}

// Web-page seeing: reuse Opensky's UI Automation helper (controls/windows)
// to list named buttons/links/tabs in the foreground window, including
// inside Brave pages. Centres are returned on the 0-1000 click grid.
let uia;
async function listElements() {
  if (!uia)
    uia = require("./controls/windows").createAdapter(undefined, {
      timeout: 9000,
    });
  const snap = await uia.snapshot({ named: true });
  if (!snap) return { elements: [], truncated: false, source: "uia" };
  const w = win32();
  const sw = w.metric(0) || 1920;
  const sh = w.metric(1) || 1080;
  return {
    source: "uia",
    truncated: !!snap.truncated,
    elements: snap.controls.map((c) => ({
      label: c.name,
      role: c.role,
      x: Math.round(((c.x + c.width / 2) / sw) * 1000),
      y: Math.round(((c.y + c.height / 2) / sh) * 1000),
      bounds: { x: c.x, y: c.y, width: c.width, height: c.height },
    })),
  };
}
// Label match over an element list: exact first, then unique contains.
function matchElement(elements, label) {
  const q = norm(label);
  const exact = elements.filter((e) => norm(e.label) === q);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1)
    throw Error(`Ambiguous element "${label}": ${exact.length} matches`);
  const part = elements.filter((e) => norm(e.label).includes(q));
  if (part.length === 1) return part[0];
  if (part.length > 1)
    throw Error(
      `Ambiguous element "${label}": ${part
        .slice(0, 5)
        .map((e) => e.label)
        .join(" | ")}`,
    );
  return null;
}
async function findElementSmart(label) {
  try {
    const { elements } = await listElements();
    const hit = matchElement(elements, label);
    if (hit) return hit;
  } catch (e) {
    if (/Ambiguous/.test(e.message)) throw e;
  }
  return findElement(label); // child-window fallback
}

module.exports = {
  norm,
  matchWindows,
  matchElement,
  findShortcut,
  listShortcuts,
  listWindows: () => listWindows().map(publicWindow),
  closeWindows,
  closeAllWindows,
  focusWindow,
  showWindow,
  waitForWindow,
  listElements,
  findElement: findElementSmart,
  findElementBasic: findElement,
  KEEP_APPS,
  foreground: () => {
    const front = listWindows().find((w) => w.foreground);
    return front ? publicWindow(front) : null;
  },
};
