// Worker 3 core fixes: batch chaining, ask queue, approval, takeover, app match.
const test=require("node:test"),assert=require("node:assert");
const {RockyCore,enrichWindows}=require("../src/core");
const {createServer}=require("../src/server");
function fake(over={}){ const calls=[];
  let wins=over.wins||[{id:"1",title:"News - Brave",app:"",className:"Chrome_WidgetWin_1",pid:10,visible:true,foreground:true,bounds:{x:0,y:0,width:1000,height:700}}];
  const d={calls,get wins(){return wins},set wins(v){wins=v},
    windows:async()=>wins.map(w=>({...w})), screenshot:async()=>"data:image/jpeg;base64,AAAA",
    cursor:async()=>({x:1,y:2}),
    elements:over.elementsFn||(async()=>over.elements||[]),
    lastInputAt:async()=>over.lastInput??null,
    click:async(...a)=>{calls.push(["click",...a]); if(over.onClick)over.onClick(d);},
    move:async()=>{}, drag:async(p)=>calls.push(["drag",p.length]),
    type:async(t)=>calls.push(["type",t]), key:async(k)=>calls.push(["key",k]),
    scroll:async(dy)=>calls.push(["scroll",dy]),
    openUri:async(u)=>({opened:u}), openApp:async(n)=>({opened:n}), openFolder:async(n)=>({opened:n}),
    closeWindow:async(w)=>{wins=wins.filter(x=>x.id!==w.id);},
    windowAction:over.windowAction||(async(kind,w)=>{ if(kind==="focus")wins=wins.map(x=>({...x,foreground:x.id===w.id}));
      if(kind==="minimize")wins=wins.map(x=>x.id===w.id?{...x,minimized:true,foreground:false}:x); return {}; }),
    runningApps:async()=>[], getBrightness:async()=>50,setBrightness:async(p)=>p,
    power:async(k)=>({[k]:true})};
  return d; }

test("batch: 3 inputs chain frames, stale first frame not bypassed",async()=>{
  const d=fake(),c=new RockyCore({driver:d});
  const o=await c.run({action:"observe"});
  const b=await c.run({action:"batch",steps:[
    {action:"click",x:5,y:5,frame_id:o.frame_id},
    {action:"type",text:"hi"},{action:"key",text:"tab"}]});
  assert.equal(b.ok,true,JSON.stringify(b)); assert.equal(b.completed,3);
  assert.deepEqual(d.calls.map(x=>x[0]),["click","type","key"]);
  const c2=new RockyCore({driver:fake()}); await c2.run({action:"observe"});
  const bad=await c2.run({action:"batch",steps:[{action:"click",x:1,y:1,frame_id:"f999-stale"}]});
  assert.equal(bad.ok,false); assert.equal(bad.code,"stale_frame"); assert.equal(bad.completed,0);
});

test("batch: stops on focus change, popup, navigation-then-input",async()=>{
  const d=fake({onClick:dd=>{dd.wins=[{id:"2",title:"Untitled - Notepad",app:"",className:"Notepad",pid:11,visible:true,foreground:true,bounds:{x:0,y:0,width:800,height:600}}];}});
  const c=new RockyCore({driver:d}); const o=await c.run({action:"observe"});
  const b=await c.run({action:"batch",steps:[
    {action:"click",x:5,y:5,frame_id:o.frame_id},{action:"type",text:"blind"}]});
  assert.equal(b.ok,false); assert.equal(b.code,"focus_changed"); assert.equal(b.completed,1);
  assert.equal(d.calls.filter(x=>x[0]==="type").length,0);
  const c2=new RockyCore({driver:fake()}); await c2.run({action:"observe"});
  const nav=await c2.run({action:"batch",steps:[{action:"open_app",text:"Notepad"},{action:"type",text:"blind"}]});
  assert.equal(nav.ok,false); assert.equal(nav.code,"needs_observe");
  let elCalls=0; // popup appears only after first step
  const c3=new RockyCore({driver:fake({elementsFn:async()=>
    ++elCalls>=2?[{label:"Are you sure?",x:1,y:1},{label:"Cancel",x:2,y:2}]:[]})});
  const o3=await c3.run({action:"observe"});
  const pop=await c3.run({action:"batch",steps:[
    {action:"key",text:"tab",frame_id:o3.frame_id},{action:"type",text:"x"}]});
  assert.equal(pop.ok,false); // popup step itself ok, batch must not fake success
  assert.ok(["popup_pending"].includes(pop.code),JSON.stringify(pop.code));
});

