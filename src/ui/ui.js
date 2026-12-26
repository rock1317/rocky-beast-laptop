// Rocky UI: talks to backend through preload bridge; graceful in plain browser preview.
const api = window.rocky || {
  state: async () => ({ brain_connected: false, brain_paired: false, ram_percent: 0, paused: false, busy: false, preview: true }),
  ask: async () => ({ ok: false, error: "preview only" }),
  command: async () => ({ ok: false, error: "preview only" }), openHome: async () => {},
  settings: async () => ({ shortcut_ok: false, open_at_login: false, login_supported: false,
    updater: "Notify-only updates are off in preview.", updater_url: "",
    updater_configured: false, update_available: false, version: "" }),
  setLogin: async () => ({ ok: false, error: "preview only" }),
  updateSetUrl: async () => ({ ok: false, error: "preview only" }),
  updateCheck: async () => ({ ok: false, error: "preview only" }),
  updateOpenDownload: async () => ({ ok: false, error: "preview only" }),
  cloudStatus: async () => ({ ok: false, error: "preview only" }),
  cloudTest: async () => ({ ok: false, error: "preview only" }),
  cloudSetKey: async () => ({ ok: false, error: "preview only" }),
  cloudSetEnabled: async () => ({ ok: false, error: "preview only" }),
  onFocusAsk: () => {}, voiceListen: async () => ({ok:false}),
};
const $ = id => document.getElementById(id);
const DEFAULT_SUB = "Eyes and hands for your laptop. Rock is the brain.";
let noteUntil = 0; // keep a transient message visible across the 2s poll
function showError(msg) {
  const text = String(msg).slice(0, 90);
  noteUntil = Date.now() + 4000;
  if ($("status")) $("status").textContent = text;
  if ($("sub")) $("sub").textContent = text;
  if ($("state")) $("state").textContent = "Error";
  if ($("dot")) $("dot").classList.remove("on");
}
async function refresh() {
  try {
    const s = await api.state();
    const ram = Number.isFinite(s.ram_percent) ? Math.round(s.ram_percent) : 0;
    const err = s.backend_error && s.backend_error !== "starting" ? s.backend_error : null;
    const label = err ? `Backend error: ${String(err).slice(0, 60)}`
      : s.paused ? "Paused" : s.busy ? "Working"
      : s.brain_connected ? "Brain connected" : s.brain_paired ? "Brain paired" : "Waiting for brain";
    if ($("status")) $("status").textContent = `${label} · RAM ${ram}%`;
    if ($("dot")) $("dot").classList.toggle("on", !!s.brain_connected && !s.paused && !err);
    if ($("brain")) $("brain").textContent = s.brain_connected ? "Connected" : s.brain_paired ? "Paired" : "Not paired";
    if ($("ram")) $("ram").textContent = `${ram}%`;
    if ($("ramBar")) $("ramBar").style.width = `${Math.min(100, Math.max(0, ram))}%`;
    if ($("state")) $("state").textContent = err ? "Backend error" : s.paused ? "Paused" : s.busy ? "Working" : "Ready";
    if ($("sub") && (err || Date.now() >= noteUntil))
      $("sub").textContent = err ? `Backend error: ${String(err).slice(0, 80)}` : DEFAULT_SUB;
  } catch (e) { showError(`Backend offline: ${e?.message || "no response"}`); }
}
refresh(); setInterval(()=>{if(!document.hidden)refresh();}, 2000);
$("askForm")?.addEventListener("submit", async e => {
  e.preventDefault(); const v = $("ask").value.trim(); if (!v) return;
  try {
    const r = await api.ask(v);
    if (!r || r.ok === false) throw new Error((r && r.error) || "backend not ready");
    $("ask").value = "";
    // Honest: queued until the brain picks it up and acks, never "sent".
    $("ask").placeholder = r.done ? "Done macha" : r.brain_live ? "Queued for Rock — picking up…"
      : r.brain_paired ? "Queued for Rock — waiting for brain" : "Queued — brain not paired yet";
  } catch { $("ask").placeholder = "Not queued — backend offline, try again"; }
  setTimeout(() => $("ask").placeholder = "Ask Rocky…", 4000);
});
// Voice: tap mic, speak, text goes into Ask and sends. Rocky replies by voice.
const speak = t => { try{ speechSynthesis.cancel(); const u=new SpeechSynthesisUtterance(t); u.lang="en-IN"; u.rate=1.02; u.pitch=1; const v=speechSynthesis.getVoices().find(x=>/en[-_]IN/i.test(x.lang)&&/male|david|ravi/i.test(x.name))||speechSynthesis.getVoices().find(x=>/en[-_]IN/i.test(x.lang)); if(v)u.voice=v; speechSynthesis.speak(u);}catch{} };
const micNote = async b => {
  b.title="Listening…"; if($("ask"))$("ask").placeholder="Listening… speak now";
  try{ const r=await api.voiceListen(); const t=(r&&r.text||"").trim();
    if(!t) throw new Error("no speech");
    $("ask").value=t; speak("Okay macha"); $("askForm").requestSubmit();
  }catch{ if($("ask"))$("ask").placeholder="Did not hear — tap mic again"; speak("Macha, did not hear. Say again"); }
  b.title="Voice";
};
$("mic")?.addEventListener("click", e => micNote(e.currentTarget));
$("micHome")?.addEventListener("click", e => micNote(e.currentTarget));
$("homeBtn")?.addEventListener("click", () => api.openHome());
document.querySelectorAll("[data-act]").forEach(b =>
  b.addEventListener("click", async () => {
    try {
      const r = await api.command(b.dataset.act);
      if (r && r.ok === false) showError(r.error || "command failed");
    } catch (e) { showError(e?.message || "command failed"); }
    refresh();
  }));

