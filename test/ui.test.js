const test=require("node:test"),assert=require("node:assert"),fs=require("node:fs"),path=require("node:path");
const read=p=>fs.readFileSync(path.join(__dirname,"..",p),"utf8");
test("rocky frontend: cream bronze, ask, no opensky",()=>{
  const all=["src/ui/bar.html","src/ui/home.html","src/ui/ui.css","src/ui/ui.js","src/main.js","src/preload.js"].map(read).join("\n");
  assert.match(all,/Ask Rocky/); assert.match(all,/#f7f1e5/); assert.match(all,/#9a6b3f/);
  assert.doesNotMatch(all,/opensky/i); assert.match(all,/brain_connected/);
  assert.match(all,/Voice/); assert.match(read("src/main.js"),/alwaysOnTop/);
});