test("ask queue: submit, poll, ack, SSE replay, auth",async()=>{
  const core=new RockyCore({driver:fake()});
  const a=core.submitAsk("  open brave please ");
  assert.equal(a.ok,true); assert.equal(a.status,"queued"); assert.ok(a.id&&a.at);
  assert.equal(core.submitAsk("   ").ok,false);
  assert.equal(core.pendingAsks().length,1);
  assert.equal(core.events.some(e=>e.text),false); // ask text not in event history
  const srv=createServer({core,port:0,host:"127.0.0.1",approvePair:async()=>true});
  const addr=await srv.listen(),base=`http://127.0.0.1:${addr.port}`;
  try{
    assert.equal((await fetch(base+"/asks")).status,401);
    const pair=await (await fetch(base+"/pair",{method:"POST",body:JSON.stringify({name:"Rock"})})).json();
    const H={authorization:`Bearer ${pair.token}`,"content-type":"application/json"};
    const got=await (await fetch(base+"/asks",{headers:H})).json();
    assert.equal(got.asks[0].id,a.id); assert.equal(got.asks[0].text,"open brave please");
    // SSE replay: connect after ask was queued
    const ac=new AbortController();
    const sse=await fetch(base+"/events",{headers:H,signal:ac.signal});
    const reader=sse.body.getReader(); let buf="";
    while(!buf.includes(a.id)){ const {value,done}=await reader.read(); if(done)break;
      buf+=Buffer.from(value).toString(); }
    assert.match(buf,/replayed/); assert.equal(srv.brainLive(),true); ac.abort();
    const ack=await (await fetch(base+"/asks/ack",{method:"POST",headers:H,
      body:JSON.stringify({id:a.id})})).json();
    assert.deepEqual(ack.acked,[a.id]); assert.equal(ack.pending_asks,0);
    assert.equal((await (await fetch(base+"/asks",{headers:H})).json()).pending_asks,0);
    // command-path poll/ack + source spoof stripped
    core.submitAsk("second");
    const cmd=await (await fetch(base+"/command",{method:"POST",headers:H,
      body:JSON.stringify({action:"pending_asks"})})).json();
    assert.equal(cmd.asks.length,1);
    core.pause("takeover");
    const spoof=await (await fetch(base+"/command",{method:"POST",headers:H,
      body:JSON.stringify({action:"resume",source:"ui"})})).json();
    assert.equal(spoof.code,"resume_cooldown");
  } finally{ await srv.close(); }
});

test("takeover resume guard: cooldown, explicit, UI, user-stop",async()=>{
  const c=new RockyCore({driver:fake(),resumeCooldownMs:60000});
  c.pause("takeover");
  assert.equal((await c.run({action:"resume"})).code,"resume_cooldown");
  assert.equal((await c.run({action:"resume",reason:"x"})).code,"resume_cooldown");
  assert.equal((await c.run({action:"resume",reason:"Harshith said continue",confirm:true})).ok,true);
  c.pause("user_stop");
  assert.equal((await c.run({action:"resume"})).code,"resume_cooldown");
  assert.equal((await c.run({action:"resume",source:"ui"})).ok,true); // UI button path
  await c.run({action:"stop"}); // brain's own stop: brain may resume
  assert.equal((await c.run({action:"resume"})).ok,true);
  const c2=new RockyCore({driver:fake(),resumeCooldownMs:1}); c2.pause("takeover");
  await new Promise(r=>setTimeout(r,5));
  assert.equal((await c2.run({action:"resume"})).ok,true); // cooldown elapsed
  assert.equal((await c.run({action:"batch",steps:[{action:"resume"}]})).ok,false);
});

