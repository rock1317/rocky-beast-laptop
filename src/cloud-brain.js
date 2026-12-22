// Rocky cloud small brain: optional Gemini helper for small tasks.
// Rock (big brain) stays in charge: cloud only proposes ONE action at a time,
// every action runs through RockyCore.run so all safety gates apply, and
// anything risky / sensitive / confused escalates to Rock via the Ask queue.
// The API key is write-only: never returned, never logged, never in errors.
const fs=require("node:fs"),path=require("node:path"),https=require("node:https"),crypto=require("node:crypto");
// Keep-alive agent: reuse the TLS connection across Gemini steps (each step
// otherwise pays DNS+TCP+TLS on a slow laptop link). TCP_NODELAY avoids
// Nagle delaying the small request. Key stays in headers, never logged.
const geminiAgent=new https.Agent({keepAlive:true,keepAliveMsecs:30000,maxSockets:2});
function keepAliveFetch(url,opts={}){
  return new Promise((resolve,reject)=>{
    let u; try{u=new URL(url);}catch{reject(Error("bad url"));return;}
    const body=opts.body||null;
    const req=https.request({protocol:u.protocol,hostname:u.hostname,port:u.port||443,
      path:u.pathname+u.search,method:opts.method||"GET",agent:geminiAgent,
      headers:{...(opts.headers||{}),...(body?{"content-length":Buffer.byteLength(body)}:{})}},
      res=>{ const chunks=[]; let size=0;
        res.on("data",c=>{ size+=c.length;
          if(size>4e6){ req.destroy(Error("reply too large")); return; } chunks.push(c); });
        res.on("end",()=>{ const text=Buffer.concat(chunks).toString("utf8");
          resolve({ok:res.statusCode>=200&&res.statusCode<300,status:res.statusCode,
            headers:{get:h=>res.headers[String(h).toLowerCase()]??null},
            text:async()=>text,json:async()=>JSON.parse(text)}); });
        res.on("error",()=>reject(Error("network"))); });
    req.on("socket",s=>{ try{s.setNoDelay(true);}catch{} });
    req.on("error",e=>reject(opts.signal?.aborted
      ?Object.assign(Error("aborted"),{name:opts.signal.reason?.name||"AbortError"})
      :Error(e&&e.code?`network ${e.code}`:"network")));
    if(opts.signal){ if(opts.signal.aborted){ req.destroy(Error("aborted")); return; }
      opts.signal.addEventListener("abort",()=>req.destroy(Error("aborted")),{once:true}); }
    if(body)req.write(body);
    req.end(); });
}
const DEFAULT_MODEL="gemini-helium"; // current fast tier (ai.google.dev models, Dec 2026)
const API_BASE="https://generativelanguage.googleapis.com/v1beta/models";
const MAX_STEPS=12;
const clean=(s,n=200)=>String(s||"").replace(/[\u0000-\u001f\u007f]/g," ").trim().slice(0,n);
// Risky intent the cloud must never even attempt: escalate to Rock instead of
// popping an approval dialog Harshith did not ask for. Core still gates
// coordinate clicks landing on risky elements (cloud cannot see that coming).
const RISKY=/\b(delete|remove|discard|send|pay|transfer|purchase|buy|place order|confirm|uninstall|format|erase|sign out|log out|logout|reset|clear|overwrite|empty recycle bin|lock|shutdown|restart)\b/i;
const KEYS=new Set(["enter","tab","escape","space","up","down","left","right",
  "home","end","page_up","page_down","ctrl+a","ctrl+c","ctrl+v","ctrl+x","ctrl+z","ctrl+f"]);
const ACTION_SCHEMA={type:"object",additionalProperties:false,
  required:["action"],
  properties:{action:{type:"string",enum:["click","type","key","scroll","open","done","escalate"]},
    label:{type:"string"},x:{type:"number"},y:{type:"number"},
    text:{type:"string"},dy:{type:"number"},
    target:{type:"string",enum:["app","url"]},
    reason:{type:"string"},summary:{type:"string"}}};
