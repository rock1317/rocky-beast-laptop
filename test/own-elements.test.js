// Task B: number labels on Rocky's own Electron window. UIA reported 0
// elements there live despite --force-renderer-accessibility, so own UI
// elements come from a renderer DOM bridge merged over UIA in the driver.
const test=require("node:test"),assert=require("node:assert"),
  fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
const {DOM_EXTRACT_SCRIPT,normalizeDomElements,toScreenBounds,mergeElements,
  nativeHandleId,pickOwnWindow}=require("../src/own-elements");
const {RockyCore}=require("../src/core");

// Minimal fake DOM element for running the real extract script.
function fakeEl({tag="button",attrs={},text="",rect={x:10,y:10,width:100,height:32},
    disabled=false,style={},value}={}){
  return {tagName:tag.toUpperCase(),innerText:text,textContent:text,disabled,
    isContentEditable:attrs.contenteditable==="true",value,
    getAttribute:n=>attrs[n]??null,
    closest:sel=>sel.includes("aria-hidden")&&attrs["aria-hidden"]==="true"?{}:null,
    getBoundingClientRect:()=>rect,_style:style};
}
function runExtract(els,{innerWidth=880,innerHeight=700,byId={}}={}){
  const sandbox={window:{innerWidth,innerHeight},
    document:{querySelectorAll:()=>els,getElementById:id=>byId[id]||null},
    getComputedStyle:el=>({display:"block",visibility:"visible",opacity:"1",
      ...(el._style||{})})};
  sandbox.window.getComputedStyle=sandbox.getComputedStyle;
  return vm.runInNewContext(DOM_EXTRACT_SCRIPT,sandbox);
}

test("DOM extract: home/bar controls, labels, roles; never reads values",()=>{
  const out=runExtract([
    fakeEl({text:"Resume Rocky",rect:{x:40,y:200,width:140,height:36}}),
    fakeEl({text:"Pause",rect:{x:190,y:200,width:80,height:36}}),
    fakeEl({tag:"input",attrs:{type:"password","aria-label":"Gemini API key",
      placeholder:"Paste Gemini key here"},value:"SECRET-KEY-123",
      rect:{x:40,y:300,width:300,height:36}}),
    fakeEl({tag:"input",attrs:{type:"text","aria-label":"Ask Rocky",
      placeholder:"Ask Rocky…"},value:"my private draft",
      rect:{x:200,y:16,width:300,height:32}}),
    fakeEl({tag:"input",attrs:{type:"checkbox","aria-label":"Open Rocky at login"},
      rect:{x:800,y:400,width:44,height:24}}),
    fakeEl({attrs:{"aria-label":"Send"},text:"",rect:{x:510,y:16,width:32,height:32}}),
    fakeEl({text:"Turn on",disabled:true,rect:{x:700,y:260,width:90,height:34}}),
    // dropped: hidden, aria-hidden, off-viewport, unnamed, hidden input
    fakeEl({text:"Ghost",style:{display:"none"}}),
    fakeEl({text:"AriaHidden",attrs:{"aria-hidden":"true"}}),
    fakeEl({text:"Below fold",rect:{x:40,y:900,width:100,height:32}}),
    fakeEl({text:""}),
    fakeEl({tag:"input",attrs:{type:"hidden",name:"tok"},value:"x"}),
  ]);
  assert.deepEqual(out.map(e=>[e.label,e.role,e.enabled]),[
    ["Resume Rocky","button",true],["Pause","button",true],
    ["Gemini API key","edit",true],["Ask Rocky","edit",true],
    ["Open Rocky at login","checkbox",true],["Send","button",true],
    ["Turn on","button",false]]);
  const json=JSON.stringify(out);
  assert.ok(!json.includes("SECRET-KEY-123"),"password value must never leak");
  assert.ok(!json.includes("my private draft"),"ask draft must never leak");
  assert.doesNotMatch(DOM_EXTRACT_SCRIPT,/\.value\b/);
});