test("approval: widened labels, coordinate any/near, context, elements_error",async()=>{
  const seen=[];
  const els=[{label:"Editor",bounds:{x:0,y:0,width:500,height:500}},
             {label:"Discard",bounds:{x:100,y:100,width:80,height:24}}];
  const c=new RockyCore({driver:fake({elements:els}),
    approve:async(a)=>{seen.push(a);return false;}});
  let o=await c.run({action:"observe"});
  // point inside safe container AND risky button -> gated, smallest risky named
  assert.equal((await c.run({action:"click",x:120,y:110,frame_id:o.frame_id})).code,"not_approved");
  assert.equal(seen[0].label,"Discard");
  assert.equal(seen[0].window_title,"News - Brave"); assert.equal(seen[0].window_app,"brave");
  assert.deepEqual(seen[0].point,{x:120,y:110}); assert.ok(seen[0].bounds);
  o=await c.run({action:"observe"});
  assert.equal((await c.run({action:"click",x:186,y:110,frame_id:o.frame_id})).code,"not_approved"); // 6px near
  for(const label of ["Remove","Sign out","Reset","Clear","Overwrite","Empty Recycle Bin","Close all","Confirm","Buy"]){
    const cc=new RockyCore({driver:fake({elements:[{label,x:10,y:10,bounds:{x:0,y:0,width:50,height:20}}]}),
      approve:async()=>false});
    const oo=await cc.run({action:"observe"});
    assert.equal((await cc.run({action:"click",label,frame_id:oo.frame_id})).code,"not_approved",label);
  }
  // elements error surfaced, approval_check honest about blindness
  const c3=new RockyCore({driver:fake({elementsFn:async()=>{throw Error("UIA down");}})});
  const o3=await c3.run({action:"observe"});
  assert.match(o3.elements_error,/UIA down/); assert.equal(o3.elements_available,false);
  const r3=await c3.run({action:"click",x:5,y:5,frame_id:o3.frame_id});
  assert.equal(r3.approval_check,"elements_error"); assert.match(r3.elements_error,/UIA down/);
  const c4=new RockyCore({driver:fake()}); const o4=await c4.run({action:"observe"});
  assert.equal((await c4.run({action:"click",x:5,y:5,frame_id:o4.frame_id})).approval_check,"no_elements");
  // approval timeout = deny
  const c5=new RockyCore({driver:fake(),approve:()=>new Promise(()=>{}),approvalTimeoutMs:30});
  assert.equal((await c5.run({action:"lock"})).code,"not_approved");
});

