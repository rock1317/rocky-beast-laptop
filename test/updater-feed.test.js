// Task A: GitHub Releases + latest.json feeds, Settings-field persistence,
// notify-only guarantees. No network: fetch is faked.
const test=require("node:test"),assert=require("node:assert");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {Updater,normalizeFeed}=require("../src/updater");
const {RockyCore}=require("../src/core");
const root=path.join(__dirname,"..");
const read=f=>fs.readFileSync(path.join(root,f),"utf8");
const tmp=()=>fs.mkdtempSync(path.join(os.tmpdir(),"rocky-upd-"));
const jsonRes=(data,extra={})=>({ok:true,status:200,
  text:async()=>JSON.stringify(data),...extra});
const SHA="a".repeat(64);
const ghRelease={tag_name:"v2.1.0",draft:false,prerelease:false,
  html_url:"https://github.com/o/r/releases/tag/v2.1.0",body:"tray fixes",
  assets:[
    {name:"Rocky-2.1.0-win-x64.zip",
     browser_download_url:"https://github.com/o/r/releases/download/v2.1.0/Rocky-2.1.0-win-x64.zip"},
    {name:"Rocky-Setup-2.1.0-x64.exe",digest:`sha256:${SHA}`,
     browser_download_url:"https://github.com/o/r/releases/download/v2.1.0/Rocky-Setup-2.1.0-x64.exe"}]};

test("normalizeFeed: GitHub release picks Setup exe + digest; latest.json passthrough",()=>{
  const g=normalizeFeed(ghRelease);
  assert.equal(g.feed,"github_releases"); assert.equal(g.version,"2.1.0");
  assert.match(g.download_url,/Rocky-Setup-2\.1\.0-x64\.exe$/);
  assert.equal(g.sha256,SHA); assert.equal(g.notes,"tray fixes");
  // no exe asset: zip, then release page
  assert.match(normalizeFeed({...ghRelease,assets:[ghRelease.assets[0]]}).download_url,/\.zip$/);
  assert.equal(normalizeFeed({...ghRelease,assets:[]}).download_url,ghRelease.html_url);
  const l=normalizeFeed({version:"v2.2.0",download_url:"https://x.example/s.exe",
    notes:"n",sha256:SHA.toUpperCase()});
  assert.deepEqual([l.feed,l.version,l.sha256],["version_json","2.2.0",SHA]);
  assert.equal(normalizeFeed({version:"2.2.0",sha256:"junk"}).sha256,null);
  assert.throws(()=>normalizeFeed({tag_name:"nightly"}),/not a version/);
  assert.throws(()=>normalizeFeed({hello:1}),/latest\.json|GitHub/);
  assert.throws(()=>normalizeFeed(null),/GitHub/);
});

test("normalizeFeed: releases list skips draft/prerelease, errors if none stable",()=>{
  const list=[{...ghRelease,tag_name:"v3.0.0-beta",prerelease:true},
    {...ghRelease,tag_name:"v2.9.0",draft:true},ghRelease];
  assert.equal(normalizeFeed(list).version,"2.1.0");
  assert.throws(()=>normalizeFeed(list.slice(0,2)),/no stable/);
});

test("check: GitHub feed end-to-end, notify-only, status has download+sha, no feed URL leak",async()=>{
  const seen=[];
  const u=new Updater({url:"https://api.github.com/repos/o/r/releases/latest",
    version:"2.0.0",fetchImpl:async(url,opts)=>{seen.push([url,opts]);
      return jsonRes(ghRelease,{url});}});
  const r=await u.check();
  assert.equal(r.ok,true,JSON.stringify(r));
  assert.equal(r.feed,"github_releases"); assert.equal(r.update_available,true);
  assert.equal(r.latest_version,"2.1.0"); assert.equal(r.sha256,SHA);
  assert.equal(r.download,"manual_only"); assert.equal(seen.length,1);
  assert.equal(seen[0][1].redirect,"follow");
  const s=u.status();
  assert.equal(s.source,"env"); assert.match(s.download_url,/Rocky-Setup/);
  assert.ok(!JSON.stringify(s).includes("api.github.com"),
    "status (brain-visible) must not carry the feed URL");
  assert.equal(u.feedUrl,"https://api.github.com/repos/o/r/releases/latest");
});