const SYSTEM=`You are Rocky's small cloud helper doing ONE small laptop task.
Reply with exactly one JSON action, nothing else.
Actions: {"action":"click","label":"exact visible label"} (preferred) or {"action":"click","x":N,"y":N} in physical screen pixels;
{"action":"type","text":"..."}; {"action":"key","text":"enter|tab|escape|space|up|down|left|right|home|end|page_up|page_down|ctrl+a|ctrl+c|ctrl+v|ctrl+x|ctrl+z|ctrl+f"};
{"action":"scroll","dy":300} (positive = down); {"action":"open","target":"app","text":"app name"} or {"action":"open","target":"url","text":"https://..."};
{"action":"done","summary":"what is now true on screen"} only when the task is visibly complete;
{"action":"escalate","reason":"why"} when unsure, stuck, the task is big, or anything involves delete/send/pay/password/login/money.
Never guess a label that is not listed. One step at a time; you will see a fresh screen after each action.`;

// Strict validation of model output. Returns {action} or {error}.
function validateAction(a){
  if(!a||typeof a!=="object"||Array.isArray(a)) return {error:"not an object"};
  const allowed=new Set(Object.keys(ACTION_SCHEMA.properties));
  for(const k of Object.keys(a)) if(!allowed.has(k)) return {error:`unknown field ${k}`};
  const bad=m=>({error:m});
  switch(a.action){
    case "click": {
      const hasLabel=a.label!=null,hasXY=a.x!=null||a.y!=null;
      if(hasLabel===hasXY) return bad("click needs label XOR x/y");
      if(hasLabel&&(typeof a.label!=="string"||!a.label.trim()||a.label.length>200)) return bad("label invalid");
      if(hasXY&&(!Number.isFinite(a.x)||!Number.isFinite(a.y)||Math.abs(a.x)>20000||Math.abs(a.y)>20000)) return bad("x/y invalid");
      return {action:{action:"click",...(hasLabel?{label:a.label.trim()}:{x:Math.round(a.x),y:Math.round(a.y)})}}; }
    case "type":
      if(typeof a.text!=="string"||!a.text||a.text.length>500) return bad("text 1-500");
      return {action:{action:"type",text:a.text}};
    case "key": {
      const k=String(a.text||"").toLowerCase().trim();
      if(!KEYS.has(k)) return bad("key not allowed for cloud");
      return {action:{action:"key",text:k}}; }
    case "scroll":
      if(!Number.isFinite(a.dy)||a.dy===0||Math.abs(a.dy)>5000) return bad("dy invalid");
      return {action:{action:"scroll",dy:Math.round(a.dy)}};
    case "open":
      if(!["app","url"].includes(a.target)||typeof a.text!=="string"||!a.text.trim()||a.text.length>500)
        return bad("open needs target app|url + text");
      if(a.target==="url"){ let u; try{u=new URL(a.text);}catch{return bad("url invalid");}
        if(!/^https?:$/.test(u.protocol)||u.username||u.password) return bad("url invalid"); }
      return {action:{action:"open",target:a.target,text:a.text.trim()}};
    case "done":
      return {action:{action:"done",summary:clean(a.summary,300)||"done"}};
    case "escalate":
      return {action:{action:"escalate",reason:clean(a.reason,300)||"cloud unsure"}};
    default: return bad(`unknown action ${clean(a.action,40)}`);
  }
}
// Would executing this need Harshith approval / be out of cloud scope?
function riskyReason(a){
  if(a.action==="click"&&a.label&&RISKY.test(a.label)) return `risky label "${clean(a.label,60)}"`;
  if(a.action==="type"&&RISKY.test(a.text)&&a.text.length<80) return "risky typed text";
  if(a.action==="open"&&a.target==="app"&&/powershell|command prompt|\bcmd\b|terminal|uninstall/i.test(a.text))
    return "terminal/uninstaller app";
  return null;
}
function toCoreCommand(a,frameId){
  switch(a.action){
    case "click": return {action:"click",frame_id:frameId,...(a.label?{label:a.label}:{x:a.x,y:a.y})};
    case "type": return {action:"type",frame_id:frameId,text:a.text};
    case "key": return {action:"key",frame_id:frameId,text:a.text};
    case "scroll": return {action:"scroll",frame_id:frameId,dy:a.dy};
    case "open": return a.target==="url"?{action:"open_url",text:a.text}:{action:"open_app",text:a.text};
    default: return null;
  }
}
// Storage adapter: load()->{key,enabled,model}|null, save(state).
// File adapter encrypts the key with Electron safeStorage when available,
// else stores it in a 0600 file in userData (Windows ACLs still apply).
function createFileStorage({dir,safeStorage}={}){
  const file=path.join(dir,"rocky-cloud.json");
  const canEncrypt=()=>{ try{return !!(safeStorage&&safeStorage.isEncryptionAvailable());}catch{return false;} };
  return {kind:()=>canEncrypt()?"safeStorage":"file-0600",
    load(){ try{ const v=JSON.parse(fs.readFileSync(file,"utf8"));
        let key=null;
        if(v.enc==="safe"&&v.data&&canEncrypt())
          try{ key=safeStorage.decryptString(Buffer.from(v.data,"base64"))||null; }catch{ key=null; }
        else if(v.enc==="plain"&&typeof v.data==="string") key=v.data||null;
        return {key,enabled:v.enabled===true,
          model:typeof v.model==="string"&&v.model?v.model:DEFAULT_MODEL};
      }catch{ return null; } },
    save(s){ fs.mkdirSync(dir,{recursive:true});
      const enc=s.key&&canEncrypt();
      const body=JSON.stringify({v:1,enabled:s.enabled===true,model:s.model||DEFAULT_MODEL,
        enc:s.key?(enc?"safe":"plain"):null,
        data:s.key?(enc?safeStorage.encryptString(s.key).toString("base64"):s.key):null});
      const tmp=file+".tmp"; fs.writeFileSync(tmp,body,{mode:0o600});
      try{fs.chmodSync(tmp,0o600);}catch{}
      fs.renameSync(tmp,file); }};
}
function createCloudBrain({storage,fetchImpl=keepAliveFetch,runCommand,escalate,
    log=()=>{},emit=()=>{},timeoutMs=30000}={}){
  if(!storage) throw Error("cloud storage required");
  const saved=storage.load()||{};
  const state={key:saved.key||null,enabled:saved.enabled===true&&!!saved.key,
    model:saved.model||DEFAULT_MODEL};
  let busy=false,lastError=null,lastTaskAt=null;
  // Async jobs: capped map, oldest finished evicted first (only one runs).
  const jobs=new Map(); let jobSeq=0; const MAX_JOBS=20;
  function newJob(maxSteps){ const id=`ct${++jobSeq}-${crypto.randomBytes(3).toString("hex")}`;
    const job={task_id:id,status:"running",result:null,
      progress:{step:0,max_steps:maxSteps,last:null},
      started_at:new Date().toISOString(),finished_at:null};
    jobs.set(id,job);
    while(jobs.size>MAX_JOBS){ let evicted=false;
      for(const [k,v] of jobs) if(k!==id&&v.status!=="running"){ jobs.delete(k); evicted=true; break; }
      if(!evicted) for(const k of jobs.keys()) if(k!==id){ jobs.delete(k); break; } }
    return job; }
  function jobStatus(id){ const j=jobs.get(id);
    if(!j) return {ok:false,action:"cloud_task_status",task_id:id||null,status:"not_found",
      code:"task_not_found",error:"Unknown task_id (evicted or never existed)",progress:null,result:null};
    return {ok:true,action:"cloud_task_status",task_id:j.task_id,status:j.status,
      progress:{...j.progress},result:j.result,
      started_at:j.started_at,finished_at:j.finished_at}; }
  const persist=()=>storage.save({key:state.key,enabled:state.enabled,model:state.model});
  const status=()=>({enabled:state.enabled,has_key:!!state.key,key_set:!!state.key,model:state.model,
    storage:storage.kind?storage.kind():"custom",busy,last_error:lastError,last_task_at:lastTaskAt});
  const withStatus=r=>({...r,...status(),cloud:status()});
  const fail=(code,error,extra={})=>{ lastError=code; return {ok:false,code,error,...extra}; };

  async function gemini(parts,{schema=false,maxTokens=512,system=SYSTEM}={}){
    // One shot only: no retries, so quota/network trouble never storms.
    let res;
    try{ res=await fetchImpl(`${API_BASE}/${encodeURIComponent(state.model)}:generateContent`,{
        method:"POST",
        headers:{"content-type":"application/json","x-goog-api-key":state.key},
        signal:AbortSignal.timeout(timeoutMs),
        body:JSON.stringify({systemInstruction:{parts:[{text:system}]},
          contents:[{role:"user",parts}],
          generationConfig:{temperature:0,maxOutputTokens:maxTokens,
            ...(schema?{responseMimeType:"application/json",responseJsonSchema:ACTION_SCHEMA}:{})}})});
    }catch(e){ return {error:e&&e.name==="TimeoutError"||e&&e.name==="AbortError"
      ?fail("cloud_timeout","Gemini timed out; try again or ask Rock")
      :fail("cloud_network","Could not reach Gemini (network). Cloud task stopped.")}; }
    if(res.status===429){ const ra=Number(res.headers&&res.headers.get&&res.headers.get("retry-after"));
      return {error:fail("cloud_quota","Gemini quota/rate limit hit. Wait a bit, or ask Rock.",
        Number.isFinite(ra)&&ra>0?{retry_after_s:ra}:{})}; }
    if(res.status===401||res.status===403)
      return {error:fail("cloud_bad_key","Gemini rejected the API key. Re-enter it in Rocky settings.")};
    if(res.status===400)
      return {error:fail("cloud_bad_request",`Gemini rejected the request (model "${state.model}" may be wrong).`)};
    if(!res.ok) return {error:fail("cloud_unavailable",`Gemini unavailable (HTTP ${res.status}). Try later or ask Rock.`)};
    let json; try{ json=await res.json(); }catch{ return {error:fail("cloud_bad_reply","Gemini sent an unreadable reply.")}; }
    const text=(json.candidates?.[0]?.content?.parts||[]).map(p=>p.text||"").join("").trim();
    if(!text) return {error:fail("cloud_bad_reply","Gemini sent an empty reply (possibly safety-blocked).")};
    return {text};
  }
  function frameParts(task,history,frame,note){
    const els=(frame.elements||[]).slice(0,50).map(e=>{
      const c=e.bounds?` @${Math.round(e.bounds.x+e.bounds.width/2)},${Math.round(e.bounds.y+e.bounds.height/2)}`:"";
      return `- ${clean(e.label||e.name,80)}${c}`;}).join("\n");
    const ann=frame.annotation||{};
    const text=[`Task: ${task}`,
      `Foreground: ${clean(frame.foreground?.app,60)||"?"} "${clean(frame.foreground?.title,120)}"`,
      ann.screen_width?`Screen: ${ann.screen_width}x${ann.screen_height} physical pixels (screenshot is scaled down; coordinates must be physical).`:"",
      frame.popup?`Popup in front: ${clean(JSON.stringify(frame.popup.buttons||frame.popup),200)}`:"",
      `Visible controls:\n${els||"(none listed; use screenshot coordinates or escalate)"}`,
      history.length?`Steps so far:\n${history.join("\n")}`:"",
      note?`Note: ${note}`:"","Next single JSON action:"].filter(Boolean).join("\n");
    const parts=[{text}];
    const m=/^data:(image\/[a-z]+);base64,([A-Za-z0-9+/=]+)$/.exec(frame.screen||"");
    if(m&&m[2].length<3e6) parts.push({inlineData:{mimeType:m[1],data:m[2]}});
    return parts;
  }
  // Preconditions checked synchronously so {async:true} fails fast (no key /
  // off / busy) instead of returning a task_id that is already dead.
  function startTask(cmd){
    const task=clean(cmd.task||cmd.text,500);
    if(!task) return {error:fail("empty_task","cloud_task needs {task}")};
    if(!state.key) return {error:fail("cloud_no_key","No Gemini key saved. Add one in Rocky settings.")};
    if(!state.enabled) return {error:fail("cloud_off","Cloud brain is off. Turn it on in Rocky settings.")};
    if(busy) return {error:fail("cloud_busy","Cloud brain already running a task")};
    if(!runCommand) return {error:fail("cloud_unavailable","Cloud brain not wired to Rocky core")};
    const maxSteps=Math.min(MAX_STEPS,Math.max(1,Math.trunc(cmd.max_steps)||MAX_STEPS));
    busy=true; lastTaskAt=new Date().toISOString(); lastError=null;
    const job=newJob(maxSteps);
    // Deferred a tick: {async:true} returns before the first observe sets
    // core.busy, so the caller/poller is never blocked by the task itself.
    const promise=new Promise(res=>setImmediate(res)).then(()=>runTask(task,maxSteps,job)).then(r=>{
        job.result={...r,task_id:job.task_id};
        job.status=r.ok?"done":"error"; job.finished_at=new Date().toISOString();
        job.progress={...job.progress,last:job.progress.last||(r.ok?"done":r.code||"error")};
        return job.result; },
      e=>{ job.result={ok:false,action:"cloud_task",task_id:job.task_id,
          code:"cloud_error",error:"Cloud brain error"};
        job.status="error"; job.finished_at=new Date().toISOString(); lastError="cloud_error";
        emit({type:"cloud_task",status:"error",task_id:job.task_id,code:"cloud_error",at:job.finished_at});
        return job.result; });
    return {job,promise}; }
  async function runTask(task,maxSteps,job){
    const progress=(step,last)=>{ job.progress={step,max_steps:maxSteps,last:last??job.progress.last};
      emit({type:"cloud_task",status:"progress",task_id:job.task_id,
        progress:{...job.progress},step,max_steps:maxSteps,last:job.progress.last,
        at:new Date().toISOString()}); };
    emit({type:"cloud_task",status:"started",task_id:job.task_id,
      progress:{...job.progress},at:lastTaskAt});
    const history=[],signatures=[];
    let invalid=0,failures=0,note=null;
    const escalateNow=(reason,steps)=>{ lastError="cloud_escalated";
      const ask=escalate?escalate(`[cloud escalate] Task: ${task} | Reason: ${clean(reason,300)} | Steps done: ${steps}${history.length?` | ${history.slice(-3).join("; ")}`:""}`):null;
      emit({type:"cloud_task",status:"escalated",task_id:job.task_id,steps,progress:{...job.progress},at:new Date().toISOString()});
      log("cloud_task",false);
      return {ok:false,action:"cloud_task",code:"cloud_escalated",escalated:true,
        error:`Cloud stopped and asked Rock: ${clean(reason,200)}`,steps,ask_id:ask?.id||null,
        pending_asks:ask?.pending_asks??null}; };
    try{
      for(let step=1;step<=maxSteps;step++){
        progress(step,job.progress.last);
        const frame=await runCommand({action:"observe",light:true});
        if(!frame.ok) return escalateNow(`observe failed: ${clean(frame.error,120)}`,step-1);
        if(frame.sensitive) return escalateNow("sensitive window (password/banking/login) — cloud must not touch it",step-1);
        if(frame.paused) return escalateNow("Rocky paused (Harshith using laptop)",step-1);
        const reply=await gemini(frameParts(task,history,frame,note),{schema:true});
        note=null;
        if(reply.error){ emit({type:"cloud_task",status:"error",task_id:job.task_id,code:reply.error.code,steps:step-1,progress:{...job.progress},at:new Date().toISOString()});
          log("cloud_task",false); return {...reply.error,action:"cloud_task",steps:step-1}; }
        let parsed; try{ parsed=JSON.parse(reply.text); }catch{ parsed=null; }
        const v=parsed?validateAction(parsed):{error:"reply was not JSON"};
        if(v.error){ if(++invalid>=2) return escalateNow(`model gave invalid actions twice (${v.error})`,step-1);
          note=`Your last reply was invalid (${v.error}). Reply with one valid JSON action only.`; continue; }
        const a=v.action;
        if(a.action==="done"){ job.progress={step:step-1,max_steps:maxSteps,last:"done"};
          emit({type:"cloud_task",status:"done",task_id:job.task_id,steps:step-1,progress:{...job.progress},at:new Date().toISOString()});
          log("cloud_task",true);
          return {ok:true,action:"cloud_task",done:true,summary:a.summary,steps:step-1,model:state.model}; }
        if(a.action==="escalate") return escalateNow(a.reason,step-1);
        const risky=riskyReason(a);
        if(risky) return escalateNow(`${risky} needs Rock/Harshith, cloud will not do it`,step-1);
        const sig=JSON.stringify(a); signatures.push(sig);
        if(signatures.filter(s=>s===sig).length>=3)
          return escalateNow("looping on the same action",step-1);
        // Through core.run: Safe Loop frame, popup, sensitive, takeover and
        // approval gates all apply exactly as for Rock.
        const r=await runCommand(toCoreCommand(a,frame.frame_id));
        const desc=a.action==="type"?`type(${a.text.length} chars)`
          :a.action==="click"&&a.label?`click "${clean(a.label,60)}"`
          :`${a.action} ${clean(a.text||"",60)}`.trim();
        history.push(`${step}. ${desc} -> ${r.ok?"ok":`failed (${clean(r.code||r.error,80)})`}`);
        progress(step,history[history.length-1]);
        if(!r.ok){
          if(["not_approved","sensitive_blocked","takeover_paused"].includes(r.code))
            return escalateNow(`${desc} blocked by safety gate (${r.code})`,step);
          if(++failures>=3) return escalateNow(`actions keep failing (last: ${clean(r.code||r.error,80)})`,step);
          note=`Last action failed: ${clean(r.error,160)}. Try a different approach or escalate.`;
        }
      }
      return escalateNow(`not finished in ${maxSteps} steps`,maxSteps);
    }finally{ busy=false; }
  }
  async function handle(cmd){
    switch(cmd.action){
      case "cloud_status": return withStatus({ok:true,action:"cloud_status"});
      case "cloud_set_key": { // write-only: key is stored, never echoed back
        const key=String(cmd.key||"").trim();
        if(!/^[A-Za-z0-9._\-]{10,200}$/.test(key))
          return fail("bad_key_format","That does not look like a Gemini API key");
        if(cmd.model!=null&&!/^[a-z0-9.\-]{3,64}$/.test(cmd.model))
          return fail("bad_model","Model name invalid");
        state.key=key; if(cmd.model)state.model=cmd.model;
        try{ persist(); }catch{ state.key=null; return fail("cloud_storage","Could not save the key on this laptop"); }
        lastError=null; log("cloud_set_key",true);
        return withStatus({ok:true,action:"cloud_set_key",
          note:"Key saved on laptop only. Run cloud_test, then cloud_on."}); }
      case "cloud_on": {
        if(cmd.model!=null){ if(!/^[a-z0-9.\-]{3,64}$/.test(cmd.model)) return fail("bad_model","Model name invalid");
          state.model=cmd.model; }
        if(!state.key) return fail("cloud_no_key","Add a Gemini key first (cloud_set_key)");
        state.enabled=true; try{persist();}catch{state.enabled=false;return fail("cloud_storage","Could not save cloud setting");}
        return withStatus({ok:true,action:"cloud_on"}); }
      case "cloud_off":
        state.enabled=false; try{persist();}catch{return fail("cloud_storage","Could not save cloud setting");}
        return withStatus({ok:true,action:"cloud_off"});
      case "cloud_test": {
        if(!state.key) return fail("cloud_no_key","No Gemini key saved yet");
        const t0=Date.now();
        const r=await gemini([{text:'Reply with exactly: {"ok":true}'}],{maxTokens:64,system:"Connectivity test. Reply as asked."});
        if(r.error) return withStatus({...r.error,action:"cloud_test"});
        lastError=null;
        return withStatus({ok:true,action:"cloud_test",latency_ms:Date.now()-t0}); }
      case "cloud_set_enabled":
        return handle({action:cmd.enabled?"cloud_on":"cloud_off",model:cmd.model});
      case "cloud_task": { const started=startTask(cmd);
        if(started.error) return started.error;
        if(cmd.async===true) return {ok:true,action:"cloud_task",task_id:started.job.task_id,
          status:"running",progress:{...started.job.progress}};
        return started.promise; }
      case "cloud_task_status": return jobStatus(cmd.task_id);
      default: return fail("unsupported",`Unsupported cloud action: ${clean(cmd.action,40)}`);
    }
  }
  return {handle,status,validateAction};
}
module.exports={createCloudBrain,createFileStorage,validateAction,keepAliveFetch,DEFAULT_MODEL,MAX_STEPS};
