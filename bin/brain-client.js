// Example brain connector + live feed receiver. Any AI model can use this shape.
// Usage: ROCKY_URL=http://100.x.x.x:47615 ROCKY_TOKEN=... node bin/brain-client.js observe
//        ROCKY_URL=... ROCKY_TOKEN=... node bin/brain-client.js live          (writes live/state.json + latest.jpg)
//        ROCKY_URL=... ROCKY_TOKEN=... node bin/brain-client.js act '{"action":"click","x":1,"y":2}'
//        ROCKY_URL=... ROCKY_TOKEN=... node bin/brain-client.js cloud "<small task>"
//        ROCKY_URL=... ROCKY_TOKEN=... node bin/brain-client.js batch '[{"action":"key","text":"ctrl+l"},...]'
//        ROCKY_URL=... ROCKY_TOKEN=... ROCKY_LIVE_DIR=live node bin/brain-client.js serve
//          persistent daemon: stdin JSON lines {id,cmd} -> stdout {id,result}
//          lines, one keep-alive socket, optional live feed. This is the
//          client a long-lived brain should actually keep running.
// Live-feed-first: keep `live` running, then act() trusts its fresh frame
// instead of paying for a fresh observe/screenshot round-trip per action.
const fs=require("node:fs"),path=require("node:path"),http=require("node:http"),
  https=require("node:https"),net=require("node:net"),tls=require("node:tls"),zlib=require("node:zlib");

// One keep-alive agent reused for every command in this process: bursts of
// act/verify calls skip a fresh TCP handshake through the Tailscale tunnel.
// (One-shot CLI runs still benefit server-side; a long-lived brain importing
// this module benefits most.) Token is only ever sent as a header, never logged.
const agent=new http.Agent({keepAlive:true,keepAliveMsecs:1000,maxSockets:4,
  createConnection:(opts,cb)=>{ const s=net.connect(opts,()=>cb(null,s));
    s.setNoDelay(true); s.once("error",cb); return s; }});
const tlsAgent=new https.Agent({keepAlive:true,keepAliveMsecs:1000,maxSockets:4});

function config(opts={}){ return {
  base:String(opts.base||process.env.ROCKY_URL||"http://127.0.0.1:47615").replace(/\/+$/,""),
  proxy:opts.proxy??process.env.ROCKY_PROXY??null,
  token:opts.token!==undefined?opts.token:(process.env.ROCKY_TOKEN||"")}; }

// HTTP proxy CONNECT support (ROCKY_PROXY=http://user:pass@host:port or
// host:port). Parent brain reaches Tailscale Rocky only via egress proxy
// CONNECT (curl --proxy ...:3130); direct node connect is EPERM. Agents
// are cached per proxy+protocol and keep-alive, so serve mode reuses the
// tunnel socket for commands; MJPEG/events get their own long-lived one.
const proxyAgents=new Map();
function parseProxy(raw){ if(!raw)return null;
  const text=String(raw).trim(); if(!text)return null;
  const u=new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text)?text:"http://"+text);
  if(!/^https?:$/.test(u.protocol)) throw Error("ROCKY_PROXY must be http proxy");
  return {host:u.hostname,port:Number(u.port)||80,
    auth:u.username?Buffer.from(decodeURIComponent(u.username)+":"+
      decodeURIComponent(u.password)).toString("base64"):null}; }