test("DOM extract: aria-labelledby + placeholder fallback labels",()=>{
  const out=runExtract([
    fakeEl({tag:"input",attrs:{type:"text","aria-labelledby":"lbl1"}}),
    fakeEl({tag:"textarea",attrs:{placeholder:"Type here"}}),
  ],{byId:{lbl1:{innerText:"Your name",textContent:"Your name"}}});
  assert.deepEqual(out.map(e=>e.label),["Your name","Type here"]);
});

test("transform: CSS px -> physical px with content offset, zoom, 125% scale",()=>{
  // Home at DIP (100,50), content starts (100,82) under title bar, 125%.
  assert.deepEqual(toScreenBounds({x:40,y:200,width:140,height:36},
    {contentBounds:{x:100,y:82,width:880,height:668},zoomFactor:1,scaleFactor:1.25}),
    {x:175,y:353,width:175,height:45});
  assert.deepEqual(toScreenBounds({x:10,y:10,width:50,height:20},
    {contentBounds:{x:0,y:0},zoomFactor:2,scaleFactor:1}),
    {x:20,y:20,width:100,height:40});
  assert.equal(toScreenBounds({x:NaN,y:0,width:10,height:10},
    {contentBounds:{x:0,y:0}}),null);
  const els=normalizeDomElements([
    {label:" Pause ",role:"button",rect:{x:190,y:200,width:80,height:36},enabled:true},
    {label:"Pause",role:"button",rect:{x:190,y:200,width:80,height:36},enabled:true}, // dup
    {label:"",role:"button",rect:{x:0,y:0,width:80,height:36}},
    {label:"Tiny",role:"button",rect:{x:0,y:0,width:1,height:1}},
  ],{contentBounds:{x:100,y:82},scaleFactor:1.25});
  assert.equal(els.length,1);
  assert.equal(els[0].source,"dom"); assert.equal(els[0].label,"Pause");
  assert.deepEqual(els[0].bounds,{x:363,y:353,width:100,height:45});
  assert.equal(els[0].x,413); assert.equal(els[0].y,376); // centre = click point
});

test("merge: DOM primary, UIA duplicates dropped, UIA extras kept",()=>{
  const dom=normalizeDomElements([
    {label:"Pause",role:"button",rect:{x:190,y:200,width:80,height:36}},
    {label:"Resume Rocky",role:"button",rect:{x:40,y:200,width:140,height:36}},
  ],{contentBounds:{x:100,y:82},scaleFactor:1});
  const uia=[
    // same control, bounds off by a few px (UIA vs DOM): duplicate
    {label:"Pause",role:"button",source:"uia",
      bounds:{x:288,y:280,width:84,height:40},x:330,y:300,enabled:true},
    // same label far away: a different control, kept
    {label:"Pause",role:"button",source:"uia",
      bounds:{x:900,y:600,width:80,height:36},x:940,y:618,enabled:true},
    // UIA-only extra (e.g. heading text): kept
    {label:"Settings",role:"text",source:"uia",
      bounds:{x:140,y:420,width:120,height:28},x:200,y:434,enabled:true},
  ];
  const merged=mergeElements(dom,uia);
  assert.deepEqual(merged.map(e=>[e.label,e.source]),
    [["Pause","dom"],["Resume Rocky","dom"],["Pause","uia"],["Settings","uia"]]);
  assert.deepEqual(mergeElements(dom,[]),dom);       // UIA 0: DOM alone > 0
  assert.deepEqual(mergeElements([],uia),uia);
  assert.equal(mergeElements(dom,Array(300).fill(uia[2])).length,200);
});

test("pickOwnWindow: exact HWND, pid+bounds fallback, other apps rejected",()=>{
  const home={handleId:"111",bounds:{x:100,y:50,width:880,height:700},win:"home"};
  const bar={handleId:"222",bounds:{x:600,y:8,width:720,height:64},win:"bar"};
  assert.equal(pickOwnWindow({id:"222",pid:999},[home,bar],4242),bar);
  // handle mismatch but own pid + same place: closest centre wins
  assert.equal(pickOwnWindow({id:"333",pid:4242,
    bounds:{x:102,y:52,width:880,height:700}},[home,bar],4242),home);
  // another app (Brave) at the same spot: never claimed
  assert.equal(pickOwnWindow({id:"333",pid:777,
    bounds:{x:100,y:50,width:880,height:700}},[home,bar],4242),null);
  assert.equal(pickOwnWindow(null,[home],4242),null);
  assert.equal(pickOwnWindow({id:"111"},[],4242),null);
  const b8=Buffer.alloc(8); b8.writeBigUInt64LE(123456789n);
  assert.equal(nativeHandleId(b8),"123456789");
  const b4=Buffer.alloc(4); b4.writeUInt32LE(4242);
  assert.equal(nativeHandleId(b4),"4242");
  assert.equal(nativeHandleId(null),null);
});

