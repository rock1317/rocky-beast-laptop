// Speed swarm A: element cache, verify modes, parallel observe, batch
// windows-verify, live-feed-first actable frames. Mock driver counts calls.
const test=require("node:test"),assert=require("node:assert");
const {RockyCore}=require("../src/core");
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function fake(over={}){
  const calls={elements:0,screenshots:[],click:[],type:[],key:[],scroll:0,move:0};
  let wins=over.wins||[{id:"1",title:"News - Brave",app:"",className:"Chrome_WidgetWin_1",
    pid:10,visible:true,foreground:true,bounds:{x:0,y:0,width:1000,height:700}}];
  let els=over.elements||[];
  const d={calls,get wins(){return wins},set wins(v){wins=v},
    get els(){return els},set els(v){els=v},
    windows:async()=>wins.map(w=>({...w})),
    screenshot:over.screenshot||(async(_fg,opts)=>{calls.screenshots.push(opts||null);
      return {image:"data:image/jpeg;base64,AAAA"+calls.screenshots.length,
        width:opts?.width||1024,height:600,screen_width:1920,screen_height:1080};}),
    cursor:async()=>({x:1,y:2}),
    elements:over.elementsFn||(async()=>{calls.elements++;return els;}),
    lastInputAt:async()=>null,
    click:async(...a)=>{calls.click.push(a);if(over.onClick)over.onClick(d);},
    move:async()=>{calls.move++;},drag:async()=>{},
    type:async(t)=>calls.type.push(t),key:async(k)=>calls.key.push(k),
    scroll:async()=>{calls.scroll++;},
    openUri:async(u)=>({opened:u}),openApp:async(n)=>({opened:n}),openFolder:async(n)=>({opened:n}),
    closeWindow:async(w)=>{wins=wins.filter(x=>x.id!==w.id);},
    windowAction:async()=>({}),getBrightness:async()=>50,setBrightness:async(p)=>p,
    power:async(k)=>({[k]:true})};
  return d;
}

test("cache: observe->coordinate risky click + label click reuse, no re-walk",async()=>{
  const els=[{label:"Discard",x:120,y:110,bounds:{x:100,y:100,width:80,height:24}},
             {label:"Save",x:300,y:110,bounds:{x:280,y:100,width:60,height:24}}];
  const seen=[];
  const d=fake({elements:els}),c=new RockyCore({driver:d,approve:async a=>{seen.push(a);return false;}});
  const o=await c.run({action:"observe"});
  assert.equal(d.calls.elements,1);
  assert.deepEqual(d.calls.screenshots[0],{width:1024,quality:65}); // observe full
  const r=await c.run({action:"click",x:120,y:110,frame_id:o.frame_id});
  assert.equal(r.code,"not_approved"); assert.equal(seen[0].label,"Discard");
  assert.equal(d.calls.elements,1,"cached elements gated the risky click");
  const o2=await c.run({action:"observe"});
  const r2=await c.run({action:"click",label:"Save",frame_id:o2.frame_id});
  assert.equal(r2.ok,true,JSON.stringify(r2));
  assert.equal(d.calls.elements,2,"label click used cache, only 2nd observe walked");
  assert.deepEqual(d.calls.click[0],[300,110,"left",1]);
});

test("cache: stale (>TTL) and different-window re-walk; action invalidates",async()=>{
  const d=fake({elements:[{label:"Save",x:1,y:1}]}),
        c=new RockyCore({driver:d,elementCacheTtlMs:20});
  const o=await c.run({action:"observe"}); await sleep(30);
  const r=await c.run({action:"click",x:500,y:500,frame_id:o.frame_id});
  assert.equal(r.ok,true); assert.equal(d.calls.elements,2,"stale cache re-walked");
  // chained act on verify frame: cache invalidated by the click, re-walk
  const r2=await c.run({action:"click",x:500,y:500,frame_id:r.frame_id});
  assert.equal(r2.ok,true); assert.equal(d.calls.elements,3,"post-action re-walk (popup safety)");
  // different foreground window than cache: miss + Safe Loop stale_frame
  const d2=fake({elements:[]}),c2=new RockyCore({driver:d2});
  const oo=await c2.run({action:"observe"});
  d2.wins=[{id:"2",title:"notes - Notepad",app:"",className:"Notepad",pid:11,
    visible:true,foreground:true,bounds:{x:0,y:0,width:800,height:600}}];
  const rr=await c2.run({action:"click",x:5,y:5,frame_id:oo.frame_id});
  assert.equal(rr.code,"stale_frame"); assert.equal(d2.calls.elements,2,"window change = cache miss");
});