function connectViaProxy(proxy,targetHost,targetPort,secure,cb){
  const sock=net.connect({host:proxy.host,port:proxy.port});
  let buf=Buffer.alloc(0),done=false;
  const fail=e=>{ if(done)return; done=true; sock.destroy(); cb(e); };
  sock.setNoDelay(true); sock.once("error",fail);
  sock.once("connect",()=>{ sock.write(
    `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n`+
    (proxy.auth?`Proxy-Authorization: Basic ${proxy.auth}\r\n`:"")+
    "Proxy-Connection: keep-alive\r\n\r\n"); });
  const onData=c=>{ buf=Buffer.concat([buf,c]);
    const end=buf.indexOf("\r\n\r\n"); if(end<0){ if(buf.length>16384)
      fail(Error("proxy CONNECT response too large")); return; }
    sock.removeListener("data",onData);
    const head=buf.slice(0,end).toString(),rest=buf.slice(end+4);
    const status=Number((head.match(/^HTTP\/\d\.\d\s+(\d+)/)||[])[1]);
    if(status!==200) return fail(Object.assign(
      Error(`proxy CONNECT failed: HTTP ${status||"?"}`),{code:"EPROXY"}));
    done=true; sock.removeListener("error",fail);
    if(rest.length)sock.unshift(rest);
    if(!secure)return cb(null,sock);
    const secureSock=tls.connect({socket:sock,servername:targetHost});
    secureSock.once("secureConnect",()=>cb(null,secureSock));
    secureSock.once("error",cb); };
  sock.on("data",onData); /* return undefined: agent must not write
     request bytes into socket before CONNECT completes */ }
function agentFor(url,proxyRaw){ const proxy=parseProxy(proxyRaw);
  if(!proxy)return url.protocol==="https:"?tlsAgent:agent;
  const key=`${proxy.host}:${proxy.port}:${proxy.auth||""}:${url.protocol}`;
  if(!proxyAgents.has(key)){ const Lib=url.protocol==="https:"?https:http;
    const a=new Lib.Agent({keepAlive:true,keepAliveMsecs:1000,maxSockets:4});
    // Agent constructor ignores createConnection option; assign override.
    a.createConnection=(opts,cb)=>connectViaProxy(proxy,opts.host,
      Number(opts.port)||(url.protocol==="https:"?443:80),
      url.protocol==="https:",cb);
    proxyAgents.set(key,a); }
  return proxyAgents.get(key); }
// Raw streaming GET (events/MJPEG) through same agent/proxy path.
function requestStream(pathname,opts={}){ const {base,token,proxy}=config(opts),
    url=new URL(base+pathname),lib=url.protocol==="https:"?https:http;
  return new Promise((resolve,reject)=>{ const req=lib.request(url,
    {method:"GET",agent:agentFor(url,proxy),
     headers:{authorization:`Bearer ${token}`,connection:"keep-alive"}},res=>{
      if(res.statusCode!==200){ res.resume(); return reject(Error(
        `Rocky stream failed: HTTP ${res.statusCode}`)); }
      res.cancel=()=>req.destroy(); resolve(res); });
    req.on("error",reject); req.end(); }); }

function requestJson(pathname,{method="POST",body,timeoutMs=60000,...opts}={}){
  const {base,token,proxy}=config(opts),url=new URL(base+pathname);
  const payload=body===undefined?null:Buffer.from(JSON.stringify(body));
  const lib=url.protocol==="https:"?https:http;
  return new Promise((resolve,reject)=>{
    const req=lib.request(url,{method,agent:agentFor(url,proxy),
      headers:{"content-type":"application/json",authorization:`Bearer ${token}`,
        "accept-encoding":"gzip",connection:"keep-alive",
        ...(payload?{"content-length":payload.length}:{})}},res=>{
      const chunks=[]; const src=res.headers["content-encoding"]==="gzip"
        ?res.pipe(zlib.createGunzip()):res;
      src.on("data",c=>chunks.push(c));
      src.on("error",reject);
      src.on("end",()=>{ const text=Buffer.concat(chunks).toString();
        try{ resolve(text?JSON.parse(text):{}); }
        catch{ reject(Error(`Rocky replied non-JSON (HTTP ${res.statusCode})`)); } });
    });
    // Socket inactivity cap: a hung tunnel must fail, not hang the brain.
    req.setTimeout(timeoutMs,()=>req.destroy(
      Object.assign(Error(`Rocky request timed out after ${timeoutMs}ms`),{code:"ETIMEDOUT"})));
    req.on("error",reject);
    if(payload)req.write(payload);
    req.end();
  });
}

