// Rocky core brain-link: eyes + hands. No UI, no model. Any AI brain commands it.
const os=require("node:os"), crypto=require("node:crypto");
const {isSensitive,settingsUri,approvalReason,RISKY_TEXT}=require("./guard");
const {detectPopup}=require("./popup");
const {assignNumbers,resolveNumber,normalizeCrop,cropAnnotation}=require("./ghost");
const {WorkflowStore,validateSteps,validName:validWorkflowName}=require("./workflows");
const {Updater,configPath}=require("./updater");
const path=require("node:path");
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const INPUT=new Set(["click","double_click","right_click","move","scroll","type","key","drag","draw_path","draw_lines"]);
const FAST=Symbol("fastBatch"); // internal only: JSON brain commands cannot set a Symbol
const ACTIONS=new Set([...INPUT,"observe","screenshot","live_feed","status","running_apps","list_windows","list_elements","open_app","open_url","open_folder","open_settings","close_window","close_app","close_all","focus_window","minimize_window","maximize_window","restore_window","wait_for_window","volume_up","volume_down","mute","play_pause","media_next","media_prev","media_stop","set_volume","brightness_up","brightness_down","set_brightness","get_brightness","lock","sleep","resume","batch","stop","pending_asks","ack_ask","workflow_save","workflow_list","workflow_get","workflow_delete","workflow_replay","update_check","update_status","cloud_set_key","cloud_test","cloud_on","cloud_off","cloud_set_enabled","cloud_status","cloud_task","cloud_task_status"]);
const MEDIA={volume_up:"volume_up",volume_down:"volume_down",mute:"mute",play_pause:"play_pause",media_next:"media_next",media_prev:"media_prev",media_stop:"media_stop"};
const WINDOW_ACTIONS=new Set(["focus_window","minimize_window","maximize_window","restore_window","open_app","open_url","open_folder","open_settings","close_window","close_app","close_all"]);
const MUTATING=new Set([...INPUT,...WINDOW_ACTIONS,...Object.keys(MEDIA),
  "set_volume","brightness_up","brightness_down","set_brightness","lock","sleep","batch","workflow_replay"]);
const LIGHT_SHOT={width:768,quality:50},FULL_SHOT={width:1024,quality:65};
// Feed is for watching/verify, not reading: smaller than light verify shot,
// smaller still under RAM pressure so capture+encode+SSE stay cheap.
const FEED_SHOT={width:640,quality:42,dirty:true},FEED_SHOT_LOW={width:512,quality:35,dirty:true};
// verify modes: true/"full"=1024 shot, "light"=768/50 shot, "windows"/false=no
// shot but windows snapshot (frame chains, popup/focus seen), "feed"=no verify
// snapshot at all, frame_id null, brain verifies from next live-feed frame.
function defaultVerify(cmd){
  if(cmd.verify!==undefined) return cmd.verify;
  if(["move","scroll"].includes(cmd.action)||MEDIA[cmd.action]
    ||["set_volume","brightness_up","brightness_down","set_brightness","get_brightness","lock","sleep"].includes(cmd.action))
    return "windows"; // trivial/OS actions: no screenshot by default
  return "light"; // input + window/open actions
}
// Widened risky labels (guard.js RISKY_TEXT is the base set; coordinator may
// fold this into guard.js later). Word-boundary matched, case-insensitive.
const RISKY_WIDE=/\b(delete|remove|discard|send|pay|transfer|purchase|buy|place order|confirm|uninstall|format|erase|close all|sign out|log out|logout|reset|clear|overwrite|empty recycle bin)\b/i;
const isRiskyLabel=s=>RISKY_TEXT.test(s||"")||RISKY_WIDE.test(s||"");
const clean=(s,n=80)=>String(s||"").replace(/[\u0000-\u001f\u007f]/g," ").trim().slice(0,n);
// --- Window app inference: driver gives app:"" + title/className/pid. ---
const CLASS_APP={cabinetwclass:"explorer",notepad:"notepad",mspaintapp:"paint",
  consolewindowclass:"command prompt",cascadia_hosting_window_class:"windows terminal",
  shell_traywnd:"windows shell",progman:"desktop",workerw:"desktop",
  applicationframewindow:null,chrome_widgetwin_1:null,"#32770":"dialog"};
const TITLE_APP=[[/\s[-—]\s*brave$/i,"brave"],[/\s[-—]\s*google chrome$/i,"chrome"],
  [/\s[-—]\s*microsoft edge$/i,"edge"],[/\s[-—]\s*notepad$/i,"notepad"],
  [/\s[-—]\s*paint$/i,"paint"],[/\s[-—]\s*file explorer$/i,"explorer"],
  [/^settings$/i,"settings"],[/^rocky$/i,"rocky"],[/^muse$/i,"muse"],
  [/^tailscale$/i,"tailscale"],[/^task manager$/i,"task manager"]];
const ALIAS={"brave browser":"brave","google chrome":"chrome","microsoft edge":"edge",
  "file explorer":"explorer","windows explorer":"explorer","ms paint":"paint",
  "microsoft paint":"paint","cmd":"command prompt","terminal":"windows terminal",
  "windows terminal":"windows terminal","command prompt":"command prompt"};
const KNOWN_APPS=new Set(["brave","chrome","edge","explorer","notepad","paint","settings",
  "rocky","muse","tailscale","windows terminal","command prompt","task manager","dialog","desktop","windows shell"]);
const canonicalApp=q=>{const s=String(q||"").toLowerCase().trim();return ALIAS[s]||s;};
function inferApp(w){
  if(w.app) return canonicalApp(w.app);
  const cls=String(w.className||"").toLowerCase(), title=String(w.title||"");
  for(const [re,app] of TITLE_APP) if(re.test(title)) return app;
  if(cls in CLASS_APP && CLASS_APP[cls]) return CLASS_APP[cls];
  if(cls==="chrome_widgetwin_1") return "chromium browser"; // Brave/Chrome/Edge/Electron: title decides, else unknown
  if(cls==="applicationframewindow") return canonicalApp(title)||"uwp app";
  return "";
}
function enrichWindows(windows){
  const out=(windows||[]).map(w=>({...w,app:inferApp(w)}));
  const byPid=new Map();
  for(const w of out) if(w.pid&&w.app&&!["windows shell","desktop","dialog","chromium browser"].includes(w.app)) byPid.set(w.pid,w.app);
  for(const w of out) if(w.pid&&(!w.app||w.app==="chromium browser")&&byPid.has(w.pid)
    &&!["windows shell","desktop","dialog"].includes(w.app)) w.app=byPid.get(w.pid);
  return out;
}
const isProtected=w=>["rocky","muse","tailscale","windows shell","desktop"].includes(w.app)
  ||/^(rocky|muse|tailscale)$/i.test(String(w.title||"").trim());