test("cache: elements_error cached, approval_check honest, no re-walk",async()=>{
  let n=0; const d=fake({elementsFn:async()=>{n++;throw Error("UIA down");}});
  const c=new RockyCore({driver:d});
  const o=await c.run({action:"observe"});
  assert.match(o.elements_error,/UIA down/);
  const r=await c.run({action:"click",x:5,y:5,frame_id:o.frame_id});
  assert.equal(r.approval_check,"elements_error"); assert.equal(n,1);
});

test("verify modes: light default input, true full, windows/false/feed no shot",async()=>{
  const d=fake(),c=new RockyCore({driver:d});
  let o=await c.run({action:"observe"});
  let r=await c.run({action:"click",x:5,y:5,frame_id:o.frame_id});
  assert.equal(r.verify_mode,"light"); assert.ok(r.screen); assert.ok(r.frame_id);
  assert.deepEqual(d.calls.screenshots.at(-1),{width:768,quality:50});
  r=await c.run({action:"type",text:"hi",frame_id:r.frame_id,verify:true});
  assert.deepEqual(d.calls.screenshots.at(-1),{width:1024,quality:65});
  const shots=d.calls.screenshots.length;
  r=await c.run({action:"key",text:"tab",frame_id:r.frame_id,verify:"windows"});
  assert.equal(d.calls.screenshots.length,shots); assert.equal(r.screen,null);
  assert.ok(r.frame_id,"windows verify still chains frame");
  r=await c.run({action:"key",text:"tab",frame_id:r.frame_id,verify:false});
  assert.equal(d.calls.screenshots.length,shots); assert.ok(r.frame_id);
  r=await c.run({action:"key",text:"tab",frame_id:r.frame_id,verify:"feed"});
  assert.equal(d.calls.screenshots.length,shots);
  assert.equal(r.frame_id,null); assert.match(r.note,/next feed frame/);
  assert.equal((await c.run({action:"key",text:"tab",verify:"bogus"})).ok,false);
  // move/scroll/media default: no screenshot
  o=await c.run({action:"observe"}); const s2=d.calls.screenshots.length;
  r=await c.run({action:"move",x:9,y:9,frame_id:o.frame_id});
  assert.equal(r.verify_mode,"windows"); assert.equal(d.calls.screenshots.length,s2);
  r=await c.run({action:"scroll",dy:100,frame_id:r.frame_id});
  assert.equal(d.calls.screenshots.length,s2);
  r=await c.run({action:"volume_up"});
  assert.equal(d.calls.screenshots.length,s2); assert.ok(r.frame_id);
});

test("batch: intermediate windows-verify (no shot), last light, popup stops",async()=>{
  const d=fake(),c=new RockyCore({driver:d});
  const o=await c.run({action:"observe"});
  const shots=d.calls.screenshots.length;
  const b=await c.run({action:"batch",steps:[
    {action:"click",x:5,y:5,frame_id:o.frame_id},
    {action:"type",text:"hi"},{action:"key",text:"tab"}]});
  assert.equal(b.ok,true,JSON.stringify(b));
  assert.equal(d.calls.screenshots.length,shots+1,"only last step screenshotted");
  assert.deepEqual(d.calls.screenshots.at(-1),{width:768,quality:50});
  assert.equal(b.results[0].verify_mode,"windows"); assert.equal(b.results[0].screen,null);
  assert.ok(b.results[0].frame_id&&b.results[1].frame_id,"frame chain kept");
  assert.equal(b.results[2].verify_mode,"light"); assert.ok(b.results[2].screen);
  // explicit intermediate verify:'feed' respected
  const o2=await c.run({action:"observe"}); const s2=d.calls.screenshots.length;
  const b2=await c.run({action:"batch",steps:[
    {action:"click",x:5,y:5,frame_id:o2.frame_id,verify:"feed"},
    {action:"type",text:"yo"}]});
  assert.equal(b2.ok,true,JSON.stringify(b2));
  assert.equal(b2.results[0].frame_id,null);
  assert.equal(d.calls.screenshots.length,s2+1);
  // window popup after step 1: windows-verify sees it, batch stops
  const d3=fake({onClick:dd=>{dd.wins=[...dd.wins,{id:"9",title:"Confirm",app:"",
    className:"#32770",pid:10,visible:true,foreground:false,
    bounds:{x:100,y:100,width:300,height:200}}];}});
  const c3=new RockyCore({driver:d3}); const o3=await c3.run({action:"observe"});
  const b3=await c3.run({action:"batch",steps:[
    {action:"click",x:5,y:5,frame_id:o3.frame_id},{action:"type",text:"blind"}]});
  assert.equal(b3.ok,false); assert.equal(b3.code,"popup_pending");
  assert.equal(d3.calls.type.length,0);
  // in-page popup created by step 1: cache invalidated, step-2 before-walk sees it
  const d4=fake({onClick:dd=>{dd.els=[{label:"Are you sure?",x:1,y:1},{label:"Cancel",x:2,y:2}];}});
  const c4=new RockyCore({driver:d4}); const o4=await c4.run({action:"observe"});
  const b4=await c4.run({action:"batch",steps:[
    {action:"click",x:5,y:5,frame_id:o4.frame_id},{action:"type",text:"blind"}]});
  assert.equal(b4.ok,false); assert.equal(b4.code,"popup_pending");
  assert.equal(d4.calls.type.length,0);
});