async function command(cmd,opts={}){ return requestJson("/command",{body:cmd,...opts}); }

// Token must never reach logs/errors, even if a server/parse error echoes it.
function scrub(text,opts={}){ const {token}=config(opts);
  const s=String(text??""); return token?s.split(token).join("<token>"):s; }

// 1-20 commands, one round-trip: server runs them sequentially and returns
// {ok,results,completed,total}. stopOnError:true stops after first failure;
// default keeps going (a blocked entry does not abort the rest).
async function commands(list,opts={}){
  const {stopOnError,stop_on_error,timeoutMs=115000,...rest}=opts;
  return requestJson("/commands",{timeoutMs,...rest,body:{commands:list,
    ...((stopOnError??stop_on_error)?{stop_on_error:true}:{})}}); }

// Cloud small-brain task without holding one request open for minutes:
// start async, then poll cloud_task_status every 400ms on the same
// keep-alive agent/socket until done or timeoutMs (default 3min), and
// return the final result. If the start reply is already terminal (sync
// core, busy, escalated, error) it is returned as-is, no polling.
async function cloudTask(task,opts={}){
  const {timeoutMs=180000,pollMs=400,requestTimeoutMs=30000,max_steps,...rest}=opts;
  const deadline=Date.now()+timeoutMs;
  const start=await command({action:"cloud_task",task,async:true,
    ...(max_steps?{max_steps}:{})},{timeoutMs:requestTimeoutMs,...rest});
  const taskId=start&&(start.task_id??start.job_id??start.id);
  const running=!!start&&!start.done&&start.ok!==false&&
    (["running","pending","started","queued"].includes(start.status)||
     start.running===true||start.async===true||!!taskId);
  if(!running) return start;
  let last=start;
  for(;;){ const left=deadline-Date.now();
    if(left<=0) return {ok:false,action:"cloud_task",code:"cloud_task_timeout",
      error:`cloud_task not done within ${timeoutMs}ms`,
      ...(taskId?{task_id:taskId}:{}),last_status:last.status||null};
    await sleep(Math.min(pollMs,left));
    if(Date.now()>=deadline) continue; // top of loop returns the timeout
    last=await command({action:"cloud_task_status",
      ...(taskId?{task_id:taskId}:{})},
      {timeoutMs:Math.min(requestTimeoutMs,
        Math.max(1,deadline-Date.now())),...rest});
    const st=last&&last.status;
    if(!last||last.ok===false||last.done===true||
       ["done","completed","complete","error","failed","escalated"].includes(st)||
       (last.result&&!["running","pending","started","queued"].includes(st)))
      return last&&last.result&&typeof last.result==="object"
        ?{...last,...last.result}:last; } }

async function live(dir="live",opts={}){ fs.mkdirSync(dir,{recursive:true});
  const r=await requestStream("/events",opts);
  let buf="",lastHash=null,seq=0; for await(const chunk of r){ buf+=Buffer.from(chunk).toString();
    const parts=buf.split("\n\n"); buf=parts.pop();
    for(const p of parts){ if(!p.startsWith("data: "))continue; const e=JSON.parse(p.slice(6));
      if(e.type!=="frame")continue;
      const hash=e.screen_hash||e.frame_diff?.hash||null;
      const changed=!!hash&&hash!==lastHash; if(hash)lastHash=hash; seq++;
      if(e.sensitive){ try{fs.unlinkSync(path.join(dir,"latest.jpg"));}catch{} }
      else if(e.screen&&changed){ const tmp=path.join(dir,"latest.tmp");
        fs.writeFileSync(tmp,Buffer.from(e.screen.split(",")[1]||"","base64"),{mode:0o600}); fs.renameSync(tmp,path.join(dir,"latest.jpg")); }
      // state.json is act()'s source of truth: frame_id/foreground/popup/
      // sensitive + received_at always present, screen never duplicated here.
      fs.writeFileSync(path.join(dir,"state.json"),JSON.stringify({...e,screen:undefined,
        frame_id:e.frame_id??null,foreground:e.foreground??null,popup:e.popup??null,
        sensitive:!!e.sensitive,connected:true,received_at:new Date().toISOString(),
        feed_seq:seq,changed,screen_hash:hash,
        frame_bytes:e.frame_diff?.bytes??(e.screen?e.screen.length:0)},null,2),{mode:0o600}); } } }

