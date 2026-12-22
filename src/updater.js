// Rocky updater: dormant, notify-only update check. No electron-updater,
// no silent download/install (unsigned builds would trip SmartScreen on
// every silent update anyway, and silent-installing an unsigned binary
// fetched over the network would be unsafe). Configured only by Harshith:
// Settings field in the home screen, env ROCKY_UPDATE_URL, or
// userData/rocky-config.json {"update_url": "..."} — never by a brain
// command (there is deliberately no update_set_* core action).
// Feed formats, auto-detected from the JSON shape:
//  1. latest.json: {"version":"2.1.0","download_url":"https://...",
//     "notes":"...","sha256":"<64 hex, optional>"} — host it anywhere
//     https (GitHub release asset, Drive direct-download link, gist raw).
//  2. GitHub Releases API: https://api.github.com/repos/<owner>/<repo>/
//     releases/latest (or .../releases) — version from tag_name, download
//     from the Rocky-Setup-*.exe asset (else any .exe, else .zip, else
//     the release page), notes from body, sha256 from asset digest.
// A newer version is only reported/notified; Harshith downloads and
// installs manually (SmartScreen "More info -> Run anyway" until signed).
const fs=require("node:fs"),path=require("node:path");
const MAX_BODY=512*1024,TIMEOUT_MS=5000; // GH release JSON > 64KB with assets
function parseVersion(v){
  const m=/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(v||"").trim());
  return m?{parts:[+m[1],+m[2],+m[3]],pre:m[4]||null}:null;
}
function compareVersions(a,b){ // >0 when a is newer than b
  const x=parseVersion(a),y=parseVersion(b);
  if(!x||!y) return null;
  for(let i=0;i<3;i++) if(x.parts[i]!==y.parts[i]) return x.parts[i]-y.parts[i];
  if(x.pre===y.pre) return 0;
  if(!x.pre) return 1; if(!y.pre) return -1; // release > prerelease
  return x.pre<y.pre?-1:1;
}
// https anywhere; http only on loopback (local test server). No credentials.
function validUpdateUrl(u){
  let url; try{ url=new URL(String(u||"")); }catch{ return null; }
  if(url.username||url.password) return null;
  if(url.protocol==="https:") return url;
  if(url.protocol==="http:"&&["127.0.0.1","localhost","[::1]"].includes(url.hostname)) return url;
  return null;
}
const cleanSha=v=>{ const m=/^(?:sha256:)?([0-9a-f]{64})$/i.exec(String(v||"").trim());
  return m?m[1].toLowerCase():null; };
