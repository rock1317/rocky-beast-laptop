// Speed swarm C: keep-alive, TCP_NODELAY config, gzip big JSON, brain-client
// keep-alive agent + live-feed-first act(). Auth/origin behaviour unchanged.
const test=require("node:test"),assert=require("node:assert"),http=require("node:http"),
  fs=require("node:fs"),os=require("node:os"),path=require("node:path"),
  zlib=require("node:zlib"),{execFile}=require("node:child_process");
const {createServer}=require("../src/server");
const brain=require("../bin/brain-client");

let srv,base,token,connections=0,feedDir=null,feedSeq=100;
const core={busy:false,paused:false,onEvent:()=>()=>{},pendingAsks:()=>[],
  run:async cmd=>{
    if(feedDir){ const dir=feedDir;
      setTimeout(()=>fs.writeFileSync(path.join(dir,"state.json"),JSON.stringify(
        {frame_id:`f${++feedSeq}`,foreground:{app:"brave"},popup:null,sensitive:false,
         connected:true,received_at:new Date().toISOString()})),60); }
    return {ok:true,action:cmd.action,frame_id:cmd.frame_id||null,
      verify:cmd.verify||null,
      screen:cmd.big?"data:image/jpeg;base64,"+"A".repeat(80000):null}; }};

test.before(async()=>{
  srv=createServer({core,port:0,host:"127.0.0.1",approvePair:async()=>true});
  srv.server.on("connection",()=>connections++);
  const addr=await srv.listen(); base=`http://127.0.0.1:${addr.port}`;
  const r=await fetch(base+"/pair",{method:"POST",
    headers:{"content-type":"application/json"},body:JSON.stringify({name:"test"})});
  token=(await r.json()).token; assert.ok(token);
});
test.after(async()=>{ brain.agent.destroy(); brain.tlsAgent.destroy(); await srv.close(); });

function raw(pathname,{method="GET",headers={},body,agent}={}){
  return new Promise((resolve,reject)=>{
    const req=http.request(base+pathname,{method,agent,
      headers:{authorization:`Bearer ${token}`,...headers}},res=>{
      const chunks=[]; res.on("data",c=>chunks.push(c));
      res.on("end",()=>resolve({status:res.statusCode,headers:res.headers,
        buf:Buffer.concat(chunks)})); });
    req.on("error",reject);
    if(body)req.write(body);
    req.end(); });
}
const post=(obj,headers={})=>raw("/command",{method:"POST",
  headers:{"content-type":"application/json",...headers},body:JSON.stringify(obj)});

test("gzip: big JSON gzipped only when accepted, roundtrip exact",async()=>{
  const gz=await post({action:"observe",big:true},{"accept-encoding":"gzip"});
  assert.equal(gz.headers["content-encoding"],"gzip");
  assert.match(gz.headers.vary||"",/Accept-Encoding/);
  const plain=zlib.gunzipSync(gz.buf).toString();
  assert.equal(JSON.parse(plain).screen.length,80023);
  assert.ok(gz.buf.length<plain.length/4,`gz ${gz.buf.length} vs plain ${plain.length}`);

  const noHdr=await post({action:"observe",big:true});
  assert.equal(noHdr.headers["content-encoding"],undefined);
  assert.equal(JSON.parse(noHdr.buf.toString()).screen.length,80023);

  const refused=await post({action:"observe",big:true},{"accept-encoding":"gzip;q=0"});
  assert.equal(refused.headers["content-encoding"],undefined);

  const small=await raw("/health",{"accept-encoding":"gzip"});
  assert.equal(small.headers["content-encoding"],undefined); // <16KB stays plain
  assert.equal(JSON.parse(small.buf.toString()).ok,true);
});

test("keep-alive: config sane, socket reused across requests",async()=>{
  assert.equal(srv.server.keepAliveTimeout,30000);
  assert.ok(srv.server.headersTimeout>srv.server.keepAliveTimeout);
  const agent=new http.Agent({keepAlive:true,maxSockets:1});
  const before=connections;
  const a=await raw("/health",{agent}),b=await raw("/health",{agent});
  assert.equal(a.status,200); assert.equal(b.status,200);
  assert.match(a.headers.connection||"",/keep-alive/i);
  assert.equal(connections-before,1,"second request must reuse the socket");
  agent.destroy();
});

