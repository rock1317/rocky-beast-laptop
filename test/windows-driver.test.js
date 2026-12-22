// Regression: windows() passed a raw prototype string to koffi.register,
// which parses it as a type name -> "Unexpected character '(' in type
// specifier". Every snapshot action (observe/open_app/open_url) failed live.
// register needs a pointer-to-proto type object.
const test=require("node:test"),assert=require("node:assert"),fs=require("node:fs"),path=require("node:path");
const src=fs.readFileSync(path.join(__dirname,"../src/windows-driver.js"),"utf8");
test("koffi.register gets proto pointer, not raw prototype string",()=>{
  assert.doesNotMatch(src,/return 1; \},\s*"/);
  assert.match(src,/return 1; \},enumProc\);/);
  assert.match(src,/ffi\.pointer\(ffi\.proto\("__stdcall",null,"int"/);
  assert.match(src,/u\.func\("__stdcall","EnumWindows","int",\[enumProc,"intptr_t"\]\)/);
});
test("every koffi func signature parses",()=>{
  let ffi; try{ ffi=require("koffi"); }catch{ return; }
  ffi.pointer(ffi.proto("__stdcall","RockyEnum","int",["void *","intptr_t"]));
  const sigs=[...src.matchAll(/\.func\("([^"]+)"\)/g)].map(m=>m[1]);
  assert.ok(sigs.length>=15);
  for(const s of new Set(sigs)) assert.doesNotThrow(()=>ffi.proto(s),s);
});
// Regression: drag pressed LEFTDOWN (no MOVE) at previous cursor spot, Paint
// drew diagonal from old segment end to new start. Sequence must move first.
const {_drag}=require("../src/windows-driver");
test("drag sequence moves (button up) to start before button down",()=>{
  const seq=_drag.dragSequence([{x:300,y:350},{x:600,y:350},{x:600,y:550}]);
  assert.deepEqual(seq[0],{kind:"move",x:300,y:350});
  assert.deepEqual(seq[1],{kind:"down",x:300,y:350});
  assert.equal(seq.filter(e=>e.kind==="down").length,1);
  assert.deepEqual(seq[seq.length-1],{kind:"up",x:600,y:550});
  // corners exact + paced steps
  for(const c of [{x:600,y:350},{x:600,y:550}])
    assert.ok(seq.some(e=>e.kind==="move"&&e.x===c.x&&e.y===c.y),JSON.stringify(c));
  const moves=seq.filter(e=>e.kind==="move");
  for(let i=1;i<moves.length;i++)
    assert.ok(Math.hypot(moves[i].x-moves[i-1].x,moves[i].y-moves[i-1].y)<=12,"step paced");
});
test("second segment starts with move, not down at old end",()=>{
  const a=_drag.dragSequence([{x:0,y:0},{x:100,y:0}]);
  const b=_drag.dragSequence([{x:500,y:400},{x:500,y:500}]);
  assert.equal(a[a.length-1].kind,"up");
  assert.deepEqual(b[0],{kind:"move",x:500,y:400});
  assert.deepEqual(b[1],{kind:"down",x:500,y:400});
});
test("driver sends MOVE flag with down/up and moves before click",()=>{
  assert.match(src,/MOUSE\.LEFTDOWN\|MOUSE\.MOVE\|MOUSE\.ABSOLUTE/);
  assert.match(src,/MOUSE\.LEFTUP\|MOUSE\.MOVE\|MOUSE\.ABSOLUTE/);
  assert.doesNotMatch(src,/0x8002|0x8004/);
});
