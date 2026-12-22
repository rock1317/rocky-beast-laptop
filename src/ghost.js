// Rocky ghost pointer + zoom/label helpers (worker B).
// Ghost: a transparent, click-through, never-focused overlay arrow (cream /
// bronze) that glides to the click target before Rocky acts, so Harshith can
// see what Rocky is about to touch while his own mouse stays free. It sends
// no input and takes no focus, so Safe Loop / popup / approval gates in
// core.js are untouched. Optional number badges reuse the same overlay.
// Pure helpers (numbering, crop mapping) live here so they unit-test on
// Linux; only initGhost touches Electron, injected by main.js.
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const CREAM="#fff6e3",BRONZE="#a9713a",BRONZE_DARK="#7c4f24";

// --- Number labels: observe {labels:true} -> elements get n:1.. in order ---
function assignNumbers(elements){
  return (elements||[]).map((e,i)=>({...e,n:i+1}));
}
function resolveNumber(elements,n){
  if(!Number.isInteger(n)||n<1) return null;
  return (elements||[]).find(e=>e.n===n)||null;
}

// --- Zoom crop: crop rect is in screen coords (same space as elements /
// click x,y). The returned image is that rect enlarged; map a point the
// brain picks in the zoomed image back to screen coords for click. ---
function normalizeCrop(crop){
  if(!crop||typeof crop!=="object") return null;
  const {x,y,w,h}=crop;
  if(![x,y,w,h].every(Number.isFinite)) return null;
  const c={x:Math.round(x),y:Math.round(y),w:Math.round(w),h:Math.round(h)};
  if(c.w<8||c.h<8||c.w>20000||c.h>20000||Math.abs(c.x)>20000||Math.abs(c.y)>20000) return null;
  return c;
}
// Intersect with the screen; null when fully outside (caller errors honestly
// instead of serving a wrong-region image).
function clampCrop(crop,screenW,screenH){
  const c=normalizeCrop(crop); if(!c) return null;
  const x=Math.max(0,c.x),y=Math.max(0,c.y);
  const w=Math.min(c.x+c.w,screenW)-x,h=Math.min(c.y+c.h,screenH)-y;
  if(w<8||h<8) return null;
  return {x,y,w,h};
}
// Enlarged output size: fit inside 1024x1024, upscale small crops so text is
// readable, downscale huge ones. Aspect preserved.
function cropOutputSize(crop,maxDim=1024){
  const s=Math.min(maxDim/crop.w,maxDim/crop.h);
  return {width:Math.max(1,Math.round(crop.w*s)),height:Math.max(1,Math.round(crop.h*s)),scale:s};
}
// image point (px in returned zoom image) -> screen point for click {x,y}.
function cropPointToScreen(crop,imageW,imageH,ix,iy){
  return {x:Math.round(crop.x+ix*(crop.w/imageW)),y:Math.round(crop.y+iy*(crop.h/imageH))};
}
function screenPointToCrop(crop,imageW,imageH,sx,sy){
  return {x:Math.round((sx-crop.x)*(imageW/crop.w)),y:Math.round((sy-crop.y)*(imageH/crop.h))};
}
function cropAnnotation(crop,imageW,imageH){
  if(!crop||!imageW||!imageH) return null;
  return {...crop,image_width:imageW,image_height:imageH,
    scale_x:crop.w/imageW,scale_y:crop.h/imageH,
    map:"screen_x = crop.x + image_x*scale_x; screen_y = crop.y + image_y*scale_y. Click with screen coords + this frame_id."};
}

