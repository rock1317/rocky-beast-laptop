// Worker B: ghost pointer, UIA-invoke/cursor-restore, zoom crop, numbers.
const test=require("node:test"),assert=require("node:assert"),fs=require("node:fs"),path=require("node:path");
const {RockyCore}=require("../src/core");
const {createGhost,ghostHtml,assignNumbers,resolveNumber,normalizeCrop,clampCrop,
  cropOutputSize,cropPointToScreen,screenPointToCrop}=require("../src/ghost");
const {_mouse}=require("../src/windows-driver");
const el=(label,x,y)=>({label,name:label,role:"button",x,y,
  bounds:{x:x-40,y:y-15,width:80,height:30},enabled:true,source:"uia"});
function fake(over={}){ const calls=[];
  const wins=[{id:"1",title:"News - Brave",app:"",className:"Chrome_WidgetWin_1",pid:10,
    visible:true,foreground:true,bounds:{x:0,y:0,width:1200,height:800}}];
  const d={calls,windows:async()=>wins.map(w=>({...w})),
    screenshot:over.screenshot||(async()=>"data:image/jpeg;base64,AAAA"),
    cursor:async()=>({x:1,y:2}),elements:async()=>over.elements||[],
    lastInputAt:async()=>null,
    click:async(...a)=>{calls.push(["click",...a]);return{cursor_restored:true};},
    move:async()=>{},drag:async()=>{},type:async()=>{},key:async()=>{},scroll:async()=>{},
    openUri:async u=>({opened:u}),openApp:async n=>({opened:n}),openFolder:async n=>({opened:n}),
    closeWindow:async()=>{},windowAction:async()=>({}),runningApps:async()=>[],
    getBrightness:async()=>50,setBrightness:async p=>p,power:async k=>({[k]:true})};
  if(over.invokeElement)d.invokeElement=async(fg,e)=>{calls.push(["invoke",e.label]);
    return over.invokeElement(fg,e);};
  return d; }
const ELS=[el("Save",200,100),el("Open",400,100),el("Help",600,100)];

test("number labels: observe numbers elements, click {number} resolves via labelled frame",async()=>{
  const d=fake({elements:ELS}),c=new RockyCore({driver:d});
  const o=await c.run({action:"observe",labels:true});
  assert.equal(o.ok,true); assert.deepEqual(o.elements.map(e=>e.n),[1,2,3]);
  assert.deepEqual(o.annotation.element_boxes.map(e=>e.n),[1,2,3]);
  assert.equal(c.status().labelled_frame_id,o.frame_id);
  const bad=await c.run({action:"click",number:2,frame_id:"f999-stale"});
  assert.equal(bad.ok,false); assert.equal(bad.code,"stale_frame");
  const oob=await c.run({action:"click",number:9,frame_id:o.frame_id});
  assert.equal(oob.ok,false); assert.equal(oob.code,"element_not_found");
  assert.equal(d.calls.length,0); // neither bad attempt clicked
  const r=await c.run({action:"click",number:2,frame_id:o.frame_id});
  assert.equal(r.ok,true,JSON.stringify(r));
  assert.equal(r.method,"coordinate"); assert.equal(r.number,2); assert.equal(r.label,"Open");
  assert.deepEqual(r.point,{x:400,y:100}); assert.equal(r.cursor_restored,true);
  assert.deepEqual(d.calls,[["click",400,100,"left",1]]);
  // numbered frame consumed by the mutation: same frame cannot click again
  const again=await c.run({action:"click",number:1,frame_id:o.frame_id});
  assert.equal(again.ok,false); assert.equal(again.code,"stale_frame");
  // unlabelled observe supersedes numbers
  const o2=await c.run({action:"observe",labels:true});
  await c.run({action:"observe"});
  const gone=await c.run({action:"click",number:1,frame_id:o2.frame_id});
  assert.equal(gone.ok,false); assert.equal(gone.code,"stale_frame");
});

test("number click keeps approval + popup gates identical to label click",async()=>{
  const els=[el("Are you sure?",300,200),el("Cancel",200,300),el("Delete",500,300)];
  let approved=false;
  const d=fake({elements:els});
  const c=new RockyCore({driver:d,approve:async()=>approved});
  const o=await c.run({action:"observe",labels:true});
  assert.ok(o.popup); // in-page popup seen
  const denied=await c.run({action:"click",number:3,frame_id:o.frame_id});
  assert.equal(denied.ok,false); assert.equal(denied.code,"not_approved");
  assert.equal(d.calls.length,0);
  // popup button by number is allowed through the popup gate (like label)
  const cancel=await c.run({action:"click",number:2,frame_id:o.frame_id});
  assert.equal(cancel.ok,true,JSON.stringify(cancel)); assert.equal(cancel.label,"Cancel");
  approved=true;
  const o2=await c.run({action:"observe",labels:true});
  const del=await c.run({action:"click",number:3,frame_id:o2.frame_id});
  assert.equal(del.ok,true,JSON.stringify(del)); assert.equal(del.label,"Delete");
});