test("app matching: title/class/pid, no title false-positive, protection",async()=>{
  const wins=[
    {id:"1",title:"Notepad tutorial - Brave",app:"",className:"Chrome_WidgetWin_1",pid:10,visible:true,foreground:true},
    {id:"2",title:"notes.txt - Notepad",app:"",className:"Notepad",pid:11,visible:true},
    {id:"3",title:"Downloads",app:"",className:"CabinetWClass",pid:12,visible:true},
    {id:"4",title:"untitled - Paint",app:"",className:"MSPaintApp",pid:13,visible:true},
    {id:"5",title:"Muse",app:"",className:"Chrome_WidgetWin_1",pid:14,visible:true},
    {id:"6",title:"Rocky",app:"",className:"Chrome_WidgetWin_1",pid:15,visible:true},
    {id:"7",title:"Tailscale",app:"",className:"Chrome_WidgetWin_1",pid:16,visible:true},
    {id:"8",title:"Other page",app:"",className:"Chrome_WidgetWin_1",pid:10,visible:true}];
  const en=enrichWindows(wins);
  assert.equal(en[0].app,"brave"); assert.equal(en[7].app,"brave"); // pid inherit
  const c=new RockyCore({driver:fake({wins})});
  assert.deepEqual(c.match(wins,"notepad").map(w=>w.id),["2"]); // not the Brave tutorial
  assert.deepEqual(c.match(wins,"File Explorer").map(w=>w.id),["3"]);
  assert.deepEqual(c.match(wins,"explorer").map(w=>w.id),["3"]);
  assert.deepEqual(c.match(wins,"MS Paint").map(w=>w.id),["4"]);
  assert.deepEqual(c.match(wins,"brave").map(w=>w.id).sort(),["1","8"]);
  assert.deepEqual(c.match(wins,"pid:11").map(w=>w.id),["2"]);
  const seen=[]; const c2=new RockyCore({driver:fake({wins}),approve:async a=>{seen.push(a);return true;}});
  const all=await c2.run({action:"close_all"});
  assert.equal(all.ok,true);
  assert.deepEqual(all.closed.map(w=>w.id).sort(),["1","2","3","4","8"]); // Muse/Rocky/Tailscale kept
  assert.equal((await c.run({action:"close_app",text:"Muse"})).code,"not_found"); // protected
});

test("audit: scroll 0, ambiguous label, verify focus/open, busy read-only",async()=>{
  const d=fake(),c=new RockyCore({driver:d}); const o=await c.run({action:"observe"});
  const sc=await c.run({action:"scroll",dy:0,frame_id:o.frame_id});
  assert.equal(sc.scrolled,0); assert.equal(d.calls.filter(x=>x[0]==="scroll").length,0);
  const els=[{label:"OK",x:1,y:1},{label:"OK",x:2,y:2}];
  const c2=new RockyCore({driver:fake({elements:els})}); const o2=await c2.run({action:"observe"});
  assert.equal((await c2.run({action:"click",label:"OK",frame_id:o2.frame_id})).code,"ambiguous_element");
  // focus that does not take effect is not fake success
  const wins=[{id:"1",title:"News - Brave",app:"",className:"Chrome_WidgetWin_1",pid:10,visible:true,foreground:false},
              {id:"2",title:"notes - Notepad",app:"",className:"Notepad",pid:11,visible:true,foreground:true}];
  const c3=new RockyCore({driver:fake({wins,windowAction:async()=>({})})});
  const f=await c3.run({action:"focus_window",text:"brave"});
  assert.equal(f.ok,false); assert.equal(f.code,"verify_failed"); assert.equal(f.verified,false);
  const c4=new RockyCore({driver:fake()});
  assert.equal((await c4.run({action:"open_app",text:"Brave"})).verified,true);
  assert.equal((await c4.run({action:"open_app",text:"Notepad"})).verified,false);
  assert.equal((await c4.run({action:"open_url",text:"https://example.com"})).verified,null);
  assert.equal((await c4.run({action:"drag",points:[{x:1,y:1}]})).ok,false);
  // status/asks readable while busy
  c4.busy=true;
  assert.equal((await c4.run({action:"status"})).ok,true);
  assert.equal((await c4.run({action:"pending_asks"})).ok,true);
  assert.equal((await c4.run({action:"volume_up"})).fast_lane,true); // fast lane bypasses busy
  c4.busy=false;
});

test("queue: multiple instructions run in order, none rejected busy",async()=>{
  const order=[]; const d=fake(); d.openApp=async t=>{order.push(t);
    await new Promise(r=>setTimeout(r,30)); return {opened:t};};
  const c=new RockyCore({driver:d});
  const p1=c.run({action:"open_app",text:"Brave"});
  const p2=c.run({action:"open_app",text:"Notepad"});
  const p3=c.run({action:"set_volume",percent:50});
  const [r1,r2,r3]=await Promise.all([p1,p2,p3]);
  assert.equal(r1.ok,true); assert.equal(r2.queued,true); assert.equal(r3.fast_lane,true);
  assert.deepEqual(order,["Brave","Notepad"]);
});