// MJPEG video consumer: parse multipart JPEG push, keep only latest frame
// on disk (atomic rename), track fps/bytes/dropped. This is the fastest
// brain-consumable path: Rock reads latest.jpg per turn; no model ingests
// continuous video directly. maxFrames (tests) stops after N frames.
async function stream(dir="live",{maxFrames=0,durationMs=0,...opts}={}){ fs.mkdirSync(dir,{recursive:true});
  const crypto=require("node:crypto");
  const r=await requestStream("/stream.mjpg",opts);
  let buf=Buffer.alloc(0),frames=0,bytes=0,lastHash=null,changed=0;
  let lastFullFrame=null,lastDirtyBounds=null,timedOut=false;
  const t0=Date.now(),times=[];
  const timer=durationMs>0?setTimeout(()=>{timedOut=true;
    try{r.destroy();}catch{} },durationMs):null;
  const stats=()=>{ const ms=Math.max(1,Date.now()-t0);
    return {frames,changed,bytes,ms,
      fps:Math.round(frames/(ms/1000)*10)/10,
      full_frame:lastFullFrame,dirty_bounds:lastDirtyBounds}; };
  const handle=(headers,jpg)=>{ if(!/image\/jpeg/i.test(headers))return;
    frames++; bytes+=jpg.length; times.push(Date.now());
    while(times.length&&Date.now()-times[0]>5000)times.shift();
    const hash=crypto.createHash("sha256").update(jpg).digest("hex").slice(0,16);
    const isChanged=hash!==lastHash;
    const fullFrame=!/x-full-frame:\s*0/i.test(headers);
    const dirtyBounds=(/x-dirty-bounds:\s*(\{[^\r\n]*\})/i.exec(headers)||[])[1]||null;
    lastFullFrame=fullFrame;
    lastDirtyBounds=dirtyBounds?JSON.parse(dirtyBounds):null;
    if(isChanged){changed++;lastHash=hash;
      // Dirty crop cannot composite without JPEG decode: keep latest.jpg as
      // last FULL frame, dirty crop separate with bounds for brain mapping.
      const name=fullFrame?"latest.jpg":"latest-dirty.jpg";
      const tmp=path.join(dir,name+".tmp");
      fs.writeFileSync(tmp,jpg,{mode:0o600}); fs.renameSync(tmp,path.join(dir,name)); }
    // Buffered bursts can share one timestamp: span 0 gave Infinity,
    // which JSON writes as null (fps read back as 0). Floor span at
    // 100ms so burst fps stays finite; CLI fps uses frames/elapsed.
    const spanMs=times.length>1?Math.max(100,times[times.length-1]-times[0]):0;
    const fps=spanMs?Math.round((times.length-1)/(spanMs/1000)*10)/10:0;
    fs.writeFileSync(path.join(dir,"stream-state.json"),JSON.stringify({
      connected:true,transport:"mjpeg",frames,changed,bytes,fps,full_frame:fullFrame,
      dirty_bounds:dirtyBounds?JSON.parse(dirtyBounds):null,
      frame_id:(/x-frame-id:\s*(\S+)/i.exec(headers)||[])[1]||null,
      screen_hash:hash,received_at:new Date().toISOString()},null,2),{mode:0o600}); };
  try{ for await(const chunk of r){ buf=Buffer.concat([buf,Buffer.from(chunk)]);
    for(;;){ const headEnd=buf.indexOf("\r\n\r\n"); if(headEnd<0)break;
      const headers=buf.slice(0,headEnd).toString();
      const len=Number((/content-length:\s*(\d+)/i.exec(headers)||[])[1]);
      if(!Number.isFinite(len)){ buf=buf.slice(headEnd+4); continue; }
      if(buf.length<headEnd+4+len)break;
      handle(headers,buf.slice(headEnd+4,headEnd+4+len));
      buf=buf.slice(headEnd+4+len);
      if(maxFrames&&frames>=maxFrames){ try{r.destroy();}catch{}
        return stats(); } } } }
  catch(e){ if(!timedOut)throw e; }
  finally{ if(timer)clearTimeout(timer); }
  return stats(); }