// Normalize either feed shape to {version,download_url,notes,sha256,feed}
// or throw with an honest reason. Pure: unit-tested without network.
function normalizeFeed(data){
  if(Array.isArray(data)){ // GitHub /releases list: newest stable wins
    const rel=data.find(r=>r&&!r.draft&&!r.prerelease&&parseVersion(r.tag_name));
    if(!rel) throw Error("no stable (non-prerelease) GitHub release in feed");
    return normalizeFeed(rel);
  }
  if(data&&typeof data==="object"&&data.tag_name!==undefined){ // GitHub release
    if(!parseVersion(data.tag_name))
      throw Error(`GitHub release tag "${String(data.tag_name).slice(0,40)}" is not a version like v2.1.0`);
    const assets=Array.isArray(data.assets)?data.assets:[];
    const pick=re=>assets.find(a=>a&&re.test(String(a.name||""))&&a.browser_download_url);
    const asset=pick(/setup.*\.exe$/i)||pick(/\.exe$/i)||pick(/\.zip$/i);
    return {feed:"github_releases",version:String(data.tag_name).replace(/^v/i,""),
      download_url:asset?.browser_download_url||data.html_url||null,
      notes:typeof data.body==="string"?data.body:null,
      sha256:cleanSha(asset?.digest),prerelease:!!data.prerelease};
  }
  if(data&&typeof data==="object"&&parseVersion(data.version)) // latest.json
    return {feed:"version_json",version:String(data.version).replace(/^v/i,""),
      download_url:data.download_url||null,
      notes:typeof data.notes==="string"?data.notes:null,
      sha256:cleanSha(data.sha256),prerelease:!!parseVersion(data.version).pre};
  throw Error("update JSON needs {\"version\":\"2.1.0\",...} or a GitHub Releases response");
}
class Updater{
  constructor({url="",version="0.0.0",configFile=null,fetchImpl=null}={}){
    this.version=version; this.fetchImpl=fetchImpl||globalThis.fetch;
    this.configFile=configFile;
    this.configError=null; this.last=null; this.inflight=null; this.source=null;
    let configured=String(url||"").trim();
    if(configured) this.source="env";
    if(!configured&&configFile){
      try{ const v=JSON.parse(fs.readFileSync(configFile,"utf8"));
        configured=String(v?.update_url||"").trim();
        if(configured) this.source="config";
      }catch(e){ if(e.code!=="ENOENT") this.configError=`rocky-config.json: ${e.message||e}`; }
    }
    this.url=configured?validUpdateUrl(configured):null;
    if(configured&&!this.url){ this.source=null;
      this.configError="update_url must be https (http only on loopback), no credentials"; }
  }
  get configured(){ return !!this.url; }
  // Full feed URL only for the local Settings field (main -> renderer).
  // status() deliberately omits it: a Drive link id is a sharing capability
  // and the brain has no need for it.
  get feedUrl(){ return this.url?this.url.href:""; }
  status(){ return {configured:this.configured,source:this.source,
    current_version:this.version,
    update_available:!!this.last?.update_available,
    latest_version:this.last?.latest_version||null,
    ...(this.last?.update_available&&this.last?.download_url
      ?{download_url:this.last.download_url}:{}),
    ...(this.last?.update_available&&this.last?.sha256
      ?{sha256:this.last.sha256}:{}),
    checked_at:this.last?.checked_at||null,
    ...(this.configError?{config_error:this.configError}:{}),
    ...(this.last?.error?{last_error:this.last.error}:{})}; }
  // Settings-field save (local UI only, via main IPC — never a brain
  // command). Empty string clears. Invalid URL changes nothing.
  setUrl(raw){
    const value=String(raw||"").trim();
    const url=value?validUpdateUrl(value):null;
    if(value&&!url) return {ok:false,error:"Feed URL must be https (http only on loopback), with no username/password."};
    if(this.configFile){
      try{ let cfg={};
        try{ cfg=JSON.parse(fs.readFileSync(this.configFile,"utf8"))||{}; }
        catch(e){ if(e.code!=="ENOENT") throw e; }
        if(value) cfg.update_url=url.href; else delete cfg.update_url;
        fs.mkdirSync(path.dirname(this.configFile),{recursive:true});
        const tmp=this.configFile+".tmp";
        fs.writeFileSync(tmp,JSON.stringify(cfg,null,2)+"\n");
        fs.renameSync(tmp,this.configFile);
      }catch(e){ return {ok:false,error:`Could not save rocky-config.json: ${String(e.message||e).slice(0,160)}`}; }
    }
    this.url=url; this.source=value?"settings":null;
    this.configError=null; this.last=null; // stale result was for the old feed
    return {ok:true,...this.status()};
  }
  async check(){
    if(this.inflight) return this.inflight;
    this.inflight=this.doCheck().finally(()=>{this.inflight=null;});
    return this.inflight;
  }
  async doCheck(){
    const base={ok:true,action:"update_check",configured:this.configured,
      source:this.source,current_version:this.version,update_available:false,
      checked_at:new Date().toISOString(),download:"manual_only",
      note:"notify-only: Rocky never downloads or installs updates by itself"};
    if(!this.configured)
      return {...base,latest_version:null,
        note:"updater dormant: set the feed URL in Rocky Settings (or ROCKY_UPDATE_URL / update_url in rocky-config.json) to enable checks",
        ...(this.configError?{config_error:this.configError}:{})};
    try{
      // Redirects followed (Drive direct links and GitHub
      // releases/latest/download/... both 302), but the FINAL url must
      // still pass the same https/loopback rule — no downgrade to http.
      const res=await this.fetchImpl(this.url.href,{redirect:"follow",
        signal:AbortSignal.timeout(TIMEOUT_MS),
        headers:{accept:"application/vnd.github+json, application/json",
          "user-agent":`Rocky/${this.version} update-check`}});
      if(res.url&&!validUpdateUrl(res.url))
        throw Error("update feed redirected to a non-https URL, refused");
      if(!res.ok) throw Error(`update server HTTP ${res.status}`);
      const feed=normalizeFeed(JSON.parse(await readCapped(res,MAX_BODY)));
      const newer=compareVersions(feed.version,this.version)>0;
      const dl=feed.download_url?validUpdateUrl(feed.download_url):null;
      const out={...base,feed:feed.feed,latest_version:feed.version,
        update_available:newer,
        ...(feed.prerelease?{prerelease:true}:{}),
        ...(newer&&dl?{download_url:dl.href}:{}),
        ...(newer&&feed.download_url&&!dl?{download_url_rejected:"download_url must be https"}:{}),
        ...(newer&&feed.sha256?{sha256:feed.sha256}:{}),
        ...(feed.notes?{notes:feed.notes.slice(0,500)}:{})};
      this.last=out; return out;
    }catch(e){
      const out={...base,ok:false,latest_version:this.last?.latest_version||null,
        update_available:!!this.last?.update_available,
        ...(this.last?.download_url?{download_url:this.last.download_url}:{}),
        error:`update check failed: ${String(e.message||e).slice(0,200)}`,
        code:"update_check_failed"};
      this.last={...out}; return out;
    }
  }
}
async function readCapped(res,cap){
  if(!res.body?.getReader) { const t=await res.text();
    if(t.length>cap) throw Error("update JSON too large"); return t; }
  const reader=res.body.getReader(),chunks=[]; let n=0;
  for(;;){ const {done,value}=await reader.read(); if(done) break;
    n+=value.length; if(n>cap){ await reader.cancel().catch(()=>{});
      throw Error("update JSON too large"); } chunks.push(value); }
  return Buffer.concat(chunks).toString("utf8");
}
function configPath(dataDir){ return dataDir?path.join(dataDir,"rocky-config.json"):null; }
module.exports={Updater,compareVersions,parseVersion,validUpdateUrl,normalizeFeed,configPath};
