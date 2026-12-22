const test=require("node:test"),assert=require("node:assert");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {RockyCore}=require("../src/core");
const {WorkflowStore,MAX_STEPS}=require("../src/workflows");
const {Updater,compareVersions,validUpdateUrl}=require("../src/updater");
function fake(){ const calls=[];
  let wins=[{id:"1",title:"Brave",app:"brave",visible:true,foreground:true,
    bounds:{x:0,y:0,width:1000,height:700}}];
  return {calls,windows:async()=>wins,screenshot:async()=>"data:image/jpeg;base64,AAAA",
    cursor:async()=>({x:1,y:2}),elements:async()=>[],lastInputAt:async()=>null,
    click:async(...a)=>calls.push(["click",...a]),move:async()=>{},drag:async()=>{},
    type:async(t)=>calls.push(["type",t]),key:async(k)=>calls.push(["key",k]),
    scroll:async()=>{},openUri:async(u)=>({opened:u}),
    openApp:async(n)=>{calls.push(["open_app",n]);
      wins=[{id:"2",title:"Notepad",app:"notepad",visible:true,foreground:true,
        bounds:{x:0,y:0,width:800,height:600}},...wins.map(w=>({...w,foreground:false}))];
      return {opened:n};},
    openFolder:async(n)=>({opened:n}),closeWindow:async()=>{},windowAction:async()=>({}),
    getBrightness:async()=>50,setBrightness:async(p)=>p,power:async(k)=>({[k]:true})}; }
const tmp=()=>fs.mkdtempSync(path.join(os.tmpdir(),"rocky-wf-"));

test("workflow CRUD persists in userData JSON, list hides step text",async()=>{
  const dir=tmp(),file=path.join(dir,"rocky-workflows.json");
  const c=new RockyCore({driver:fake(),dataDir:dir});
  const save=await c.run({action:"workflow_save",name:"morning",steps:[
    {action:"open_app",text:"notepad"},{action:"observe"},
    {action:"type",text:"hello secret note",source:"ui",frame_id:"stale"}]});
  assert.equal(save.ok,true,JSON.stringify(save)); assert.equal(save.step_count,3);
  const list=await c.run({action:"workflow_list"});
  assert.equal(list.count,1); assert.equal(list.workflows[0].step_count,3);
  assert.ok(!JSON.stringify(list).includes("secret"),"list must not leak typed text");
  const got=await c.run({action:"workflow_get",name:"morning"});
  assert.equal(got.steps[2].text,"hello secret note");
  assert.equal(got.steps[2].source,undefined,"source spoof stripped on save");
  assert.equal(got.steps[2].frame_id,undefined,"stale frame_id stripped on save");
  // reload from disk in a fresh core
  const c2=new RockyCore({driver:fake(),dataDir:dir});
  assert.equal((await c2.run({action:"workflow_list"})).count,1);
  assert.ok(fs.existsSync(file));
  // overwrite keeps created_at
  const again=await c.run({action:"workflow_save",name:"morning",
    steps:[{action:"status"}]});
  assert.equal(again.overwritten,true); assert.equal(again.created_at,save.created_at);
  assert.equal((await c.run({action:"workflow_delete",name:"morning"})).ok,true);
  assert.equal((await c.run({action:"workflow_get",name:"morning"})).code,"not_found");
  assert.equal((await c.run({action:"workflow_delete",name:"morning"})).ok,false);
  fs.rmSync(dir,{recursive:true,force:true});
});

test("workflow validation: name, caps, allowlist, step fields",async()=>{
  const c=new RockyCore({driver:fake()});
  const bad=[
    {action:"workflow_save",name:"../evil",steps:[{action:"status"}]},
    {action:"workflow_save",name:"",steps:[{action:"status"}]},
    {action:"workflow_save",name:"x",steps:[]},
    {action:"workflow_save",name:"x",steps:Array(MAX_STEPS+1).fill({action:"status"})},
    {action:"workflow_save",name:"x",steps:[{action:"workflow_replay",name:"x"}]},
    {action:"workflow_save",name:"x",steps:[{action:"batch",steps:[{action:"status"}]}]},
    {action:"workflow_save",name:"x",steps:[{action:"resume",reason:"go",confirm:true}]},
    {action:"workflow_save",name:"x",steps:[{action:"stop"}]},
    {action:"workflow_save",name:"x",steps:[{action:"update_check"}]},
    {action:"workflow_save",name:"x",steps:[{action:"nuke"}]},
    {action:"workflow_save",name:"x",steps:[{action:"open_url",text:"http://127.0.0.1/admin"}]},
    {action:"workflow_save",name:"x",steps:[{action:"click"}]},
    {action:"workflow_save",name:"x",steps:[{action:"type",text:"y".repeat(5001)}]},
  ];
  for(const cmd of bad){
    const r=await c.run(cmd);
    assert.equal(r.ok,false,JSON.stringify(cmd).slice(0,80)+" -> "+JSON.stringify(r));
  }
  assert.equal((await c.run({action:"workflow_list"})).count,0);
  // corrupt file: backend still starts, error surfaced in list
  const dir=tmp(); fs.writeFileSync(path.join(dir,"rocky-workflows.json"),"{oops");
  const store=new WorkflowStore({file:path.join(dir,"rocky-workflows.json")});
  assert.ok(store.list().load_error); assert.equal(store.list().count,0);
  fs.rmSync(dir,{recursive:true,force:true});
});

