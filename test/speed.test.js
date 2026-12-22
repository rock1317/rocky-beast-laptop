// Speed/RAM guards (worker 4 audit): package must stay lean on the 4GB laptop,
// and the live-feed/screenshot defaults must not silently get heavier.
const test=require("node:test"),assert=require("node:assert"),fs=require("node:fs"),path=require("node:path");
const pkg=require("../package.json");
const main=fs.readFileSync(path.join(__dirname,"../src/main.js"),"utf8");
test("electron locales trimmed to en-US/kn/hi (was 56 paks, ~51MB raw / ~12MB in zip)",()=>{
  assert.deepEqual(pkg.build.electronLanguages,["en-US","kn","hi"]);
});
test("non-Windows koffi prebuilds stay out of the package",()=>{
  assert.ok(pkg.build.files.includes("!node_modules/@koromix/koffi-linux-*/**"));
  assert.ok(pkg.build.files.includes("!node_modules/@koromix/koffi-darwin-*/**"));
});
test("screenshot cap and feed tick stay within audited budget",()=>{
  const w=/Math\.min\((?:opts\.width\|\|)?(\d+),d\.size\.width\)/.exec(main);
  assert.ok(w&&Number(w[1])<=1024,"screenshot width cap <=1024");
  const q=/toJPEG\((?:opts\.quality\|\|)?(\d+)\)/.exec(main);
  assert.ok(q&&Number(q[1])<=65,"jpeg quality <=65");
  const tick=/startLiveFeed\(\{intervalMs:(\d+)\}\)/.exec(main);
  assert.ok(tick&&Number(tick[1])>=100&&Number(tick[1])<=1000,"feed tick 100-1000ms");
});
