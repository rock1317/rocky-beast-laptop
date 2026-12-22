// Speed swarm B: screenshot dedupe/frame-cache, UIA walk budget, input
// pacing, hoisted koffi funcs + reused scratch buffers (4GB laptop).
const test=require("node:test"),assert=require("node:assert"),fs=require("node:fs"),path=require("node:path");
const {_speed,_uia,_drag}=require("../src/windows-driver");
const {INPUT_PACE,makeCaptureCache}=_speed;
const main=fs.readFileSync(path.join(__dirname,"../src/main.js"),"utf8");
const drv=fs.readFileSync(path.join(__dirname,"../src/windows-driver.js"),"utf8");

test("capture cache: concurrent same-opts calls share one capture",async()=>{
  let calls=0,release; const gate=new Promise(r=>release=r);
  const c=makeCaptureCache(250,()=>1000);
  const fn=async()=>{calls++;await gate;return {image:"f"+calls};};
  const a=c.run("896|55",fn),b=c.run("896|55",fn);
  release();
  assert.equal((await a).image,"f1"); assert.equal((await b).image,"f1");
  assert.equal(calls,1);
});

test("capture cache: different opts capture separately",async()=>{
  let calls=0; const c=makeCaptureCache(250,()=>1000);
  const fn=async()=>({image:"f"+(++calls)});
  assert.equal((await c.run("896|55",fn)).image,"f1");
  assert.equal((await c.run("640|45",fn)).image,"f2"); // feed frame != observe frame
  assert.equal(calls,2);
});

test("capture cache: 250ms frame reuse, then fresh capture",async()=>{
  let t=1000,calls=0; const c=makeCaptureCache(250,()=>t);
  const fn=async()=>({image:"f"+(++calls)});
  assert.equal((await c.run("896|55",fn)).image,"f1");
  t=1249; assert.equal((await c.run("896|55",fn)).image,"f1"); assert.equal(calls,1);
  t=1250; assert.equal((await c.run("896|55",fn)).image,"f2"); assert.equal(calls,2);
});

test("capture cache: null/error results are not cached, retry works",async()=>{
  let calls=0; const c=makeCaptureCache(250,()=>1000);
  assert.equal(await c.run("k",async()=>{calls++;return null;}),null);
  assert.deepEqual(await c.run("k",async()=>{calls++;return {image:"ok"};}),{image:"ok"});
  await assert.rejects(c.run("x",async()=>{throw Error("boom");}),/boom/);
  assert.deepEqual(await c.run("x",async()=>({image:"ok2"})),{image:"ok2"});
  assert.equal(calls,2);
});

test("UIA walk budget + element cache caps",()=>{
  assert.equal(_uia.UIA_LIMITS.timeMs,600);
  assert.equal(_uia.UIA_LIMITS.maxVisited,800);
  assert.equal(_uia.UIA_LIMITS.cacheMs,1500);
  assert.equal(_uia.UIA_LIMITS.maxElements,200); // unchanged output cap
  const c=_uia.makeElementCache(); // default TTL = cacheMs, keyed by hwnd in driver
  c.set("123",["a"],1000);
  assert.deepEqual(c.get("123",2499),["a"]);
  assert.equal(c.get("123",2500),null);
  assert.equal(c.get("999",1200),null);
});

test("input pacing caps; drag steps stay <=8px",()=>{
  assert.deepEqual(INPUT_PACE,{clickSettleMs:15,dragDownMs:3,dragSettleMs:12,typeYieldChars:200});
  assert.match(drv,/down\?INPUT_PACE\.dragDownMs:INPUT_PACE\.dragSettleMs/);
  assert.equal((drv.match(/INPUT_PACE\.clickSettleMs/g)||[]).length,2);
  assert.match(drv,/n%INPUT_PACE\.typeYieldChars===0/);
  assert.match(drv,/expandDragPoints\(points,maxStep=8\)/); // nominal <=8px steps
  const pts=_drag.expandDragPoints([{x:0,y:0},{x:300,y:400},{x:300,y:900}]);
  for(let i=1;i<pts.length;i++) // integer rounding can push a diagonal to ~9.4px
    assert.ok(Math.hypot(pts[i].x-pts[i-1].x,pts[i].y-pts[i-1].y)<=10,"step ~<=8px");
});

test("koffi funcs hoisted once; scratch buffers reused",()=>{
  for(const sig of ["GetSystemMetrics","GetCursorPos","LockWorkStation"])
    assert.equal((drv.match(new RegExp(`u\\.func\\("int ${sig}`,"g"))||[]).length,1,sig);
  assert.doesNotMatch(drv,/screen=\(\)=>\(\{w:u\.func/);
  assert.equal((drv.match(/Buffer\.alloc\(1024\)/g)||[]).length,1); // wideBuf only
  assert.match(drv,/const wideBuf=Buffer\.alloc\(1024\),rectBuf=Buffer\.alloc\(16\)/);
  assert.match(drv,/const inputBuf=Buffer\.alloc\(40\)/);
  assert.match(drv,/className:wide\(classFn,h\)/); // className kept for app inference
});

test("main screenshot: 896/q55 default, opts respected, dedupe wired",()=>{
  const w=/Math\.min\(opts\.width\|\|(\d+),d\.size\.width\)/.exec(main);
  assert.ok(w&&Number(w[1])===896&&Number(w[1])<=1024);
  const q=/toJPEG\(opts\.quality\|\|(\d+)\)/.exec(main);
  assert.ok(q&&Number(q[1])===55&&Number(q[1])<=65);
  assert.match(main,/makeCaptureCache\(80\)/);
  assert.match(main,/frameCache\.run\(/);
  assert.match(main,/desktopCapturer\.getSources/); // fresh thumbnail per real capture
});
