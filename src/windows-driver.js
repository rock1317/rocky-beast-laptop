// Rocky Windows driver: fresh Win32 layer via koffi. No shell on input path.
// Electron host injects screenshot + openers (shell.openExternal/openPath).
const fs=require("node:fs"),path=require("node:path"),os=require("node:os");
const {mergeElements}=require("./own-elements"); // own-window DOM fallback merge
const VK={enter:13,tab:9,space:32,escape:27,backspace:8,delete:46,left:37,right:39,down:40,up:38,
 home:36,end:35,pageup:33,pagedown:34,ctrl:17,shift:16,alt:18,meta:91,primary:17,
 volume_up:0xaf,volume_down:0xae,mute:0xad,play_pause:0xb3,media_next:0xb0,media_prev:0xb1,media_stop:0xb2,
 "-":189,"=":187,",":188,".":190,"/":191,"[":219,"]":221,";":186,"'":222,"\\":220,"`":192,
 esc:27,return:13,del:46,insert:45,capslock:20,printscreen:44,control:17,cmd:91,win:91,
 pgup:33,pgdn:34,page_down:34,page_up:33,underscore:189};
for(let i=0;i<26;i++)VK[String.fromCharCode(97+i)]=65+i;
for(let i=0;i<10;i++)VK[i]=48+i;
for(let i=1;i<=12;i++)VK["f"+i]=111+i;
const EXT=new Set([33,34,35,36,37,38,39,40,46,0xad,0xae,0xaf,0xb0,0xb1,0xb2,0xb3]);
// --- UI elements (label click / popup buttons / risky-label gate) ---
// Primary: real UIA via COM vtable calls through koffi (sees inside
// Chromium/Brave). Fallback: Win32 child windows (native dialogs only;
// cannot see in-page). Both bounded + fail soft to [] so observe never
// breaks. Pure helpers here are unit-tested on Linux (test/uia-elements).
// Speed (4GB laptop, observe ~2s): walk budget 900->600ms / 1200->800 nodes;
// element cache 300->1500ms (repeat list_elements/observe in a burst reuse
// one walk; risk: bounds up to 1.5s stale if the window moves meanwhile).
const UIA_LIMITS={maxDepth:20,maxVisited:800,maxElements:200,timeMs:600,cacheMs:1500};
// Input pacing: click settle 15+15ms, drag down-moves 3ms (Paint interpolates)
// (steps stay <=8px in expandDragPoints so Paint still coalesces a line,
// not dots), type yields to the event loop every 200 chars (was 100).
const INPUT_PACE={clickSettleMs:15,dragDownMs:3,dragSettleMs:12,typeYieldChars:200};
// Screenshot frame reuse (used by main.js): concurrent same-opts captures
// share one in-flight capture, and a finished frame is reused for ttlMs.
// desktopCapturer thumbnails only refresh on getSources(), so caching the
// source id would serve a frozen frame; dedupe+short TTL is the safe cut.
function makeCaptureCache(ttlMs=250,now=()=>Date.now()){
  const inflight=new Map(); let last=null; // {key,at,val}
  return {async run(key,fn){
      if(last&&last.key===key&&now()-last.at<ttlMs)return last.val;
      if(inflight.has(key))return inflight.get(key);
      const p=(async()=>fn())(); inflight.set(key,p);
      try{ const v=await p; if(v)last={key,at:now(),val:v}; return v; }
      finally{ if(inflight.get(key)===p)inflight.delete(key); } },
    clear(){last=null;inflight.clear();}}; }
const CONTROL_ROLES={50000:"button",50002:"checkbox",50003:"combobox",50004:"edit",
 50005:"link",50007:"listitem",50011:"menuitem",50013:"radio",50015:"slider",
 50016:"spinner",50019:"tabitem",50020:"text",50023:"treeitem",50029:"dataitem",
 50031:"splitbutton",50035:"headeritem"};
const roleForControlType=id=>CONTROL_ROLES[id]||null;
function classRole(cls){ const c=String(cls||"").toLowerCase();
  if(c==="button"||c.endsWith(".button"))return "button";
  if(c==="edit"||c.startsWith("richedit")||c.endsWith(".edit"))return "edit";
  if(c==="combobox"||c.endsWith(".combobox"))return "combobox";
  if(c==="static"||c.endsWith(".static"))return "text";
  if(c==="syslink")return "link";
  if(c==="msctls_trackbar32")return "slider";
  if(c==="msctls_updown32")return "spinner";
  if(c==="systabcontrol32")return "tabitem";
  if(c==="syslistview32"||c==="listbox")return "listitem";
  return null; }
const cleanLabel=s=>String(s||"").replace(/[\u0000-\u001f\u007f]/g," ")
  .replace(/\s+/g," ").trim().slice(0,200);
