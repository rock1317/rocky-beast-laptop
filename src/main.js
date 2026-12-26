// Rocky host (Electron): premium top bar + home screen over fresh backend.
// Backend failure must never kill the bar silently: ipc registers first,
// errors land in state + rocky-error.log in userData.
const {app,BrowserWindow,desktopCapturer,screen,shell,dialog,ipcMain,Tray,Menu,globalShortcut,nativeImage,safeStorage,Notification}=require("electron");
const {validUpdateUrl}=require("./updater");
const path=require("node:path"),fs=require("node:fs");const {execFile}=require("node:child_process");
const {RockyCore}=require("./core");
const {createServer}=require("./server");
const {createWindowsDriver,VK,_speed}=require("./windows-driver");
const {createRustHands,wrapDriverWithRust,findRustHandsExe}=require("./rust-hands");
const {DOM_EXTRACT_SCRIPT,normalizeDomElements,nativeHandleId,pickOwnWindow}=require("./own-elements");
const {createBrightness}=require("./brightness");
const {initGhost,clampCrop,cropOutputSize}=require("./ghost");
const {createCloudBrain,createFileStorage}=require("./cloud-brain");
let stopFeed,homeWin,barWin,core,srv,backendError=null,tray=null,shortcutOk=false,trayPaused=null,ghost=null;
const SHORTCUT="Control+Space"; // Ctrl+Space focuses the bar Ask input
const iconPath=path.join(__dirname,"icon.png"); // shipped via src/**; build/icon.ico is the exe icon
function appIcon(size){ try{ const img=nativeImage.createFromPath(iconPath);
  if(img.isEmpty())return undefined; return size?img.resize({width:size,height:size}):img; }catch{ return undefined; } }
if(process.platform==="win32")app.setAppUserModelId("app.rocky.desktop"); // taskbar grouping
// Accessibility: this switch forces the renderer tree, but alone it did
// NOT make Rocky's own window report UIA elements live (0 elements) —
// Electron's native UIA provider also needs setAccessibilitySupportEnabled
// after ready (below), and even then tree activation is async. The DOM
// bridge (ownElements below) is the reliable path for Rocky's own UI.
try{app.commandLine.appendSwitch("force-renderer-accessibility");}catch{}
  const preload=path.join(__dirname,"preload.js");
const prefs={contextIsolation:true,nodeIntegration:false,sandbox:true,preload,spellcheck:false};
function lockDown(win){ win.webContents.setWindowOpenHandler(()=>({action:"deny"}));
  win.webContents.on("will-navigate",e=>e.preventDefault()); }