test("core: observe {labels:true} on Rocky window numbers DOM elements, click {number} works",async()=>{
  const dom=normalizeDomElements([
    {label:"Resume Rocky",role:"button",rect:{x:40,y:200,width:140,height:36}},
    {label:"Pause",role:"button",rect:{x:190,y:200,width:80,height:36}},
    {label:"Ask Rocky",role:"edit",rect:{x:40,y:16,width:300,height:32}},
  ],{contentBounds:{x:100,y:82},scaleFactor:1});
  const calls=[];
  const wins=[{id:"111",title:"Rocky",app:"",className:"Chrome_WidgetWin_1",
    pid:4242,visible:true,foreground:true,
    bounds:{x:100,y:50,width:880,height:700}}];
  const d={windows:async()=>wins.map(w=>({...w})),
    screenshot:async()=>"data:image/jpeg;base64,AAAA",
    cursor:async()=>({x:1,y:2}),elements:async()=>dom, // driver already merged
    invokeElement:async(fg,e)=>({invoked:false,reason:"dom_coordinate"}),
    lastInputAt:async()=>null,
    click:async(...a)=>{calls.push(["click",...a]);return{cursor_restored:true};},
    move:async()=>{},drag:async()=>{},type:async()=>{},key:async()=>{},scroll:async()=>{},
    openUri:async u=>({opened:u}),openApp:async n=>({opened:n}),
    openFolder:async n=>({opened:n}),closeWindow:async()=>{},
    windowAction:async()=>({}),runningApps:async()=>[],
    getBrightness:async()=>50,setBrightness:async p=>p,power:async k=>({[k]:true})};
  const c=new RockyCore({driver:d});
  const o=await c.run({action:"observe",labels:true});
  assert.equal(o.ok,true);
  assert.ok(o.elements.length>0,"own-window elements must be > 0");
  assert.deepEqual(o.elements.map(e=>[e.n,e.label,e.source]),
    [[1,"Resume Rocky","dom"],[2,"Pause","dom"],[3,"Ask Rocky","dom"]]);
  assert.equal(o.elements_available,true);
  const r=await c.run({action:"click",number:2,frame_id:o.frame_id});
  assert.equal(r.ok,true,JSON.stringify(r));
  assert.equal(r.label,"Pause"); assert.equal(r.method,"coordinate");
  assert.equal(r.invoke_fallback,"dom_coordinate");
  assert.deepEqual(calls,[["click",330,300,"left",1]]); // Pause centre, physical px
});

test("source guards: a11y enable after ready, DOM bridge wired, merge in driver",()=>{
  const main=fs.readFileSync(path.join(__dirname,"../src/main.js"),"utf8");
  assert.match(main,/appendSwitch\("force-renderer-accessibility"\)/);
  const readyAt=main.indexOf("app.whenReady()"),
    enableAt=main.indexOf("app.setAccessibilitySupportEnabled(true)");
  assert.ok(enableAt>readyAt,"setAccessibilitySupportEnabled must be after ready");
  assert.match(main,/executeJavaScript\(DOM_EXTRACT_SCRIPT\)/);
  assert.match(main,/pickOwnWindow\(fg,candidates,process\.pid\)/);
  assert.match(main,/createWindowsDriver\(\{screenshot,ownElements,/);
  const drv=fs.readFileSync(path.join(__dirname,"../src/windows-driver.js"),"utf8");
  assert.match(drv,/mergeElements\(own,els\)/);
  assert.match(drv,/source==="dom"\) return \{invoked:false,reason:"dom_coordinate"\}/);
  assert.match(drv,/if\(!isOwn&&merged\.length\)elCache\.set/); // own bounds never cached stale
});