// --- Overlay page: arrow + number badges, drawn only; pointer-events none
// in CSS as belt-and-braces under Electron setIgnoreMouseEvents. ---
function ghostHtml(){
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent;pointer-events:none}
  #arrow{position:absolute;left:0;top:0;width:34px;height:34px;opacity:0;
    transition:transform .28s cubic-bezier(.2,.8,.25,1),opacity .15s;will-change:transform;
    filter:drop-shadow(0 2px 3px rgba(60,35,10,.45))}
  #arrow.on{opacity:1}
  .badge{position:absolute;min-width:18px;height:18px;padding:0 4px;border-radius:9px;
    background:${BRONZE};color:${CREAM};border:1.5px solid ${CREAM};
    font:700 11px/18px system-ui,sans-serif;text-align:center;
    box-shadow:0 1px 4px rgba(60,35,10,.5);transform:translate(-50%,-50%)}
  </style></head><body>
  <svg id="arrow" viewBox="0 0 34 34"><path d="M6 3 L27 17 L17.5 19.5 L22 29 L17 31.5 L12.5 21.5 L6 27 Z"
    fill="${CREAM}" stroke="${BRONZE_DARK}" stroke-width="2.2" stroke-linejoin="round"/></svg>
  <div id="badges"></div>
  <script>
  const arrow=document.getElementById("arrow"),badges=document.getElementById("badges");
  let px=-60,py=-60;
  window.__ghost={
    move(x,y){ // arrow tip (6,3 in viewBox) lands on the target point
      arrow.style.transform="translate("+(x-6)+"px,"+(y-3)+"px)";
      arrow.classList.add("on"); px=x; py=y; },
    hide(){ arrow.classList.remove("on"); },
    labels(list){ badges.innerHTML="";
      for(const b of list){ const d=document.createElement("div");
        d.className="badge"; d.textContent=b.n;
        d.style.left=b.x+"px"; d.style.top=b.y+"px"; badges.appendChild(d); } },
    clearLabels(){ badges.innerHTML=""; }
  };
  </script></body></html>`;
}

// Controller over an injected window factory so tests use a fake window.
// win: {showInactive(),hide(),isDestroyed(),webContents:{executeJavaScript}}
// bounds: () => primary display bounds {x,y,width,height} in screen coords.
function createGhost({createWindow,bounds,idleMs=1200,labelsMs=8000,moveMs=300}={}){
  let win=null,idleTimer=null,labelsTimer=null,last=null,ready=null;
  function ensure(){
    if(win&&!win.isDestroyed()) return win;
    win=createWindow();
    ready=win.loadURL?win.loadURL("data:text/html;charset=utf-8,"+encodeURIComponent(ghostHtml()))
      .catch(()=>{}):Promise.resolve();
    return win;
  }
  const js=async code=>{ const w=ensure(); await ready;
    return w.webContents.executeJavaScript(code); };
  const armIdle=()=>{ clearTimeout(idleTimer);
    idleTimer=setTimeout(()=>{ try{win&&!win.isDestroyed()&&win.hide();}catch{} },idleMs);
    idleTimer.unref&&idleTimer.unref(); };
  // Screen point -> overlay-local point, or null when off the primary
  // display (honest skip: a wrong-place arrow is worse than none).
  function local(x,y){ const b=bounds();
    if(x<b.x||y<b.y||x>=b.x+b.width||y>=b.y+b.height) return null;
    return {x:Math.round(x-b.x),y:Math.round(y-b.y)}; }
  const api={
    // Glide to target, resolve after the glide so the click lands after the
    // user saw where. First show jumps (no glide from a stale spot).
    async moveTo(x,y){
      const p=local(x,y); if(!p) return {shown:false,reason:"outside_primary_display"};
      clearTimeout(idleTimer);
      const w=ensure(); w.showInactive();
      const from=last||p;
      await js(`window.__ghost&&window.__ghost.move(${from.x},${from.y})`);
      if(last&&(from.x!==p.x||from.y!==p.y)) await sleep(16); // let transition start
      await js(`window.__ghost&&window.__ghost.move(${p.x},${p.y})`);
      last=p; armIdle();
      if(last&&moveMs) await sleep(moveMs);
      return {shown:true,x,y};
    },
    hideSoon(){ armIdle(); },
    hide(){ clearTimeout(idleTimer); clearTimeout(labelsTimer); last=null;
      if(win&&!win.isDestroyed()){ js("window.__ghost&&(__ghost.hide(),__ghost.clearLabels())").catch(()=>{});
        try{win.hide();}catch{} } },
    // Number badges at element centres; auto-clear so they never linger
    // over Harshith's work. Screenshot taken before this shows no badges;
    // the next live-feed frame does.
    async showLabels(elements){
      const list=(elements||[]).map(e=>{ const cx=Number.isFinite(e.x)?e.x
          :e.bounds?e.bounds.x+e.bounds.width/2:NaN;
        const cy=Number.isFinite(e.y)?e.y:e.bounds?e.bounds.y+e.bounds.height/2:NaN;
        const p=Number.isFinite(cx)&&Number.isFinite(cy)?local(cx,cy):null;
        return p&&Number.isInteger(e.n)?{n:e.n,...p}:null; }).filter(Boolean);
      if(!list.length) return {shown:0};
      clearTimeout(idleTimer); // arrow idle must not hide fresh badges
      const w=ensure(); w.showInactive();
      await js(`window.__ghost&&window.__ghost.labels(${JSON.stringify(list)})`);
      clearTimeout(labelsTimer);
      labelsTimer=setTimeout(()=>api.hide(),labelsMs);
      labelsTimer.unref&&labelsTimer.unref();
      return {shown:list.length};
    },
    destroy(){ clearTimeout(idleTimer); clearTimeout(labelsTimer);
      if(win&&!win.isDestroyed()){ try{win.destroy?win.destroy():win.close();}catch{} }
      win=null; last=null; },
  };
  return api;
}

// Electron wiring (main.js: const ghost=initGhost({BrowserWindow,screen})).
function initGhost({BrowserWindow,screen}={}){
  if(!BrowserWindow||!screen) throw Error("initGhost needs {BrowserWindow,screen}");
  return createGhost({
    bounds:()=>screen.getPrimaryDisplay().bounds,
    createWindow:()=>{
      const b=screen.getPrimaryDisplay().bounds;
      const win=new BrowserWindow({x:b.x,y:b.y,width:b.width,height:b.height,
        frame:false,transparent:true,alwaysOnTop:true,focusable:false,
        resizable:false,movable:false,skipTaskbar:true,hasShadow:false,
        show:false,title:"", // empty title: driver windows() skips it
        webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true}});
      win.setIgnoreMouseEvents(true); // click-through: user's mouse is free
      win.setAlwaysOnTop(true,"screen-saver");
      win.webContents.setWindowOpenHandler(()=>({action:"deny"}));
      win.webContents.on("will-navigate",e=>e.preventDefault());
      return win;
    }});
}
module.exports={initGhost,createGhost,ghostHtml,assignNumbers,resolveNumber,
  normalizeCrop,clampCrop,cropOutputSize,cropPointToScreen,screenPointToCrop,cropAnnotation};