// Measure MJPEG fps for secs, then stop stream cleanly (no hanging
// socket/agent). fps = frames / actual elapsed, never state-file fps.
async function measureFps(dir="live",secs=5,opts={}){
  const s=Math.min(30,Math.max(1,Number(secs)||5));
  const st=await stream(dir,{durationMs:s*1000,...opts});
  return {measure_s:s,fps:st.fps,frames:st.frames,changed:st.changed,
    bytes:st.bytes,full_frame:st.full_frame,dirty_bounds:st.dirty_bounds,
    elapsed_ms:st.ms,proxy:!!(opts.proxy??process.env.ROCKY_PROXY)}; }

function readState(dir){ try{
    const s=JSON.parse(fs.readFileSync(path.join(dir,"state.json"),"utf8"));
    return s&&typeof s==="object"&&!Array.isArray(s)?s:null;
  }catch{ return null; } }

const sleep=ms=>new Promise(r=>setTimeout(r,ms));

// Live-feed-first action: trust the running feed's frame when it is fresh and
// safe, POST with frame_id + verify:"feed", then wait for the feed to publish
// the post-action frame. Returns {result,frame,frame_changed} on success, or
// {ok:false,code:"needs_observe",reason,frame} when the feed cannot be
// trusted (stale/sensitive/popup/no frame) — caller then observes properly.
// timeoutMs caps the wait for the next frame (default 3s, poll 50ms);
// requestTimeoutMs caps the POST itself.
async function act(cmd,{dir="live",timeoutMs=3000,freshnessMs=5000,pollMs=50,
    requestTimeoutMs=30000,...opts}={}){
  if(!cmd||typeof cmd!=="object"||Array.isArray(cmd))
    return {ok:false,code:"needs_observe",reason:"bad_command",frame:null};
  const before=readState(dir);
  const need=reason=>({ok:false,code:"needs_observe",reason,frame:before});
  if(!before||!before.frame_id) return need("no_frame");
  const at=Date.parse(before.received_at||"");
  if(!Number.isFinite(at)||Date.now()-at>freshnessMs||Date.now()-at<-1000)
    return need("stale");
  if(before.sensitive) return need("sensitive");
  // Same popup exceptions the server core enforces: click its button by
  // label, or press Escape. Anything else must observe first.
  if(before.popup&&!(cmd.action==="key"&&/escape/i.test(cmd.text||""))&&
      !(cmd.action==="click"&&cmd.label))
    return need("popup");
  const result=await command({...cmd,frame_id:before.frame_id,verify:"feed"},
    {timeoutMs:requestTimeoutMs,...opts});
  const deadline=Date.now()+timeoutMs;
  let frame=before;
  for(;;){ const s=readState(dir);
    if(s&&(s.frame_id!==before.frame_id||Date.parse(s.received_at||"")>at)){
      frame=s; return {result,frame,frame_changed:true}; }
    if(s)frame=s;
    if(Date.now()>=deadline)
      return {result,frame,frame_changed:false,timed_out:true};
    await sleep(Math.min(pollMs,Math.max(1,deadline-Date.now()))); }
}