test("replay runs steps in order through core, observe re-frames input",async()=>{
  const d=fake(),c=new RockyCore({driver:d});
  await c.run({action:"workflow_save",name:"note",steps:[
    {action:"open_app",text:"notepad"},{action:"observe"},
    {action:"type",text:"hi macha"},{action:"volume_up"}]});
  const r=await c.run({action:"workflow_replay",name:"note"});
  assert.equal(r.ok,true,JSON.stringify(r));
  assert.equal(r.completed,4); assert.equal(r.total,4);
  assert.deepEqual(r.results.map(x=>x.action),
    ["open_app","observe","type","volume_up"]);
  assert.ok(!JSON.stringify(r).includes("base64"),"no screenshots echoed per step");
  assert.ok(d.calls.some(x=>x[0]==="type"&&x[1]==="hi macha"));
});

test("replay input after navigation without observe stops (no blind type)",async()=>{
  const d=fake(),c=new RockyCore({driver:d});
  await c.run({action:"observe"});
  await c.run({action:"workflow_save",name:"blind",steps:[
    {action:"open_app",text:"notepad"},{action:"type",text:"blind"}]});
  const r=await c.run({action:"workflow_replay",name:"blind"});
  assert.equal(r.ok,false); assert.equal(r.code,"needs_observe");
  assert.equal(r.stopped_at,1);
  assert.ok(!d.calls.some(x=>x[0]==="type"));
});

test("replay stops on gated step when Harshith denies; approval per step",async()=>{
  let asks=0;
  const d=fake(),c=new RockyCore({driver:d,
    approve:async()=>{asks++;return false;}});
  await c.run({action:"workflow_save",name:"gated",steps:[
    {action:"volume_up"},{action:"lock"},{action:"volume_down"}]});
  const r=await c.run({action:"workflow_replay",name:"gated"});
  assert.equal(r.ok,false); assert.equal(r.code,"not_approved");
  assert.equal(r.stopped_at,1); assert.equal(r.completed,1);
  assert.equal(asks,1,"gated step asked Harshith, not bypassed");
  assert.ok(!d.calls.some(x=>x[1]==="volume_down"),"later steps never ran");
  // same workflow, Harshith approves: gated step runs, replay completes
  const c2=new RockyCore({driver:fake(),approve:async()=>true});
  await c2.run({action:"workflow_save",name:"gated",steps:[
    {action:"volume_up"},{action:"lock"},{action:"volume_down"}]});
  assert.equal((await c2.run({action:"workflow_replay",name:"gated"})).ok,true);
});

test("replay stops on step error and reports it",async()=>{
  const d=fake(),c=new RockyCore({driver:d});
  await c.run({action:"workflow_save",name:"err",steps:[
    {action:"close_app",text:"no-such-app"},{action:"volume_up"}]});
  const r=await c.run({action:"workflow_replay",name:"err"});
  assert.equal(r.ok,false); assert.equal(r.stopped_at,0);
  assert.ok(r.error); assert.ok(!d.calls.some(x=>x[1]==="volume_up"));
  assert.equal((await c.run({action:"workflow_replay",name:"missing"})).code,"not_found");
});

test("updater dormant by default; brain cannot supply the URL",async()=>{
  let fetches=0;
  const c=new RockyCore({driver:fake(),version:"2.0.0",
    fetchImpl:async()=>{fetches++;throw Error("must not fetch");}});
  const r=await c.run({action:"update_check",url:"https://evil.example/v.json"});
  assert.equal(r.ok,true); assert.equal(r.configured,false);
  assert.equal(r.update_available,false); assert.equal(fetches,0);
  const st=await c.run({action:"update_status"});
  assert.equal(st.configured,false); assert.equal(st.current_version,"2.0.0");
  assert.equal(c.status().update.configured,false);
});

