// Live seeing + fast draw: one observe, one draw_lines trip, end frame only.
const test=require("node:test"),assert=require("node:assert");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {RockyCore}=require("../src/core");
const {createServer}=require("../src/server");
const client=require("../bin/brain-client");
function driver(){ const c={shots:0,elements:0,windows:0,dragMany:0,drag:0,lines:null};
  let n=0;
  return {c,
    windows:async()=>{c.windows++;return[{id:"1",title:"Untitled - Paint",app:"paint",className:"MSPaintApp",pid:10,visible:true,foreground:true,bounds:{x:0,y:0,width:1366,height:768}}];},
    screenshot:async(_f,o)=>{c.shots++;return{image:"data:image/jpeg;base64,AAAA"+(++n),width:o?.width||1024,height:576,screen_width:1366,screen_height:768};},
    cursor:async()=>({x:1,y:2}),
    elements:async()=>{c.elements++;return[{label:"Brushes",x:50,y:50,bounds:{x:20,y:40,width:60,height:20}}];},
    lastInputAt:async()=>null,click:async()=>{},move:async()=>{},
    drag:async()=>{c.drag++;},
    dragMany:async(lines)=>{c.dragMany++;c.lines=lines;
      return{strokes:lines.length,points:lines.reduce((a,l)=>a+l.length,0)};},
    type:async()=>{},key:async()=>{},scroll:async()=>{},
    openUri:async()=>({}),openApp:async()=>({}),openFolder:async()=>({}),
    closeWindow:async()=>{},windowAction:async()=>({}),
    getBrightness:async()=>50,setBrightness:async p=>p,power:async()=>({})}; }
const HOUSE=[[{x:250,y:330},{x:250,y:520}],[{x:250,y:520},{x:600,y:520}],
  [{x:600,y:520},{x:600,y:330}],[{x:250,y:330},{x:600,y:330}],
  [{x:220,y:330},{x:425,y:230}],[{x:425,y:230},{x:630,y:330}],
  [{x:380,y:520},{x:380,y:420}],[{x:380,y:420},{x:470,y:420}],
  [{x:470,y:420},{x:470,y:520}]];
test("draw_lines: 9 strokes, one driver call, one end shot, frame_diff",async()=>{
  const d=driver(),core=new RockyCore({driver:d});
  const o=await core.run({action:"observe",light:true});
  assert.equal(o.frame_diff.changed,true);
  const shots=d.c.shots,els=d.c.elements;
  const r=await core.run({action:"draw_lines",frame_id:o.frame_id,lines:HOUSE});
  assert.equal(r.ok,true,JSON.stringify(r));
  assert.equal(r.strokes,9); assert.equal(d.c.dragMany,1); assert.equal(d.c.drag,0);
  assert.equal(d.c.shots-shots,1,"only end verify screenshot");
  assert.ok(d.c.elements-els<=1,"at most one UIA walk for whole house");
  assert.ok(r.screen); assert.equal(r.frame_diff.changed,true);
  assert.equal(typeof r.timing_ms,"number");
  const bad=await core.run({action:"draw_lines",frame_id:r.frame_id,lines:[[{x:1,y:1}]]});
  assert.equal(bad.ok,false); assert.match(bad.error,/2-500/);
});
test("batch drags: intermediate feed verify, no per-line screenshot",async()=>{
  const d=driver(),core=new RockyCore({driver:d});
  const o=await core.run({action:"observe",light:true});
  const shots=d.c.shots;
  const b=await core.run({action:"batch",steps:HOUSE.map(points=>
    ({action:"drag",points,frame_id:o.frame_id}))});
  assert.equal(b.ok,true,JSON.stringify(b));
  assert.equal(b.completed,9);
  assert.equal(d.c.shots-shots,1,"only last batch step screenshots");
  assert.ok(b.results.slice(0,-1).every(r=>r.verify_mode==="feed"&&!r.screen));
});
test("brain-client draw: 2 round trips, end.jpg saved, no base64 echo",async()=>{
  const d=driver(),core=new RockyCore({driver:d});
  const srv=createServer({core,port:0,host:"127.0.0.1",approvePair:async()=>true});
  const addr=await srv.listen(),base=`http://127.0.0.1:${addr.port}`;
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"rocky-live-"));
  try{ const pair=await (await fetch(base+"/pair",{method:"POST",
      body:JSON.stringify({name:"Rock"})})).json();
    const r=await client.draw(HOUSE,{base,token:pair.token,dir});
    assert.equal(r.ok,true,JSON.stringify(r));
    assert.equal(r.round_trips,2,"observe + draw_lines only");
    assert.equal(r.observed_first,true); assert.equal(r.screen,undefined);
    assert.ok(fs.existsSync(path.join(dir,"end.jpg")));
    assert.equal(typeof r.client_timing_ms,"number");
  } finally{ await srv.close(); fs.rmSync(dir,{recursive:true,force:true}); }
});
test("MJPEG stream: pushed video frames parsed to latest.jpg + fps state",async()=>{
  const d=driver(),core=new RockyCore({driver:d});
  const stop=core.startLiveFeed({intervalMs:20});
  const srv=createServer({core,port:0,host:"127.0.0.1",approvePair:async()=>true});
  const addr=await srv.listen(),base=`http://127.0.0.1:${addr.port}`;
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"rocky-mjpeg-"));
  try{ const pair=await (await fetch(base+"/pair",{method:"POST",
      body:JSON.stringify({name:"Rock"})})).json();
    const unauth=await fetch(base+"/stream.mjpg");
    assert.equal(unauth.status,401);
    const stats=await client.stream(dir,{base,token:pair.token,maxFrames:3});
    assert.equal(stats.frames,3); assert.ok(stats.bytes>0);
    assert.ok(fs.existsSync(path.join(dir,"latest.jpg")));
    const st=JSON.parse(fs.readFileSync(path.join(dir,"stream-state.json"),"utf8"));
    assert.equal(st.transport,"mjpeg"); assert.ok(st.frames>=3);
  } finally{ stop(); await srv.close(); fs.rmSync(dir,{recursive:true,force:true}); }
});
test("measureFps: frames/elapsed fps>0, stops cleanly at duration",async()=>{
  const d=driver(),core=new RockyCore({driver:d});
  const stop=core.startLiveFeed({intervalMs:20});
  const srv=createServer({core,port:0,host:"127.0.0.1",approvePair:async()=>true});
  const addr=await srv.listen(),base=`http://127.0.0.1:${addr.port}`;
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"rocky-fps-"));
  try{ const pair=await (await fetch(base+"/pair",{method:"POST",
      body:JSON.stringify({name:"Rock"})})).json();
    const t0=Date.now();
    const r=await client.measureFps(dir,1,{base,token:pair.token});
    assert.ok(Date.now()-t0<3000,"returns near 1s, no hang");
    assert.ok(r.frames>0,JSON.stringify(r)); assert.ok(r.fps>0,JSON.stringify(r));
    assert.ok(Math.abs(r.fps-r.frames/(r.elapsed_ms/1000))<0.2);
    assert.ok(r.bytes>0); assert.equal(r.measure_s,1);
    const st=JSON.parse(fs.readFileSync(path.join(dir,"stream-state.json"),"utf8"));
    assert.ok(Number.isFinite(st.fps),"state fps finite, not null/Infinity");
  } finally{ stop(); await srv.close(); fs.rmSync(dir,{recursive:true,force:true}); }
});
