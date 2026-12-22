// Rocky's own-window elements via renderer DOM bridge (Task B fallback).
// Live finding: observe {labels:true} on Rocky's own Electron window
// returned 0 elements even with --force-renderer-accessibility. That switch
// only forces the renderer accessibility tree; Electron's native UIA
// provider additionally needs app.setAccessibilitySupportEnabled(true)
// after ready (enables nativeAPIs+webContents), and Chromium tree
// activation from a same-process UIA client is async/unreliable anyway.
// So main.js also asks the renderer itself (executeJavaScript, static
// script below, own windows only) for its buttons/inputs + bounds, and
// windows-driver merges them with whatever UIA found. Numbers stay
// brain-only: nothing is drawn on the laptop (core ghostLabels unchanged).
// Pure helpers here are unit-tested on Linux (test/own-elements).
const cleanLabel=s=>String(s||"").replace(/[\u0000-\u001f\u007f]/g," ")
  .replace(/\s+/g," ").trim().slice(0,200);

// Static script run in Rocky's own renderer only. Returns plain data:
// [{label,role,rect:{x,y,width,height},enabled}] in CSS pixels relative
// to the viewport. Never reads input values (password or ask draft).
const DOM_EXTRACT_SCRIPT=`(() => {
  const clean = s => String(s || "").replace(/\\s+/g, " ").trim().slice(0, 200);
  const roleOf = el => {
    const r = clean(el.getAttribute && el.getAttribute("role")).toLowerCase();
    if (["button","checkbox","radio","tab","link","menuitem","switch"].includes(r))
      return r === "tab" ? "tabitem" : r === "switch" ? "checkbox" : r;
    const tag = (el.tagName || "").toLowerCase();
    if (tag === "button") return "button";
    if (tag === "a") return "link";
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "edit";
    if (tag === "input") {
      const t = clean(el.getAttribute("type") || "text").toLowerCase();
      if (t === "checkbox") return "checkbox";
      if (t === "radio") return "radio";
      if (t === "range") return "slider";
      if (["button","submit","reset","image"].includes(t)) return "button";
      if (t === "hidden" || t === "file") return null;
      return "edit"; // text/search/password/email/number/...: label only, no value
    }
    if (el.isContentEditable) return "edit";
    return null;
  };
  const labelOf = el => {
    const aria = clean(el.getAttribute && el.getAttribute("aria-label"));
    if (aria) return aria;
    const by = clean(el.getAttribute && el.getAttribute("aria-labelledby"));
    if (by) {
      const t = clean(by.split(" ").map(id => {
        const n = document.getElementById(id);
        return n ? (n.innerText || n.textContent || "") : "";
      }).join(" "));
      if (t) return t;
    }
    const tag = (el.tagName || "").toLowerCase();
    if (tag !== "input" && tag !== "textarea" && tag !== "select") {
      const t = clean(el.innerText || el.textContent);
      if (t) return t;
    }
    return clean(el.getAttribute && (el.getAttribute("placeholder") ||
      el.getAttribute("title") || el.getAttribute("name")));
  };
  const out = [];
  const els = document.querySelectorAll(
    "button, input, select, textarea, a[href], [role='button'], [role='checkbox']," +
    " [role='radio'], [role='tab'], [role='switch'], [contenteditable='true']");
  for (const el of els) {
    if (out.length >= 200) break;
    const role = roleOf(el);
    if (!role) continue;
    if (el.closest && el.closest("[aria-hidden='true']")) continue;
    const rect = el.getBoundingClientRect();
    if (!rect || rect.width < 2 || rect.height < 2) continue;
    const cx = rect.x + rect.width / 2, cy = rect.y + rect.height / 2;
    if (cx < 0 || cy < 0 || cx > window.innerWidth || cy > window.innerHeight) continue;
    const cs = window.getComputedStyle ? getComputedStyle(el) : null;
    if (cs && (cs.display === "none" || cs.visibility === "hidden" ||
        cs.visibility === "collapse" || Number(cs.opacity) === 0)) continue;
    const label = labelOf(el);
    if (!label) continue;
    out.push({ label, role,
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      enabled: !(el.disabled || el.getAttribute("aria-disabled") === "true") });
  }
  return out;
})()`;

