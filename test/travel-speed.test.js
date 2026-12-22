// Travel-speed: async cloud poll, /commands one-RTT, light observe, timing.
const test=require("node:test"),assert=require("node:assert");
const {RockyCore}=require("../src/core");
const {createServer}=require("../src/server");
const {createCloudBrain}=require("../src/cloud-brain");
const KEY="test-key-1234567890";
function driver(){ const shots=[];
  return {shots,windows:async()=>[{id:"1",title:"Notes - Notepad",app:"",className:"Notepad",pid:10,visible:true,foreground:true,bounds:{x:0,y:0,width:1000,height:700}}],
    screenshot:async(_f,o)=>{shots.push(o);return{image:"data:image/jpeg;base64,AAAA",width:o?.width||1024,height:432,screen_width:1536,screen_height:864};},
    cursor:async()=>({x:1,y:2}),elements:async()=>[{label:"Save",x:50,y:50,bounds:{x:20,y:40,width:60,height:20}}],
    lastInputAt:async()=>null,click:async()=>{},move:async()=>{},drag:async()=>{},type:async()=>{},
    key:async()=>{},scroll:async()=>{},openUri:async()=>({}),openApp:async()=>({}),openFolder:async()=>({}),
    closeWindow:async()=>{},windowAction:async()=>({}),getBrightness:async()=>50,setBrightness:async p=>p,power:async()=>({})};}
test("async cloud_task returns fast, poll reaches done, light observe",async()=>{
  const d=driver(),core=new RockyCore({driver:d});
  let saved=null,release; const gate=new Promise(r=>release=r);
  const fetchImpl=async()=>{ await gate;
    return {ok:true,status:200,headers:{get:()=>null},
      json:async()=>({candidates:[{content:{parts:[{text:JSON.stringify({action:"done",summary:"ok"})}]}}]})}; };
  core.cloud=createCloudBrain({storage:{kind:()=>"mock",load:()=>saved,save:s=>saved={...s}},
    fetchImpl,runCommand:c=>core.run(c),escalate:t=>core.submitAsk(t),emit:e=>core.emit(e)});
  await core.run({action:"cloud_set_key",source:"ui",key:KEY});
  await core.run({action:"cloud_on",source:"ui"});
  const t0=Date.now();
  const start=await core.run({action:"cloud_task",task:"check",async:true});
  assert.equal(start.status,"running"); assert.ok(start.task_id);
  assert.ok(Date.now()-t0<1000,"async start must not wait for Gemini");
  assert.equal(typeof start.timing_ms,"number");
  const mid=await core.run({action:"cloud_task_status",task_id:start.task_id});
  assert.equal(mid.status,"running");
  release();
  let fin; for(let i=0;i<50;i++){ fin=await core.run({action:"cloud_task_status",task_id:start.task_id});
    if(fin.status!=="running")break; await new Promise(r=>setTimeout(r,20)); }
  assert.equal(fin.status,"done"); assert.equal(fin.result.done,true);
  assert.ok(d.shots.some(s=>s.width===768&&s.quality===50),"cloud observe is light 768/50");
  assert.equal((await core.run({action:"cloud_task_status",task_id:"nope"})).code,"task_not_found");
});
test("/commands: many commands, one request, ui_only isolated",async()=>{
  const core=new RockyCore({driver:driver()});
  const srv=createServer({core,port:0,host:"127.0.0.1",approvePair:async()=>true});
  const addr=await srv.listen(),base=`http://127.0.0.1:${addr.port}`;
  try{ const pair=await (await fetch(base+"/pair",{method:"POST",body:JSON.stringify({name:"Rock"})})).json();
    const H={authorization:`Bearer ${pair.token}`,"content-type":"application/json"};
    const r=await (await fetch(base+"/commands",{method:"POST",headers:H,body:JSON.stringify({
      commands:[{action:"status"},{action:"cloud_on",source:"ui"},{action:"pending_asks"}]})})).json();
    assert.equal(r.total,3); assert.equal(r.completed,2);
    assert.equal(r.results[0].ok,true); assert.equal(r.results[1].code,"ui_only");
    assert.equal(r.results[2].ok,true);
    const bad=await fetch(base+"/commands",{method:"POST",headers:H,body:JSON.stringify({commands:[]})});
    assert.equal(bad.status,400);
  } finally{ await srv.close(); }
});
test("number labels brain-only by default; workflow_save schema",async()=>{
  let shown=0; const ghost={showLabels:async()=>{shown++;},moveTo:async()=>{},hideSoon(){}};
  const core=new RockyCore({driver:driver(),ghost});
  const o=await core.run({action:"observe",labels:true});
  assert.equal(o.elements[0].n,1); assert.equal(shown,0,"no on-screen badges by default");
  await core.run({action:"observe",labels:true,show_labels:true});
  assert.equal(shown,1,"explicit show_labels only");
  const save=await core.run({action:"workflow_save",name:"t1",steps:[{action:"observe"},{action:"click",label:"Save"}]});
  assert.equal(save.ok,true,JSON.stringify(save));
  const alias=await core.run({action:"workflow_save",name:"t2",actions:[{action:"status"}]});
  assert.equal(alias.ok,true,JSON.stringify(alias));
  const bad=await core.run({action:"workflow_save",name:"t3"});
  assert.equal(bad.ok,false); assert.match(bad.error,/schema:/);
});