function normalizeElements(raw,limits=UIA_LIMITS){ const seen=new Map(),out=[];
  for(const e of raw||[]){ if(!e||e.password||e.offscreen)continue;
    const label=cleanLabel(e.label); if(!label)continue;
    if(e.role==="text"&&label.length>120)continue; // popup headings are short; page text floods
    const b=e.bounds; if(!b||![b.x,b.y,b.width,b.height].every(Number.isFinite))continue;
    const bounds={x:Math.round(b.x),y:Math.round(b.y),
      width:Math.round(b.width),height:Math.round(b.height)};
    if(bounds.width<2||bounds.height<2||bounds.width>20000||bounds.height>20000)continue;
    if(Math.abs(bounds.x)>20000||Math.abs(bounds.y)>20000)continue;
    const key=`${label.toLowerCase()}|${bounds.x}|${bounds.y}|${bounds.width}|${bounds.height}`;
    const item={label,name:label,role:e.role||"custom",bounds,
      x:Math.round(bounds.x+bounds.width/2),y:Math.round(bounds.y+bounds.height/2),
      enabled:e.enabled!==false,source:e.source||"uia"};
    if(seen.has(key)){ const i=seen.get(key); // interactive beats same-box text
      if(out[i].role==="text"&&item.role!=="text")out[i]=item; continue; }
    seen.set(key,out.length); out.push(item); }
  // Interactive first, smallest first: label click + risky-point match in
  // core take the first hit, so the most specific control must win over a
  // same-named text/container.
  out.sort((a,b)=>(a.role==="text")-(b.role==="text")||
    a.bounds.width*a.bounds.height-b.bounds.width*b.bounds.height);
  return out.slice(0,limits.maxElements); }
// VARIANT (x64): vt u16 @0, value union @8. VT_I4=3 VT_BOOL=11 VT_BSTR=8
// VT_ARRAY|VT_R8=0x2005 (bounding rect SAFEARRAY of 4 doubles).
function variantValue(buf){ const vt=buf.readUInt16LE(0);
  return {vt,i4:vt===3?buf.readInt32LE(8):null,
    bool:vt===11?buf.readInt16LE(8)!==0:null,
    ptr:(vt===8||vt===0x2005)?buf.readBigUInt64LE(8):0n}; }
function boundsFromDoubles(d){ if(!d||d.length<4||![d[0],d[1],d[2],d[3]].every(Number.isFinite))return null;
  return {x:d[0],y:d[1],width:d[2]-d[0],height:d[3]-d[1]}; }
function guidBuffer(s){ const p=String(s).split("-"); if(p.length!==5)throw Error("bad GUID");
  const b=Buffer.alloc(16); b.writeUInt32LE(parseInt(p[0],16),0);
  b.writeUInt16LE(parseInt(p[1],16),4); b.writeUInt16LE(parseInt(p[2],16),6);
  Buffer.from(p[3]+p[4],"hex").copy(b,8); return b; }
function makeElementCache(ttlMs=UIA_LIMITS.cacheMs){ let key=null,at=0,val=null;
  return {get(k,now=Date.now()){return k===key&&now-at<ttlMs?val:null;},
    set(k,v,now=Date.now()){key=k;val=v;at=now;}}; }
// COM vtable call: obj is a BigInt interface pointer; slot = method index.
function makeVcall(ffi){ const ptrSize=ffi.sizeof("void *");
  return (obj,index,proto,...args)=>{ const addr=typeof obj==="bigint"?obj:ffi.address(obj);
    if(!addr)throw Error("COM null object");
    const vtbl=ffi.decode(addr,"void *");
    const fn=vtbl&&ffi.decode(BigInt(vtbl),index*ptrSize,"void *");
    if(!fn)throw Error("COM null vtable slot "+index);
    return ffi.call(fn,proto,ffi.as(addr,"void *"),...args); }; }
// --- Drag sequence (pure, unit-tested) ---
// Bug: first drag event was LEFTDOWN|ABSOLUTE with no MOVE flag, so Windows
// pressed the button at the *previous* cursor spot; the next MOVE then drew
// a diagonal from the old segment end to the new start (Paint house lines).
// Fix order: MOVE to first point (button up) -> settle -> DOWN at that exact
// point (with MOVE flag) -> paced MOVEs, corners exact -> UP at last point.
const MOUSE={MOVE:0x0001,LEFTDOWN:0x0002,LEFTUP:0x0004,RIGHTDOWN:0x0008,
  RIGHTUP:0x0010,ABSOLUTE:0x8000};
