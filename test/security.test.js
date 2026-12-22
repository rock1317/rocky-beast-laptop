// Security regressions: bind strictness, pair cooldown, approval gates, input caps.
const test=require("node:test"),assert=require("node:assert");
const {RockyCore}=require("../src/core");
const {createServer,bindHost,allowedHost}=require("../src/server");
function fake(over={}){ const calls=[];
  const d={calls,
    windows:async()=>[{id:"1",title:"Brave",app:"brave",visible:true,foreground:true,bounds:{x:0,y:0,width:1000,height:700}}],
    screenshot:async()=>"data:image/jpeg;base64,AAAA",cursor:async()=>({x:1,y:2}),
    elements:async()=>over.elements||[],lastInputAt:async()=>null,
    click:async(...a)=>calls.push(["click",...a]),move:async()=>{},drag:async()=>{},
    type:async(t)=>calls.push(["type",t]),key:async(k)=>calls.push(["key",k]),scroll:async()=>{},
    openUri:async(u)=>({opened:u}),openApp:async(n)=>({opened:n}),openFolder:async(n)=>({opened:n}),
    closeWindow:async()=>{},windowAction:async()=>({}),runningApps:async()=>[],
    getBrightness:async()=>50,setBrightness:async(p)=>p,power:async(k)=>({[k]:true})};
  return d; }

test("bind: hostname lookalikes and LAN/public refused",()=>{
  assert.equal(allowedHost("100.64.1.1.evil.com"),null);
  assert.equal(allowedHost("100.64.999.1"),null);
  assert.equal(allowedHost("192.168.1.5"),null);
  assert.equal(allowedHost("0.0.0.0"),null);
  assert.equal(allowedHost("100.100.1.2"),"100.100.1.2");
  assert.throws(()=>bindHost({ROCKY_HOST:"100.64.1.1.evil.com"}));
  const core={busy:false,paused:false,onEvent:()=>()=>{},run:async()=>({ok:true})};
  return assert.rejects(createServer({core,port:0,host:"192.168.1.5"}).listen(),/loopback or Tailscale/);
});

test("pair: cooldown even before first pairing, raw token not accepted",async()=>{
  const core=new RockyCore({driver:fake()});
  const srv=createServer({core,port:0,host:"127.0.0.1",approvePair:async()=>false});
  const addr=await srv.listen(); const base=`http://127.0.0.1:${addr.port}`;
  const pair=()=>fetch(base+"/pair",{method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify({name:"x"})});
  assert.equal((await pair()).status,403);
  assert.equal((await pair()).status,429); // no dialog spam
  assert.equal((await fetch(base+"/command",{method:"POST",
    headers:{authorization:"sometoken"},body:"{}"})).status,401);
  await srv.close();
});

test("approval: close_all gated, coordinate click on Send gated, typed text not shown",async()=>{
  const seen=[];
  const els=[{label:"Send",x:110,y:110,bounds:{x:100,y:100,width:40,height:20}}];
  const c=new RockyCore({driver:fake({elements:els}),
    approve:async(a)=>{seen.push(a);return false;}});
  assert.equal((await c.run({action:"close_all"})).code,"not_approved");
  const o=await c.run({action:"observe"});
  assert.equal((await c.run({action:"click",x:110,y:110,frame_id:o.frame_id})).code,"not_approved");
  const o2=await c.run({action:"observe"});
  await c.run({action:"type",text:"secret-text",label:"Send",frame_id:o2.frame_id});
  assert.ok(seen.every(a=>!String(a.label).includes("secret-text")));
});

test("validate: caps and url/app rules",async()=>{
  const c=new RockyCore({driver:fake()});
  assert.equal((await c.run({action:"double_click"})).ok,false);
  assert.equal((await c.run({action:"drag",points:[]})).ok,false);
  assert.equal((await c.run({action:"type",text:"x".repeat(5001)})).ok,false);
  assert.equal((await c.run({action:"open_url",text:"file:///etc/passwd"})).ok,false);
  assert.equal((await c.run({action:"open_url",text:"https://user:pass@example.com"})).ok,false);
  assert.equal((await c.run({action:"open_app",text:""})).ok,false);
  assert.equal((await c.run({action:"batch",steps:[{action:"close_all"}]})).ok,false);
});

test("sensitive: elements withheld with screenshot",async()=>{
  const d=fake({elements:[{label:"Password",x:1,y:1}]});
  d.windows=async()=>[{id:"9",title:"Bank password",app:"brave",visible:true,foreground:true}];
  const c=new RockyCore({driver:d}); const o=await c.run({action:"observe"});
  assert.equal(o.screen,null); assert.deepEqual(o.elements,[]);
});