// Ctrl+Space (main process) lands here: focus Ask, ready to type.
api.onFocusAsk?.(() => { const a = $("ask"); if (a) { a.focus(); a.select(); } });

// --- Settings (home only). Click paths: Save clears the field before the
// call and never renders the key; Test/Toggle only show status text. ---
let cloudEnabled = false, cloudHasKey = false;
function cloudMsg(text, kind = "") {
  const el = $("cloudStatus"); if (!el) return;
  el.textContent = text; el.className = `setdesc ${kind}`.trim();
}
function paintCloud(r) {
  cloudHasKey = !!(r && (r.has_key ?? r.key_set ?? r.cloud_has_key));
  cloudEnabled = !!(r && (r.enabled ?? r.cloud_on ?? r.on));
  const t = $("cloudToggle");
  if (t) { t.textContent = cloudEnabled ? "Turn off" : "Turn on";
    t.setAttribute("aria-pressed", String(cloudEnabled)); t.disabled = !cloudHasKey; }
  cloudMsg(cloudHasKey
    ? (cloudEnabled ? "Key saved · cloud brain is on." : "Key saved · cloud brain is off.")
    : "No key yet. Paste your Gemini key below, then Save.", cloudHasKey ? "ok" : "");
}
async function loadCloud() {
  if (!$("cloudStatus")) return;
  try {
    const r = await api.cloudStatus();
    if (r && r.ok === false && /unsupported action/i.test(r.error || ""))
      return cloudMsg("Cloud brain is not ready in this build yet.", "err");
    if (!r || r.ok === false) return cloudMsg(`Cloud status: ${(r && r.error) || "no reply"}`, "err");
    paintCloud(r);
  } catch (e) { cloudMsg(`Cloud status: ${e?.message || "no reply"}`, "err"); }
}
async function loadSettings() {
  if (!$("loginToggle")) return;
  try {
    const s = await api.settings();
    $("loginToggle").checked = !!s.open_at_login;
    $("loginToggle").disabled = s.login_supported === false;
    $("loginStatus").textContent = s.login_supported === false
      ? "Works in the installed Rocky app."
      : s.open_at_login ? "On — Rocky opens quietly when Windows starts."
      : "Off — Rocky starts only when you open it.";
    if (s.shortcut_ok === false)
      $("shortcutStatus").textContent = "Ctrl+Space is used by another app, so the shortcut is off. The top bar still works.";
    if (s.updater) $("updaterStatus").textContent = s.updater;
    paintUpdater(s);
    if (s.version) $("versionLabel").textContent = `v${s.version}`;
  } catch { /* settings are best-effort; status cards above still work */ }
}
function busyCloud(on) {
  for (const id of ["cloudSave", "cloudTest", "cloudToggle"])
    if ($(id)) $(id).disabled = on || (id === "cloudToggle" && !cloudHasKey);
}
$("cloudSave")?.addEventListener("click", async () => {
  const input = $("cloudKey"), key = input.value.trim();
  input.value = ""; // cleared before the call: key never stays on screen
  if (!key) return cloudMsg("Paste the key first, then Save.", "err");
  busyCloud(true); cloudMsg("Saving key…");
  try {
    const r = await api.cloudSetKey(key);
    if (!r || r.ok === false)
      cloudMsg(`Could not save: ${String((r && r.error) || "no reply").split(key).join("•••")}`, "err");
    else { paintCloud({ ...r, has_key: r.has_key ?? true });
      cloudMsg("Key saved. Now press Test to check it works.", "ok"); }
  } catch (e) { cloudMsg(`Could not save: ${String(e?.message || e).split(key).join("•••")}`, "err"); }
  busyCloud(false);
});
$("cloudKey")?.addEventListener("keydown", e => {
  if (e.key === "Enter") { e.preventDefault(); $("cloudSave").click(); }
});
$("cloudTest")?.addEventListener("click", async () => {
  busyCloud(true); cloudMsg("Testing cloud brain…");
  try {
    const r = await api.cloudTest();
    if (r && r.ok !== false) { paintCloud({ ...r, has_key: r.has_key ?? cloudHasKey });
      cloudMsg("Test passed — cloud brain replied.", "ok"); }
    else cloudMsg(`Test failed: ${(r && r.error) || "no reply"}`, "err");
  } catch (e) { cloudMsg(`Test failed: ${e?.message || "no reply"}`, "err"); }
  busyCloud(false);
});
$("cloudToggle")?.addEventListener("click", async () => {
  busyCloud(true);
  try {
    const r = await api.cloudSetEnabled(!cloudEnabled);
    if (r && r.ok !== false) paintCloud({ has_key: cloudHasKey, ...r,
      enabled: r.enabled ?? r.cloud_on ?? !cloudEnabled });
    else cloudMsg(`Could not switch: ${(r && r.error) || "no reply"}`, "err");
  } catch (e) { cloudMsg(`Could not switch: ${e?.message || "no reply"}`, "err"); }
  busyCloud(false);
});
$("loginToggle")?.addEventListener("change", async e => {
  const want = e.currentTarget.checked;
  e.currentTarget.disabled = true;
  try {
    const r = await api.setLogin(want);
    if (!r || r.ok === false) { e.currentTarget.checked = !want;
      $("loginStatus").textContent = (r && r.error) || "Could not change that."; }
    else $("loginStatus").textContent = r.open_at_login
      ? "On — Rocky opens quietly when Windows starts."
      : "Off — Rocky starts only when you open it.";
  } catch { e.currentTarget.checked = !want;
    $("loginStatus").textContent = "Could not change that."; }
  e.currentTarget.disabled = false;
});
// --- Updates (notify-only). Save persists the feed URL via main and runs
// one check; Download only opens the feed's link in the browser. ---
function paintUpdater(s) {
  const input = $("updateUrl");
  if (input && document.activeElement !== input && typeof s?.updater_url === "string")
    input.value = s.updater_url;
  if ($("updateDownload")) $("updateDownload").hidden = !s?.update_available;
  if ($("updateCheck")) $("updateCheck").disabled = !s?.updater_configured;
}
function updaterMsg(text, kind = "") {
  const el = $("updaterStatus"); if (!el) return;
  el.textContent = text; el.className = `setdesc ${kind}`.trim();
}
async function updaterCall(fn, busyText) {
  for (const id of ["updateSave", "updateCheck"]) if ($(id)) $(id).disabled = true;
  updaterMsg(busyText);
  try {
    const r = await fn();
    if (r?.updater) updaterMsg(r.updater, r.ok === false ? "err" : r.update_available ? "ok" : "");
    else if (!r || r.ok === false) updaterMsg(`Update: ${(r && r.error) || "no reply"}`, "err");
    if (r && r.error && r.updater) updaterMsg(`${r.updater} (${r.error})`, "err");
    paintUpdater(r || {});
    return r;
  } catch (e) { updaterMsg(`Update: ${e?.message || "no reply"}`, "err"); }
  finally { if ($("updateSave")) $("updateSave").disabled = false;
    if ($("updateCheck") && $("updateUrl")?.value.trim()) $("updateCheck").disabled = false; }
}
$("updateSave")?.addEventListener("click", () =>
  updaterCall(() => api.updateSetUrl($("updateUrl").value.trim()), "Saving feed and checking…"));
$("updateUrl")?.addEventListener("keydown", e => {
  if (e.key === "Enter") { e.preventDefault(); $("updateSave").click(); }
});
$("updateCheck")?.addEventListener("click", () =>
  updaterCall(() => api.updateCheck(), "Checking for updates…"));
$("updateDownload")?.addEventListener("click", async () => {
  try { const r = await api.updateOpenDownload();
    if (!r || r.ok === false) updaterMsg((r && r.error) || "No download link yet.", "err");
    else updaterMsg("Download opened in your browser. Install it manually; Windows may ask More info → Run anyway (Rocky is unsigned).", "ok");
  } catch (e) { updaterMsg(`Update: ${e?.message || "no reply"}`, "err"); }
});
loadSettings(); loadCloud();
