// Worker D: tray / shortcut / login / icon / settings. Static checks only
// (Electron shell needs a real desktop); syntax-compiles the UI files that
// `npm run check` does not cover.
const test = require("node:test"), assert = require("node:assert"),
  fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const root = path.join(__dirname, "..");
const read = p => fs.readFileSync(path.join(root, p), "utf8");
const main = read("src/main.js"), preload = read("src/preload.js"),
  home = read("src/ui/home.html"), bar = read("src/ui/bar.html"),
  css = read("src/ui/ui.css"), ui = read("src/ui/ui.js");

test("ui files parse (main/preload/ui.js not in npm check script)", () => {
  for (const [name, src] of [["main", main], ["preload", preload], ["ui", ui]])
    assert.doesNotThrow(() => new vm.Script(src), name);
});

test("tray: icon, tooltip, Open/Pause-Resume/Login/Quit menu, click opens home", () => {
  assert.match(main, /new Tray\(/);
  assert.match(main, /setToolTip\(/);
  assert.match(main, /Menu\.buildFromTemplate/);
  for (const label of ["Open Rocky", "Resume Rocky", "Pause Rocky", "Open at login", "Quit Rocky"])
    assert.ok(main.includes(`"${label}"`), label);
  assert.match(main, /tray\.on\("click",\(\)=>openHome\(\)\)/);
  assert.match(main, /action:core\.paused\?"resume":"stop",source:"ui"/);
  assert.match(main, /setAppUserModelId\("app\.rocky\.desktop"\)/);
});

test("shortcut: Ctrl+Space focuses Ask, conflict handled, unregistered on quit", () => {
  assert.match(main, /SHORTCUT="Control\+Space"/);
  assert.match(main, /shortcutOk=globalShortcut\.register\(SHORTCUT,focusAsk\)/);
  assert.match(main, /webContents\.send\("rocky:focus-ask"\)/);
  assert.match(main, /app\.on\("will-quit".*globalShortcut\.unregister\(SHORTCUT\)/s);
  assert.match(preload, /onFocusAsk/);
  assert.match(ui, /onFocusAsk\?\.\(\(\) => \{ const a = \$\("ask"\)/);
  assert.match(home, /Ctrl\+Space/); // note in Settings
  assert.match(ui, /used by another app/); // honest conflict message
});

test("open at login: toggle via setLoginItemSettings, default off, --hidden launch", () => {
  assert.match(main, /app\.setLoginItemSettings\(\{openAtLogin:!!on/);
  assert.match(main, /app\.getLoginItemSettings\(/);
  assert.match(main, /args:\["--hidden"\]/);
  assert.match(main, /if\(!process\.argv\.includes\("--hidden"\)\)openHome\(\)/);
  assert.doesNotMatch(main, /setLogin\(true\)|openAtLogin:true/); // never auto-enable
  assert.match(home, /id="loginToggle" type="checkbox"/);
  assert.match(ui, /api\.setLogin\(want\)/);
});

test("settings: cloud key is write-only (password field, cleared, never echoed)", () => {
  assert.match(home, /id="cloudKey" type="password"/);
  assert.match(home, /autocomplete="off"/);
  assert.doesNotMatch(home, /id="cloudKey"[^>]*value=/);
  for (const id of ["cloudSave", "cloudTest", "cloudToggle", "cloudStatus",
                    "loginStatus", "shortcutStatus", "updaterStatus"])
    assert.ok(home.includes(`id="${id}"`), id);
  assert.match(ui, /input\.value = ""; \/\/ cleared before the call/);
  assert.doesNotMatch(ui, /cloudKey"\)\.value\s*=\s*[^""]/); // only ever cleared
  assert.doesNotMatch(ui, /localStorage|sessionStorage/);
  // worker A contract forwarded in main, reply whitelisted, key never logged
  for (const cmd of ["cloud_set_key", "cloud_test", "cloud_status"])
    assert.ok(main.includes(`"${cmd}"`), cmd);
  assert.match(main, /CLOUD_FIELDS=\["ok","action","has_key"/);
  assert.doesNotMatch(main, /console\.(log|error)\([^)]*\bkey\b/);
  assert.match(preload, /cloudSetKey: key => ipcRenderer\.invoke\("rocky:cloud-set-key", key\)/);
  assert.match(home, /never shows the key back/);
  assert.match(home, /One click update/); // updater honest, no silent install
  assert.match(home, /id="updateUrl" type="url"/); // feed URL settings field
});

test("icon: 512 png + multi-size ico + runtime png, wired in package.json", () => {
  const png = fs.readFileSync(path.join(root, "build/icon.png"));
  assert.deepEqual([...png.subarray(1, 4)], [...Buffer.from("PNG")]);
  assert.equal(png.readUInt32BE(16), 512); assert.equal(png.readUInt32BE(20), 512);
  const src = fs.readFileSync(path.join(root, "src/icon.png"));
  assert.equal(src.readUInt32BE(16), 512);
  const ico = fs.readFileSync(path.join(root, "build/icon.ico"));
  assert.equal(ico.readUInt16LE(0), 0); assert.equal(ico.readUInt16LE(2), 1);
  const count = ico.readUInt16LE(4); assert.ok(count >= 6, `ico sizes ${count}`);
  const sizes = [...Array(count)].map((_, i) => ico[6 + i * 16] || 256);
  for (const s of [16, 32, 48, 256]) assert.ok(sizes.includes(s), `ico ${s}px`);
  const pkg = JSON.parse(read("package.json"));
  assert.equal(pkg.build.win.icon, "build/icon.ico");
  assert.equal(pkg.build.icon, "build/icon.png");
  assert.match(main, /iconPath=path\.join\(__dirname,"icon\.png"\)/);
  assert.match(main, /icon:appIcon\(\)/); // taskbar/window icon
});

test("polish stays cream/bronze, no purple, voice placeholder untouched", () => {
  assert.doesNotMatch(css + home + bar, /purple|#8b5cf6|#7c3aed|#a855f7/i);
  assert.match(css, /--cream:#f7f1e5/); assert.match(css, /--bronze:#9a6b3f/);
  assert.doesNotMatch(bar, /Voice/); assert.match(home, /Voice/);
  assert.match(ui, /voiceListen/);
});