test("security unchanged: origin blocked, unauthenticated command 401",async()=>{
  const o=await raw("/health",{headers:{origin:"http://evil.example"}});
  assert.equal(o.status,403);
  const u=await new Promise((resolve,reject)=>{
    const req=http.request(base+"/command",{method:"POST"},res=>{
      res.resume(); res.on("end",()=>resolve(res.statusCode)); });
    req.on("error",reject); req.end("{}"); });
  assert.equal(u,401);
});

test("brain-client: keep-alive agent, command() reuses socket + gunzips",async()=>{
  assert.equal(brain.agent.options.keepAlive,true);
  assert.equal(brain.tlsAgent.options.keepAlive,true);
  const before=connections;
  const r1=await brain.command({action:"observe",big:true},{base,token});
  assert.equal(r1.screen.length,80023); // gzip response decoded transparently
  const r2=await brain.command({action:"observe"},{base,token});
  assert.equal(r2.ok,true);
  assert.equal(connections-before,1,"agent must reuse one connection");
});

function stateDir(state){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"rocky-live-"));
  if(state)fs.writeFileSync(path.join(dir,"state.json"),JSON.stringify(state));
  return dir;
}
const fresh=(over={})=>({frame_id:"f1",foreground:{app:"brave"},popup:null,
  sensitive:false,connected:true,received_at:new Date().toISOString(),...over});

test("act: fresh feed frame injected, waits for next frame",async()=>{
  const dir=stateDir(fresh()); feedDir=dir;
  try{
    const out=await brain.act({action:"click",x:1,y:2},{dir,base,token,timeoutMs:2000});
    assert.equal(out.result.ok,true);
    assert.equal(out.result.frame_id,"f1");       // injected from feed
    assert.equal(out.result.verify,"feed");
    assert.equal(out.frame_changed,true);
    assert.notEqual(out.frame.frame_id,"f1");     // post-action frame
  }finally{ feedDir=null; }
});

test("act: stale/sensitive/popup/no-frame -> needs_observe, no POST",async()=>{
  const stale=await brain.act({action:"click",x:1,y:2},
    {dir:stateDir(fresh({received_at:new Date(Date.now()-10000).toISOString()})),
     base,token});
  assert.deepEqual([stale.ok,stale.code,stale.reason],[false,"needs_observe","stale"]);

  const sens=await brain.act({action:"click",x:1,y:2},
    {dir:stateDir(fresh({sensitive:true})),base,token});
  assert.equal(sens.reason,"sensitive");

  const pop=await brain.act({action:"click",x:1,y:2},
    {dir:stateDir(fresh({popup:{title:"Allow?"}})),base,token});
  assert.equal(pop.reason,"popup");

  const none=await brain.act({action:"click",x:1,y:2},
    {dir:stateDir(null),base,token});
  assert.equal(none.reason,"no_frame");
});

test("act: popup exceptions (label click, Escape) go through",async()=>{
  const dir=stateDir(fresh({popup:{title:"Allow?"}}));
  const byLabel=await brain.act({action:"click",label:"Allow"},
    {dir,base,token,timeoutMs:150});
  assert.equal(byLabel.result.ok,true);
  assert.equal(byLabel.frame_changed,false); // no feed writer in this test
  assert.equal(byLabel.timed_out,true);

  const esc=await brain.act({action:"key",text:"Escape"},
    {dir,base,token,timeoutMs:150});
  assert.equal(esc.result.ok,true);
});

test("CLI: act posts with feed frame, token never printed",async()=>{
  const dir=stateDir(fresh()); feedDir=dir;
  try{
    const {stdout,stderr}=await new Promise((resolve,reject)=>{
      execFile(process.execPath,
        [path.join(__dirname,"..","bin","brain-client.js"),"act",
         JSON.stringify({action:"click",x:1,y:2})],
        {env:{...process.env,ROCKY_URL:base,ROCKY_TOKEN:token,ROCKY_LIVE_DIR:dir},
         timeout:10000},
        (e,stdout,stderr)=>e?reject(Object.assign(e,{stdout,stderr}))
          :resolve({stdout,stderr})); });
    const out=JSON.parse(stdout);
    assert.equal(out.result.ok,true);
    assert.equal(out.result.frame_id,"f1");
    assert.equal(out.frame_changed,true);
    assert.ok(!stdout.includes(token)&&!stderr.includes(token));
  }finally{ feedDir=null; }
});