function openHome(){
  if(homeWin&&!homeWin.isDestroyed()){homeWin.show();homeWin.focus();return;}
  homeWin=new BrowserWindow({width:880,height:700,minWidth:640,minHeight:520,show:true,title:"Rocky",
    icon:appIcon(),backgroundColor:"#f7f1e5",webPreferences:prefs});
  homeWin.setMenuBarVisibility(false); lockDown(homeWin);
  homeWin.loadFile(path.join(__dirname,"ui","home.html"));
}
// --- Proper Windows app shell: tray, Ctrl+Space, open-at-login. ---
function refreshTray(){
  if(!tray)return;
  const paused=!!core&&!!core.paused;
  const upd=core?.updater.status();
  const sig=`${paused}|${loginSettings().open_at_login}|${!!core}|${upd?.configured}|${upd?.update_available?upd.latest_version:""}`;
  if(sig===trayPaused&&tray._menuReady)return; trayPaused=sig; tray._menuReady=true;
  tray.setToolTip(paused?"Rocky — paused":"Rocky — eyes and hands");
  tray.setContextMenu(Menu.buildFromTemplate([
    {label:"Open Rocky",click:()=>openHome()},
    {label:paused?"Resume Rocky":"Pause Rocky",enabled:!!core,
     click:async()=>{ if(core)await core.run({action:core.paused?"resume":"stop",source:"ui"}); trayPaused=null; refreshTray(); }},
    {type:"separator"},
    {label:"Open at login",type:"checkbox",checked:loginSettings().open_at_login,enabled:app.isPackaged,
     click:item=>{ setLogin(item.checked); trayPaused=null; refreshTray(); }},
    // Notify-only updates: tray opens the manual download, never installs.
    ...(upd?.update_available
      ?[{label:`Update ${upd.latest_version} available — download…`,
         click:()=>openUpdateDownload()}]
      :upd?.configured
        ?[{label:"Check for updates",click:()=>{ checkUpdates(true); }}]
        :[]),
    {type:"separator"},
    {label:"Quit Rocky",click:()=>app.quit()},
  ]));
}
function createTray(){
  try{ const img=appIcon(32); if(!img)return; // no icon file: bar still works, never crash
    tray=new Tray(img); tray.on("click",()=>openHome()); tray.on("double-click",()=>openHome());
    refreshTray(); setInterval(refreshTray,2000).unref?.(); // keep Pause/Resume label honest
  }catch(e){ console.error("Rocky tray failed:",e&&e.message||e); tray=null; }
}
function focusAsk(){
  if(barWin&&!barWin.isDestroyed()){ barWin.show(); barWin.focus();
    barWin.webContents.send("rocky:focus-ask"); }
  else openHome();
}
function registerShortcut(){
  // register() returns false when another app owns Ctrl+Space (IME/PowerToys):
  // keep running, Settings shows the conflict instead of pretending it works.
  try{ shortcutOk=globalShortcut.register(SHORTCUT,focusAsk); }
  catch{ shortcutOk=false; }
  if(!shortcutOk)console.error("Rocky: Ctrl+Space is taken by another app");
}
// Open-at-login: default OFF (never auto-enable on a slow laptop without
// Harshith choosing it). Login launch passes --hidden: bar + tray only.
function loginSettings(){
  if(!app.isPackaged)return{open_at_login:false,login_supported:false};
  try{ return{open_at_login:!!app.getLoginItemSettings(
    {path:process.execPath,args:["--hidden"]}).openAtLogin,login_supported:true}; }
  catch{ return{open_at_login:false,login_supported:false}; }
}
function setLogin(on){
  if(!app.isPackaged)return{ok:false,open_at_login:false,
    error:"Open at login works in the installed Rocky app, not this preview."};
  try{ app.setLoginItemSettings({openAtLogin:!!on,openAsHidden:true,
      path:process.execPath,args:["--hidden"]});
    return{ok:true,...loginSettings()}; }
  catch(e){ return{ok:false,...loginSettings(),error:String(e&&e.message||e)}; }
}
// Cloud brain (worker A contract): forward to core commands, whitelist the
// reply. The key is never logged, never sent back to the renderer.
const CLOUD_FIELDS=["ok","action","has_key","key_set","cloud_has_key","enabled","cloud_on",
  "on","model","error","code","note","status"];