// CSS px (viewport) -> physical screen px (click/UIA coordinate space):
// DIP = contentBounds offset + rect * zoomFactor; physical = DIP * scale.
function toScreenBounds(rect,{contentBounds,zoomFactor=1,scaleFactor=1}={}){
  if(!rect||!contentBounds) return null;
  const z=Number.isFinite(zoomFactor)&&zoomFactor>0?zoomFactor:1;
  const s=Number.isFinite(scaleFactor)&&scaleFactor>0?scaleFactor:1;
  const vals=[rect.x,rect.y,rect.width,rect.height,
    contentBounds.x,contentBounds.y];
  if(!vals.every(Number.isFinite)) return null;
  return {x:Math.round((contentBounds.x+rect.x*z)*s),
    y:Math.round((contentBounds.y+rect.y*z)*s),
    width:Math.round(rect.width*z*s),height:Math.round(rect.height*z*s)};
}

function normalizeDomElements(raw,transform={}){
  const seen=new Set(),out=[];
  for(const e of raw||[]){
    const label=cleanLabel(e?.label); if(!label) continue;
    const bounds=toScreenBounds(e.rect||e.bounds,transform);
    if(!bounds||bounds.width<2||bounds.height<2) continue;
    if(Math.abs(bounds.x)>20000||Math.abs(bounds.y)>20000) continue;
    const key=`${label.toLowerCase()}|${bounds.x}|${bounds.y}|${bounds.width}|${bounds.height}`;
    if(seen.has(key)) continue; seen.add(key);
    out.push({label,name:label,role:e.role||"custom",bounds,
      x:Math.round(bounds.x+bounds.width/2),
      y:Math.round(bounds.y+bounds.height/2),
      enabled:e.enabled!==false,source:"dom"});
    if(out.length>=200) break;
  }
  return out; // DOM order kept: numbers follow the page, not element size
}

// Merge DOM (primary, exact for own UI) with UIA extras. A UIA element is
// a duplicate when the label matches and the boxes overlap substantially
// or centres nearly coincide (UIA/DOM bounds can differ by a few px).
function isDuplicate(a,b){
  if(cleanLabel(a.label).toLowerCase()!==cleanLabel(b.label).toLowerCase())
    return false;
  const A=a.bounds,B=b.bounds; if(!A||!B) return false;
  const ix=Math.max(0,Math.min(A.x+A.width,B.x+B.width)-Math.max(A.x,B.x));
  const iy=Math.max(0,Math.min(A.y+A.height,B.y+B.height)-Math.max(A.y,B.y));
  const smaller=Math.min(A.width*A.height,B.width*B.height);
  if(smaller>0&&ix*iy>=smaller*0.5) return true;
  const dx=(A.x+A.width/2)-(B.x+B.width/2),dy=(A.y+A.height/2)-(B.y+B.height/2);
  return Math.hypot(dx,dy)<=12;
}
function mergeElements(domEls,uiaEls,limit=200){
  const dom=domEls||[],out=[...dom];
  for(const e of uiaEls||[]){
    if(out.length>=limit) break;
    if(dom.some(d=>isDuplicate(d,e))) continue;
    out.push(e);
  }
  return out.slice(0,limit);
}

// BrowserWindow.getNativeWindowHandle() Buffer -> HWND decimal string,
// matching driver windows() id (ffi.address decimal).
function nativeHandleId(buf){
  if(!buf||!buf.length) return null;
  try{
    if(buf.length>=8) return String(buf.readBigUInt64LE(0));
    return String(buf.readUInt32LE(0));
  }catch{ return null; }
}

// Which of Rocky's own windows is the foreground window? Exact HWND first;
// fallback: same pid + closest centre (handle format/rounding surprises).
// candidates: [{handleId,bounds:{x,y,width,height} physical,...}] — extra
// fields pass through, the matching candidate object is returned.
function pickOwnWindow(fg,candidates,ownPid){
  const list=(candidates||[]).filter(Boolean);
  if(!fg||!list.length) return null;
  if(fg.id!=null){
    const exact=list.find(c=>c.handleId!=null&&String(c.handleId)===String(fg.id));
    if(exact) return exact;
  }
  if(ownPid==null||fg.pid!==ownPid||!fg.bounds) return null;
  const cx=fg.bounds.x+fg.bounds.width/2,cy=fg.bounds.y+fg.bounds.height/2;
  let best=null,bestD=Infinity;
  for(const c of list){
    if(!c.bounds) continue;
    const d=Math.hypot(c.bounds.x+c.bounds.width/2-cx,
      c.bounds.y+c.bounds.height/2-cy);
    if(d<bestD){ bestD=d; best=c; }
  }
  return bestD<=120?best:null;
}

module.exports={DOM_EXTRACT_SCRIPT,normalizeDomElements,toScreenBounds,
  mergeElements,isDuplicate,nativeHandleId,pickOwnWindow,cleanLabel};
