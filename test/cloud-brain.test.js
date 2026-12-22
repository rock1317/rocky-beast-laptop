// Worker A cloud small brain: mocked Gemini fetch + storage, real RockyCore
// so safety gates (approval/sensitive/Safe Loop) are the production ones.
const test=require("node:test"),assert=require("node:assert");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {RockyCore}=require("../src/core");
const {createServer}=require("../src/server");
const {createCloudBrain,createFileStorage,validateAction}=require("../src/cloud-brain");
const KEY="AIzaSyTESTKEY-1234567890abcdef";

function fakeDriver(over={}){ const calls=[];
  const wins=over.wins||[{id:"1",title:"Notes - Notepad",app:"",className:"Notepad",pid:10,
    visible:true,foreground:true,bounds:{x:0,y:0,width:1000,height:700}}];
  return {calls,windows:async()=>wins.map(w=>({...w})),
    screenshot:async()=>({image:"data:image/jpeg;base64,AAAA",width:768,height:432,screen_width:1536,screen_height:864}),
    cursor:async()=>({x:1,y:2}),elements:async()=>over.elements||[{label:"Save",x:50,y:50,bounds:{x:20,y:40,width:60,height:20}}],
    lastInputAt:async()=>null,
    click:async(...a)=>calls.push(["click",...a]),move:async()=>{},drag:async()=>{},
    type:async(t)=>calls.push(["type",t]),key:async(k)=>calls.push(["key",k]),
    scroll:async(dy)=>calls.push(["scroll",dy]),
    openUri:async(u)=>({opened:u}),openApp:async(n)=>({opened:n}),openFolder:async(n)=>({opened:n}),
    closeWindow:async()=>{},windowAction:async()=>({}),
    getBrightness:async()=>50,setBrightness:async(p)=>p,power:async(k)=>({[k]:true})}; }
// replies: array of action objects (JSON-encoded) or {status,headers} raw
function mockFetch(replies){ const seen=[];
  const fn=async(url,opts)=>{ seen.push({url,opts});
    const r=replies.length?replies.shift():{action:"done",summary:"ok"};
    if(r&&r.status) return {ok:false,status:r.status,
      headers:{get:h=>(r.headers||{})[h.toLowerCase()]||null},json:async()=>({})};
    const text=typeof r==="string"?r:JSON.stringify(r);
    return {ok:true,status:200,headers:{get:()=>null},
      json:async()=>({candidates:[{content:{parts:[{text}]}}]})}; };
  fn.seen=seen; return fn; }
function setup({replies=[],driver=fakeDriver(),approve=async()=>false,logs=[]}={}){
  const core=new RockyCore({driver,approve,log:(a,ok)=>logs.push([a,ok])});
  let saved=null;
  const storage={kind:()=>"mock",load:()=>saved,save:s=>{saved={...s};}};
  const fetchImpl=mockFetch(replies);
  core.cloud=createCloudBrain({storage,fetchImpl,runCommand:c=>core.run(c),
    escalate:t=>core.submitAsk(t),emit:e=>core.emit(e),log:(a,ok)=>logs.push([a,ok])});
  return {core,driver,fetchImpl,logs,get saved(){return saved;}}; }
async function enable(core){
  assert.equal((await core.run({action:"cloud_set_key",source:"ui",key:KEY})).ok,true);
  assert.equal((await core.run({action:"cloud_on",source:"ui"})).ok,true); }

test("key: write-only, never in status/replies/logs; settings UI-only",async()=>{
  const logs=[]; const {core}=setup({logs});
  let r=await core.run({action:"cloud_status"});
  assert.equal(r.has_key,false); assert.equal(r.enabled,false); assert.ok(r.model);
  // paired brain (no source:"ui") cannot set key / flip on
  assert.equal((await core.run({action:"cloud_set_key",key:KEY})).code,"ui_only");
  assert.equal((await core.run({action:"cloud_on"})).code,"ui_only");
  r=await core.run({action:"cloud_set_key",source:"ui",key:KEY});
  assert.equal(r.ok,true); assert.equal(r.has_key,true);
  assert.ok(!JSON.stringify(r).includes(KEY));
  assert.equal((await core.run({action:"cloud_set_key",source:"ui",key:"short"})).ok,false);
  r=await core.run({action:"cloud_test",source:"ui"});
  assert.equal(r.ok,true,JSON.stringify(r)); assert.ok(!JSON.stringify(r).includes(KEY));
  await core.run({action:"cloud_on",source:"ui"});
  const st=await core.run({action:"status"});
  assert.equal(st.cloud.has_key,true); assert.equal(st.cloud.enabled,true);
  assert.ok(!JSON.stringify(st).includes(KEY));
  assert.ok(!JSON.stringify(logs).includes(KEY));
  assert.ok(!JSON.stringify(core.events).includes(KEY));
  // server path: brain token still cannot set key
  const srv=createServer({core,port:0,host:"127.0.0.1",approvePair:async()=>true});
  const addr=await srv.listen(),base=`http://127.0.0.1:${addr.port}`;
  try{ const pair=await (await fetch(base+"/pair",{method:"POST",body:JSON.stringify({name:"Rock"})})).json();
    const H={authorization:`Bearer ${pair.token}`,"content-type":"application/json"};
    const res=await fetch(base+"/command",{method:"POST",headers:H,
      body:JSON.stringify({action:"cloud_set_key",key:KEY,source:"ui"})});
    assert.equal(res.status,403);
    const okRes=await (await fetch(base+"/command",{method:"POST",headers:H,
      body:JSON.stringify({action:"cloud_status"})})).json();
    assert.equal(okRes.has_key,true); assert.ok(!JSON.stringify(okRes).includes(KEY));
  } finally{ await srv.close(); }
});

