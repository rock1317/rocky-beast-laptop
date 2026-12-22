const test=require("node:test"),assert=require("node:assert");
const {dirtyRects}=require("../src/dirty-rect");
const {RockyCore}=require("../src/core");
const {createServer}=require("../src/server");
test("dirtyRects: small change = bounds, no change, big = full",()=>{
  const w=128,h=96,a=Buffer.alloc(w*h*4,10),b=Buffer.from(a);
  for(let y=40;y<50;y++)for(let x=40;x<50;x++){const i=(y*w+x)*4;b[i]=250;}
  const d=dirtyRects(a,b,w,h); assert.equal(d.changed,true); assert.equal(d.full,false);
  assert.ok(d.bounds.x<=40&&d.bounds.y<=40&&d.ratio<0.2,JSON.stringify(d));
  assert.equal(dirtyRects(a,a,w,h).changed,false);
  const c=Buffer.alloc(w*h*4,200); assert.equal(dirtyRects(a,c,w,h).full,true);
  assert.equal(dirtyRects(null,a,w,h).full,true); });
test("prefetch warms elements after observe; status reports stream caps",async()=>{
  let walks=0; const driver={windows:async()=>[{id:"1",title:"Paint",app:"paint",className:"MSPaintApp",pid:1,visible:true,foreground:true,bounds:{x:0,y:0,width:800,height:600}}],
    screenshot:async()=>({image:"data:image/jpeg;base64,AAAA",width:640,height:360,screen_width:1366,screen_height:768}),
    cursor:async()=>null,elements:async()=>{walks++;return[];},lastInputAt:async()=>null};
  const core=new RockyCore({driver});
  const o=await core.run({action:"observe",light:true}); assert.equal(o.ok,true);
  await new Promise(r=>setTimeout(r,250));
  assert.ok(core.prefetchStats.count>=1,JSON.stringify(core.prefetchStats));
  assert.ok(walks>=2,"observe walk + prefetch walk");
  const st=core.status(); assert.equal(st.stream.h264.supported,false);
  assert.equal(st.stream.dirty_rect,true); });
test("h264 endpoint honest 501 fallback mjpeg",async()=>{
  const driver={windows:async()=>[],screenshot:async()=>null,cursor:async()=>null,elements:async()=>[],lastInputAt:async()=>null};
  const core=new RockyCore({driver});
  const srv=createServer({core,port:0,host:"127.0.0.1",approvePair:async()=>true});
  const addr=await srv.listen(),base=`http://127.0.0.1:${addr.port}`;
  try{ const pair=await (await fetch(base+"/pair",{method:"POST",body:JSON.stringify({name:"Rock"})})).json();
    const r=await fetch(base+"/stream.h264",{headers:{authorization:`Bearer ${pair.token}`}});
    assert.equal(r.status,501); const j=await r.json();
    assert.equal(j.supported,false); assert.equal(j.fallback,"/stream.mjpg");
  } finally{ await srv.close(); } });