test("updater notify-only: newer version reported, nothing downloaded",async()=>{
  const seen=[];
  const fetchImpl=async(url)=>{seen.push(url);return{ok:true,status:200,
    text:async()=>JSON.stringify({version:"2.1.0",
      download_url:"https://example.com/Rocky-Setup-2.1.0-x64.exe",
      notes:"tray fixes"})};};
  const c=new RockyCore({driver:fake(),version:"2.0.0",
    updateUrl:"https://example.com/rocky-version.json",fetchImpl});
  const events=[]; c.onEvent(e=>events.push(e));
  const r=await c.run({action:"update_check"});
  assert.equal(r.ok,true,JSON.stringify(r));
  assert.equal(r.update_available,true); assert.equal(r.latest_version,"2.1.0");
  assert.match(r.download_url,/Rocky-Setup/); assert.equal(r.download,"manual_only");
  assert.equal(seen.length,1,"only the version JSON was fetched");
  assert.ok(events.some(e=>e.type==="update_available"),"notified via event/status");
  assert.equal(c.status().update.update_available,true);
  // older/equal: no update
  const u=new Updater({url:"https://example.com/v.json",version:"2.0.0",
    fetchImpl:async()=>({ok:true,text:async()=>JSON.stringify({version:"2.0.0"})})});
  assert.equal((await u.check()).update_available,false);
  // fetch failure is honest, not a fake "up to date"
  const u2=new Updater({url:"https://example.com/v.json",version:"2.0.0",
    fetchImpl:async()=>{throw Error("network down");}});
  const bad=await u2.check();
  assert.equal(bad.ok,false); assert.equal(bad.code,"update_check_failed");
  // config file in userData
  const dir=tmp();
  fs.writeFileSync(path.join(dir,"rocky-config.json"),
    JSON.stringify({update_url:"https://example.com/v.json"}));
  const c2=new RockyCore({driver:fake(),dataDir:dir,fetchImpl});
  assert.equal(c2.updater.configured,true);
  fs.rmSync(dir,{recursive:true,force:true});
});

test("updater URL + version rules",()=>{
  assert.ok(validUpdateUrl("https://example.com/v.json"));
  assert.ok(validUpdateUrl("http://127.0.0.1:8080/v.json"));
  assert.equal(validUpdateUrl("http://example.com/v.json"),null);
  assert.equal(validUpdateUrl("https://user:pass@example.com/v.json"),null);
  assert.equal(validUpdateUrl("file:///etc/passwd"),null);
  const u=new Updater({url:"http://example.com/v.json",version:"2.0.0"});
  assert.equal(u.configured,false); assert.match(u.status().config_error,/https/);
  assert.ok(compareVersions("2.1.0","2.0.9")>0);
  assert.ok(compareVersions("2.0.0","2.0.0-beta")>0);
  assert.equal(compareVersions("v2.0.0","2.0.0"),0);
  assert.equal(compareVersions("junk","2.0.0"),null);
});

test("workflow + update commands work via server /command",async()=>{
  const {createServer}=require("../src/server");
  const core=new RockyCore({driver:fake()});
  const srv=createServer({core,port:0,host:"127.0.0.1",approvePair:async()=>true});
  const addr=await srv.listen(),base=`http://127.0.0.1:${addr.port}`;
  const pair=await (await fetch(base+"/pair",{method:"POST",
    headers:{"content-type":"application/json"},
    body:JSON.stringify({name:"Rock"})})).json();
  const cmd=async(body)=>(await fetch(base+"/command",{method:"POST",
    headers:{"content-type":"application/json",
      authorization:`Bearer ${pair.token}`},
    body:JSON.stringify(body)})).json();
  assert.equal((await cmd({action:"workflow_save",name:"srv",source:"ui",
    steps:[{action:"status",source:"ui"}]})).ok,true);
  assert.equal((await cmd({action:"workflow_list"})).count,1);
  assert.equal((await cmd({action:"workflow_replay",name:"srv"})).ok,true);
  assert.equal((await cmd({action:"update_status"})).configured,false);
  assert.equal((await cmd({action:"workflow_delete",name:"srv"})).ok,true);
  await srv.close();
});

test("installer config: NSIS + zip, shortcuts, icon, fallback scripts",()=>{
  const pkg=require("../package.json");
  const targets=pkg.build.win.target.map(t=>t.target);
  assert.ok(targets.includes("nsis")&&targets.includes("zip"),targets.join(","));
  assert.equal(pkg.build.nsis.oneClick,false);
  assert.equal(pkg.build.nsis.perMachine,false);
  assert.equal(pkg.build.nsis.createDesktopShortcut,true);
  assert.equal(pkg.build.nsis.createStartMenuShortcut,true);
  assert.equal(pkg.build.win.icon,"build/icon.ico");
  for(const f of ["build/icon.ico","build/icon.png","src/icon.png",
      "scripts/install.ps1","scripts/install.bat",
      "scripts/uninstall.ps1","scripts/uninstall.bat"])
    assert.ok(fs.existsSync(path.join(__dirname,"..",f)),f);
  const ps1=fs.readFileSync(path.join(__dirname,"..","scripts/install.ps1"),"utf8");
  assert.match(ps1,/Start Menu/); assert.match(ps1,/Desktop/);
  assert.match(ps1,/CurrentVersion\\Uninstall\\Rocky/);
  assert.match(ps1,/Expand-Archive/); assert.match(ps1,/OpenAtLogin/);
  const un=fs.readFileSync(path.join(__dirname,"..","scripts/uninstall.ps1"),"utf8");
  assert.match(un,/Uninstall\\Rocky/); assert.match(un,/RemoveData/);
});
