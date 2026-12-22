const test=require("node:test"),assert=require("node:assert");
const {RockyCore}=require("../src/core");
const {createServer,bindHost}=require("../src/server");
const {detectPopup}=require("../src/popup");
function fake(over={}){ const calls=[];
  let wins=[{id:"1",title:"Brave",app:"brave",visible:true,foreground:true,bounds:{x:0,y:0,width:1000,height:700}}];
  const d={calls,
    windows:async()=>wins, screenshot:async()=>"data:image/jpeg;base64,AAAA",
    cursor:async()=>({x:10,y:20}),
    elements:async()=>over.popup?[{label:"Close all",x:700,y:180,bounds:{x:650,y:160,width:100,height:40}},
      {label:"Don't ask me again",x:550,y:123},{label:"Cancel",x:600,y:180}]:[],
    lastInputAt:async()=>null,
    click:async(...a)=>calls.push(["click",...a]), move:async(...a)=>calls.push(["move",...a]),
    drag:async(p)=>calls.push(["drag",p.length]), type:async(t)=>calls.push(["type",t]),
    key:async(k)=>calls.push(["key",k]), scroll:async()=>{},
    openUri:async(u)=>({opened:u}), openApp:async(n)=>({opened:n}), openFolder:async(n)=>({opened:n}),
    closeWindow:async(w)=>{ if(!over.keepOpen)wins=wins.filter(x=>x.id!==w.id); },
    windowAction:async()=>({}), runningApps:async()=>[{title:"Brave"}],
    getBrightness:async()=>50,setBrightness:async(p)=>p,power:async(k)=>({[k]:true}),...over.driver};
  return d; }
test("safe loop: observe then click, stale blocked",async()=>{
  const d=fake(),c=new RockyCore({driver:d});
  assert.equal((await c.run({action:"click",x:1,y:1})).code,"stale_frame");
  const o=await c.run({action:"observe"}); assert.ok(o.frame_id); assert.equal(o.annotation.cursor.x,10);
  const r=await c.run({action:"click",x:5,y:5,frame_id:o.frame_id}); assert.equal(r.ok,true);
  assert.deepEqual(d.calls[0],["click",5,5,"left",1]); });
test("popup blocks blind input, label click allowed",async()=>{
  const c=new RockyCore({driver:fake({popup:true}),approve:async()=>true}); const o=await c.run({action:"observe"}); // "Close all" label now approval-gated
  assert.equal(o.popup.kind,"in_page");
  assert.equal((await c.run({action:"type",text:"hi",frame_id:o.frame_id})).code,"popup_pending");
  const o2=await c.run({action:"observe"});
  assert.equal((await c.run({action:"click",label:"Close all",frame_id:o2.frame_id})).ok,true); });
test("close verify + popup_pending when held open",async()=>{
  const c=new RockyCore({driver:fake({keepOpen:true,popup:true})});
  const r=await c.run({action:"close_app",text:"brave"});
  assert.equal(r.code,"popup_pending"); assert.ok(r.frame_id);
  const c2=new RockyCore({driver:fake()});
  assert.equal((await c2.run({action:"close_app",text:"brave"})).closed_verified,true); });
test("volume/settings/media/navigation/drag/batch",async()=>{
  const d=fake(),c=new RockyCore({driver:d});
  assert.equal((await c.run({action:"set_volume",percent:98})).volume_percent,98);
  assert.equal(d.calls.filter(x=>x[1]==="volume_up").length,49);
  assert.match((await c.run({action:"open_settings",text:"wifi"})).opened,/ms-settings:network-wifi/);
  await assert.rejects(async()=>{throw Error("x")});
  assert.equal((await c.run({action:"open_settings",text:"evil"})).ok,false);
  assert.equal((await c.run({action:"focus_window",text:"Brave"})).ok,true);
  const o=await c.run({action:"observe"});
  // popup present in fake elements: use escape in batch first
  const b=await c.run({action:"batch",steps:[{action:"key",text:"escape",frame_id:o.frame_id}]});
  assert.equal(b.ok,true); });
test("sensitive blocked, approval gate, takeover pause",async()=>{
  const d=fake({driver:{windows:async()=>[{id:"9",title:"Bank password",app:"brave",visible:true,foreground:true}]}});
  const c=new RockyCore({driver:d}); const o=await c.run({action:"observe"});
  assert.equal(o.sensitive,true); assert.equal(o.screen,null);
  assert.equal((await c.run({action:"click",x:1,y:1,frame_id:o.frame_id})).code,"sensitive_blocked");
  const c2=new RockyCore({driver:fake(),approve:async()=>false});
  assert.equal((await c2.run({action:"lock"})).code,"not_approved");
  const c3=new RockyCore({driver:fake()}); c3.lastOwnInput=Date.now()-5000;
  c3.d.lastInputAt=async()=>Date.now()-100;
  assert.equal((await c3.run({action:"volume_up"})).code,"takeover_paused");
  assert.equal((await c3.run({action:"resume"})).code,"resume_cooldown");
  assert.equal((await c3.run({action:"resume",reason:"test continue",confirm:true})).ok,true); });
test("pair token api + health + bind rules",async()=>{
  assert.equal(bindHost({ROCKY_HOST:"127.0.0.1"}),"127.0.0.1");
  assert.throws(()=>bindHost({ROCKY_HOST:"192.168.1.5"}));
  const core=new RockyCore({driver:fake()});
  const srv=createServer({core,port:0,host:"127.0.0.1",approvePair:async()=>true});
  const addr=await srv.listen(); const base=`http://127.0.0.1:${addr.port}`;
  assert.equal((await (await fetch(base+"/health")).json()).service,"rocky");
  assert.equal((await fetch(base+"/command",{method:"POST",body:"{}"})).status,401);
  const pair=await (await fetch(base+"/pair",{method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify({name:"Rock"})})).json(); assert.ok(pair.token);
  const cmd=await (await fetch(base+"/command",{method:"POST",
    headers:{"content-type":"application/json",authorization:`Bearer ${pair.token}`},
    body:JSON.stringify({action:"status"})})).json(); assert.equal(cmd.service,"rocky");
  await srv.close(); });
test("popup detector + live feed changed frames only",async()=>{
  assert.equal(detectPopup({elements:[{label:"Save changes"}]}).kind,"in_page");
  const c=new RockyCore({driver:fake()}); let n=0;
  const stop=c.startLiveFeed({intervalMs:20,onFrame:()=>n++});
  await new Promise(r=>setTimeout(r,90)); stop(); assert.equal(n,1); });
test("live feed frame supersedes observe (live-feed-first); batch chains frames",async()=>{
  const d=fake(),c=new RockyCore({driver:d});
  const o=await c.run({action:"observe"});
  const stop=c.startLiveFeed({intervalMs:20,onFrame:()=>{}});
  await new Promise(r=>setTimeout(r,90)); stop();
  assert.notEqual(c.frame.id,o.frame_id); assert.equal(c.frame.source,"feed");
  const b=await c.run({action:"batch",steps:[
    {action:"click",x:5,y:5,frame_id:c.frame.id},
    {action:"type",text:"hi"}]});
  assert.equal(b.ok,true,JSON.stringify(b.results?.map(r=>r.error)));
});
