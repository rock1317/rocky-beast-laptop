const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("rocky", {
  state: () => ipcRenderer.invoke("rocky:state"),
  ask: text => ipcRenderer.invoke("rocky:ask", text),
  command: action => ipcRenderer.invoke("rocky:command", action),
  openHome: () => ipcRenderer.invoke("rocky:home"),
  voiceListen: () => ipcRenderer.invoke("rocky:voice-listen"),
  settings: () => ipcRenderer.invoke("rocky:settings"),
  setLogin: on => ipcRenderer.invoke("rocky:set-login", !!on),
  // Update feed URL: local Settings only; main validates + persists it.
  updateSetUrl: url => ipcRenderer.invoke("rocky:update-set-url", url),
  updateCheck: () => ipcRenderer.invoke("rocky:update-check"),
  updateOpenDownload: () => ipcRenderer.invoke("rocky:update-open-download"),
  // Cloud key goes renderer -> main -> core once; it is never read back.
  cloudStatus: () => ipcRenderer.invoke("rocky:cloud-status"),
  cloudTest: () => ipcRenderer.invoke("rocky:cloud-test"),
  cloudSetKey: key => ipcRenderer.invoke("rocky:cloud-set-key", key),
  cloudSetEnabled: on => ipcRenderer.invoke("rocky:cloud-set-enabled", !!on),
  onFocusAsk: cb => ipcRenderer.on("rocky:focus-ask", () => cb()),
});