test("observe: elements + screenshot + cursor run in parallel",async()=>{
  let elStarted=false,shotStarted=false,release;
  const gate=new Promise(r=>release=r);
  const d=fake({elementsFn:async()=>{elStarted=true;await gate;return[];},
    screenshot:async()=>{shotStarted=true;await gate;return "data:image/jpeg;base64,AAAA";}});
  const c=new RockyCore({driver:d});
  const p=c.run({action:"observe"});
  await sleep(20);
  assert.equal(elStarted,true); assert.equal(shotStarted,true,
    "screenshot started before elements walk finished");
  release(); const o=await p; assert.equal(o.ok,true);
});

test("live feed first: feed frame_id actable, stale feed frame rejected",async()=>{
  const d=fake(),c=new RockyCore({driver:d});
  const frames=[]; const stop=c.startLiveFeed({intervalMs:15,onFrame:s=>frames.push(s)});
  await sleep(60); stop();
  assert.ok(frames.length>=1);
  const f=frames.at(-1);
  assert.equal(f.frame_source,"feed"); assert.equal(c.frame.source,"feed");
  assert.equal(c.frame.id,f.frame_id);
  const r=await c.run({action:"click",x:5,y:5,frame_id:f.frame_id});
  assert.equal(r.ok,true,JSON.stringify(r)); // no observe needed
  // expired feed frame: same TTL Safe Loop
  const d2=fake(),c2=new RockyCore({driver:d2,frameTtlMs:30});
  const frames2=[]; const stop2=c2.startLiveFeed({intervalMs:10,onFrame:s=>frames2.push(s)});
  await sleep(50); stop2(); await sleep(50);
  const stale=await c2.run({action:"click",x:5,y:5,frame_id:frames2.at(-1).frame_id});
  assert.equal(stale.ok,false); assert.equal(stale.code,"stale_frame");
  assert.equal(d2.calls.click.length,0);
});

test("live feed: older racing capture does not clobber newer observe frame",async()=>{
  let shotN=0,releaseFeed;
  const d=fake({screenshot:async(_fg,opts)=>{shotN++;
    if(shotN===1)await new Promise(r=>releaseFeed=r); // feed capture hangs
    return {image:"data:image/jpeg;base64,AAAA"+shotN,width:opts?.width||1024,
      height:600,screen_width:1920,screen_height:1080};}});
  const c=new RockyCore({driver:d});
  const frames=[]; const stop=c.startLiveFeed({intervalMs:15,onFrame:s=>frames.push(s)});
  await sleep(20); // feed capture started (seq assigned), still in flight
  const o=await c.run({action:"observe"}); // starts later, finishes first
  assert.equal(c.frame.id,o.frame_id); assert.equal(c.frame.source,"observe");
  releaseFeed(); await sleep(30); stop();
  assert.equal(c.frame.id,o.frame_id,"stale feed capture must not clobber observe");
  assert.equal(frames.length,0,"superseded feed frame not emitted");
  const r=await c.run({action:"click",x:5,y:5,frame_id:o.frame_id});
  assert.equal(r.ok,true);
});

test("settle defaults: input 40ms, window action 150ms",async()=>{
  const d=fake(),c=new RockyCore({driver:d});
  const o=await c.run({action:"observe"});
  let t=Date.now();
  await c.run({action:"click",x:5,y:5,frame_id:o.frame_id,verify:"windows"});
  assert.ok(Date.now()-t>=35,"input settle ~40ms");
  t=Date.now();
  await c.run({action:"focus_window",text:"brave",verify:"windows"});
  assert.ok(Date.now()-t>=140,"window settle ~150ms");
});

test("sensitive: cache/elements/screenshot withheld, input blocked",async()=>{
  const wins=[{id:"9",title:"Bank password",app:"brave",visible:true,foreground:true,
    bounds:{x:0,y:0,width:1000,height:700}}];
  const d=fake({wins,elements:[{label:"Password",x:1,y:1}]}),c=new RockyCore({driver:d});
  const o=await c.run({action:"observe"});
  assert.equal(o.sensitive,true); assert.equal(o.screen,null);
  assert.deepEqual(o.elements,[]); assert.equal(d.calls.elements,0);
  assert.equal(d.calls.screenshots.length,0);
  const r=await c.run({action:"click",x:1,y:1,frame_id:o.frame_id});
  assert.equal(r.code,"sensitive_blocked"); assert.equal(d.calls.elements,0);
});
