// Rocky workflows: named action sequences, persisted in userData JSON.
// Replay goes step-by-step through core.exec (injected runStep), so every
// safety gate still applies per step: takeover pause, sensitive-window block,
// popup block, Safe Loop frame check, and Harshith approval for gated steps.
// A denied/timed-out approval or any step error stops the replay; nothing
// here can bypass approval. Saved steps never carry `source` (UI spoof) or
// `frame_id` (stale by replay time; core re-frames with the Safe Loop rules).
const fs=require("node:fs"),path=require("node:path");
const MAX_STEPS=50,MAX_WORKFLOWS=100,MAX_BYTES=256*1024;
// Allowlist: laptop actions only. No workflow_* (recursion), no batch
// (nesting), no stop/resume (a saved sequence must not undo Harshith's
// pause), no update_* (config-only), no ask queue.
const WORKFLOW_ACTIONS=new Set(["observe","screenshot","live_feed","status",
  "running_apps","list_windows","list_elements",
  "click","double_click","right_click","move","scroll","type","key","drag","draw_path","draw_lines",
  "open_app","open_url","open_folder","open_settings","close_window","close_app",
  "close_all","focus_window","minimize_window","maximize_window","restore_window",
  "wait_for_window","volume_up","volume_down","mute","play_pause","media_next",
  "media_prev","media_stop","set_volume","brightness_up","brightness_down",
  "set_brightness","get_brightness","lock","sleep"]);
function validName(name){
  return typeof name==="string"&&name.trim().length>=1&&name.trim().length<=64
    &&!/[\u0000-\u001f\u007f\/\\:*?"<>|]/.test(name);
}
// Returns {steps} sanitised, or {error}. validateStep (core.validate) checks
// each step's fields with the exact same rules as a live command.
function validateSteps(steps,validateStep){
  if(!Array.isArray(steps)||steps.length<1||steps.length>MAX_STEPS)
    return {error:`workflow steps 1-${MAX_STEPS}`};
  const out=[];
  for(const s of steps){
    if(!s||typeof s!=="object"||Array.isArray(s)) return {error:"workflow step must be an object"};
    if(!WORKFLOW_ACTIONS.has(s.action))
      return {error:`workflow step action not allowed: ${s.action}`};
    const step={...s}; delete step.source; delete step.user_resume; delete step.frame_id;
    if(validateStep){ const e=validateStep(step); if(e) return {error:`workflow step ${s.action}: ${e}`}; }
    out.push(step);
  }
  if(Buffer.byteLength(JSON.stringify(out))>MAX_BYTES)
    return {error:`workflow too large (max ${MAX_BYTES} bytes)`};
  return {steps:out};
}
class WorkflowStore{
  constructor({file=null,validateStep=null}={}){
    this.file=file; this.validateStep=validateStep; this.loadError=null;
    this.workflows=new Map();
    if(file){ try{ const v=JSON.parse(fs.readFileSync(file,"utf8"));
        for(const w of Array.isArray(v?.workflows)?v.workflows:[])
          if(validName(w?.name)&&Array.isArray(w.steps)) this.workflows.set(w.name.trim(),w);
      }catch(e){ if(e.code!=="ENOENT") this.loadError=String(e.message||e); } }
  }
  persist(){
    if(!this.file) return;
    fs.mkdirSync(path.dirname(this.file),{recursive:true});
    const tmp=this.file+".tmp";
    fs.writeFileSync(tmp,JSON.stringify({workflows:[...this.workflows.values()]},null,1),{mode:0o600});
    fs.renameSync(tmp,this.file);
  }
  save(name,steps){
    if(!validName(name)) return {ok:false,error:"workflow name 1-64 chars, no path/control chars",code:"invalid_name"};
    const v=validateSteps(steps,this.validateStep);
    if(v.error) return {ok:false,error:v.error,code:"invalid_steps"};
    const key=name.trim(),prev=this.workflows.get(key);
    if(!prev&&this.workflows.size>=MAX_WORKFLOWS)
      return {ok:false,error:`workflow limit ${MAX_WORKFLOWS}; delete one first`,code:"workflow_limit"};
    const now=new Date().toISOString();
    const wf={name:key,steps:v.steps,created_at:prev?.created_at||now,updated_at:now};
    this.workflows.set(key,wf);
    try{ this.persist(); }catch(e){ // keep memory and disk in agreement
      if(prev) this.workflows.set(key,prev); else this.workflows.delete(key);
      return {ok:false,error:`workflow save failed: ${e.message||e}`,code:"save_failed"}; }
    return {ok:true,action:"workflow_save",name:key,step_count:v.steps.length,
      created_at:wf.created_at,updated_at:now,overwritten:!!prev};
  }
  // Summaries only: step text (typed content) is not leaked into listings.
  list(){ return {ok:true,action:"workflow_list",count:this.workflows.size,
    workflows:[...this.workflows.values()].map(w=>({name:w.name,step_count:w.steps.length,
      created_at:w.created_at,updated_at:w.updated_at})),
    ...(this.loadError?{load_error:this.loadError}:{})}; }
  get(name){
    const w=typeof name==="string"?this.workflows.get(name.trim()):null;
    return w?{ok:true,action:"workflow_get",name:w.name,steps:w.steps.map(s=>({...s})),
        created_at:w.created_at,updated_at:w.updated_at}
      :{ok:false,error:`workflow not found: ${name}`,code:"not_found"};
  }
  delete(name){
    const key=typeof name==="string"?name.trim():"";
    if(!this.workflows.has(key)) return {ok:false,error:`workflow not found: ${name}`,code:"not_found"};
    const prev=this.workflows.get(key); this.workflows.delete(key);
    try{ this.persist(); }catch(e){ this.workflows.set(key,prev);
      return {ok:false,error:`workflow delete failed: ${e.message||e}`,code:"save_failed"}; }
    return {ok:true,action:"workflow_delete",name:key,remaining:this.workflows.size};
  }
  // runStep(step,index) must route through core.exec; prepare() may return
  // {error,code} to stop before a step (Safe Loop framing) or mutate the
  // step copy (inject fresh frame_id). Results are summarised: screenshots
  // are never echoed back per step.
  async replay(name,runStep,prepare=null){
    const got=this.get(name);
    if(!got.ok) return {...got,action:"workflow_replay"};
    const results=[]; let stopped=null;
    for(let i=0;i<got.steps.length;i++){
      const step={...got.steps[i]}; delete step.source; delete step.frame_id;
      const pre=prepare?prepare(step,i):null;
      if(pre?.error){ stopped={index:i,action:step.action,code:pre.code||"stopped",error:pre.error}; break; }
      let r;
      try{ r=await runStep(step,i); }
      catch(e){ r={ok:false,error:String(e.message||e)}; }
      results.push({index:i,action:step.action,ok:r.ok!==false,
        ...(r.code?{code:r.code}:{}),...(r.error?{error:r.error}:{}),
        ...(r.frame_id?{frame_id:r.frame_id}:{}),
        ...(r.popup?{popup:r.popup}:{})});
      if(r.ok===false){ stopped={index:i,action:step.action,
        code:r.code||"step_failed",error:r.error||"step failed"}; break; }
    }
    return {ok:!stopped,action:"workflow_replay",name:got.name,results,
      completed:results.filter(r=>r.ok).length,total:got.steps.length,
      ...(stopped?{stopped_at:stopped.index,code:stopped.code,error:stopped.error,
        stopped_reason:stopped.code}:{})};
  }
}
module.exports={WorkflowStore,WORKFLOW_ACTIONS,validateSteps,validName,MAX_STEPS,MAX_WORKFLOWS};