test("schema validation rejects bad actions",()=>{
  for(const bad of [null,"x",[],{action:"shell",text:"rm"},{action:"click"},
    {action:"click",label:"Save",x:1,y:2},{action:"click",x:"1",y:2},
    {action:"click",label:"Save",extra:1},{action:"type",text:""},
    {action:"type",text:"x".repeat(501)},{action:"key",text:"alt+f4"},
    {action:"key",text:"delete"},{action:"scroll",dy:0},{action:"scroll",dy:99999},
    {action:"open",target:"folder",text:"x"},{action:"open",target:"url",text:"file:///etc/passwd"},
    {action:"open",target:"url",text:"https://u:p@example.com"}])
    assert.ok(validateAction(bad).error,JSON.stringify(bad));
  assert.equal(validateAction({action:"click",label:" Save "}).action.label,"Save");
  assert.equal(validateAction({action:"key",text:"ENTER"}).action.text,"enter");
});

test("cloud_task: observe->act->verify loop, done; request shape",async()=>{
  const {core,driver,fetchImpl}=setup({replies:[
    {action:"click",label:"Save"},{action:"done",summary:"saved"}]});
  await enable(core);
  const r=await core.run({action:"cloud_task",task:"click save"});
  assert.equal(r.ok,true,JSON.stringify(r)); assert.equal(r.done,true); assert.equal(r.steps,1);
  assert.deepEqual(driver.calls,[["click",50,50,"left",1]]);
  const req=fetchImpl.seen[0];
  assert.match(req.url,/generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-helium:generateContent/);
  assert.equal(req.opts.headers["x-goog-api-key"],KEY);
  assert.ok(!req.url.includes(KEY)); // key in header only, never URL
  const body=JSON.parse(req.opts.body);
  assert.equal(body.generationConfig.responseMimeType,"application/json");
  assert.ok(body.generationConfig.responseJsonSchema);
  assert.ok(body.contents[0].parts.some(p=>p.inlineData&&p.inlineData.mimeType==="image/jpeg"));
  assert.match(body.contents[0].parts[0].text,/Save/);
});

test("approval-gated action is NOT executed by cloud loop (label + coords)",async()=>{
  // risky label: escalates before core, approval dialog never even shown
  let approvals=0;
  const a=setup({replies:[{action:"click",label:"Delete"}],
    approve:async()=>{approvals++;return true;}});
  await enable(a.core);
  let r=await a.core.run({action:"cloud_task",task:"delete the file"});
  assert.equal(r.code,"cloud_escalated"); assert.equal(a.driver.calls.length,0);
  assert.equal(approvals,0); assert.equal(a.core.pendingAsks().length,1);
  assert.match(a.core.pendingAsks()[0].text,/cloud escalate/);
  // coordinate click landing on risky element: core gate denies -> escalate
  const driver=fakeDriver({elements:[{label:"Delete",x:50,y:50,bounds:{x:20,y:40,width:60,height:20}}]});
  const b=setup({replies:[{action:"click",x:50,y:50}],driver,approve:async()=>false});
  await enable(b.core);
  r=await b.core.run({action:"cloud_task",task:"click the button"});
  assert.equal(r.code,"cloud_escalated"); assert.equal(driver.calls.length,0);
  assert.match(b.core.pendingAsks()[0].text,/not_approved/);
});

