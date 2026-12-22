// Rocky server: pair any AI brain. Tailscale or loopback only, never public/LAN.
const http=require("node:http"),os=require("node:os"),fs=require("node:fs"),path=require("node:path"),crypto=require("node:crypto"),zlib=require("node:zlib");
function allowedHost(h){
  if(h==="127.0.0.1"||h==="localhost")return"127.0.0.1";
  // strict dotted IPv4 only: a hostname like 100.64.1.1.evil.com must never
  // reach listen(), where DNS could resolve it to a LAN/public address.
  const m=/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(h||""));
  if(!m)return null;
  const p=m.slice(1).map(Number);
  if(p.some(n=>n>255))return null;
  return p[0]===100&&p[1]>=64&&p[1]<=127?p.join("."):null;
}
function bindHost(env=process.env){
  if(env.ROCKY_HOST){ const h=allowedHost(env.ROCKY_HOST);
    if(h)return h;
    throw Error("ROCKY_HOST must be loopback or Tailscale 100.64.0.0/10"); }
  for(const list of Object.values(os.networkInterfaces()))
    for(const n of list||[]) if(n.family==="IPv4"&&!n.internal){
      const h=allowedHost(n.address); if(h&&h!=="127.0.0.1")return h; }
  return "127.0.0.1";
}
function createServer({core,approvePair=async()=>false,dataDir,port=47615,host}={}){
  const file=dataDir?path.join(dataDir,"rocky-authorized.json"):null;
  let hashes=new Set();
  try{ if(file){const v=JSON.parse(fs.readFileSync(file,"utf8"));
    if(Array.isArray(v))hashes=new Set(v.filter(x=>/^[0-9a-f]{64}$/.test(x)));} }catch{}
  const save=()=>{ if(file){fs.mkdirSync(dataDir,{recursive:true});
    const tmp=file+".tmp"; fs.writeFileSync(tmp,JSON.stringify([...hashes]),{mode:0o600});
    fs.renameSync(tmp,file);} };
  const hash=t=>crypto.createHash("sha256").update(t).digest("hex");
  const authed=req=>{ const m=/^Bearer\s+(\S{1,256})$/i.exec(req.headers.authorization||"");
    return !!m&&hashes.has(hash(m[1])); };
  let pairPending=false,lastPair=0,sseClients=0;
  // gzip only big bodies (screen base64 JSON) and only if the client asked:
  // small replies (health/errors/token) stay plain, no compression oracle games.
  const wantsGzip=h=>String(h||"").split(",").some(p=>{const[t,...ps]=p.trim().split(";");
    return (t==="gzip"||t==="*")&&!ps.some(x=>/^\s*q\s*=\s*0(\.0*)?\s*$/.test(x));});
  const send=(res,code,obj)=>{if(res.writableEnded||res.destroyed)return;
    const b=Buffer.from(JSON.stringify(obj));
    const head={"content-type":"application/json","cache-control":"no-store"};
    if(b.length>16384&&wantsGzip(res.req&&res.req.headers["accept-encoding"])){
      // async: never block the event loop compressing a screenshot
      zlib.gzip(b,{level:5},(e,gz)=>{ if(res.writableEnded||res.destroyed)return;
        if(e){res.writeHead(code,{...head,"content-length":b.length});return res.end(b);}
        res.writeHead(code,{...head,"content-encoding":"gzip",vary:"Accept-Encoding","content-length":gz.length});
        res.end(gz); });
      return; }
    res.writeHead(code,{...head,"content-length":b.length});res.end(b);};
  const server=http.createServer(async(req,res)=>{
    try{
      if(req.headers.origin) return send(res,403,{ok:false,error:"Browser origin blocked"});
      const hostHdr=String(req.headers.host||"").replace(/:\d+$/,"").replace(/^\[(.*)\]$/,"$1");
      if(hostHdr&&!allowedHost(hostHdr)) return send(res,403,{ok:false,error:"Bad Host"});
      const url=new URL(req.url,"http://rocky");
      if(req.method==="GET"&&url.pathname==="/health")
        return send(res,200,{ok:true,service:"rocky",model:"eyes+hands, brain connects outside",busy:core.busy,paused:core.paused,paired:hashes.size>0});
      // Fast path: GET/HEAD with no body headers never touch the body stream
      // (/health already returned above; /asks and /events land here).
      // A GET that does declare a body is still drained+checked, so unread
      // bytes can never poison the next request on a keep-alive socket.
      const noBody=(req.method==="GET"||req.method==="HEAD")&&
        !req.headers["transfer-encoding"]&&!(Number(req.headers["content-length"])>0);
      let body="",bytes=0;
      if(!noBody) for await(const c of req){bytes+=c.length; if(bytes>1e6)return send(res,413,{ok:false,error:"body too large"}); body+=c;}
      let json={}; try{ json=body?JSON.parse(body):{}; }
      catch{ return send(res,400,{ok:false,error:"Bad JSON"}); }
      if(!json||typeof json!=="object"||Array.isArray(json)) return send(res,400,{ok:false,error:"JSON object required"});
      if(req.method==="POST"&&url.pathname==="/pair"){
        // cooldown always, paired or not: otherwise anyone on the tailnet can
        // spam approval dialogs until Harshith clicks Allow to stop them.
        if(pairPending||Date.now()-lastPair<30000) return send(res,429,{ok:false,error:"Pairing cooldown"});
        pairPending=true; lastPair=Date.now();
        try{ const name=String(json.name||"AI brain").replace(/[\u0000-\u001f\u007f]/g," ").trim().slice(0,40)||"AI brain";
          let pairTimer; const approved=await Promise.race([approvePair(name,req.socket.remoteAddress),
            new Promise(r=>{pairTimer=setTimeout(()=>r(false),60000);})]).finally(()=>clearTimeout(pairTimer));
          if(!approved) return send(res,403,{ok:false,error:"Pairing denied on laptop"});
          const token=crypto.randomBytes(32).toString("hex"); hashes.add(hash(token));
          try{ save(); }catch(e){ hashes.delete(hash(token)); throw e; }
          return send(res,200,{ok:true,token,note:"Store privately. Revoke: delete rocky-authorized.json + restart Rocky."});
        } finally{pairPending=false;} }
      if(!authed(req)) return send(res,401,{ok:false,error:"Unauthorized: pair first"});
      if(req.method==="GET"&&url.pathname==="/events"){
        if(sseClients>=5) return send(res,429,{ok:false,error:"Too many event streams"});
        sseClients++;
        res.writeHead(200,{"content-type":"text/event-stream","cache-control":"no-cache",connection:"keep-alive"});
        res.flushHeaders(); req.socket.setTimeout(0);
        // Slim frame events: windows/elements lists are travel tax per frame.
        const write=e=>{ const out=e&&e.type==="frame"?{type:"frame",frame_id:e.frame_id,
            frame_source:e.frame_source,at:e.at,foreground:e.foreground,popup:e.popup,
            sensitive:e.sensitive,paused:e.paused,screen:e.screen,screen_hash:e.screen_hash,
            frame_diff:e.frame_diff,annotation:e.annotation,ram_percent:e.ram_percent}:e;
          try{if(!res.write(`data: ${JSON.stringify(out)}\n\n`))res.destroy();}catch{}};
        const off=core.onEvent(write);
        // Hello + replay queued asks so a brain connecting late still gets them.
        write({type:"hello",service:"rocky",paused:core.paused,pending_asks:core.pendingAsks?core.pendingAsks().length:0,feed:{interval_ms:125,changed_only:true,slim:true,mjpeg:"/stream.mjpg"}});
        for(const a of (core.pendingAsks?core.pendingAsks():[])) write({type:"ask",...a,replayed:true});
        const hb=setInterval(()=>{try{res.write(": ping\n\n");}catch{}},25000);
        let cleaned=false; const cleanup=()=>{if(cleaned)return;cleaned=true;
          off();clearInterval(hb);sseClients=Math.max(0,sseClients-1);};
        req.on("close",cleanup); res.on("close",cleanup); return; }
      if(req.method==="GET"&&url.pathname==="/stream.mjpg"){
        // Real pushed video: MJPEG (multipart JPEG). Any browser/<img> can
        // play it; brain-client stream parses it to latest.jpg + fps state.
        // Auth same as /events. Slow consumer: drop frames, never queue.
        if(sseClients>=5) return send(res,429,{ok:false,error:"Too many event streams"});
        sseClients++;
        const boundary="rockyframe";
        res.writeHead(200,{"content-type":`multipart/x-mixed-replace; boundary=${boundary}`,
          "cache-control":"no-cache",connection:"keep-alive","x-accel-buffering":"no"});
        res.flushHeaders(); req.socket.setTimeout(0); req.socket.setNoDelay?.(true);
        let dropped=0;
        const write=e=>{ if(!e||e.type!=="frame"||e.sensitive||!e.screen)return;
          if(res.writableLength>262144){dropped++;return;} // drop, stay live
          const jpg=Buffer.from(String(e.screen).split(",")[1]||"","base64");
          if(!jpg.length)return;
          const fd=e.frame_diff||{};
          try{res.write(`--${boundary}\r\ncontent-type: image/jpeg\r\ncontent-length: ${jpg.length}\r\nx-frame-id: ${e.frame_id||""}\r\nx-screen-hash: ${e.screen_hash||""}\r\nx-dropped: ${dropped}\r\nx-full-frame: ${fd.full_frame===false?0:1}\r\nx-dirty-bounds: ${fd.dirty_bounds?JSON.stringify(fd.dirty_bounds):""}\r\nx-dirty-ratio: ${fd.dirty_ratio??""}\r\n\r\n`);
            res.write(jpg); res.write("\r\n");}catch{} };
        const off=core.onEvent(write);
        core.kickFeed?.();
        const hb=setInterval(()=>{try{res.write(`--${boundary}\r\ncontent-type: text/plain\r\ncontent-length: 4\r\n\r\nping\r\n`);}catch{}},25000);
        let cleaned=false; const cleanup=()=>{if(cleaned)return;cleaned=true;
          off();clearInterval(hb);sseClients=Math.max(0,sseClients-1);};
        req.on("close",cleanup); res.on("close",cleanup); return; }
      if(req.method==="GET"&&url.pathname==="/stream.h264")
        return send(res,501,{ok:false,code:"h264_unsupported",supported:false,
          fallback:"/stream.mjpg",
          reason:"No H264 encoder bundled (would need native/ffmpeg or untested WebCodecs renderer capture on 4GB laptop); brain cannot decode H264 anyway. MJPEG + dirty-rect is the live path."});
      if(req.method==="GET"&&url.pathname==="/asks")
        return send(res,200,{ok:true,asks:core.pendingAsks?core.pendingAsks():[],
          pending_asks:core.pendingAsks?core.pendingAsks().length:0});
      if(req.method==="POST"&&url.pathname==="/asks/ack"){
        const ids=Array.isArray(json.ids)?json.ids.slice(0,50):json.id?[json.id]:[];
        if(!ids.length||ids.some(x=>typeof x!=="string"||x.length>100))
          return send(res,400,{ok:false,error:"id or ids[] required"});
        return send(res,200,core.ackAsks(ids)); }
      // Trust boundary shared by /command and /commands: brain must never
      // spoof UI source (resume guard), incl. inside batch/workflow steps;
      // cloud settings/key are laptop-UI only, never brain-settable.
      const UI_ONLY=["cloud_set_key","cloud_test","cloud_on","cloud_off","cloud_set_enabled"];
      const prepare=cmd=>{ delete cmd.source; delete cmd.user_resume;
        if(Array.isArray(cmd.steps)) for(const st of cmd.steps)
          if(st&&typeof st==="object"){ delete st.source; delete st.user_resume; } };
      const uiOnly=action=>({ok:false,action:action||null,code:"ui_only",
        error:"Cloud settings can only be changed on the laptop"});
      if(req.method==="POST"&&url.pathname==="/command"){
        prepare(json);
        if(UI_ONLY.includes(json.action)) return send(res,403,uiOnly(json.action));
        return send(res,200,await core.run(json)); }
      if(req.method==="POST"&&url.pathname==="/commands"){
        // One round-trip for a short sequence (travel/tunnel latency): run
        // 1-20 commands sequentially server-side, same auth + trust boundary
        // per command. Body cap stays 1e6: commands are small, screenshots
        // only ever travel in replies. A blocked/failed command is a result
        // entry, not an HTTP error, and does not abort the rest unless
        // stop_on_error:true. completed = commands that returned ok:true.
        const list=json.commands;
        if(!Array.isArray(list)||list.length<1||list.length>20)
          return send(res,400,{ok:false,error:"commands 1-20 required"});
        const results=[];
        for(const cmd of list){
          let r;
          if(!cmd||typeof cmd!=="object"||Array.isArray(cmd))
            r={ok:false,code:"bad_command",error:"command object required"};
          else{ prepare(cmd);
            if(UI_ONLY.includes(cmd.action)) r=uiOnly(cmd.action);
            else try{ r=await core.run(cmd); }
              catch{ r={ok:false,code:"internal_error",error:"internal error"}; } }
          results.push(r);
          if(json.stop_on_error===true&&(!r||r.ok===false)) break; }
        const completed=results.filter(r=>r&&r.ok===true).length;
        return send(res,200,{ok:completed===list.length,results,completed,
          total:list.length}); }
      return send(res,404,{ok:false,error:"Not found"});
    }catch(e){ return send(res,500,{ok:false,error:"internal error"}); } // no paths/stacks to callers
  });
  // Keep-alive: brain calls come in bursts (act -> verify -> act); reusing the
  // socket skips a fresh TCP handshake through the Tailscale tunnel each time.
  // headersTimeout must exceed keepAliveTimeout or Node kills idle sockets
  // early; requestTimeout still caps a whole slow request.
  server.keepAliveTimeout=30000; server.headersTimeout=35000;
  server.requestTimeout=120000; server.timeout=120000;
  // Small JSON replies must not wait on Nagle/delayed-ACK through the tunnel.
  server.on("connection",s=>{try{s.setNoDelay(true);}catch{}});
  return {server,paired:()=>hashes.size>0,brainLive:()=>sseClients>0,sseClients:()=>sseClients,listen:()=>new Promise((r,j)=>{
      const h=host?allowedHost(host):bindHost();
      if(!h)return j(Error("host must be loopback or Tailscale 100.64.0.0/10"));
      server.once("error",j);
      server.listen(port,h,()=>r(server.address()));}),
    close:()=>new Promise(r=>{server.closeAllConnections?.();server.close(r);})};
}
module.exports={createServer,bindHost,allowedHost};
