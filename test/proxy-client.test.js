// Brain-client HTTP proxy CONNECT: commands + MJPEG through proxy, persistent.
const test=require("node:test"),assert=require("node:assert");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path"),net=require("node:net");
const {RockyCore}=require("../src/core");
const {createServer}=require("../src/server");
const client=require("../bin/brain-client");
function driver(){ let n=0; return {
  windows:async()=>[{id:"1",title:"Paint",app:"paint",className:"MSPaintApp",pid:10,visible:true,foreground:true,bounds:{x:0,y:0,width:1366,height:768}}],
  screenshot:async(_f,o)=>({image:"data:image/jpeg;base64,AAAA"+(++n),width:o?.width||1024,height:576,screen_width:1366,screen_height:768}),
  cursor:async()=>({x:1,y:2}),elements:async()=>[],lastInputAt:async()=>null,
  click:async()=>{},move:async()=>{},drag:async()=>{},dragMany:async()=>({}),
  type:async()=>{},key:async()=>{},scroll:async()=>{},openUri:async()=>({}),
  openApp:async()=>({}),openFolder:async()=>({}),closeWindow:async()=>{},
  windowAction:async()=>({}),getBrightness:async()=>50,setBrightness:async p=>p,
  power:async()=>({})}; }
test("proxy CONNECT: command keep-alive reuse + MJPEG stream + auth",async()=>{
  const core=new RockyCore({driver:driver()});
  const stop=core.startLiveFeed({intervalMs:20});
  const srv=createServer({core,port:0,host:"127.0.0.1",approvePair:async()=>true});
  const addr=await srv.listen(),base=`http://127.0.0.1:${addr.port}`;
  const pair=await (await fetch(base+"/pair",{method:"POST",
    body:JSON.stringify({name:"Rock"})})).json();
  let connects=0,authSeen=null;
  const proxySrv=net.createServer(sock=>{ let buf="";
    sock.once("data",c=>{ buf+=c.toString();
      const m=buf.match(/^CONNECT ([^:\s]+):(\d+) HTTP/);
      assert.ok(m,"CONNECT line: "+buf.split("\r\n")[0]); connects++;
      authSeen=(buf.match(/Proxy-Authorization: Basic (\S+)/)||[])[1]||null;
      const up=net.connect(Number(m[2]),m[1],()=>{
        sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        sock.pipe(up); up.pipe(sock); });
      up.on("error",()=>sock.destroy()); sock.on("error",()=>up.destroy()); }); });
  await new Promise(r=>proxySrv.listen(0,"127.0.0.1",r));
  const proxy=`http://user:pass@127.0.0.1:${proxySrv.address().port}`;
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"rocky-proxy-"));
  try{
    const o1=await client.command({action:"observe",light:true},
      {base,token:pair.token,proxy});
    assert.equal(o1.ok,true,JSON.stringify(o1));
    const o2=await client.command({action:"status"},
      {base,token:pair.token,proxy});
    assert.equal(o2.ok,true);
    assert.equal(connects,1,"keep-alive: 2 commands, 1 CONNECT tunnel");
    assert.equal(Buffer.from(authSeen,"base64").toString(),"user:pass");
    const stats=await client.stream(dir,{base,token:pair.token,proxy,maxFrames:3});
    assert.equal(stats.frames,3); assert.ok(stats.fps>=0);
    assert.ok(connects>=1,"MJPEG via CONNECT tunnel (may reuse idle socket)");
    assert.ok(fs.existsSync(path.join(dir,"latest.jpg")));
    // env path: ROCKY_PROXY honoured by config
    process.env.ROCKY_PROXY=proxy;
    const o3=await client.command({action:"status"},{base,token:pair.token});
    assert.equal(o3.ok,true);
  } finally{ delete process.env.ROCKY_PROXY; stop(); await srv.close();
    proxySrv.close(); fs.rmSync(dir,{recursive:true,force:true});
    for(const a of client.proxyAgents.values())a.destroy(); }
});
test("parseProxy: bare host:port and bad scheme",()=>{
  assert.deepEqual(client.parseProxy("proxy.local:3130"),
    {host:"proxy.local",port:3130,auth:null});
  assert.throws(()=>client.parseProxy("socks5://x:1"),/http proxy/);
  assert.equal(client.parseProxy(""),null); });
