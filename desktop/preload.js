const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("nexvaultDesktop", Object.freeze({
  isDesktop: true,
  platform: process.platform,
  appVersion: process.env.npm_package_version || "1.0.0",
  chooseSyncFolder: () => ipcRenderer.invoke("nexvault:choose-sync-folder"),
  startSync: (folder, token) => ipcRenderer.invoke("nexvault:start-sync", { folder, token }),
  stopSync: () => ipcRenderer.invoke("nexvault:stop-sync"),
  openLocalFile: filePath => ipcRenderer.invoke("nexvault:open-local-file", filePath),
  openFileData: (name, base64) => ipcRenderer.invoke("nexvault:open-file-data", { name, base64 }),
  notify: (title, body) => ipcRenderer.invoke("nexvault:notify", { title, body }),
  onSyncStatus: callback => {
    if (typeof callback !== "function") return () => {};
    const listener = (_event, status) => callback(status);
    ipcRenderer.on("nexvault:sync-status", listener);
    return () => ipcRenderer.removeListener("nexvault:sync-status", listener);
  }
}));