// Fast draw: observe ONCE (or reuse fresh live frame), then ONE draw_lines
// request for every stroke, end screenshot in that same reply. No per-line
// screenshot/travel. End image saved to <liveDir>/end.jpg when possible;
// base64 is not echoed back through serve stdout.
async function draw(lines,{dir=process.env.ROCKY_LIVE_DIR||"live",freshnessMs=5000,...opts}={}){
  const t0=Date.now(); let trips=0,frameId=null,observed=false;
  const st=readState(dir),at=Date.parse(st?.received_at||"");
  if(st?.frame_id&&!st.sensitive&&!st.popup&&Number.isFinite(at)&&Date.now()-at<=freshnessMs)
    frameId=st.frame_id;
  else{ const o=await command({action:"observe",light:true},opts); trips++; observed=true;
    if(!o.ok)return {...o,round_trips:trips,client_timing_ms:Date.now()-t0};
    frameId=o.frame_id; }
  const r=await command({action:"draw_lines",frame_id:frameId,lines,verify:"light"},opts); trips++;
  let screenPath=null;
  if(r.screen){ try{ fs.mkdirSync(dir,{recursive:true});
      screenPath=path.join(dir,"end.jpg");
      fs.writeFileSync(screenPath,Buffer.from(r.screen.split(",")[1]||"","base64"),{mode:0o600});
    }catch{ screenPath=null; } }
  const {screen,...rest}=r;
  return {...rest,round_trips:trips,observed_first:observed,
    client_timing_ms:Date.now()-t0,...(screenPath?{screen_path:screenPath}:{})}; }

// One serve-mode cmd -> result. cmd shapes: {action,...} plain command,
// {commands:[...],stop_on_error} one-RTT sequence, {batch:[steps]} core
// batch one RTT, {cloud_task:"..."} / {action:"cloud_task",task} async +
// poll to final (async:true keeps the raw start reply), {act:{...}}
// live-feed-first act, or a bare action string like "observe".
async function dispatch(cmd,opts={}){
  if(typeof cmd==="string") cmd={action:cmd};
  if(!cmd||typeof cmd!=="object"||Array.isArray(cmd))
    return {ok:false,code:"bad_command",error:"cmd object required"};
  if(Array.isArray(cmd.commands))
    return commands(cmd.commands,{stop_on_error:cmd.stop_on_error,...opts});
  if(cmd.cloud_task!==undefined||cmd.cloud!==undefined)
    return cloudTask(cmd.cloud_task??cmd.cloud,{max_steps:cmd.max_steps,...opts});
  if(Array.isArray(cmd.batch))
    return command({action:"batch",steps:cmd.batch},opts);
  if(Array.isArray(cmd.draw_lines)&&cmd.action===undefined)
    return draw(cmd.draw_lines,{dir:cmd.dir||process.env.ROCKY_LIVE_DIR||"live",...opts});
  if(Array.isArray(cmd.draw))
    return draw(cmd.draw,{dir:cmd.dir||process.env.ROCKY_LIVE_DIR||"live",...opts});
  if(cmd.act&&typeof cmd.act==="object")
    return act(cmd.act,{dir:cmd.dir||process.env.ROCKY_LIVE_DIR||"live",...opts});
  if(cmd.action==="cloud_task"&&cmd.async!==true)
    return cloudTask(cmd.task??cmd.text,{max_steps:cmd.max_steps,...opts});
  return command(cmd,opts); }