function cloudReply(r,key){
  const out={}; if(r&&typeof r==="object")
    for(const f of CLOUD_FIELDS)if(r[f]!==undefined)out[f]=r[f];
  if(out.ok===undefined)out.ok=false;
  if(typeof out.error==="string"&&key)out.error=out.error.split(key).join("•••");
  return out;
}
async function cloudCommand(action,extra={},key=""){
  if(!core)return{ok:false,error:backendError||"backend starting",code:"backend_offline"};
  try{ return cloudReply(await core.run({action,source:"ui",...extra}),key); }
  catch(e){ return cloudReply({ok:false,error:String(e&&e.message||e)},key); }
}
// Notify-only updates (dormant until Harshith sets a feed URL in Settings,
// ROCKY_UPDATE_URL, or rocky-config.json). Check at startup + every 6h;
// a newer version shows one Windows notification per version per session
// and a tray/Settings download link. Rocky never downloads or installs:
// unsigned silent install would trip SmartScreen and is unsafe.
let notifiedVersion=null;
async function openUpdateDownload(){
  const st=core?.updater.status(); const url=st?.download_url;
  const ok=url&&validUpdateUrl(url);
  if(!ok)return {ok:false,error:"No update yet. Press Check now first."};
  try{
    const res=await fetch(ok.href,{redirect:"follow",headers:{"user-agent":"Rocky update"}});
    if(!res.ok)throw Error("download HTTP "+res.status);
    const buf=Buffer.from(await res.arrayBuffer());
    if(st.sha256){const h=require("node:crypto").createHash("sha256").update(buf).digest("hex"); if(h!==st.sha256)throw Error("update checksum mismatch");}
    const file=path.join(app.getPath("temp"),"Rocky-Update.exe"); fs.writeFileSync(file,buf);
    require("node:child_process").spawn(file,["/S"],{detached:true,stdio:"ignore"}).unref();
    setTimeout(()=>app.quit(),800); return {ok:true,installing:true};
  }catch(e){return {ok:false,error:String(e.message||e)};}
}
async function checkUpdates(manual=false){
  if(!core?.updater.configured)
    return {ok:true,configured:false,update_available:false,
      current_version:app.getVersion(),
      note:"Update check is off. Paste a feed URL in Settings to turn it on."};
  const r=await core.run({action:"update_check"}); // emits update_available
  trayPaused=null; refreshTray();
  if(r.update_available&&r.latest_version!==notifiedVersion){
    notifiedVersion=r.latest_version;
    try{ if(Notification.isSupported()){
      const n=new Notification({title:`Rocky ${r.latest_version} is available`,
        body:"Click Update in Rocky Settings to install."});
      n.on("click",()=>openUpdateDownload()); n.show(); } }catch{}
  } else if(manual&&!r.update_available){
    try{ if(Notification.isSupported())new Notification({title:"Rocky is up to date",
      body:`Version ${app.getVersion()} is the latest in the feed.`}).show(); }catch{}
  }
  return r;
}
function updaterSettingsText(){
  const u=core?.updater;
  if(!u)return "Update check unavailable until the backend starts.";
  const s=u.status();
  if(s.config_error)return `Update feed problem: ${s.config_error}`;
  if(!s.configured)return "Off. Paste a GitHub Releases or latest.json feed URL below for notify-only checks (manual download, never silent install).";
  if(s.update_available)return `Update ${s.latest_version} is available. Click Update to install.`;
  if(s.last_error)return `Update check is on, but the last check failed: ${s.last_error}`;
  return s.checked_at?`On (notify-only). Last checked ${s.checked_at.slice(0,16).replace("T"," ")} — up to date.`
    :"On (notify-only, manual download). Press Check now.";
}
function fail(e){
  backendError=String(e&&e.message||e);
  console.error("Rocky backend failed:",e);
  try{fs.appendFileSync(path.join(app.getPath("userData"),"rocky-error.log"),
    `${new Date().toISOString()} ${e&&e.stack||e}\n`);}catch{}
}
const gotLock=app.requestSingleInstanceLock(); if(!gotLock)app.quit();
app.on("second-instance",()=>openHome());
app.whenReady().then(async()=>{ if(!gotLock)return;
  // Must be after ready: enables nativeAPIs+webContents accessibility so
  // UIA clients (incl. Rocky's own driver) can see this window's tree.
  try{app.setAccessibilitySupportEnabled(true);}catch{}
  const d0=screen.getPrimaryDisplay().workArea;
  const bar=new BrowserWindow({width:720,height:64,x:Math.round(d0.x+(d0.width-720)/2),y:d0.y+8,
    frame:false,transparent:true,alwaysOnTop:true,resizable:false,skipTaskbar:true,
    icon:appIcon(),title:"Rocky",webPreferences:prefs});
  barWin=bar;
  lockDown(bar); bar.loadFile(path.join(__dirname,"ui","bar.html"));
  createTray(); registerShortcut();
  ipcMain.handle("rocky:state",()=>core
    ?{...core.status(),brain_paired:!!srv&&srv.paired(),brain_live:!!srv&&srv.brainLive(),
      brain_connected:!!srv&&srv.brainLive(),backend_error:backendError}
    :{ok:false,busy:false,paused:false,ram_percent:0,brain_paired:false,brain_live:false,
      brain_connected:false,pending_asks:0,backend_error:backendError||"starting"});
  // Ask: simple commands run locally at once; the rest queue for the brain.
  ipcMain.handle("rocky:ask",async(_e,text)=>{
    if(!core)return{ok:false,error:backendError||"backend starting",code:"backend_offline"};
    const t=String(text||"").toLowerCase();
    const num=t.match(/(\d{1,3})/);
    let cmd=null;
    if(/volume/.test(t)&&num)cmd={action:"set_volume",percent:+num[1]};
    else if(/volume up|increase.*volume|louder/.test(t))cmd={action:"volume_up"};
    else if(/volume down|decrease.*volume|quieter/.test(t))cmd={action:"volume_down"};
    else if(/\bmute\b/.test(t))cmd={action:"mute"};
    else if(/play|pause/.test(t))cmd={action:"play_pause"};
    else if(/brightness/.test(t)&&num)cmd={action:"set_brightness",percent:+num[1]};
    if(cmd){const r=await core.run({...cmd,source:"ui"});
      return{ok:r?.ok!==false,local:true,done:true,pending_asks:0};}
    return{...core.submitAsk(text),brain_paired:!!srv&&srv.paired(),brain_live:!!srv&&srv.brainLive()};
  });
  ipcMain.handle("rocky:command",(_e,action)=>{ if(action==="quit"){app.quit();return{ok:true};}
    if(!["resume","stop","volume_up","mute"].includes(action))return{ok:false,error:"not a UI action"};
    return core?core.run({action,source:"ui"}):{ok:false,error:backendError||"backend starting"}; });
  ipcMain.handle("rocky:home",()=>{openHome();return{ok:true};});
  ipcMain.handle("rocky:voice-listen",()=>new Promise(resolve=>{
    const ps="$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Speech;$r=$null;foreach($c in @('en-IN','en-US')){try{$r=New-Object System.Speech.Recognition.SpeechRecognitionEngine([System.Globalization.CultureInfo]$c);break}catch{}};if(-not $r){$r=New-Object System.Speech.Recognition.SpeechRecognitionEngine};$r.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar));$r.SetInputToDefaultAudioDevice();$x=$r.Recognize([TimeSpan]::FromSeconds(8));if($x){$x.Text}";
    execFile("powershell.exe",["-NoProfile","-ExecutionPolicy","Bypass","-Command",ps],{timeout:12000,windowsHide:true},(e,out)=>resolve(e?{ok:false,error:String(e.message).slice(0,120)}:{ok:true,text:String(out||"").trim()}));
  }));
  ipcMain.handle("rocky:settings",()=>({version:app.getVersion(),
    shortcut:"Ctrl+Space",shortcut_ok:shortcutOk,...loginSettings(),
    updater:updaterSettingsText(),
    // Feed URL goes only to the local Settings field, never to the brain.
    updater_url:core?.updater.feedUrl||"",
    updater_configured:!!core?.updater.configured,
    update_available:!!core?.updater.status().update_available}));
  ipcMain.handle("rocky:set-login",(_e,on)=>setLogin(on));
  // Update feed is settable only from this local UI (or env/config file);
  // there is no brain/core action for it, by design.
  ipcMain.handle("rocky:update-set-url",async(_e,url)=>{
    if(!core)return{ok:false,error:backendError||"backend starting"};
    const r=core.updater.setUrl(typeof url==="string"?url:"");
    if(!r.ok)return r;
    notifiedVersion=null; trayPaused=null; refreshTray();
    const check=r.configured?await checkUpdates():null;
    return {ok:true,updater:updaterSettingsText(),
      updater_url:core.updater.feedUrl,updater_configured:core.updater.configured,
      update_available:!!check?.update_available,
      ...(check&&check.ok===false?{error:check.error}:{})}; });
  ipcMain.handle("rocky:update-check",async()=>{
    const r=await checkUpdates(true);
    return {...r,updater:updaterSettingsText(),
      updater_url:core?.updater.feedUrl||"",
      updater_configured:!!core?.updater.configured}; });
  ipcMain.handle("rocky:update-open-download",()=>openUpdateDownload());
  ipcMain.handle("rocky:cloud-status",()=>cloudCommand("cloud_status"));
  ipcMain.handle("rocky:cloud-test",()=>cloudCommand("cloud_test"));
  ipcMain.handle("rocky:cloud-set-key",(_e,key)=>{
    const k=typeof key==="string"?key.trim():"";
    if(!k)return{ok:false,error:"Paste the key first."};
    return cloudCommand("cloud_set_key",{key:k},k); });
  ipcMain.handle("rocky:cloud-set-enabled",async(_e,on)=>{
    let r=await cloudCommand("cloud_set_enabled",{enabled:!!on});
    if(r.ok===false&&/unsupported action/i.test(r.error||""))
      r=await cloudCommand(on?"cloud_on":"cloud_off",{enabled:!!on});
    return r; });
  try{
    // Screenshot speed: default (observe) 896/q55, was 1024/q65; core passes
    // smaller opts for the live feed (640/q45) and they are respected as-is.
    // getSources() must run per fresh frame (a cached source's thumbnail
    // never refreshes), so instead: concurrent same-opts calls share one
    // in-flight capture and a frame is reused for 80ms (burst observe/feed
    // overlap). Risk: an observe <80ms after an action can see the
    // pre-action frame; the next observe/feed tick corrects it.
    // Rust hands sidecar (native, DeskDive-inspired architecture): ping
    // first; only active after a real reply. Missing/dead => old driver.
    const rustHands=createRustHands({exePath:findRustHandsExe(
      {resourcesPath:process.resourcesPath,appPath:app.getAppPath()}),
      log:(...a)=>console.log(...a)});
    if(rustHands.status().exe)rustHands.ping()
      .then(r=>console.log("Rocky Rust hands active",r.pid,Math.round(r.ram_mb||0)+"MB"))
      .catch(e=>console.log("Rocky Rust hands off:",e.message));
    const frameCache=_speed.makeCaptureCache(80); const {dirtyRects}=require("./dirty-rect"); let prevBitmap=null,prevSize=null;
    const screenshot=async(_fg,opts={})=>frameCache.run(
      `${opts.width||896}|${opts.quality||55}|${opts.crop?JSON.stringify(opts.crop):""}`,
      async()=>{ const d=screen.getPrimaryDisplay();
      // Zoom crop: capture full-size, nativeImage crop, enlarge to <=1024.
      // Crop rect + click/element coords share screen space; core returns
      // annotation.crop with the image->screen mapping for the brain.
      if(opts.crop){ const c=clampCrop(opts.crop,d.size.width,d.size.height);
        if(!c)throw Error("crop outside screen; observe without crop first");
        const out=cropOutputSize(c);
        if(rustHands.active){ try{ const f=await rustHands.capture({width:out.width,crop:c});
          const img=nativeImage.createFromBitmap(f.bitmap,{width:f.width,height:f.height});
          return {image:`data:image/jpeg;base64,${img.toJPEG(65).toString("base64")}`,
            width:f.width,height:f.height,screen_width:d.size.width,
            screen_height:d.size.height,crop:c,capture_ms:f.capture_ms,engine:"rust"}; }catch{} }
        const src=await desktopCapturer.getSources({types:["screen"],
          thumbnailSize:{width:d.size.width,height:d.size.height}});
        if(!src[0])return null;
        const img=src[0].thumbnail.crop({x:c.x,y:c.y,width:c.w,height:c.h})
          .resize({width:out.width,height:out.height,quality:"best"});
        const t=img.getSize();
        return {image:`data:image/jpeg;base64,${img.toJPEG(65).toString("base64")}`,
          width:t.width,height:t.height,screen_width:d.size.width,
          screen_height:d.size.height,crop:c}; }
      const w=Math.min(opts.width||896,d.size.width),h=Math.round(d.size.height*w/d.size.width);
      let thumb=null,captureMs=null;
      if(rustHands.active){ try{ const f=await rustHands.capture({width:w});
        thumb=nativeImage.createFromBitmap(f.bitmap,{width:f.width,height:f.height});
        captureMs=f.capture_ms; }catch{ thumb=null; } }
      if(!thumb){ const src=await desktopCapturer.getSources({types:["screen"],thumbnailSize:{width:w,height:h}});
        if(!src[0])return null; thumb=src[0].thumbnail; }
      const t=thumb.getSize();
      // Dirty-rect feed frames: send only changed bounding crop when most
      // of screen unchanged; full frame otherwise / first frame.
      if(opts.dirty){ try{ const bmp=thumb.toBitmap();
          const key=t.width+"x"+t.height;
          const dirty=prevSize===key?dirtyRects(prevBitmap,bmp,t.width,t.height)
            :{changed:true,full:true,rects:[],bounds:null,ratio:1};
          prevBitmap=bmp; prevSize=key;
          const scale=d.size.width/t.width;
          const meta={...dirty,rects:(dirty.rects||[]).map(r=>({x:Math.round(r.x*scale),y:Math.round(r.y*scale),w:Math.round(r.w*scale),h:Math.round(r.h*scale)})),
            bounds:dirty.bounds?{x:Math.round(dirty.bounds.x*scale),y:Math.round(dirty.bounds.y*scale),w:Math.round(dirty.bounds.w*scale),h:Math.round(dirty.bounds.h*scale)}:null};
          if(dirty.changed&&!dirty.full&&dirty.bounds&&dirty.bounds.w>0&&dirty.bounds.h>0){
            const img=thumb.crop({x:dirty.bounds.x,y:dirty.bounds.y,width:dirty.bounds.w,height:dirty.bounds.h});
            const ct=img.getSize();
            return {image:`data:image/jpeg;base64,${img.toJPEG(opts.quality||55).toString("base64")}`,
              width:ct.width,height:ct.height,screen_width:d.size.width,screen_height:d.size.height,dirty:meta}; }
          return {image:`data:image/jpeg;base64,${thumb.toJPEG(opts.quality||55).toString("base64")}`,
            width:t.width,height:t.height,screen_width:d.size.width,screen_height:d.size.height,dirty:meta};
        }catch{} }
      return {image:`data:image/jpeg;base64,${thumb.toJPEG(opts.quality||55).toString("base64")}`,
        width:t.width,height:t.height,screen_width:d.size.width,screen_height:d.size.height,
        ...(captureMs!=null?{capture_ms:captureMs,engine:"rust"}:{})}; });
    // Own-window DOM bridge: if the foreground window is Rocky's bar/home,
    // ask its renderer for buttons/inputs+bounds (static script, labels
    // only, never input values). Driver merges these over UIA, so observe
    // {labels:true} numbers Rocky's own UI even when UIA reports 0.
    // Returns null for any other app's window. Nothing drawn on screen.
    const ownElements=async(fg)=>{
      const wins=[homeWin,barWin].filter(w=>w&&!w.isDestroyed());
      if(!wins.length)return null;
      const candidates=wins.map(w=>{ const b=w.getBounds();
        const sf=screen.getDisplayMatching(b).scaleFactor||1;
        return {win:w,scaleFactor:sf,
          handleId:nativeHandleId(w.getNativeWindowHandle()),
          bounds:{x:Math.round(b.x*sf),y:Math.round(b.y*sf),
            width:Math.round(b.width*sf),height:Math.round(b.height*sf)}}; });
      const hit=pickOwnWindow(fg,candidates,process.pid);
      if(!hit)return null;
      const win=hit.win;
      if(!win.isVisible()||win.isMinimized())return [];
      const raw=await Promise.race([
        win.webContents.executeJavaScript(DOM_EXTRACT_SCRIPT),
        new Promise((_,rej)=>setTimeout(()=>rej(Error("dom bridge timeout")),500))]);
      return normalizeDomElements(raw,{contentBounds:win.getContentBounds(),
        zoomFactor:win.webContents.getZoomFactor(),scaleFactor:hit.scaleFactor}); };
    const baseDriver={...createWindowsDriver({screenshot,ownElements,
      openUri:u=>shell.openExternal(u),openPath:p=>shell.openPath(p)}),...createBrightness()};
    const driver=wrapDriverWithRust(baseDriver,rustHands,{VK});
    const approve=async({action,reason,label,window_title,window_app,point})=>{
      const where=window_title?` in "${window_title}"${window_app?` (${window_app})`:""}`:"";
      const at=point?` at ${Math.round(point.x)},${Math.round(point.y)}`:"";
      const r=await dialog.showMessageBox(bar,
      {type:"warning",buttons:["Deny","Allow once"],defaultId:0,cancelId:0,
       message:`Rocky: allow ${action}?`,
       detail:`${reason}${label?`: "${label}"`:""}${where}${at}. Deny if you did not ask for this.`});
      core.noteOwnInput(); return r.response===1; };
    ghost=initGhost({BrowserWindow,screen}); // click-through arrow + number badges, lazy window
    core=new RockyCore({driver,approve,ghost,log:(a,ok)=>console.log("rocky",a,ok),
      dataDir:app.getPath("userData"),version:app.getVersion(),
      updateUrl:process.env.ROCKY_UPDATE_URL||"https://raw.githubusercontent.com/rock1317/rocky-beast-laptop/main/latest.json"});
    // Cloud small brain (worker A): key in userData via safeStorage/0600,
    // actions only through core.run, escalations into the Ask queue.
    core.cloud=createCloudBrain({
      storage:createFileStorage({dir:app.getPath("userData"),safeStorage}),
      runCommand:cmd=>core.run(cmd),
      escalate:text=>core.submitAsk(text),
      emit:e=>core.emit(e),
      log:(a,ok)=>console.log("rocky",a,ok)});
    srv=createServer({core,dataDir:app.getPath("userData"),
      approvePair:async(name,ip)=>{const r=await dialog.showMessageBox(bar,
        {type:"question",buttons:["Deny","Allow once"],defaultId:0,cancelId:0,
         message:`Rocky: allow ${name} to connect?`,detail:`From ${ip||"unknown address"}. Only allow if you just asked to pair.`});core.noteOwnInput();return r.response===1;}});
    const addr=await srv.listen(); console.log("Rocky backend",addr);
    stopFeed=core.startLiveFeed({intervalMs:125});
    // Notify-only update check at startup + every 6h, only if Harshith
    // configured a feed URL. Dormant (zero network) otherwise.
    if(core.updater.configured)checkUpdates().catch(()=>{});
    setInterval(()=>{ if(core?.updater.configured)checkUpdates().catch(()=>{}); },
      6*60*60*1000).unref?.(); // picks up a feed set later in Settings too
  }catch(e){ fail(e); }
  if(!process.argv.includes("--hidden"))openHome(); // login launch: bar+tray only
});
app.on("window-all-closed",e=>e.preventDefault()); // bar stays; quit from tray/taskbar later
app.on("will-quit",()=>{ try{globalShortcut.unregister(SHORTCUT);}catch{} });
app.on("before-quit",()=>{ stopFeed&&stopFeed(); try{ghost&&ghost.destroy();}catch{} });