test("429 / network / bad key handled once, no retry storm",async()=>{
  const a=setup({replies:[{status:429,headers:{"retry-after":"30"}}]});
  await enable(a.core);
  let r=await a.core.run({action:"cloud_task",task:"click save"});
  assert.equal(r.code,"cloud_quota"); assert.equal(r.retry_after_s,30);
  assert.equal(a.fetchImpl.seen.length,1); assert.equal(a.driver.calls.length,0);
  const b=setup({}); await enable(b.core);
  b.core.cloud=createCloudBrain({storage:{load:()=>({key:KEY,enabled:true}),save:()=>{}},
    fetchImpl:async()=>{throw Error("boom "+KEY);}, // error must not leak key
    runCommand:c=>b.core.run(c),escalate:t=>b.core.submitAsk(t)});
  r=await b.core.run({action:"cloud_task",task:"click save"});
  assert.equal(r.code,"cloud_network"); assert.ok(!JSON.stringify(r).includes(KEY));
  const c=setup({replies:[{status:403}]}); await enable(c.core);
  r=await c.core.run({action:"cloud_test",source:"ui"});
  assert.equal(r.code,"cloud_bad_key"); assert.ok(!JSON.stringify(r).includes(KEY));
});

test("escalate paths: model escalate, loop, max steps, sensitive, invalid x2",async()=>{
  const a=setup({replies:[{action:"escalate",reason:"too big"}]}); await enable(a.core);
  let r=await a.core.run({action:"cloud_task",task:"build a website"});
  assert.equal(r.code,"cloud_escalated"); assert.match(a.core.pendingAsks()[0].text,/too big/);

  const b=setup({replies:Array(5).fill({action:"scroll",dy:300})}); await enable(b.core);
  r=await b.core.run({action:"cloud_task",task:"find it"});
  assert.equal(r.code,"cloud_escalated"); assert.match(b.core.pendingAsks()[0].text,/looping/);
  assert.equal(b.driver.calls.filter(c=>c[0]==="scroll").length,2);

  const c=setup({replies:[{action:"key",text:"tab"},{action:"key",text:"down"},
    {action:"key",text:"up"}]}); await enable(c.core);
  r=await c.core.run({action:"cloud_task",task:"wander",max_steps:2});
  assert.equal(r.code,"cloud_escalated"); assert.equal(r.steps,2);

  const driver=fakeDriver({wins:[{id:"1",title:"Bank login - Brave",app:"",className:"Chrome_WidgetWin_1",
    pid:10,visible:true,foreground:true,bounds:{x:0,y:0,width:1000,height:700}}]});
  const d=setup({replies:[{action:"done",summary:"x"}],driver}); await enable(d.core);
  r=await d.core.run({action:"cloud_task",task:"check balance"});
  assert.equal(r.code,"cloud_escalated"); assert.equal(d.fetchImpl.seen.length,0); // screen never sent

  const e=setup({replies:["not json",{action:"shell",text:"x"}]}); await enable(e.core);
  r=await e.core.run({action:"cloud_task",task:"click save"});
  assert.equal(r.code,"cloud_escalated"); assert.equal(e.driver.calls.length,0);
});

test("off / no key / batch cannot smuggle cloud",async()=>{
  const {core}=setup({});
  assert.equal((await core.run({action:"cloud_task",task:"x"})).code,"cloud_no_key");
  await core.run({action:"cloud_set_key",source:"ui",key:KEY});
  assert.equal((await core.run({action:"cloud_task",task:"x"})).code,"cloud_off");
  assert.equal((await core.run({action:"cloud_set_enabled",source:"ui",enabled:true})).ok,true);
  assert.equal((await core.run({action:"cloud_set_enabled",source:"ui",enabled:false})).enabled,false);
  const b=await core.run({action:"batch",steps:[{action:"cloud_task",task:"x"}]});
  assert.equal(b.ok,false);
});

test("file storage: safeStorage encrypts, fallback file is 0600, reload works",()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"rocky-cloud-"));
  try{
    const fakeSafe={isEncryptionAvailable:()=>true,
      encryptString:s=>Buffer.from("enc:"+Buffer.from(s).toString("base64")),
      decryptString:b=>Buffer.from(b.toString().slice(4),"base64").toString()};
    let st=createFileStorage({dir,safeStorage:fakeSafe});
    st.save({key:KEY,enabled:true,model:"gemini-helium"});
    const raw=fs.readFileSync(path.join(dir,"rocky-cloud.json"),"utf8");
    assert.ok(!raw.includes(KEY)); assert.equal(st.kind(),"safeStorage");
    assert.equal(createFileStorage({dir,safeStorage:fakeSafe}).load().key,KEY);
    st=createFileStorage({dir,safeStorage:{isEncryptionAvailable:()=>false}});
    st.save({key:KEY,enabled:false,model:"gemini-helium"});
    assert.equal(st.kind(),"file-0600");
    if(process.platform!=="win32")
      assert.equal(fs.statSync(path.join(dir,"rocky-cloud.json")).mode&0o777,0o600);
    assert.equal(st.load().key,KEY); assert.equal(st.load().enabled,false);
  } finally{ fs.rmSync(dir,{recursive:true,force:true}); }
});