test("label/number click prefers UIA invoke (no cursor move), ghost points first",async()=>{
  const order=[];
  const ghost={moveTo:async(x,y)=>order.push(["ghost",x,y]),hideSoon:()=>order.push(["hide"]),
    showLabels:async els=>order.push(["labels",els.length]),hide:()=>{}};
  const d=fake({elements:ELS,invokeElement:async()=>({invoked:true,pattern:"invoke"})});
  const c=new RockyCore({driver:d,ghost});
  const o=await c.run({action:"observe",labels:true});
  const r=await c.run({action:"click",number:1,frame_id:o.frame_id});
  assert.equal(r.ok,true,JSON.stringify(r));
  assert.equal(r.method,"invoke"); assert.equal(r.pattern,"invoke");
  assert.equal(r.cursor_moved,false);
  assert.deepEqual(d.calls,[["invoke","Save"]]); // coordinate click never sent
  assert.deepEqual(order,[["ghost",200,100],["hide"]]); // labels brain-only by default, no on-screen badges
  // invoke unavailable -> coordinate fallback, reason surfaced
  const d2=fake({elements:ELS,invokeElement:async()=>({invoked:false,reason:"no_pattern"})});
  const c2=new RockyCore({driver:d2});
  const o2=await c2.run({action:"observe"});
  const r2=await c2.run({action:"click",label:"Open",frame_id:o2.frame_id});
  assert.equal(r2.method,"coordinate"); assert.equal(r2.invoke_fallback,"no_pattern");
  assert.deepEqual(d2.calls,[["invoke","Open"],["click",400,100,"left",1]]);
  // right/double click have no pattern equivalent: invoke not attempted
  for(const action of ["right_click","double_click"]){
    const d3=fake({elements:ELS,invokeElement:async()=>({invoked:true,pattern:"invoke"})});
    const c3=new RockyCore({driver:d3});
    const o3=await c3.run({action:"observe"});
    const r3=await c3.run({action,label:"Help",frame_id:o3.frame_id});
    assert.equal(r3.method,"coordinate",action);
    assert.equal(d3.calls.filter(x=>x[0]==="invoke").length,0,action); }
});

test("cursor restore: saves, restores, never yanks user's own move, restores on throw",async()=>{
  let pos={x:50,y:60}; const sets=[];
  const getPos=()=>({...pos}),setPos=(x,y)=>{sets.push([x,y]);pos={x,y};};
  const r=await _mouse.withCursorRestore({getPos,setPos,target:{x:400,y:100},
    action:async()=>{pos={x:400,y:100};return{done:true};}});
  assert.equal(r.cursor_restored,true); assert.deepEqual(pos,{x:50,y:60});
  assert.deepEqual(sets,[[50,60]]);
  // user moved mouse mid-click: leave it where the user put it
  pos={x:50,y:60}; sets.length=0;
  const r2=await _mouse.withCursorRestore({getPos,setPos,target:{x:400,y:100},
    action:async()=>{pos={x:900,y:500};}});
  assert.equal(r2.cursor_restored,false); assert.deepEqual(pos,{x:900,y:500});
  assert.equal(sets.length,0);
  // click threw: still restore, error propagates
  pos={x:50,y:60};
  await assert.rejects(_mouse.withCursorRestore({getPos,setPos,target:{x:400,y:100},
    action:async()=>{pos={x:400,y:100};throw Error("blocked");}}),/blocked/);
  assert.deepEqual(pos,{x:50,y:60});
  assert.equal(_mouse.shouldRestoreCursor({x:1,y:1},{x:1,y:1},{x:9,y:9}),false);
  assert.equal(_mouse.shouldRestoreCursor(null,{x:9,y:9},{x:9,y:9}),false);
  // driver click really wires GetCursorPos/SetCursorPos restore
  const src=fs.readFileSync(path.join(__dirname,"../src/windows-driver.js"),"utf8");
  assert.match(src,/click:async\(x,y,button="left",count=1\)=>withCursorRestore/);
  assert.match(src,/GetCurrentPattern \(slot 16\)/);
  assert.deepEqual(_mouse.INVOKE_PATTERNS.map(p=>p.id),[10000,10015,10010]);
});

test("invoke candidate pick: single moved ok, duplicates need bounds, else no guess",()=>{
  const a={label:"OK",bounds:{x:90,y:90,width:80,height:30}};
  const b={label:"OK",bounds:{x:890,y:90,width:80,height:30}};
  assert.equal(_mouse.pickInvokeCandidate([a],el("OK",500,500)),a);
  assert.equal(_mouse.pickInvokeCandidate([a,b],el("OK",130,105)),a);
  assert.equal(_mouse.pickInvokeCandidate([a,b],el("OK",500,500)),null);
  assert.equal(_mouse.pickInvokeCandidate([],el("OK",1,1)),null);
});