// Persistent client: stdin JSON lines {id,cmd} -> stdout {id,result} lines.
// Requests run sequentially on the shared keep-alive agent (one socket,
// order preserved, core busy semantics intact); a bad line or failed
// command is one error result line, never a crash. If ROCKY_LIVE_DIR is
// set the live feed runs alongside (reconnecting, files only, stdout stays
// pure protocol). Resolves after stdin ends and queued lines finish.
function serve({input=process.stdin,output=process.stdout,
    liveDir=process.env.ROCKY_LIVE_DIR,...opts}={}){
  if(liveDir&&process.env.ROCKY_MJPEG==="1"){ let warned=false;
    (async()=>{ for(;;){ try{ await stream(liveDir,opts); }
        catch(e){ if(!warned){ warned=true;
          console.error("mjpeg stream: "+scrub(e.message,opts)+" (retrying)"); } }
        await sleep(3000); } })(); }
  if(liveDir){ let warned=false;
    (async()=>{ for(;;){ try{ await live(liveDir,opts); }
        catch(e){ if(!warned){ warned=true;
          console.error("live feed: "+scrub(e.message,opts)+" (retrying)"); } }
        await sleep(5000); } })(); }
  const rl=require("node:readline").createInterface({input,terminal:false});
  let chain=Promise.resolve();
  const emit=(id,result)=>output.write(JSON.stringify({id,result})+"\n");
  rl.on("line",line=>{ if(!line.trim())return;
    chain=chain.then(async()=>{ let msg;
      try{ msg=JSON.parse(line); }
      catch{ return emit(null,{ok:false,code:"bad_json",
        error:"line is not JSON"}); }
      const id=msg&&typeof msg==="object"?(msg.id??null):null;
      // {id,cmd} is the protocol; a bare {id,action,...} also works.
      const cmd=msg&&typeof msg==="object"&&"cmd" in msg?msg.cmd
        :msg&&typeof msg==="object"
          ?Object.fromEntries(Object.entries(msg).filter(([k])=>k!=="id"))
          :msg;
      try{ const t0=Date.now(),r=await dispatch(cmd,opts);
        emit(id,r&&typeof r==="object"?{...r,client_timing_ms:r.client_timing_ms??Date.now()-t0}:r); }
      catch(e){ emit(id,{ok:false,code:e.code||"client_error",
        error:scrub(e.message||e,opts)}); } }); });
  return new Promise(resolve=>rl.on("close",()=>chain.then(resolve))); }

if(require.main===module){ const a=process.argv[2]||"observe";
  const strip=r=>JSON.stringify(r,(k,v)=>k==="screen"&&v?"<image>":v,2);
  const print=r=>console.log(strip(r));
  (async()=>{
    if(a==="live") return live(process.env.ROCKY_LIVE_DIR||"live");
    if(a==="stream") return stream(process.env.ROCKY_LIVE_DIR||"live");
    if(a==="fps"){ print(await measureFps(
        process.env.ROCKY_LIVE_DIR||"live",process.argv[3]));
      // Keep-alive agents would hold process open; exit explicitly.
      process.exit(0); }
    if(a==="serve"){ await serve(); process.exit(0); }
    if(a==="cloud"){ const task=process.argv.slice(3).join(" ").trim();
      if(!task) throw Error('usage: cloud "<task>"');
      return print(await cloudTask(task)); }
    if(a==="batch"){ const steps=JSON.parse(process.argv[3]||"[]");
      return print(await command({action:"batch",
        steps:Array.isArray(steps)?steps:steps.steps})); }
    if(a==="draw"){ const lines=JSON.parse(process.argv[3]||"[]");
      return print(await draw(Array.isArray(lines)?lines:lines.lines)); }
    if(a==="act") return print(await act(JSON.parse(process.argv[3]||"{}"),
      {dir:process.env.ROCKY_LIVE_DIR||"live"}));
    return print(await command({action:a}));
  })().catch(e=>{ console.error(scrub(e.message)); process.exit(1); }); }
module.exports={command,commands,cloudTask,serve,live,stream,measureFps,act,draw,readState,dispatch,
  agent,tlsAgent,requestJson,parseProxy,agentFor,requestStream,proxyAgents};