function expandDragPoints(points,maxStep=8){ const out=[];
  for(const p of points||[]){ const pt={x:Math.round(p.x),y:Math.round(p.y)};
    const prev=out[out.length-1];
    if(prev){ const d=Math.hypot(pt.x-prev.x,pt.y-prev.y),n=Math.ceil(d/maxStep);
      for(let i=1;i<n;i++)out.push({x:Math.round(prev.x+(pt.x-prev.x)*i/n),
        y:Math.round(prev.y+(pt.y-prev.y)*i/n)}); }
    if(!prev||prev.x!==pt.x||prev.y!==pt.y)out.push(pt); } // corners exact
  return out; }
function dragSequence(points){ const pts=expandDragPoints(points);
  if(pts.length<2)return [];
  return [{kind:"move",...pts[0]},{kind:"down",...pts[0]},
    ...pts.slice(1).map(p=>({kind:"move",...p})),
    {kind:"up",...pts[pts.length-1]}]; }

// --- User mouse stays free (worker B) ---
// Label/number click prefers UIA patterns (Invoke, then Toggle for
// checkboxes, SelectionItem for tabs/list items): the control acts without
// the real cursor moving at all. Coordinate click is the fallback and
// restores the cursor to where Harshith left it, unless he moved it himself
// during the click (then his position wins, never yank it back).
const INVOKE_PATTERNS=[{id:10000,name:"invoke"},{id:10015,name:"toggle"},{id:10010,name:"select"}];
function shouldRestoreCursor(saved,current,target){
  if(!saved||!current) return false;
  if(saved.x===current.x&&saved.y===current.y) return false; // already home
  if(target&&Math.hypot(current.x-target.x,current.y-target.y)>4) return false; // user moved it
  return true;
}
async function withCursorRestore({getPos,setPos,target,action}){
  let saved=null; try{ saved=getPos(); }catch{}
  let result,error;
  try{ result=await action(); }catch(e){ error=e; }
  let restored=false; // restore even when the click threw
  if(saved){ let cur=null; try{ cur=getPos(); }catch{}
    if(shouldRestoreCursor(saved,cur,target))
      try{ setPos(saved.x,saved.y); restored=true; }catch{} }
  if(error) throw error;
  return {...(result&&typeof result==="object"?result:{}),cursor_restored:restored,
    ...(saved?{cursor_saved:saved}:{})};
}
// Candidates already label-matched by the walk. One candidate: invoke it
// even if it moved since observe (fresher than stale coords). Several:
// only the one whose centre is near the observed bounds; else no guess.
function pickInvokeCandidate(candidates,element){
  const list=candidates||[]; if(!list.length) return null;
  if(list.length===1) return list[0];
  const cx=Number.isFinite(element?.x)?element.x
    :element?.bounds?element.bounds.x+element.bounds.width/2:NaN;
  const cy=Number.isFinite(element?.y)?element.y
    :element?.bounds?element.bounds.y+element.bounds.height/2:NaN;
  if(!Number.isFinite(cx)||!Number.isFinite(cy)) return null;
  let best=null,bestD=Infinity;
  for(const c of list){ if(!c.bounds) continue;
    const d=Math.hypot(c.bounds.x+c.bounds.width/2-cx,c.bounds.y+c.bounds.height/2-cy);
    if(d<bestD){ bestD=d; best=c; } }
  return bestD<=40?best:null;
}
function createWindowsDriver({screenshot,openUri,openPath,ownElements}={}){
  if(process.platform!=="win32") throw Error("Windows driver needs Windows");
  const ffi=require("koffi"),u=ffi.load("user32.dll"),k=ffi.load("kernel32.dll");
  const send=u.func("uint32_t SendInput(uint32_t, const void *, int)");
  const setCursor=u.func("int SetCursorPos(int,int)");
  const fg=u.func("void *GetForegroundWindow()");
  const post=u.func("int PostMessageW(void *, uint32_t, uintptr_t, intptr_t)");
  const show=u.func("int ShowWindow(void *, int)");
  const setFg=u.func("int SetForegroundWindow(void *)");
  const isVis=u.func("int IsWindowVisible(void *)");
  const isMin=u.func("int IsIconic(void *)"),isMax=u.func("int IsZoomed(void *)");
  const rectFn=u.func("int GetWindowRect(void *, void *)");
  const textLen=u.func("int GetWindowTextLengthW(void *)");
  const textFn=u.func("int GetWindowTextW(void *, void *, int)");
  const classFn=u.func("int GetClassNameW(void *, void *, int)");
  const pidFn=u.func("uint32_t GetWindowThreadProcessId(void *, _Out_ uint32_t *)");
  const lastInput=u.func("int GetLastInputInfo(void *)"),tick=k.func("uint32_t GetTickCount()");
  // koffi.register needs a proto type object; a raw prototype string is parsed
  // as a type name and throws: Unexpected character '(' in type specifier.
  // Anonymous proto: a named type would throw "Duplicate type name" if the
  // driver is ever constructed twice in one process.
  const enumProc=ffi.pointer(ffi.proto("__stdcall",null,"int",["void *","intptr_t"]));
  const enumWin=u.func("__stdcall","EnumWindows","int",[enumProc,"intptr_t"]);
  const enumChild=u.func("__stdcall","EnumChildWindows","int",["void *",enumProc,"intptr_t"]);
  const isEnabled=u.func("int IsWindowEnabled(void *)");
  // Hoisted once: u.func() parses the signature every call, so screen()/
  // cursor()/power must not create funcs per invocation.
  const metricsFn=u.func("int GetSystemMetrics(int)");
  const cursorFn=u.func("int GetCursorPos(void *)");
  const lockFn=u.func("int LockWorkStation()");
  // Reused scratch buffers (all uses synchronous, values copied out before
  // the next call): was a fresh 1KB alloc per title/class per window.
  const wideBuf=Buffer.alloc(1024),rectBuf=Buffer.alloc(16),pidBuf=[0];
  const wide=(fn,h)=>{const n=fn(h,wideBuf,512);return wideBuf.toString("utf16le",0,Math.max(0,n)*2);};
  const handle=id=>ffi.as(BigInt(id),"void *");
  function windows(){ const out=[],frontAddr=ffi.address(fg());
    const cb=ffi.register((h)=>{ try{
      if(!isVis(h))return 1; const title=wide(textFn,h); if(!title)return 1;
      const r=rectBuf; rectFn(h,r); pidFn(h,pidBuf); const addr=ffi.address(h);
      out.push({id:String(addr),title,className:wide(classFn,h),pid:pidBuf[0],
        app:"",visible:true,minimized:!!isMin(h),maximized:!!isMax(h),
        foreground:addr===frontAddr,
        bounds:{x:r.readInt32LE(0),y:r.readInt32LE(4),width:r.readInt32LE(8)-r.readInt32LE(0),height:r.readInt32LE(12)-r.readInt32LE(4)}});
    }catch{} return 1; },enumProc);
    try{enumWin(cb,0);}finally{ffi.unregister(cb);}
    // app name from pid via process list cache is frontend/host concern; title matching is primary
    return out; }
  const inputBuf=Buffer.alloc(40); // SendInput is synchronous; reuse, zeroed each event
  function keyEvent(code,down,unicode=false){ const b=inputBuf.fill(0);
    b.writeUInt32LE(1); b.writeUInt16LE(unicode?0:code,8); b.writeUInt16LE(unicode?code:0,10);
    b.writeUInt32LE((unicode?4:EXT.has(code)?1:0)|(down?0:2),12);
    if(!send(1,b,40))throw Error("Windows blocked input to this window"); }
  function mouseEvent(flags,x=0,y=0,data=0){ const b=inputBuf.fill(0);
    b.writeUInt32LE(0); b.writeInt32LE(x,8); b.writeInt32LE(y,12);
    b.writeUInt32LE(data>>>0,16); b.writeUInt32LE(flags,20);
    if(!send(1,b,40))throw Error("Windows blocked input to this window"); }
  const abs=(v,max)=>Math.round(v*65535/Math.max(1,max-1));
  const screen=()=>({w:metricsFn(0),h:metricsFn(1)});
  // --- UIA elements provider (see pure helpers at top) ---
  const vcall=makeVcall(ffi),elCache=makeElementCache();
  let uia=null; // {automation,walker,protos,variantClear,sysStringLen} | {error,at}
  function initUia(){ if(uia&&(!uia.error||Date.now()-uia.at<30000))return uia;
    try{ const ole32=ffi.load("ole32.dll"),oleaut=ffi.load("oleaut32.dll");
      const variantClear=oleaut.func("int VariantClear(void *)");
      const sysStringLen=oleaut.func("uint32_t SysStringLen(void *)");
      ole32.func("int CoInitializeEx(void *, uint32_t)")(null,2); // STA; already-init/MTA tolerated
      const protos={release:ffi.proto("__stdcall",null,"uint32_t",["void *"]),
        fromHandle:ffi.proto("__stdcall",null,"int",["void *","void *","void *"]),
        getWalker:ffi.proto("__stdcall",null,"int",["void *","void *"]),
        walker:ffi.proto("__stdcall",null,"int",["void *","void *","void *"]),
        getProp:ffi.proto("__stdcall",null,"int",["void *","int","void *"]),
        invoke:ffi.proto("__stdcall",null,"int",["void *"])};
      const out=Buffer.alloc(8);
      const hr=ole32.func("int CoCreateInstance(const void *, void *, uint32_t, const void *, void *)")(
        guidBuffer("FF48DBA4-60EF-4201-AA87-54103EEF594E"),null,1,
        guidBuffer("30CBE57D-D9D0-452A-AB13-7AC5AC4825EE"),out);
      const automation=out.readBigUInt64LE(0);
      if(hr<0||!automation)throw Error("UIA CoCreateInstance hr="+hr);
      const wout=Buffer.alloc(8);
      const hr2=vcall(automation,14,protos.getWalker,wout); // get_ControlViewWalker
      const walker=wout.readBigUInt64LE(0);
      if(hr2<0||!walker)throw Error("UIA ControlViewWalker hr="+hr2);
      uia={automation,walker,protos,variantClear,sysStringLen};
    }catch(e){ uia={error:String(e.message||e),at:Date.now()}; }
    return uia; }
  const release=el=>{ if(el)try{vcall(el,2,uia.protos.release);}catch{} };
  // Hot path (up to 5 props x 800 nodes): reuse variant/out scratch.
  // Synchronous + extract reads before VariantClear, so no aliasing risk.
  const variantBuf=Buffer.alloc(24),ptrOutBuf=Buffer.alloc(8);
  function prop(el,id,extract){ const v=variantBuf.fill(0);
    try{ const hr=vcall(el,10,uia.protos.getProp,id,v); // GetCurrentPropertyValue
      return hr<0?null:extract(variantValue(v)); }
    finally{ try{uia.variantClear(v);}catch{} } }
  const propInt=(el,id)=>prop(el,id,p=>p.i4);
  const propBool=(el,id)=>prop(el,id,p=>p.bool);
  const propString=(el,id)=>prop(el,id,p=>{ if(p.vt!==8)return null; if(!p.ptr)return "";
    const len=Math.min(uia.sysStringLen(ffi.as(p.ptr,"void *")),512);
    return ffi.decode.string16(p.ptr,len); });
  const propRect=(el,id)=>prop(el,id,p=>{ if(p.vt!==0x2005||!p.ptr)return null;
    const pv=ffi.decode(p.ptr,16,"void *"); // SAFEARRAY.pvData (x64)
    return pv?boundsFromDoubles(ffi.decode(BigInt(pv),"double",4)):null; });
  function collect(el,raw){ const role=roleForControlType(propInt(el,30003)); if(!role)return;
    if(propBool(el,30019))return; // IsPassword: never emit, never read its name
    if(propBool(el,30022))return; // IsOffscreen
    const label=propString(el,30005); if(!label||!label.trim())return;
    const bounds=propRect(el,30001); if(!bounds)return;
    raw.push({label,role,bounds,enabled:propBool(el,30010)!==false,source:"uia"}); }
  function walkerNext(index,el){ const out=ptrOutBuf.fill(0);
    const hr=vcall(uia.walker,index,uia.protos.walker,ffi.as(el,"void *"),out);
    const child=out.readBigUInt64LE(0); return hr<0||!child?0n:child; }
  function uiaElements(hwnd){ const st=initUia(); if(st.error)throw Error(st.error);
    const out=ptrOutBuf.fill(0);
    const hr=vcall(st.automation,6,st.protos.fromHandle,ffi.as(hwnd,"void *"),out); // ElementFromHandle
    const root=out.readBigUInt64LE(0);
    if(hr<0||!root)throw Error("UIA ElementFromHandle hr="+hr);
    const raw=[],deadline=Date.now()+UIA_LIMITS.timeMs;
    let visited=0; const stack=[{el:root,depth:0}];
    try{ while(stack.length&&visited<UIA_LIMITS.maxVisited&&Date.now()<deadline){
        const {el,depth}=stack.pop(); visited++;
        try{ if(depth>0)collect(el,raw);
          if(depth<UIA_LIMITS.maxDepth){ const kids=[];
            try{ let child=walkerNext(4,el); // GetFirstChildElement
              while(child){ kids.push(child);
                if(visited+stack.length+kids.length>=UIA_LIMITS.maxVisited||Date.now()>=deadline)break;
                child=walkerNext(6,child); } } // GetNextSiblingElement
            finally{ for(let i=kids.length-1;i>=0;i--)stack.push({el:kids[i],depth:depth+1}); } }
        }finally{ release(el); } }
    }finally{ for(const s of stack)release(s.el); stack.length=0; }
    return normalizeElements(raw); }
  function win32Elements(hwnd){ const raw=[];
    const cb=ffi.register((h)=>{ try{
      if(raw.length<400&&isVis(h)){ const role=classRole(wide(classFn,h));
        // Edit/combobox window text is the typed content, not a label: never read it.
        const label=role&&!["edit","combobox"].includes(role)?wide(textFn,h):"";
        if(role&&label.trim()){ const r=rectBuf; rectFn(h,r);
          raw.push({label,role,enabled:!!isEnabled(h),source:"win32",
            bounds:{x:r.readInt32LE(0),y:r.readInt32LE(4),
              width:r.readInt32LE(8)-r.readInt32LE(0),height:r.readInt32LE(12)-r.readInt32LE(4)}}); } }
    }catch{} return 1; },enumProc);
    try{enumChild(handle(hwnd),cb,0);}finally{ffi.unregister(cb);}
    return normalizeElements(raw); }
  async function elements(fgWin){ let hwnd=0n;
    try{ hwnd=fgWin&&fgWin.id?BigInt(fgWin.id):ffi.address(fg()); }catch{}
    if(!hwnd)return [];
    // Own Electron window: DOM bridge elements (main.js) merged over UIA.
    // UIA alone returned 0 there live; DOM is exact + cheap, so own-window
    // results bypass the 1.5s cache (bounds never stale after a move).
    // ownElements -> null = not Rocky's window; [] = own but none found.
    let own=null,ownErr=null;
    if(ownElements)try{ own=await ownElements(fgWin); }
      catch(e){ ownErr=String(e.message||e); }
    const isOwn=Array.isArray(own);
    const key=String(hwnd);
    if(!isOwn){ const hit=elCache.get(key); if(hit)return hit; }
    let els=[],err=null;
    try{ els=uiaElements(hwnd); }catch(e){ err=String(e.message||e); }
    if(!els.length&&!(own&&own.length))try{ const w=win32Elements(hwnd); if(w.length)els=w; }
      catch(e){ err=err||String(e.message||e); }
    const merged=isOwn?mergeElements(own,els):els;
    if((err||ownErr)&&!merged.length)
      throw Error("elements unavailable: "+[err,ownErr].filter(Boolean).join("; ")); // core surfaces elements_error; not cached, retry next observe
    if(!isOwn&&merged.length)elCache.set(key,merged); return merged; }
  // UIA pattern click: re-walk (element pointers from observe are released,
  // never retained), find the labelled control, Invoke/Toggle/Select it.
  // No cursor move. Fail soft {invoked:false} -> core falls back to a
  // coordinate click with cursor restore.
  async function invokeElement(fgWin,element){
    // DOM-bridge element (own window): no UIA pattern to invoke; core's
    // coordinate click with cursor restore is the honest path. Skip the
    // doomed UIA re-walk.
    if(element?.source==="dom") return {invoked:false,reason:"dom_coordinate"};
    const label=cleanLabel(element?.label||element?.name||"");
    if(!label) return {invoked:false,reason:"no_label"};
    let hwnd=0n;
    try{ hwnd=fgWin&&fgWin.id?BigInt(fgWin.id):ffi.address(fg()); }catch{}
    if(!hwnd) return {invoked:false,reason:"no_window"};
    const st=initUia(); if(st.error) return {invoked:false,reason:"uia_unavailable"};
    const out=ptrOutBuf.fill(0);
    const hr=vcall(st.automation,6,st.protos.fromHandle,ffi.as(hwnd,"void *"),out);
    const root=out.readBigUInt64LE(0);
    if(hr<0||!root) return {invoked:false,reason:"uia_root_failed"};
    const candidates=[],deadline=Date.now()+UIA_LIMITS.timeMs;
    let visited=0; const stack=[{el:root,depth:0}];
    try{ while(stack.length&&visited<UIA_LIMITS.maxVisited&&Date.now()<deadline){
        const {el,depth}=stack.pop(); visited++;
        let keep=false;
        try{ if(depth>0&&!propBool(el,30019)&&!propBool(el,30022) // never password/offscreen
            &&propBool(el,30010)!==false
            &&cleanLabel(propString(el,30005)).toLowerCase()===label.toLowerCase()){
            candidates.push({el,bounds:propRect(el,30001)}); keep=true; }
          if(depth<UIA_LIMITS.maxDepth){ const kids=[];
            try{ let child=walkerNext(4,el);
              while(child){ kids.push(child);
                if(visited+stack.length+kids.length>=UIA_LIMITS.maxVisited||Date.now()>=deadline)break;
                child=walkerNext(6,child); } }
            finally{ for(let i=kids.length-1;i>=0;i--)stack.push({el:kids[i],depth:depth+1}); } }
        }finally{ if(!keep)release(el); } }
    }finally{ for(const s2 of stack)release(s2.el); stack.length=0; }
    try{ const pick=pickInvokeCandidate(candidates,element);
      if(!pick) return {invoked:false,reason:candidates.length?"ambiguous":"not_found"};
      for(const pat of INVOKE_PATTERNS){
        const pout=Buffer.alloc(8);
        // GetCurrentPattern (slot 16); same shape as GetCurrentPropertyValue.
        const phr=vcall(pick.el,16,st.protos.getProp,pat.id,pout);
        const pattern=pout.readBigUInt64LE(0);
        if(phr<0||!pattern) continue;
        try{ const ihr=vcall(pattern,3,st.protos.invoke); // Invoke/Toggle/Select
          if(ihr>=0) return {invoked:true,pattern:pat.name,label};
        }catch{} finally{ release(pattern); } }
      return {invoked:false,reason:"no_pattern"};
    } finally{ for(const c of candidates)release(c.el); }
  }

  const cursorPos=()=>{const b=Buffer.alloc(8);cursorFn(b);
    return{x:b.readInt32LE(0),y:b.readInt32LE(4)};};
  // All strokes in one call: no screenshot/UIA/travel between lines.
  // Move button-up to each start (no diagonal), settle, down, paced moves, up.
  async function dragMany(lines){ const s=screen(); let strokes=0,points=0;
    for(const line of lines||[]){ const seq=dragSequence(line);
      if(!seq.length)throw Error("drag needs 2+ points");
      let down=false;
      try{ for(const ev of seq){ const ax=abs(ev.x,s.w),ay=abs(ev.y,s.h);
          if(ev.kind==="down"){mouseEvent(MOUSE.LEFTDOWN|MOUSE.MOVE|MOUSE.ABSOLUTE,ax,ay);down=true;}
          else if(ev.kind==="up"){mouseEvent(MOUSE.LEFTUP|MOUSE.MOVE|MOUSE.ABSOLUTE,ax,ay);down=false;}
          else mouseEvent(MOUSE.MOVE|MOUSE.ABSOLUTE,ax,ay);
          await new Promise(r=>setTimeout(r,down?INPUT_PACE.dragDownMs:INPUT_PACE.dragSettleMs)); } }
      finally{ if(down){const last=seq[seq.length-1];
        try{mouseEvent(MOUSE.LEFTUP|MOUSE.MOVE|MOUSE.ABSOLUTE,abs(last.x,s.w),abs(last.y,s.h));}catch{}} }
      strokes++; points+=line.length; }
    return {strokes,points}; }
  return {
    windows, screenshot,invokeElement,
    cursor:async()=>cursorPos(),
    elements,
    lastInputAt:async()=>{const b=ptrOutBuf.fill(0);b.writeUInt32LE(8);if(!lastInput(b))return null;
      return Date.now()-(((tick()-b.readUInt32LE(4))>>>0));},
    move:async(x,y)=>{if(!setCursor(x,y))throw Error("Could not move pointer");},
    // Coordinate click: save Harshith's cursor spot, click, put it back
    // (unless he moved it mid-click). SetCursorPos sends no input event.
    click:async(x,y,button="left",count=1)=>withCursorRestore({
      getPos:cursorPos,setPos:(a,b)=>setCursor(a,b),target:{x:Math.round(x),y:Math.round(y)},
      action:async()=>{const s=screen(),ax=abs(x,s.w),ay=abs(y,s.h);
        const down=(button==="right"?MOUSE.RIGHTDOWN:MOUSE.LEFTDOWN)|MOUSE.MOVE|MOUSE.ABSOLUTE,
          up=(button==="right"?MOUSE.RIGHTUP:MOUSE.LEFTUP)|MOUSE.MOVE|MOUSE.ABSOLUTE;
        mouseEvent(MOUSE.MOVE|MOUSE.ABSOLUTE,ax,ay); // button up: land first
        await new Promise(r=>setTimeout(r,INPUT_PACE.clickSettleMs));
        for(let i=0;i<count;i++){mouseEvent(down,ax,ay);
          await new Promise(r=>setTimeout(r,INPUT_PACE.clickSettleMs));mouseEvent(up,ax,ay);} }}),
    drag:async(points)=>dragMany([points]),
    dragMany,
    scroll:async(dy)=>mouseEvent(0x0800,0,0,-dy),
    type:async(text)=>{let n=0; for(const ch of text){ if(++n%INPUT_PACE.typeYieldChars===0)await new Promise(r=>setTimeout(r,0)); if(ch==="\n"){keyEvent(13,true);keyEvent(13,false);continue;}
      if(ch==="\t"){keyEvent(9,true);keyEvent(9,false);continue;}
      // KEYEVENTF_UNICODE takes UTF-16 code units, incl. surrogate pairs.
      for(let i=0;i<ch.length;i++){const c=ch.charCodeAt(i);keyEvent(c,true,true);keyEvent(c,false,true);} }},
    key:async(name)=>{ const parts=String(name).toLowerCase().replace(/\s+/g,"_").replace(/page-down/g,"page_down").replace(/page-up/g,"page_up").split("+");
      const codes=parts.map(p=>VK[p]); if(codes.some(c=>c==null))throw Error(`Unsupported shortcut: ${name}`);
      const down=[]; try{ codes.forEach(c=>{keyEvent(c,true);down.push(c);}); }
      finally{ [...down].reverse().forEach(c=>{try{keyEvent(c,false);}catch{}}); } },
    closeWindow:async(w)=>{post(handle(w.id),0x0010,0,0);return{closed:w.title};},
    windowAction:async(kind,w)=>{const h=handle(w.id);
      if(kind==="focus")setFg(h); else show(h,{minimize:6,maximize:3,restore:9}[kind]??9);
      if(kind!=="minimize")setFg(h); return{window:w.title};},
    openUri:async(uri)=>{if(!openUri)throw Error("opener not wired");await openUri(uri);return{opened:uri};},
    openApp:async(name)=>{ const roots=[path.join(process.env.APPDATA||"","Microsoft/Windows/Start Menu/Programs"),
        "C:/ProgramData/Microsoft/Windows/Start Menu/Programs"];
      const found=[]; const walk=d=>{let es=[];try{es=fs.readdirSync(d,{withFileTypes:true});}catch{return;}
        for(const e of es){const p=path.join(d,e.name);
          if(e.isDirectory())walk(p); else if(/\.lnk$/i.test(e.name))found.push(p);}};
      roots.forEach(walk);
      const q=String(name||"").trim().toLowerCase();
      if(q.length<2)throw Error("App name too short");
      let hit=found.find(p=>path.basename(p,".lnk").toLowerCase()===q);
      if(!hit){ const hits=found.filter(p=>path.basename(p,".lnk").toLowerCase().includes(q));
        const names=[...new Set(hits.map(p=>path.basename(p,".lnk")))];
        if(names.length>1)throw Error(`Ambiguous app "${name}": ${names.slice(0,8).join(", ")}`);
        hit=hits[0]; }
      if(!hit)throw Error(`App not found in Start Menu: ${name}`);
      if(!openPath)throw Error("opener not wired"); const e1=await openPath(hit); if(e1)throw Error(`Could not open app: ${e1}`); return{opened:path.basename(hit,".lnk")}; },
    openFolder:async(name)=>{ const home=os.homedir();
      const pick=(...ps)=>ps.find(x=>{try{return fs.statSync(x).isDirectory();}catch{return false;}})||ps[0];
      const map={desktop:pick(path.join(home,"OneDrive/Desktop"),path.join(home,"Desktop")),
        downloads:path.join(home,"Downloads"),
        documents:pick(path.join(home,"OneDrive/Documents"),path.join(home,"Documents")),
        pictures:pick(path.join(home,"OneDrive/Pictures"),path.join(home,"Pictures")),
        videos:path.join(home,"Videos"),home};
      const key=String(name||"").toLowerCase().split(/[\\/]/)[0];
      let target=map[key]; if(!target)throw Error("Folder must be desktop/downloads/documents/pictures/videos/home");
      const rest=String(name).split(/[\\/]/).slice(1).join("/");
      if(rest){ if(rest.split("/").includes(".."))throw Error(".. not allowed"); target=path.join(target,rest); }
      let real,base; try{ real=fs.realpathSync(target); base=fs.realpathSync(map[key]); }
      catch{ throw Error("Folder not found"); }
      if(real!==base&&!real.startsWith(base+path.sep))throw Error("Folder outside allowed area");
      if(!fs.statSync(real).isDirectory())throw Error("Not a folder");
      if(!openPath)throw Error("opener not wired"); const e2=await openPath(real); if(e2)throw Error(`Could not open folder: ${e2}`); return{opened:real}; },
    runningApps:async()=>windows().map(w=>({title:w.title,pid:w.pid})),
    getBrightness:async()=>{throw Error("Brightness: open Settings display, move slider by label");},
    setBrightness:async()=>{throw Error("Brightness: open Settings display, move slider by label");},
    power:async(kind)=>{ if(kind==="lock"){lockFn();return{locked:true};}
      if(kind==="sleep"){ffi.load("powrprof.dll").func("int SetSuspendState(int,int,int)")(0,0,0);return{sleeping:true};}
      throw Error(`Unknown power action: ${kind}`); },
  };
}
module.exports={createWindowsDriver,VK,_mouse:{shouldRestoreCursor,withCursorRestore,INVOKE_PATTERNS,pickInvokeCandidate},_speed:{INPUT_PACE,makeCaptureCache},
  _drag:{MOUSE,expandDragPoints,dragSequence},
  _uia:{UIA_LIMITS,roleForControlType,classRole,cleanLabel,normalizeElements,
    variantValue,boundsFromDoubles,guidBuffer,makeElementCache,makeVcall}};
