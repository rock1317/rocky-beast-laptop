// Regression: asar-only install into old shell died "Backend offline" because
// asarUnpack "**" marked koffi index.js/package.json unpacked; old shell's
// app.asar.unpacked only had koffi.node, so require("koffi") threw before
// ipc/server registered. Only native .node may be unpacked.
const test=require("node:test"),assert=require("node:assert");
const pkg=require("../package.json");
const {createServer}=require("../src/server");
test("asarUnpack only native .node files",()=>{
  for(const p of pkg.build.asarUnpack) assert.match(p,/\.node$/);
});
test("listen rejects on port clash instead of hanging/crashing",async()=>{
  const core={busy:false,paused:false,onEvent:()=>()=>{},run:async()=>({ok:true})};
  const a=createServer({core,port:0,host:"127.0.0.1"});
  const addr=await a.listen();
  const b=createServer({core,port:addr.port,host:"127.0.0.1"});
  await assert.rejects(b.listen(),/EADDRINUSE/);
  await a.close();
});
