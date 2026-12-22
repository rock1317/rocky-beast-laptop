const test=require("node:test"),assert=require("node:assert");
const {RockyCore}=require("../src/core");
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
test("live feed demand-gated: no listener = no capture, listener = frames",async()=>{
  let shots=0;
  const d={windows:async()=>[{id:"1",title:"Brave",app:"brave",visible:true,foreground:true,bounds:{x:0,y:0,width:1000,height:700}}],
    screenshot:async(_fg,opts)=>{shots++;assert.equal(opts.width,640);return "data:image/jpeg;base64,AAAA"+shots;},
    cursor:async()=>({x:1,y:1}),elements:async()=>[],lastInputAt:async()=>null};
  const c=new RockyCore({driver:d});
  const stop=c.startLiveFeed({intervalMs:20});
  await sleep(90); assert.equal(shots,0,"no capture with nobody watching");
  const off=c.onEvent(()=>{});
  await sleep(90); assert.ok(shots>=1,"capture starts when brain listens");
  off(); stop();
});
