// Rocky guard: what is sensitive, what needs Harshith approval, what is refused.
const SENSITIVE = /password|passcode|\botp\b|one[- ]time code|bank|banking|\bupi\b|\bpin\b|payment|checkout|card number|cvv|sign[- ]in|log[- ]in|two[- ]factor|\b2fa\b|wallet|keepass|bitwarden|credential/i;
const RISKY_TEXT = /\b(delete|remove permanently|send|pay|transfer|purchase|buy now|place order|uninstall|format|erase)\b/i;
const SETTINGS = new Set(["home","wifi","network","bluetooth","display","sound","battery","power","apps","notifications","privacy","microphone","camera","location","update","storage","personalization","lock_screen","accounts","date_time","keyboard","mouse","touchpad","accessibility","airplane","hotspot","vpn","printers","about"]);
const isSensitive = (win) => !!win && SENSITIVE.test(`${win.title||""} ${win.app||""}`);
const SETTINGS_URI={home:"ms-settings:",wifi:"ms-settings:network-wifi",network:"ms-settings:network",
 bluetooth:"ms-settings:bluetooth",display:"ms-settings:display",sound:"ms-settings:sound",
 battery:"ms-settings:batterysaver",power:"ms-settings:powersleep",apps:"ms-settings:appsfeatures",
 notifications:"ms-settings:notifications",privacy:"ms-settings:privacy",
 microphone:"ms-settings:privacy-microphone",camera:"ms-settings:privacy-webcam",
 location:"ms-settings:privacy-location",update:"ms-settings:windowsupdate",
 storage:"ms-settings:storagesense",personalization:"ms-settings:personalization",
 lock_screen:"ms-settings:lockscreen",accounts:"ms-settings:yourinfo",
 date_time:"ms-settings:dateandtime",keyboard:"ms-settings:typing",mouse:"ms-settings:mousetouchpad",
 touchpad:"ms-settings:devices-touchpad",accessibility:"ms-settings:easeofaccess",
 airplane:"ms-settings:network-airplanemode",hotspot:"ms-settings:network-mobilehotspot",
 vpn:"ms-settings:network-vpn",printers:"ms-settings:printers",about:"ms-settings:about"};
function settingsUri(name){ const n=String(name||"home").toLowerCase().replace(/[\s-]+/g,"_");
  if(!SETTINGS.has(n)) throw Error(`Unknown settings page: ${name}`);
  return SETTINGS_URI[n]; }
function approvalReason(cmd){
  if(["lock","sleep","close_all"].includes(cmd.action)) return cmd.action;
  if(cmd.action==="key" && /^(delete|backspace)$/i.test(cmd.text||"") && cmd.risky) return "delete key";
  if(cmd.risky) return "risky action";
  if(["click","double_click","right_click","type"].includes(cmd.action) && RISKY_TEXT.test(cmd.label||"")) return "risky label";
  if(cmd.action==="open_app" && /powershell|command prompt|\bcmd\b|terminal|uninstall/i.test(cmd.text||"")) return "terminal/uninstaller app";
  return null;
}
module.exports={isSensitive,settingsUri,approvalReason,SETTINGS,RISKY_TEXT};
