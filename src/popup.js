// Popup watcher: Windows dialogs + in-page browser dialogs (from element labels).
const STRONG=/close all tabs|are you sure|save changes|leave (this )?site|don'?t ask me again|discard changes|confirm (close|delete|exit)/i;
function detectPopup({windows=[],elements=[],foreground=null,afterClose=false}={}){
  const dialog=windows.find(w=>w.visible!==false && /#32770/.test(w.className||"") && !/rocky/i.test(w.title||""));
  const labels=elements.map(e=>e.label||e.name||"").filter(Boolean);
  const strong=labels.find(l=>STRONG.test(l));
  const pair=afterClose && labels.some(l=>/^cancel$/i.test(l)) && labels.some(l=>/^(close all|ok|yes|save|discard|leave)$/i.test(l));
  if(dialog) return {kind:"window",title:dialog.title,window:dialog,buttons:labels};
  if(strong||pair) return {kind:"in_page",title:strong||"Confirmation",buttons:labels};
  return null;
}
module.exports={detectPopup};