test("check: Drive-style redirect ok, http downgrade redirect refused",async()=>{
  const drive=new Updater({url:"https://drive.google.com/uc?export=download&id=FILEID",
    version:"2.0.0",fetchImpl:async()=>jsonRes(
      {version:"2.1.0",download_url:"https://drive.google.com/uc?export=download&id=SETUP"},
      {url:"https://drive.usercontent.google.com/download?id=FILEID"})});
  const r=await drive.check();
  assert.equal(r.ok,true,JSON.stringify(r)); assert.equal(r.update_available,true);
  const evil=new Updater({url:"https://example.com/latest.json",version:"2.0.0",
    fetchImpl:async()=>jsonRes({version:"9.9.9"},{url:"http://evil.example/latest.json"})});
  const bad=await evil.check();
  assert.equal(bad.ok,false); assert.match(bad.error,/non-https/);
  assert.equal(bad.update_available,false);
});

test("setUrl: persists to rocky-config.json preserving other keys, clear + invalid",async()=>{
  const dir=tmp(),file=path.join(dir,"rocky-config.json");
  fs.writeFileSync(file,JSON.stringify({other_setting:true,
    update_url:"https://old.example/latest.json"}));
  const u=new Updater({version:"2.0.0",configFile:file,
    fetchImpl:async()=>jsonRes({version:"2.0.0"})});
  assert.equal(u.source,"config"); assert.equal(u.configured,true);
  const bad=u.setUrl("http://example.com/latest.json");
  assert.equal(bad.ok,false);
  assert.equal(u.feedUrl,"https://old.example/latest.json","invalid save changes nothing");
  const ok=u.setUrl("https://api.github.com/repos/o/r/releases/latest");
  assert.equal(ok.ok,true); assert.equal(u.source,"settings");
  const saved=JSON.parse(fs.readFileSync(file,"utf8"));
  assert.equal(saved.other_setting,true,"other config keys preserved");
  assert.equal(saved.update_url,"https://api.github.com/repos/o/r/releases/latest");
  // fresh instance (restart) reads it back as config
  assert.equal(new Updater({version:"2.0.0",configFile:file}).configured,true);
  assert.equal(u.setUrl("").ok,true);
  assert.equal(u.configured,false); assert.equal(u.source,null);
  assert.equal(JSON.parse(fs.readFileSync(file,"utf8")).update_url,undefined);
  fs.rmSync(dir,{recursive:true,force:true});
});

test("brain cannot set the feed: no core action, cmd.url ignored",async()=>{
  const driver={windows:async()=>[],screenshot:async()=>null,cursor:async()=>({x:0,y:0})};
  const c=new RockyCore({driver,version:"2.0.0",
    fetchImpl:async()=>{throw Error("must not fetch");}});
  for(const action of ["update_set_url","update_set","set_update_url"]){
    const r=await c.run({action,url:"https://evil.example/latest.json"});
    assert.equal(r.ok,false,action);
  }
  assert.equal(c.updater.configured,false);
  const core=read("src/core.js");
  assert.doesNotMatch(core,/update_set|setUrl/,"core/brain path never sets feed");
});

test("wiring: Settings field + IPC + notification + 6h check, no silent install anywhere",()=>{
  const main=read("src/main.js"),home=read("src/ui/home.html"),
    ui=read("src/ui/ui.js"),preload=read("src/preload.js"),pkg=read("package.json");
  for(const id of ["updateUrl","updateSave","updateCheck","updateDownload"])
    assert.ok(home.includes(`id="${id}"`),id);
  assert.match(home,/One click update/);
  for(const ch of ["rocky:update-set-url","rocky:update-check","rocky:update-open-download"])
    assert.ok(main.includes(`"${ch}"`)&&preload.includes(`"${ch}"`),ch);
  assert.match(main,/new Notification\(/);
  assert.match(main,/6\*60\*60\*1000/); // periodic re-check
  assert.match(main,/validUpdateUrl\(url\)/); // download link re-validated in main
  assert.match(ui,/api\.updateSetUrl\(/); assert.match(ui,/api\.updateCheck\(\)/);
  // honest signing: no fake cert, no electron-updater, no auto-install
  assert.doesNotMatch(pkg,/electron-updater|certificateFile|certificatePassword/);
  assert.doesNotMatch(main+read("src/updater.js"),
    /autoUpdater|quitAndInstall|checkForUpdatesAndNotify/);
});
