// UIA elements provider: pure logic + COM vtable mechanics (fake object via
// real koffi, runs on Linux). Live Windows UIA still needs on-laptop check.
const test=require("node:test"),assert=require("node:assert"),fs=require("node:fs"),path=require("node:path");
const {_uia}=require("../src/windows-driver");
const {roleForControlType,classRole,cleanLabel,normalizeElements,variantValue,
  boundsFromDoubles,guidBuffer,makeElementCache,makeVcall,UIA_LIMITS}=_uia;
const el=(label,role,bounds,extra={})=>({label,role,bounds,source:"uia",...extra});
const B=(x,y,width,height)=>({x,y,width,height});

test("control type + win32 class role mapping",()=>{
  assert.equal(roleForControlType(50000),"button");
  assert.equal(roleForControlType(50004),"edit");
  assert.equal(roleForControlType(50005),"link");
  assert.equal(roleForControlType(50011),"menuitem");
  assert.equal(roleForControlType(50020),"text");
  assert.equal(roleForControlType(50033),null); // Pane: container, not collected
  assert.equal(roleForControlType(99999),null);
  assert.equal(classRole("Button"),"button");
  assert.equal(classRole("Edit"),"edit");
  assert.equal(classRole("RichEditD2DPT"),"edit");
  assert.equal(classRole("Static"),"text");
  assert.equal(classRole("SysLink"),"link");
  assert.equal(classRole("Chrome_RenderWidgetHostHWND"),null); // in-page needs UIA
  assert.equal(classRole(""),null);
});

test("normalize: shape, centre, label cleaning",()=>{
  const out=normalizeElements([el("  Close\n all  ","button",B(650.4,160.6,100,40))]);
  assert.deepEqual(out,[{label:"Close all",name:"Close all",role:"button",
    bounds:B(650,161,100,40),x:700,y:181,enabled:true,source:"uia"}]);
  assert.equal(cleanLabel("a\u0000b\u001fc"),"a b c");
  assert.equal(cleanLabel("x".repeat(300)).length,200);
});

test("normalize: drops password/offscreen/unnamed/tiny/offscreen-coords/long text",()=>{
  const out=normalizeElements([
    el("Password","edit",B(0,0,100,30),{password:true}),
    el("Hidden","button",B(0,0,100,30),{offscreen:true}),
    el("   ","button",B(0,0,100,30)),
    el("Dot","button",B(0,0,1,1)),
    el("Far","button",B(99999,0,100,30)),
    el("NaN","button",B(NaN,0,100,30)),
    el("y".repeat(121),"text",B(0,0,500,30)),
    el("Save changes","text",B(0,0,200,30)),
    null,undefined,{}]);
  assert.deepEqual(out.map(e=>e.label),["Save changes"]);
});

test("normalize: dedupe, interactive+smallest first, limit",()=>{
  const out=normalizeElements([
    el("Delete","text",B(0,0,200,40)),
    el("Delete","button",B(0,0,200,40)),
    el("Delete","button",B(0,0,200,40)), // exact duplicate
    el("OK","button",B(0,50,60,30)),
    el("Cancel","button",B(70,50,60,30),{enabled:false})]);
  assert.deepEqual(out.map(e=>[e.label,e.role]),
    [["OK","button"],["Cancel","button"],["Delete","button"]]); // button beats same-box text
  assert.equal(out[1].enabled,false);
  const many=Array.from({length:500},(_,i)=>el("B"+i,"button",B(i*10,0,50,20)));
  assert.equal(normalizeElements(many).length,UIA_LIMITS.maxElements);
});

test("variant + bounds + guid parsing",()=>{
  const v=Buffer.alloc(24); v.writeUInt16LE(3,0); v.writeInt32LE(50000,8);
  assert.equal(variantValue(v).i4,50000);
  const b=Buffer.alloc(24); b.writeUInt16LE(11,0); b.writeInt16LE(-1,8);
  assert.equal(variantValue(b).bool,true);
  const s=Buffer.alloc(24); s.writeUInt16LE(8,0); s.writeBigUInt64LE(0x1234n,8);
  assert.equal(variantValue(s).ptr,0x1234n);
  const r=Buffer.alloc(24); r.writeUInt16LE(0x2005,0); r.writeBigUInt64LE(0x5678n,8);
  assert.equal(variantValue(r).ptr,0x5678n);
  assert.deepEqual(boundsFromDoubles([10,20,110,60]),B(10,20,100,40));
  assert.equal(boundsFromDoubles([0,0,NaN,1]),null);
  assert.equal(boundsFromDoubles(null),null);
  // CLSID_CUIAutomation little-endian layout
  assert.equal(guidBuffer("FF48DBA4-60EF-4201-AA87-54103EEF594E").toString("hex"),
    "a4db48ffef600142aa8754103eef594e");
  assert.equal(guidBuffer("30CBE57D-D9D0-452A-AB13-7AC5AC4825EE").toString("hex"),
    "7de5cb30d0d92a45ab137ac5ac4825ee");
  assert.throws(()=>guidBuffer("nope"));
});

test("element cache TTL",()=>{
  const c=makeElementCache(300);
  assert.equal(c.get("1",1000),null);
  c.set("1",["a"],1000);
  assert.deepEqual(c.get("1",1200),["a"]);
  assert.equal(c.get("2",1200),null);
  assert.equal(c.get("1",1400),null);
});

test("COM vtable call mechanics with fake object (real koffi)",()=>{
  let ffi; try{ ffi=require("koffi"); }catch{ return; }
  const proto=ffi.proto("__stdcall",null,"int",["void *","void *"]);
  let seenSelf=null;
  const cb=ffi.register((self,out)=>{ seenSelf=self; ffi.encode(out,"int",42); return 7; },
    ffi.pointer(proto));
  try{ const vtbl=ffi.alloc("uint8_t",128); ffi.encode(vtbl,10*8,"void *",cb);
    const obj=ffi.alloc("uint8_t",16); ffi.encode(obj,0,"void *",vtbl);
    const out=ffi.alloc("uint8_t",8);
    const hr=makeVcall(ffi)(obj,10,proto,ffi.as(out,"void *"));
    assert.equal(hr,7); assert.equal(ffi.decode(out,"int"),42);
    assert.equal(seenSelf,obj); // `this` passed correctly
    assert.throws(()=>makeVcall(ffi)(0n,10,proto),/null object/);
    assert.throws(()=>makeVcall(ffi)(obj,3,proto),/null vtable slot/);
  }finally{ ffi.unregister(cb); }
});

test("driver source guards: bounded, fail-soft, no shell, password-safe",()=>{
  const src=fs.readFileSync(path.join(__dirname,"../src/windows-driver.js"),"utf8");
  assert.match(src,/ElementFromHandle/);
  assert.match(src,/maxVisited/); assert.match(src,/timeMs/); assert.match(src,/maxDepth/);
  assert.match(src,/VariantClear/); assert.match(src,/protos\.release/);
  assert.match(src,/30019/); // IsPassword check before reading name
  assert.doesNotMatch(src,/child_process|execSync|spawn\(/);
  assert.doesNotMatch(src,/elements:async\(\)=>\[\]/); // stub gone
});