class RockyCore{
  constructor({driver,approve=async()=>false,log=()=>{},cloud=null,ghost=null,frameTtlMs=20000,
      resumeCooldownMs=15000,approvalTimeoutMs=60000,elementCacheTtlMs=5000,
      dataDir=null,workflowFile=null,updateUrl="",version="2.0.0",fetchImpl=null}={}){
    if(!driver) throw Error("driver required");
    this.d=driver; this.approve=approve; this.log=log; this.cloud=cloud; this.frameTtlMs=frameTtlMs;
    this.ghost=ghost; this.labelled=null; // last observe {labels:true} frame + numbered elements
    // Workflows persist in userData; updater is dormant unless Harshith
    // configured a URL (env/config file via main) — never brain-supplied.
    this.workflows=new WorkflowStore({
      file:workflowFile||(dataDir?path.join(dataDir,"rocky-workflows.json"):null),
      validateStep:s=>this.validate(s)});
    this.updater=new Updater({url:updateUrl,version,fetchImpl,
      configFile:configPath(dataDir)});
    this.elementCacheTtlMs=elementCacheTtlMs; this.elCache=null; // last elements walk (observe)
    this.resumeCooldownMs=resumeCooldownMs; this.approvalTimeoutMs=approvalTimeoutMs;
    this.frame=null; this.lastScreenHash=null; this.paused=false; this.busy=false; this.lastOwnInput=0; this.seq=0; this.events=[];
    this.queue=[]; // multiple instructions: queued in order, never rejected for busy
    this.pausedReason=null; this.pausedAt=null; this.asks=[]; this.askSeq=0;
    this.prefetchStats={count:0,last_ms:null,last_at:null}; this._prefetchTimer=null;
  }
  emit(e){ // ask text is delivered live/queued, never kept in event history
    if(e.type!=="frame"&&e.type!=="ask"&&e.type!=="ask_acked"){this.events.push(e); if(this.events.length>200)this.events.shift();}
    this.listeners?.forEach(f=>{try{f(e);}catch{}}); }
  onEvent(f){ (this.listeners??=new Set()).add(f); return ()=>this.listeners.delete(f); }
  listenerCount(){ return this.listeners?this.listeners.size:0; }
  noteOwnInput(){ this.lastOwnInput=Date.now(); } // approval/pair clicks are not takeover
  // --- Ask Rocky queue: bar -> queue -> brain polls GET /asks or SSE, then acks.
  submitAsk(text){
    const t=clean(text,500);
    if(!t) return {ok:false,error:"Ask text empty",code:"empty_ask"};
    if(this.asks.length>=50) return {ok:false,error:"Ask queue full (50). Brain must pick up first.",code:"ask_queue_full",pending_asks:this.asks.length};
    const ask={id:`a${++this.askSeq}-${crypto.randomBytes(3).toString("hex")}`,
      text:t,at:new Date().toISOString(),status:"queued"};
    this.asks.push(ask);
    this.emit({type:"ask",...ask}); // SSE listeners get it now; queue keeps it until ack
    return {ok:true,...ask,pending_asks:this.asks.length,
sse_listeners:this.listenerCount(),
      note:"queued until brain acks; not yet picked up"};
  }
  pendingAsks(){ return this.asks.map(a=>({...a})); }
  ackAsks(ids){
    const want=new Set((Array.isArray(ids)?ids:[ids]).filter(x=>typeof x==="string"));
    const acked=[]; this.asks=this.asks.filter(a=>want.has(a.id)?(acked.push(a.id),false):true);
    if(acked.length) this.emit({type:"ask_acked",ids:acked,at:new Date().toISOString(),pending_asks:this.asks.length});
    return {ok:acked.length>0,action:"ack_ask",acked,pending_asks:this.asks.length,
      ...(acked.length?{}:{error:"No matching ask id (already acked?)",code:"not_found"})};
  }
  status(){ const total=os.totalmem(),free=os.freemem(),pct=Math.round((1-free/total)*100);
    return {ok:true,service:"rocky",model:"eyes+hands, brain connects outside",busy:this.busy,paused:this.paused,
      paused_reason:this.pausedReason,paused_at:this.pausedAt?new Date(this.pausedAt).toISOString():null,
      resume_available_at:this.paused&&this.pausedAt?new Date(this.pausedAt+this.resumeCooldownMs).toISOString():null,
      pending_asks:this.asks.length,queued_actions:this.queue.map(q=>q.cmd.action),
      labelled_frame_id:this.labelled?.frame_id||null,
      workflows:this.workflows.workflows.size,update:this.updater.status(),
      hands:this.d._rustHands?this.d._rustHands():{active:false,engine:"koffi"},
      cloud:this.cloud?this.cloud.status():{enabled:false,has_key:false,model:null},
      ram_percent:pct,ram_total_mb:Math.round(total/1048576),ram_used_mb:Math.round((total-free)/1048576),
      stuck:pct>=90,uptime_s:Math.round(process.uptime()),prefetch:this.prefetchStats,
      stream:{mjpeg:"/stream.mjpg",dirty_rect:true,
        h264:{supported:false,fallback:"mjpeg",
          reason:"no H264 encoder bundled; brain cannot decode H264"}}}; }
  // elements: true=force UIA walk (+cache it), "cache"=reuse fresh (<TTL,
  // same foreground window, own observe) cache else walk, "cache-only"=reuse
  // if fresh else none, false=none. Cache is invalidated by mutating actions,
  // so a popup/risky label created by the last action is never hidden by it.
  async snapshot({screen=true,elements=false,setFrame=true,shotOpts,frameSource="snapshot",labels=false,crop=null}={}){
    const mySeq=++this.seq; // assigned at capture start: monotonic frame order
    const windows=enrichWindows(await this.d.windows());
    const fg=windows.find(w=>w.foreground)||windows.find(w=>w.visible!==false&&!/TextInputHost|Shell/i.test(w.app||""))||null;
    const overlap=(a,b)=>a&&b&&a.x<b.x+b.width&&b.x<a.x+a.width&&a.y<b.y+b.height&&b.y<a.y+a.height;
    const sensitive=isSensitive(fg)||windows.some(w=>w.visible!==false&&w.id!==fg?.id&&isSensitive(w)&&overlap(w.bounds,fg?.bounds));
    const cache=this.elCache;
    const cacheFresh=!!(cache&&fg&&!sensitive&&cache.windowId===(fg.id||null)
      &&Date.now()-cache.at<this.elementCacheTtlMs);
    const wantWalk=!!(fg&&!sensitive&&this.d.elements
      &&(elements===true||(elements==="cache"&&!cacheFresh)));
    const useCache=!!(fg&&!sensitive&&(elements==="cache"||elements==="cache-only")&&cacheFresh);
    // Elements walk + screenshot + cursor in parallel (serial cost was the
    // observe/act latency). Elements/cursor errors are surfaced/caught as
    // before; a screenshot error still fails the snapshot.
    const [elsResult,shot,cursor]=await Promise.all([
      wantWalk?this.d.elements(fg).then(v=>({els:v||[],error:null}),
          e=>({els:[],error:clean(e.message||e,200)})) // surfaced, never silent
        :Promise.resolve(useCache?{els:cache.elements,error:cache.error}:{els:[],error:null}),
      screen&&!sensitive&&this.d.screenshot?this.d.screenshot(fg,shotOpts):Promise.resolve(null),
      this.d.cursor?this.d.cursor().catch(()=>null):Promise.resolve(null)]);
    const els=elsResult.els,elementsError=elsResult.error;
    const popup=detectPopup({windows,elements:els,foreground:fg});
    const image=typeof shot==="string"?shot:shot?.image||null;
    const hash=image?crypto.createHash("sha256").update(String(image)).digest("hex").slice(0,16):null;
    if(wantWalk) this.elCache={at:Date.now(),windowId:fg?.id||null,elements:els,
      error:elementsError,popup,screen_hash:hash};
    const frame_id=`f${mySeq}-${hash||crypto.randomBytes(4).toString("hex")}`;
    // Only a capture that STARTED after the current frame may replace it: an
    // older live-feed capture racing an observe must not clobber it, while a
    // newer feed frame legitimately becomes the actable frame.
    let frameSet=false;
    if(setFrame&&(!this.frame||mySeq>(this.frame.seq||0))){
      this.frame={id:frame_id,at:Date.now(),windowId:fg?.id||null,seq:mySeq,source:frameSource};
      frameSet=true; }
    const elsOut=labels?assignNumbers(els):els;
    const prevHash=this.lastScreenHash;
    const frameDiff={changed:!!hash&&hash!==prevHash,previous_hash:prevHash,
      hash,bytes:image?Buffer.byteLength(image):0,
      ...(shot?.dirty?{dirty_rects:shot.dirty.rects||[],dirty_bounds:shot.dirty.bounds||null,
        dirty_ratio:shot.dirty.ratio,full_frame:shot.dirty.full!==false}:{})};
    if(hash&&setFrame)this.lastScreenHash=hash;
    const cropAnn=image?cropAnnotation(shot?.crop||crop,shot?.width,shot?.height):null;
    return {frame_id,frame_source:frameSource,frame_set:frameSet,at:new Date().toISOString(),foreground:fg,windows,popup,sensitive,paused:this.paused,
      elements:elsOut,labels:!!labels,...(cropAnn?{crop:cropAnn}:{}),
      elements_error:elementsError,elements_available:!elementsError&&els.length>0,
      elements_source:wantWalk?"walk":useCache?"cache":"none",
      screen:sensitive?null:image,screen_hash:hash,frame_diff:frameDiff,
      annotation:{cursor,coordinate_space:"physical_pixels",
        image_width:shot?.width||null,image_height:shot?.height||null,
        screen_width:shot?.screen_width||null,screen_height:shot?.screen_height||null,
        scale:shot?.width&&shot?.screen_width?shot.screen_width/shot.width:null,
        foreground_bounds:fg?.bounds||null,popup_buttons:popup?.buttons||[],
        crop:cropAnn,
        element_boxes:elsOut.filter(e=>e.bounds).map(e=>({label:e.label||e.name,...(e.n?{n:e.n}:{}),bounds:e.bounds}))},
      ...this.status()};
  }
  // Ghost pointer is decoration only: never blocks or fails an action.
  async ghostPoint(x,y){ if(!this.ghost?.moveTo) return;
    try{ await Promise.race([
      Promise.resolve().then(()=>this.ghost.moveTo(x,y)).catch(()=>{}),sleep(450)]); }catch{} }
  ghostHideSoon(){ try{ this.ghost?.hideSoon?.(); }catch{} }
  // Number badges are brain-only by default (Harshith: invisible on laptop).
  // On-screen overlay only when cmd.show_labels===true explicitly.
  ghostLabels(els,cmd){ if(cmd?.show_labels!==true)return;
    try{ const p=this.ghost?.showLabels?.(els); p?.catch?.(()=>{}); }catch{} }
  async observe(cmd={}){ const labels=cmd.labels===true;
    const crop=cmd.crop?normalizeCrop(cmd.crop):null;
    const s=await this.snapshot({screen:cmd.screen!==false,elements:true,labels,crop,
      shotOpts:{...(cmd.light?LIGHT_SHOT:FULL_SHOT),...(crop?{crop}:{})},frameSource:"observe"});
    if(labels){ this.labelled={frame_id:s.frame_id,windowId:s.foreground?.id||null,
        at:Date.now(),elements:s.elements};
      this.ghostLabels(s.elements,cmd); }
    else this.labelled=null; // unlabelled observe supersedes numbered frame
    return {ok:true,action:"observe",...s}; }
  checkFrame(cmd,fg,atMs=Date.now()){
    if(!cmd.frame_id) return "Safe Loop: observe first, send frame_id";
    if(!this.frame||cmd.frame_id!==this.frame.id) return "Safe Loop: stale frame, observe again";
    if(atMs-this.frame.at>this.frameTtlMs) return "Safe Loop: frame expired, observe again";
    if((fg?.id||null)!==this.frame.windowId) return "Safe Loop: foreground changed since frame, observe again";
    return null;
  }
  pause(reason){ this.paused=true; this.pausedReason=reason; this.pausedAt=Date.now();
    try{ this.ghost?.hide?.(); }catch{}
    this.emit({type:"paused",reason,at:new Date(this.pausedAt).toISOString()}); }
  async takeoverCheck(){
    if(this.paused) return true;
    const last=this.d.lastInputAt?await this.d.lastInputAt().catch(()=>null):null;
    if(last&&last>this.lastOwnInput+400&&Date.now()-last<60000
      &&(this.lastOwnInput||Date.now()-last<3000)){ this.pause("takeover");
      this.emit({type:"takeover_paused",at:new Date().toISOString()}); return true; }
    return false;
  }
  // Brain cannot silently self-resume after takeover/user-pause: cooldown,
  // or explicit {reason,confirm:true} (emitted, never silent). UI Resume
  // button (source:"ui", stripped from brain HTTP) always works.
  // Brain test flow: {action:"resume",reason:"Harshith said continue",confirm:true}
  doResume(cmd){
    if(!this.paused) return {ok:true,action:"resume",paused:false,note:"was not paused"};
    const guarded=["takeover","user_stop"].includes(this.pausedReason);
    const waited=Date.now()-(this.pausedAt||0);
    const explicit=typeof cmd.reason==="string"&&cmd.reason.trim().length>=3&&cmd.confirm===true;
    if(cmd.source!=="ui"&&guarded&&waited<this.resumeCooldownMs&&!explicit)
      return {ok:false,action:"resume",paused:true,paused_reason:this.pausedReason,
        code:"resume_cooldown",retry_after_ms:this.resumeCooldownMs-waited,
        error:`Paused (${this.pausedReason}). Wait ${Math.ceil((this.resumeCooldownMs-waited)/1000)}s, use Resume button, or resume with {reason,confirm:true}.`};
    const was=this.pausedReason;
    this.paused=false; this.pausedReason=null; this.pausedAt=null; this.lastOwnInput=Date.now();
    this.emit({type:"resumed",was,source:cmd.source==="ui"?"ui":"brain",
      reason:clean(cmd.reason,120)||null,at:new Date().toISOString()});
    return {ok:true,action:"resume",paused:false,resumed_from:was};
  }
  validate(cmd){
    if(!cmd||typeof cmd!=="object"||!ACTIONS.has(cmd.action)) return `Unsupported action: ${cmd?.action}`;
    if(cmd.frame_id!=null&&(typeof cmd.frame_id!=="string"||cmd.frame_id.length>100)) return "frame_id invalid";
    if(cmd.reason!=null&&(typeof cmd.reason!=="string"||cmd.reason.length>300)) return "reason invalid";
    if(cmd.action==="batch"){ if(!Array.isArray(cmd.steps)||cmd.steps.length<1||cmd.steps.length>50) return "batch steps 1-50";
      for(const s of cmd.steps){ if(!s||s.action==="batch"||["lock","sleep","close_all","resume","stop"].includes(s.action)||String(s.action).startsWith("cloud_")) return "batch cannot contain batch/lock/sleep/close_all/resume/stop/cloud";
        const e=this.validate(s); if(e)return e; } }
    if(cmd.action.startsWith("workflow_")&&cmd.action!=="workflow_list"
      &&!validWorkflowName(cmd.name)) return "workflow name 1-64 chars, no path/control chars";
    if(cmd.action==="workflow_save"){ const v=validateSteps(cmd.steps||cmd.actions,s=>this.validate(s));
      if(v.error) return v.error+' (schema: {action:"workflow_save",name:"x",steps:[{action:"observe"},{action:"click",label:"Save"}]})'; }
    if(cmd.label!=null&&!["click","double_click","right_click"].includes(cmd.action)) return "label only for click actions";
    if(cmd.number!=null&&!["click","double_click","right_click"].includes(cmd.action)) return "number only for click actions";
    if(cmd.number!=null&&(!Number.isInteger(cmd.number)||cmd.number<1||cmd.number>500)) return "number 1-500";
    if(cmd.number!=null&&cmd.label!=null) return "label or number, not both";
    if(cmd.number!=null&&(cmd.x!=null||cmd.y!=null)) return "number or x/y, not both";
    if(cmd.labels!=null&&typeof cmd.labels!=="boolean") return "labels boolean";
    if(cmd.labels&&!["observe","screenshot","list_elements"].includes(cmd.action)) return "labels only for observe/list_elements";
    if(cmd.show_labels!=null&&typeof cmd.show_labels!=="boolean") return "show_labels boolean";
    if(cmd.show_labels&&!["observe","screenshot","list_elements"].includes(cmd.action)) return "show_labels only for observe/list_elements";
    if(cmd.crop!=null){ if(!["observe","screenshot"].includes(cmd.action)) return "crop only for observe";
      if(!normalizeCrop(cmd.crop)) return "crop {x,y,w,h} with w/h>=8 required"; }
    if(["click","double_click","right_click","move","drag","draw_path"].includes(cmd.action)&&((cmd.label==null&&cmd.number==null)||["drag","draw_path","move"].includes(cmd.action))){
      const pts=cmd.points||[cmd];
      if(!Array.isArray(pts)||pts.length<1||pts.length>500) return "points 1-500";
      if(["drag","draw_path"].includes(cmd.action)&&pts.length<2) return "drag/draw_path needs 2+ points";
      for(const p of pts) if(!p||!Number.isFinite(p.x)||!Number.isFinite(p.y)||Math.abs(p.x)>20000||Math.abs(p.y)>20000) return "x/y required"; }
    if(cmd.label!=null&&(typeof cmd.label!=="string"||!cmd.label.trim()||cmd.label.length>200)) return "label invalid";
    if(cmd.action==="type"&&(typeof cmd.text!=="string"||cmd.text.length>5000)) return "text required (max 5000)";
    if(["key","open_app","open_folder","open_settings","close_window","close_app","focus_window","minimize_window","maximize_window","restore_window","wait_for_window","ack_ask"].includes(cmd.action)
      &&(typeof cmd.text!=="string"||!cmd.text.trim()||cmd.text.length>500)) return "text required";
    if(cmd.action==="open_url"){ let u; try{ u=new URL(cmd.text); }catch{ return "http/https url only"; }
      if(!/^https?:$/.test(u.protocol)||u.username||u.password||String(cmd.text).length>2048) return "http/https url only";
      const h=u.hostname.toLowerCase(); // URL parser normalises decimal/octal/hex IPs to dotted form
      if(h==="localhost"||h.endsWith(".local")||/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|169\.254\.|0\.|\[?::1)/.test(h))
        return "private/local URL blocked"; }
    if(cmd.settle_ms!=null&&(!Number.isFinite(cmd.settle_ms)||cmd.settle_ms<0||cmd.settle_ms>60000)) return "settle_ms invalid";
    if(cmd.verify!==undefined&&![true,false,"full","light","windows","feed"].includes(cmd.verify)) return "verify invalid (true|light|windows|feed|false)";
    if(cmd.timeout_ms!=null&&(!Number.isFinite(cmd.timeout_ms)||cmd.timeout_ms<0||cmd.timeout_ms>120000)) return "timeout_ms invalid";
    if(cmd.percent!=null&&!Number.isFinite(cmd.percent)) return "percent invalid";
    if(["set_volume","set_brightness"].includes(cmd.action)&&!Number.isFinite(cmd.percent)) return "percent required";
    if(cmd.count!=null&&(!Number.isInteger(cmd.count)||cmd.count<1||cmd.count>50)) return "count 1-50";
    if(cmd.dy!=null&&!Number.isFinite(cmd.dy)) return "dy invalid";
    if(cmd.amount!=null&&!Number.isFinite(cmd.amount)) return "amount invalid";
    if(cmd.points!=null&&!["drag","draw_path"].includes(cmd.action)) return "points only for drag/draw_path";
    if(cmd.lines!=null&&cmd.action!=="draw_lines") return "lines only for draw_lines";
    if(cmd.action==="draw_lines"){ const lines=cmd.lines||cmd.strokes;
      if(!Array.isArray(lines)||lines.length<1||lines.length>50) return "draw_lines lines 1-50: {action:\"draw_lines\",frame_id,lines:[[{x,y},{x,y}],...]}";
      let total=0; for(const line of lines){ if(!Array.isArray(line)||line.length<2||line.length>500) return "draw_lines each line 2-500 points";
        total+=line.length; if(total>2000)return "draw_lines total points <=2000";
        for(const pt of line) if(!pt||!Number.isFinite(pt.x)||!Number.isFinite(pt.y)||Math.abs(pt.x)>20000||Math.abs(pt.y)>20000) return "draw_lines x/y required"; } }
    if(cmd.action==="cloud_task"&&(typeof (cmd.task??cmd.text)!=="string"||!(cmd.task??cmd.text).trim()||(cmd.task??cmd.text).length>500)) return "task required (max 500)";
    if(cmd.max_steps!=null&&(!Number.isInteger(cmd.max_steps)||cmd.max_steps<1||cmd.max_steps>12)) return "max_steps 1-12";
    if(cmd.async!=null&&typeof cmd.async!=="boolean") return "async boolean";
    if(cmd.async!=null&&cmd.action!=="cloud_task") return "async only for cloud_task";
    if(cmd.light!=null&&typeof cmd.light!=="boolean") return "light boolean";
    if(cmd.light!=null&&!["observe","screenshot"].includes(cmd.action)) return "light only for observe";
    if(cmd.action==="cloud_task_status"&&(typeof cmd.task_id!=="string"||!cmd.task_id.trim()||cmd.task_id.length>100)) return "task_id required";
    if(cmd.task_id!=null&&cmd.action!=="cloud_task_status") return "task_id only for cloud_task_status";
    if(cmd.key!=null&&cmd.action!=="cloud_set_key") return "key only for cloud_set_key";
    if(cmd.model!=null&&!/^[a-z0-9.\-]{3,64}$/.test(cmd.model)) return "model invalid";
    return null;
  }
  match(windows,text){
    const raw=String(text||"").trim(); if(!raw) return [];
    const wins=enrichWindows(windows);
    const pidQ=/^(?:pid[:\s]?)?(\d{2,})$/.exec(raw);
    if(pidQ) return wins.filter(w=>String(w.pid)===pidQ[1]);
    const q=canonicalApp(raw);
    if(KNOWN_APPS.has(q)) // known app: app identity only, never a page-title substring
      return wins.filter(w=>w.app===q);
    const exact=wins.filter(w=>(w.title||"").toLowerCase()===q||(w.app||"").toLowerCase()===q);
    if(exact.length) return exact;
    const appHit=wins.filter(w=>(w.app||"").toLowerCase().includes(q));
    if(appHit.length) return appHit;
    return wins.filter(w=>`${w.title} ${w.app} ${w.className||""}`.toLowerCase().includes(q));
  }
  // Predict/prefetch: after observe/mutating action, warm elements cache +
  // capture cache in background so next observe/act skips UIA walk. Never
  // sets frame, never emits, debounced, skipped while busy/paused.
  schedulePrefetch(){ if(this._prefetchTimer)return;
    this._prefetchTimer=setTimeout(async()=>{ this._prefetchTimer=null;
      if(this.busy||this.paused)return; const t0=Date.now();
      try{ await this.snapshot({screen:true,elements:true,setFrame:false,
          shotOpts:LIGHT_SHOT,frameSource:"prefetch"});
        this.prefetchStats={count:this.prefetchStats.count+1,
          last_ms:Date.now()-t0,last_at:new Date().toISOString()}; }
      catch{} },60); this._prefetchTimer.unref?.(); }
  async run(cmd){ const t0=Date.now(); let r;
    try{ r=await this.runInner(cmd); }
    catch(e){ r={ok:false,error:String(e.message||e)}; }
    if(r&&typeof r==="object") r={...r,timing_ms:Date.now()-t0};
    // Verify frame sooner: kick the feed ~60ms after a mutating action
    // (kick itself guards listeners/busy/capture-in-flight).
    if(cmd&&MUTATING.has(cmd.action)&&r&&r.ok!==false){ this._kickFeed?.(); this.schedulePrefetch(); }
    if(cmd&&["observe","list_elements"].includes(cmd.action)&&r&&r.ok!==false) this.schedulePrefetch();
    return r; }
  async runInner(cmd){
    const err=this.validate(cmd); if(err) return {ok:false,error:err};
    if(cmd.action.startsWith("cloud_")){
      if(!this.cloud) return {ok:false,error:"Cloud brain not available in this build",code:"cloud_unavailable"};
      // Settings are laptop-UI only (server strips source, so a paired brain
      // can never replace the key or flip cloud on). Status/task are brain-ok.
      if(["cloud_set_key","cloud_test","cloud_on","cloud_off","cloud_set_enabled"].includes(cmd.action)&&cmd.source!=="ui")
        return {ok:false,error:"Cloud settings can only be changed on the laptop",code:"ui_only"};
      // cloud_task_status/status are read-only-ish: they must answer while a
      // cloud task runs. Cloud never sets core.busy (its inner observe/act
      // steps do, briefly), so polling is never blocked by the task itself.
      if(cmd.action==="cloud_task"&&this.busy)
        return {ok:false,error:"Rocky busy, one action at a time",code:"busy"};
      try{ const r=await this.cloud.handle(cmd); this.log(cmd.action,r.ok!==false); return r; }
      catch(e){ this.log(cmd.action,false); return {ok:false,error:"Cloud brain error",code:"cloud_error"}; } }
    const readOnly=["status","pending_asks","ack_ask","workflow_list","workflow_get",
      "update_status","update_check"].includes(cmd.action); // no laptop change
    // Fast lane: independent system controls never wait for screen actions.
    const fastLane=["volume_up","volume_down","mute","play_pause","media_next",
      "media_prev","media_stop","set_volume","brightness_up","brightness_down",
      "set_brightness","get_brightness"].includes(cmd.action);
    if(this.busy&&cmd.action==="stop"){ this.pause(cmd.source==="ui"?"user_stop":"stop"); this.log("stop",true);
      return {ok:true,action:"stop",paused:true,note:"in-flight action finishes, then paused"}; }
    if((readOnly||fastLane)&&this.busy){ try{ const r=await this.exec(cmd);
        this.log(cmd.action,r.ok!==false); return {...r,fast_lane:fastLane||undefined}; }
      catch(e){ return {ok:false,error:String(e.message||e)}; } }
    if(this.busy){ // queue, do not reject: second instruction is never missed
      if(this.queue.length>=20) return {ok:false,error:"Rocky queue full (20)",code:"queue_full"};
      return new Promise(resolve=>{ this.queue.push({cmd,resolve});
        this.emit({type:"queued",action:cmd.action,position:this.queue.length,
          at:new Date().toISOString()}); }); }
    this.busy=true;
    try{ const r=await this.exec(cmd); this.log(cmd.action,r.ok!==false); return r; }
    catch(e){ this.log(cmd.action,false); return {ok:false,error:String(e.message||e)}; }
    finally{ this.busy=false; this.drainQueue(); } }
  async drainQueue(){ if(this.busy||!this.queue.length)return;
    const next=this.queue.shift(); this.busy=true;
    try{ const r=await this.exec(next.cmd); this.log(next.cmd.action,r.ok!==false);
      this.emit({type:"queue_done",action:next.cmd.action,ok:r.ok!==false,
        remaining:this.queue.length,at:new Date().toISOString()});
      next.resolve({...r,queued:true}); }
    catch(e){ this.log(next.cmd.action,false);
      next.resolve({ok:false,error:String(e.message||e),queued:true}); }
    finally{ this.busy=false; this.drainQueue(); }
  }
  async exec(cmd){
    const d=this.d, startedAt=Date.now();
    if(cmd.action==="status") return this.status();
    if(cmd.action==="pending_asks") return {ok:true,action:"pending_asks",asks:this.pendingAsks(),pending_asks:this.asks.length};
    if(cmd.action==="ack_ask") return this.ackAsks(cmd.ids||cmd.text);
    if(cmd.action==="workflow_save") return this.workflows.save(cmd.name,cmd.steps||cmd.actions);
    if(cmd.action==="workflow_list") return this.workflows.list();
    if(cmd.action==="workflow_get") return this.workflows.get(cmd.name);
    if(cmd.action==="workflow_delete") return this.workflows.delete(cmd.name);
    if(cmd.action==="workflow_replay") return this.execWorkflowReplay(cmd);
    // cmd.url is deliberately ignored: update source is Harshith-configured.
    if(cmd.action==="update_status") return {ok:true,action:"update_status",...this.updater.status()};
    if(cmd.action==="update_check"){ const r=await this.updater.check();
      if(r.update_available) this.emit({type:"update_available",
        latest_version:r.latest_version,current_version:r.current_version,
        download_url:r.download_url||null,at:r.checked_at});
      return r; }
    if(cmd.action==="resume") return this.doResume(cmd);
    if(cmd.action==="stop"){ this.pause(cmd.source==="ui"?"user_stop":"stop");
      return {ok:true,action:"stop",paused:true,paused_reason:this.pausedReason}; }
    if(cmd.action==="observe"||cmd.action==="screenshot") return this.observe(cmd);
    if(cmd.action==="live_feed"){ const s=await this.snapshot({screen:cmd.screen!==false,elements:false,
        shotOpts:FEED_SHOT,frameSource:"feed"}); // feed frame is actable (Safe Loop TTL/window still apply)
      return {ok:true,action:"live_feed",light:true,...s}; }
    if(cmd.action==="list_windows"){ const s=await this.snapshot({screen:false,setFrame:false}); return {ok:true,action:"list_windows",windows:s.windows,foreground:s.foreground,popup:s.popup}; }
    if(cmd.action==="running_apps"){ const wins=enrichWindows(await d.windows());
      return {ok:true,action:"running_apps",apps:wins.filter(w=>w.visible!==false)
        .map(w=>({app:w.app||null,title:w.title,pid:w.pid||null,className:w.className||null,foreground:!!w.foreground})),
        ...this.status()}; }
    if(cmd.action==="list_elements"){ const labels=cmd.labels===true;
      const s=await this.snapshot({screen:false,elements:true,labels,frameSource:"list_elements"});
      if(labels){ this.labelled={frame_id:s.frame_id,windowId:s.foreground?.id||null,at:Date.now(),elements:s.elements};
        this.ghostLabels(s.elements,cmd); }
      return {ok:true,action:"list_elements",elements:s.elements,labels,elements_error:s.elements_error,popup:s.popup,foreground:s.foreground,frame_id:s.frame_id}; }
    if(cmd.action==="batch") return this.execBatch(cmd);
    // everything below can change the laptop
    if(cmd.source!=="ui"&&await this.takeoverCheck())
      return {ok:false,error:"Paused: Harshith is using the laptop. Observe, then resume.",code:"takeover_paused",paused:true,paused_reason:this.pausedReason};
    // Before-snapshot: no screenshot; elements from fresh observe cache when
    // possible (risky-coordinate + in-page popup checks keep working), else walk.
    const fastLane=["volume_up","volume_down","mute","play_pause","media_next",
      "media_prev","media_stop","set_volume","brightness_up","brightness_down",
      "set_brightness","get_brightness"].includes(cmd.action);
    // Fast lane skips window/element walk: no cursor, no popup risk.
    const before=fastLane?{windows:[],foreground:null,popup:null,elements:[]}
      :await this.snapshot({screen:false,setFrame:false,frameSource:"before",
      elements:cmd[FAST]&&["drag","draw_path","draw_lines"].includes(cmd.action)?false:INPUT.has(cmd.action)?"cache":cmd.action.startsWith("close")?"cache-only":false});
    if(isSensitive(before.foreground)&&INPUT.has(cmd.action))
      return {ok:false,error:"Sensitive window blocked (password/banking). Approval cannot override.",code:"sensitive_blocked"};
    // Number click resolves only against the last labelled observe frame;
    // Safe Loop frame/TTL/window checks below still apply unchanged.
    let resolvedEl=null;
    if(cmd.number!=null){
      if(!this.labelled||cmd.frame_id!==this.labelled.frame_id)
        return {ok:false,error:"Safe Loop: click {number} needs frame_id from observe {labels:true}; observe again",
          code:"stale_frame",popup:before.popup,foreground:before.foreground,frame_id:this.frame?.id||null};
      resolvedEl=resolveNumber(this.labelled.elements,cmd.number);
      if(!resolvedEl) return {ok:false,error:`No element number ${cmd.number} in labelled frame. Observe {labels:true} again.`,
        code:"element_not_found",candidates:this.labelled.elements.map(e=>({n:e.n,label:e.label||e.name}))}; }
    if(INPUT.has(cmd.action)){
      // Expiry judged at command start: a slow element walk must not eat the TTL.
      const fe=this.checkFrame(cmd,before.foreground,startedAt);
      if(fe) return {ok:false,error:fe,code:"stale_frame",popup:before.popup,foreground:before.foreground,frame_id:this.frame?.id||null};
      if(before.popup&&!(cmd.action==="key"&&/escape/i.test(cmd.text||""))&&!(cmd.action==="click"&&(cmd.label||resolvedEl)))
        return {ok:false,error:"Popup in front. Click its button by label or press Escape.",code:"popup_pending",popup:before.popup,elements:before.elements,frame_id:this.frame?.id||null};
    }
    // --- Approval gate ---
    let reason=approvalReason(cmd),hitLabel=cmd.label||resolvedEl?.label||resolvedEl?.name||"",
      hitBounds=resolvedEl?.bounds||null;
    if(!reason&&hitLabel&&isRiskyLabel(hitLabel)) reason="risky label";
    if(!reason&&cmd.action==="close_app"&&this.match(before.windows,cmd.text).length>1) reason="close multiple windows";
    // Coordinate click / drag-endpoint on (or within 8px of) a risky element.
    // Any containing risky element gates (smallest reported): a safe container
    // must not hide a risky button. Blind when elements []/error: surfaced
    // via approval_check; brain can force approval with risky:true.
    let approvalCheck=null;
    const pts=cmd.action.includes("click")&&cmd.label==null&&cmd.number==null&&Number.isFinite(cmd.x)?[{x:cmd.x,y:cmd.y}]
      :["drag","draw_path"].includes(cmd.action)&&cmd.points?.length?[cmd.points[0],cmd.points[cmd.points.length-1]]
      :cmd.action==="draw_lines"?(cmd.lines||cmd.strokes||[]).flatMap(l=>[l[0],l[l.length-1]]):[];
    const pt=pts[pts.length-1]||null;
    if(pt){ approvalCheck=before.elements_error?"elements_error":before.elements.length?"elements":"no_elements";
      if(!reason){ const M=8, hits=(before.elements||[]).filter(e=>e.bounds&&isRiskyLabel(e.label||e.name)
          &&pts.some(q=>q.x>=e.bounds.x-M&&q.y>=e.bounds.y-M
          &&q.x<=e.bounds.x+e.bounds.width+M&&q.y<=e.bounds.y+e.bounds.height+M))
        .sort((a,b)=>a.bounds.width*a.bounds.height-b.bounds.width*b.bounds.height);
        if(hits.length){ reason="risky label at point"; hitLabel=hits[0].label||hits[0].name; hitBounds=hits[0].bounds; } } }
    if(reason){ let ok=false,timer;
      try{ ok=await Promise.race([this.approve({action:cmd.action,reason,
          label:clean(hitLabel),window_title:clean(before.foreground?.title,120),
          window_app:before.foreground?.app||null,bounds:hitBounds,
          point:pt?{x:pt.x,y:pt.y}:resolvedEl&&Number.isFinite(resolvedEl.x)?{x:resolvedEl.x,y:resolvedEl.y}:null}),
        new Promise(r=>{timer=setTimeout(()=>r(false),this.approvalTimeoutMs);})]); } // no answer = deny
      finally{ clearTimeout(timer); this.lastOwnInput=Date.now(); } // approval click is not takeover
      if(!ok) return {ok:false,error:"Harshith did not approve",code:"not_approved",
        ...(approvalCheck?{approval_check:approvalCheck}:{})}; }
    let result={};
    const mark=()=>{this.lastOwnInput=Date.now();};
    // The action may change the UI: cached elements must not hide a popup or
    // risky label it creates. Next input re-walks (or observes) first.
    if(INPUT.has(cmd.action)||WINDOW_ACTIONS.has(cmd.action)||["lock","sleep"].includes(cmd.action)){
      this.elCache=null; this.labelled=null; } // numbered frame consumed/stale after any mutation
    if(MEDIA[cmd.action]){ const n=Math.min(50,Math.max(1,cmd.count||1));
      for(let i=0;i<n;i++){await d.key(MEDIA[cmd.action]);mark();} result={count:n}; }
    else if(cmd.action==="set_volume"){ const p=Math.min(100,Math.max(0,Math.round(cmd.percent??0)));
      try{if(!d.volumeSet)throw 0;await d.volumeSet(p);}
      catch{for(let i=0;i<50;i++)await d.key("volume_down"); for(let i=0;i<Math.round(p/2);i++)await d.key("volume_up");}
      mark(); result={volume_percent:p,note:"2% steps"}; }
    else if(cmd.action==="get_brightness") result={brightness_percent:await d.getBrightness()};
    else if(["brightness_up","brightness_down","set_brightness"].includes(cmd.action)){
      const cur=await d.getBrightness().catch(()=>50);
      const p=cmd.action==="set_brightness"?cmd.percent:cur+(cmd.action==="brightness_up"?10:-10);
      result={brightness_percent:await d.setBrightness(Math.min(100,Math.max(0,Math.round(p))))}; }
    else if(cmd.action==="open_settings") result=await d.openUri(settingsUri(cmd.text));
    else if(cmd.action==="open_url") result=await d.openUri(new URL(cmd.text).href);
    else if(cmd.action==="open_app") result=await d.openApp(cmd.text);
    else if(cmd.action==="open_folder") result=await d.openFolder(cmd.text);
    else if(["lock","sleep"].includes(cmd.action)) result=await d.power(cmd.action);
    else if(cmd.action==="wait_for_window"){ const t=Date.now()+Math.min(60000,Math.max(0,cmd.timeout_ms??10000));
      while(true){ const w=this.match(await d.windows(),cmd.text);
        if(w.length) return {ok:true,action:cmd.action,window:w[0]};
        if(this.paused) return {ok:false,error:"Stopped while waiting",code:"takeover_paused",paused:true};
        if(Date.now()>=t) return {ok:false,error:"Window did not appear",code:"timeout"};
        await sleep(300);} }
    else if(["focus_window","minimize_window","maximize_window","restore_window"].includes(cmd.action)){
      const m=this.match(before.windows,cmd.text); if(m.length!==1)return{ok:false,error:m.length?"Ambiguous window":"Window not found",candidates:m};
      result={...(await d.windowAction(cmd.action.replace("_window",""),m[0])),target_id:m[0].id}; }
    else if(cmd.action.startsWith("close")){
      let targets=[];
      if(cmd.action==="close_all") targets=before.windows.filter(w=>w.visible!==false&&!isProtected(w)&&w.app!=="dialog");
      else { targets=this.match(before.windows,cmd.text).filter(w=>!isProtected(w));
        if(cmd.action==="close_window"&&targets.length!==1)return{ok:false,error:targets.length?"Ambiguous window, not guessing":"Window not found",candidates:targets}; }
      if(!targets.length) return {ok:false,error:"Window not found (Rocky/Muse/Tailscale/shell are protected)",code:"not_found"};
      for(const w of targets) await d.closeWindow(w);
      for(let i=0;i<8;i++){ await sleep(250); const now=enrichWindows(await d.windows());
        const left=targets.filter(t=>now.some(w=>w.id===t.id));
        if(!left.length) return {ok:true,action:cmd.action,closed:targets,closed_verified:true,foreground:now.find(w=>w.foreground)||null};
        if(i===7){ const fg=now.find(w=>w.foreground)||left[0];
          let els=[],elementsError=null;
          if(d.elements){ try{els=await d.elements(fg)||[];}catch(e){elementsError=clean(e.message||e,200);} }
          const popup=detectPopup({windows:now,elements:els,foreground:fg,afterClose:true});
          const s=await this.snapshot({screen:true,elements:true});
          return {ok:false,code:popup?"popup_pending":"close_pending",error:popup?"Popup holding window open":"Window still open",
            popup,elements:els,elements_error:elementsError,frame_id:s.frame_id,screen:s.screen,foreground:s.foreground,left}; } }
    }
    else if(INPUT.has(cmd.action)){
      if(cmd.action.includes("click")&&(cmd.label||cmd.number!=null)){
        let el=resolvedEl;
        if(!el){ const els=before.elements||[]; // cache or walk, already done in before-snapshot
          const hits=els.filter(e=>(e.label||e.name||"").trim().toLowerCase()===String(cmd.label).trim().toLowerCase());
          if(!hits.length) return {ok:false,error:`No visible control labelled "${cmd.label}". Observe first.`,code:"element_not_found",candidates:els.map(e=>e.label||e.name),elements_error:before.elements_error};
          if(hits.length>1) return {ok:false,error:`${hits.length} controls labelled "${cmd.label}". Not guessing; observe {labels:true} and click {number}.`,code:"ambiguous_element",candidates:hits.map(e=>({label:e.label||e.name,bounds:e.bounds||null}))};
          el=hits[0]; }
        const ex=Number.isFinite(el.x)?el.x:el.bounds?el.bounds.x+el.bounds.width/2:NaN;
        const ey=Number.isFinite(el.y)?el.y:el.bounds?el.bounds.y+el.bounds.height/2:NaN;
        if(!Number.isFinite(ex)||!Number.isFinite(ey)) return {ok:false,error:"Element has no position",code:"element_not_found"};
        const button=cmd.action==="right_click"?"right":"left",
          count=cmd.action==="double_click"?2:1;
        await this.ghostPoint(ex,ey); // show target before acting (after approval)
        // Prefer UIA Invoke/Toggle/Select: no real cursor move. Right/double
        // have no pattern equivalent, so they use coordinates + restore.
        let invoked=null;
        if(button==="left"&&count===1&&d.invokeElement){
          try{ invoked=await d.invokeElement(before.foreground,el); }
          catch(e){ invoked={invoked:false,reason:clean(e.message||e,120)}; } }
        if(invoked?.invoked) result={...result,method:"invoke",pattern:invoked.pattern||"invoke",cursor_moved:false};
        else { const r=await d.click(ex,ey,button,count);
          result={...result,method:"coordinate",
            ...(r&&r.cursor_restored!=null?{cursor_restored:r.cursor_restored}:{}),
            ...(invoked?{invoke_fallback:invoked.reason||"not_invoked"}:{})}; }
        result={...result,label:el.label||el.name||cmd.label||null,
          ...(cmd.number!=null?{number:cmd.number}:{}),point:{x:Math.round(ex),y:Math.round(ey)}};
        this.ghostHideSoon(); }
      else if(cmd.action.includes("click")){
        await this.ghostPoint(cmd.x,cmd.y);
        const r=await d.click(cmd.x,cmd.y,cmd.action==="right_click"?"right":"left",cmd.action==="double_click"?2:1);
        result={...result,method:"coordinate",
          ...(r&&r.cursor_restored!=null?{cursor_restored:r.cursor_restored}:{})};
        this.ghostHideSoon(); }
      else if(cmd.action==="move") await d.move(cmd.x,cmd.y);
      else if(cmd.action==="scroll"){ const dy=Math.min(10000,Math.max(-10000,cmd.dy??cmd.amount??300));
        if(dy!==0) await d.scroll(dy); result={scrolled:dy}; }
      else if(cmd.action==="type") await d.type(cmd.text);
      else if(cmd.action==="key") await d.key(cmd.text);
      else if(["drag","draw_path"].includes(cmd.action)) await d.drag(cmd.points);
      else if(cmd.action==="draw_lines"){ const lines=cmd.lines||cmd.strokes;
        if(d.dragMany) result={...result,...await d.dragMany(lines)};
        else { for(const line of lines)await d.drag(line);
          result={...result,strokes:lines.length,points:lines.reduce((n,l)=>n+l.length,0)}; } }
      mark(); result={...result,input_sent:true};
    }
    await sleep(Math.min(5000,Math.max(0,cmd.settle_ms??(cmd[FAST]?0:WINDOW_ACTIONS.has(cmd.action)?150:40))));
    const verifyMode=defaultVerify(cmd);
    let after=null,verifyError=null;
    if(verifyMode!=="feed"){ // "feed": no verify snapshot; next feed frame verifies
      const shot=verifyMode===true||verifyMode==="full"?FULL_SHOT:verifyMode==="light"?LIGHT_SHOT:null;
      try{ after=await this.snapshot({screen:!!shot,elements:false,shotOpts:shot||undefined,frameSource:"verify"}); }
      catch(e){ verifyError=String(e.message||e); } }
    // Honest verification: OS-open and window actions checked against reality.
    let ok=true,code=null;
    if(after&&result.target_id){ const w=after.windows.find(x=>x.id===result.target_id);
      const want={focus_window:w?.foreground===true,minimize_window:!w||w.minimized===true||!w.foreground,
        maximize_window:w?.maximized===true,restore_window:!!w&&!w.minimized}[cmd.action];
      result={...result,verified:want===true};
      if(want!==true){ ok=false; code="verify_failed"; } }
    else if(after&&["open_app","open_settings","open_folder"].includes(cmd.action)){
      const q=cmd.action==="open_settings"?"settings":cmd.action==="open_folder"?"explorer":cmd.text;
      result={...result,verified:this.match(after.windows,q).length>0,
        verify_note:"verified = matching window exists after open; observe to confirm foreground"}; }
    else if(cmd.action==="open_url")
      result={...result,verified:null,verify_note:"handed to OS browser; observe to confirm page loaded"};
    this.emit({type:"action",action:cmd.action,frame_id:after?.frame_id||null});
    return {ok,action:cmd.action,...result,foreground:after?.foreground||null,popup:after?.popup||null,
      verify_mode:verifyMode,
      ...(verifyMode==="feed"?{note:"verify from next feed frame"}:{}),
      frame_id:verifyMode==="feed"?null:(after?.frame_id||this.frame?.id||null),screen:after?.screen||null,
      screen_hash:after?.screen_hash||null,frame_diff:after?.frame_diff||null,paused:this.paused,
      ...(approvalCheck?{approval_check:approvalCheck}:{}),
      ...(before.elements_error?{elements_error:before.elements_error}:{}),
      ...(code?{code,error:`${cmd.action} did not take effect; observe and retry`}:{}),
      ...(verifyError?{verify_error:verifyError}:{})};
  }
  // Workflow replay: every step through exec() (takeover, sensitive, popup,
  // Safe Loop, approval per step; denied approval stops the replay).
  // Framing mirrors batch: input chains only within the same window the
  // brain/workflow last observed; after navigation (open/close/focus) an
  // observe/screenshot/live_feed/list_elements step must re-frame before
  // input, so a saved sequence never blind-types into a new window.
  async execWorkflowReplay(cmd){
    let canInput=!!this.frame,windowId=this.frame?.windowId??null;
    const HARMLESS=new Set(["status","list_windows","running_apps","volume_up",
      "volume_down","mute","play_pause","media_next","media_prev","media_stop",
      "set_volume","brightness_up","brightness_down","set_brightness","get_brightness"]);
    const prepare=step=>{
      if(!INPUT.has(step.action)) return null;
      if(!canInput||!this.frame) return {code:"needs_observe",
        error:"Workflow input after navigation/focus change: add an observe step before it"};
      step.frame_id=this.frame.id; return null; };
    const runStep=async step=>{
      if(await this.takeoverCheck()&&!["observe","screenshot","live_feed","status",
          "list_windows","running_apps","list_elements"].includes(step.action))
        return {ok:false,code:"takeover_paused",error:"Paused: Harshith took over",paused:true};
      const r=await this.exec(step);
      if(r.ok){
        if(["observe","screenshot","live_feed","list_elements"].includes(step.action)){
          canInput=true; windowId=this.frame?.windowId??windowId; }
        else if(INPUT.has(step.action)){
          const fgId=r.foreground?.id??null;
          if(fgId&&windowId&&fgId!==windowId) canInput=false;
          else { canInput=!!this.frame; windowId=fgId??windowId; } }
        else if(!HARMLESS.has(step.action)) canInput=false; // navigation
      }
      return r; };
    const out=await this.workflows.replay(cmd.name,runStep,prepare);
    return {...out,frame_id:this.frame?.id||null,paused:this.paused};
  }
  // Batch: chain the verify frame step to step in the SAME foreground window.
  // Stops (ok:false, distinct code) on popup / takeover / focus change /
  // navigation-then-input (brain has not seen the new window: observe first).
  async execBatch(cmd){
    const out=[]; let verifiedWindow=this.frame?.windowId??null,chain=!!this.frame,stopped=null;
    const HARMLESS=new Set(["status","list_windows","running_apps","live_feed","pending_asks",
      "volume_up","volume_down","mute","play_pause","media_next","media_prev","media_stop",
      "set_volume","brightness_up","brightness_down","set_brightness","get_brightness"]);
    for(let i=0;i<cmd.steps.length;i++){
      const step={...cmd.steps[i]}; delete step.source; // brain cannot spoof UI
      if(await this.takeoverCheck()){ stopped={code:"takeover_paused",error:"Paused: Harshith took over",paused:true}; break; }
      if(INPUT.has(step.action)){
        if(step.frame_id){ /* brain-supplied: respect it, exec validates */ }
        else if(chain&&this.frame&&this.frame.windowId===verifiedWindow) step.frame_id=this.frame.id;
        else if(i===0&&this.frame) step.frame_id=this.frame.id; // just observed; still checked in exec
        else { stopped={code:"needs_observe",error:"Batch input after navigation/focus change: observe first, then continue",
          frame_id:this.frame?.id||null}; break; }
      }
      const fastDraw=["drag","draw_path","draw_lines"].includes(step.action);
      if(fastDraw)step[FAST]=true; // no per-line UIA walk / verify snapshot
      if(step.verify===undefined) // drag/draw intermediate: feed verify only;
        step.verify=i<cmd.steps.length-1?(fastDraw?"feed":"windows"):"light"; // other inputs keep popup/focus check; last: light shot
      const frameWindow=this.frame?.windowId??null;
      const r=await this.exec(step); out.push(r);
      if(!r.ok){ stopped={code:r.code||"step_failed",error:r.error||"step failed"}; break; }
      if(r.popup&&i<cmd.steps.length-1){ stopped={code:"popup_pending",error:"Popup appeared; batch stopped",popup:r.popup}; break; }
      if(INPUT.has(step.action)){
        const fgId=r.foreground?.id??null;
        if(verifiedWindow===null) verifiedWindow=frameWindow;
        if(fgId&&verifiedWindow&&fgId!==verifiedWindow){
          if(i<cmd.steps.length-1) stopped={code:"focus_changed",
            error:"Foreground window changed; batch stopped, observe before continuing",
            foreground:r.foreground,frame_id:r.frame_id||null};
          break; }
        verifiedWindow=fgId??verifiedWindow; chain=true;
      } else if(!HARMLESS.has(step.action)) chain=false; // navigation breaks the chain
    }
    return {ok:!stopped&&out.length===cmd.steps.length,action:"batch",results:out,
      completed:out.filter(r=>r.ok).length,total:cmd.steps.length,
      frame_id:this.frame?.id||null,paused:this.paused,
      ...(stopped?{code:stopped.code,error:stopped.error,stopped_reason:stopped.code,
        ...(stopped.popup?{popup:stopped.popup}:{}),
        ...(stopped.foreground?{foreground:stopped.foreground}:{})}:{})};
  }
  kickFeed(){ this._kickFeed?.(); }
  // Light live feed: changed frames only, tick guard so ticks never stack.
  startLiveFeed({intervalMs=500,onFrame}={}){
    // Demand-gated + RAM-aware: no capture when nobody watching or busy;
    // slower when unchanged / RAM>=90, smaller shot (512/q35) at RAM>=85.
    // Latest feed frame IS actable: input may use its frame_id directly
    // (same TTL/window Safe Loop checks).
    let running=false,lastHash=null,stopped=false,timer=null,forceNext=false,lastRam=null;
    const tick=async()=>{ if(stopped)return;
      let delay=intervalMs;
      const freshObserve=this.frame?.source==="observe"&&Date.now()-this.frame.at<Math.max(intervalMs*4,60);
      // A kick (forceNext) bypasses freshObserve: observe->act(verify:feed)
      // leaves the observe frame current, but the verify frame is the point.
      if(!running&&!this.busy&&(!freshObserve||forceNext)&&(onFrame||this.listeners?.size)){ running=true;
        const force=forceNext; forceNext=false;
        try{ const s=await this.snapshot({screen:true,elements:false,
            shotOpts:lastRam!=null&&lastRam>=85?FEED_SHOT_LOW:FEED_SHOT,frameSource:"feed"});
          lastRam=s.ram_percent;
          // Feed frame is the actable frame (setFrame in snapshot), unless an
          // observe that started later already superseded this capture.
          if(!s.frame_set){ /* superseded by newer observe: do not emit stale frame */ }
          else if(force||s.screen_hash!==lastHash||s.sensitive){ lastHash=s.screen_hash; onFrame&&onFrame(s); this.emit({type:"frame",...s}); }
          else delay=Math.max(intervalMs*2,250);
          if(s.ram_percent>=90)delay=1000; }
        catch(e){ this.emit({type:"feed_error",error:String(e.message||e)}); }
        finally{running=false;} }
      if(!stopped)timer=setTimeout(tick,delay); };
    // Post-action kick: pull the next tick to ~30ms and force-emit that frame
    // (even if hash unchanged) so the brain can verify without waiting a
    // full interval. No-op with nobody watching, while busy, or mid-capture
    // (the in-flight/next regular tick then serves as the verify frame).
    const kick=()=>{ if(stopped||running||this.busy||!(onFrame||this.listeners?.size))return;
      forceNext=true; clearTimeout(timer); timer=setTimeout(tick,30); };
    this._kickFeed=kick;
    tick();
    return ()=>{stopped=true;clearTimeout(timer);
      if(this._kickFeed===kick)this._kickFeed=null;};
  }
}
module.exports={RockyCore,ACTIONS,enrichWindows,isRiskyLabel,LIGHT_SHOT,FULL_SHOT,FEED_SHOT,FEED_SHOT_LOW};