test("zoom crop: mapping round-trips, observe passes crop + annotation",async()=>{
  const crop={x:100,y:50,w:200,h:100};
  assert.deepEqual(cropOutputSize(crop),{width:1024,height:512,scale:5.12});
  assert.deepEqual(cropPointToScreen(crop,1024,512,512,256),{x:200,y:100});
  assert.deepEqual(screenPointToCrop(crop,1024,512,200,100),{x:512,y:256});
  assert.deepEqual(clampCrop({x:-50,y:0,w:200,h:100},1920,1080),{x:0,y:0,w:150,h:100});
  assert.equal(clampCrop({x:5000,y:0,w:200,h:100},1920,1080),null);
  assert.equal(normalizeCrop({x:0,y:0,w:4,h:100}),null);
  let seenOpts=null;
  const d=fake({elements:ELS,screenshot:async(_fg,opts)=>{seenOpts=opts;
    return opts.crop?{image:"data:image/jpeg;base64,ZZZZ",width:1024,height:512,
      screen_width:1920,screen_height:1080,crop:opts.crop}
      :"data:image/jpeg;base64,AAAA";}});
  const c=new RockyCore({driver:d});
  const o=await c.run({action:"observe",crop});
  assert.equal(o.ok,true); assert.deepEqual(seenOpts.crop,crop);
  assert.equal(o.crop.x,100); assert.equal(o.annotation.crop.scale_x,200/1024);
  assert.match(o.annotation.crop.map,/screen_x = crop\.x/);
  // brain picks centre of zoom image -> screen point inside the crop
  const pt=cropPointToScreen(o.crop,o.crop.image_width,o.crop.image_height,512,256);
  const r=await c.run({action:"click",...pt,frame_id:o.frame_id});
  assert.equal(r.ok,true,JSON.stringify(r));
  assert.deepEqual(d.calls,[["click",200,100,"left",1]]);
  // validation: crop only on observe, sane rect only
  assert.equal((await c.run({action:"click",x:1,y:1,crop})).ok,false);
  assert.equal((await c.run({action:"observe",crop:{x:0,y:0,w:2,h:2}})).ok,false);
});

test("ghost overlay: click-through window, glide, labels, idle hide, offscreen skip",async()=>{
  const made=[];
  const createWindow=()=>{ const w={js:[],shown:0,hidden:0,destroyed:false,
      loadURL:async()=>{},showInactive(){w.shown++;},hide(){w.hidden++;},
      isDestroyed:()=>w.destroyed,destroy(){w.destroyed=true;},
      webContents:{executeJavaScript:async code=>{w.js.push(code);}}};
    made.push(w); return w; };
  const ghost=createGhost({createWindow,bounds:()=>({x:100,y:0,width:1920,height:1080}),
    idleMs:20,labelsMs:25,moveMs:1});
  const off=await ghost.moveTo(5000,100); // second monitor: honest skip
  assert.equal(off.shown,false); assert.equal(made.length,0);
  const on=await ghost.moveTo(300,200);
  assert.equal(on.shown,true); assert.equal(made[0].shown,1);
  assert.ok(made[0].js.some(code=>code.includes("move(200,200)"))); // bounds offset
  const lab=await ghost.showLabels(assignNumbers(ELS));
  assert.equal(lab.shown,3);
  assert.ok(made[0].js.some(code=>code.includes('"n":2')));
  await new Promise(r=>setTimeout(r,40)); // idle hide fires
  assert.ok(made[0].hidden>=1);
  ghost.destroy(); assert.equal(made[0].destroyed,true);
  assert.equal(resolveNumber(assignNumbers(ELS),2).label,"Open");
  assert.equal(resolveNumber(assignNumbers(ELS),0),null);
  const html=ghostHtml();
  assert.match(html,/pointer-events:none/); assert.match(html,/#fff6e3/); // cream
  assert.match(html,/#7c4f24/); // bronze
  const gsrc=fs.readFileSync(path.join(__dirname,"../src/ghost.js"),"utf8");
  assert.match(gsrc,/setIgnoreMouseEvents\(true\)/);
  assert.match(gsrc,/transparent:true,alwaysOnTop:true,focusable:false/);
  assert.match(gsrc,/setAlwaysOnTop\(true,"screen-saver"\)/);
  assert.match(gsrc,/title:""/); // driver windows() skips empty title
  const msrc=fs.readFileSync(path.join(__dirname,"../src/main.js"),"utf8");
  assert.match(msrc,/initGhost\(\{BrowserWindow,screen\}\)/);
  assert.match(msrc,/thumbnail\.crop\(/); assert.match(msrc,/\.resize\(/);
});

test("validate: number/labels/crop misuse rejected",async()=>{
  const c=new RockyCore({driver:fake({elements:ELS})});
  for(const cmd of [{action:"click",number:1,label:"Save"},
      {action:"click",number:1,x:1,y:1},{action:"click",number:0},
      {action:"type",text:"hi",number:1},{action:"click",x:1,y:1,labels:true},
      {action:"observe",labels:"yes"}]){
    const r=await c.run(cmd); assert.equal(r.ok,false,JSON.stringify(cmd)); }
});
