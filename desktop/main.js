const { app, BrowserWindow, shell, ipcMain, dialog, Notification, Menu } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const fsp = require("node:fs/promises");

const APP_FILE = path.join(__dirname, "app", "app.html");
const APP_HOST = "nexvault.cc";
const API_BASE = "https://api.nexvault.cc";
let syncWatcher = null, syncRoot = "", syncToken = "", syncBusy = new Set(), syncTimers = new Map(), mainWindow = null;

function isNexVaultUrl(value) {
  try { const u = new URL(value); return u.protocol === "https:" && (u.hostname === APP_HOST || u.hostname.endsWith("." + APP_HOST)); } catch { return false; }
}
function isAuthProviderUrl(value) {
  try {
    const u = new URL(value);
    if (u.protocol !== "https:") return false;
    const host = u.hostname.toLowerCase();
    return host === "accounts.google.com" || host === "oauth2.googleapis.com" || host === "github.com" || host.endsWith(".google.com") || host.endsWith(".firebaseapp.com") || host.endsWith(".web.app");
  } catch { return false; }
}
function notify(title, body) { if (Notification.isSupported()) new Notification({ title, body }).show(); }
function safeRelative(root, target) {
  const relative = path.relative(root, target);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative : "";
}
async function uploadLocalFile(filePath) {
  if (!syncToken || !syncRoot || syncBusy.has(filePath)) return;
  const relative = safeRelative(syncRoot, filePath);
  if (!relative || path.basename(filePath).startsWith(".")) return;
  syncBusy.add(filePath);
  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) return;
    const name = path.basename(filePath);
    const created = await fetch(API_BASE + "/api/v1/uploads", {
      method: "POST",
      headers: { Authorization: "Bearer " + syncToken, "Content-Type": "application/json" },
      body: JSON.stringify({ name, size: stat.size, content_type: "application/octet-stream", is_public: false })
    });
    if (!created.ok) throw new Error("Upload preparation failed (HTTP " + created.status + ")");
    const data = await created.json();
    const target = new URL(data.upload_endpoint, API_BASE);
    if (target.protocol !== "https:" || !(target.hostname === "nexvault.cc" || target.hostname.endsWith(".nexvault.cc") || target.hostname.endsWith(".backblazeb2.com"))) throw new Error("Upload endpoint was not trusted.");
    const bytes = await fsp.readFile(filePath);
    const sent = await fetch(target, { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: bytes });
    if (!sent.ok) throw new Error("Upload failed (HTTP " + sent.status + ")");
    notify("NexVault sync complete", name + " uploaded.");
    mainWindow?.webContents.send("nexvault:sync-status", { state: "uploaded", name: relative });
  } catch (error) {
    notify("NexVault sync error", path.basename(filePath) + ": " + error.message);
    mainWindow?.webContents.send("nexvault:sync-status", { state: "error", name: relative, error: error.message });
  } finally { syncBusy.delete(filePath); }
}
function queueUpload(filePath) {
  clearTimeout(syncTimers.get(filePath));
  syncTimers.set(filePath, setTimeout(() => { syncTimers.delete(filePath); uploadLocalFile(filePath); }, 1200));
}
async function scanFolder(root) {
  const walk = async dir => {
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) await uploadLocalFile(full);
    }
  };
  await walk(root);
}
function stopSync() {
  if (syncWatcher) syncWatcher.close();
  syncWatcher = null; syncRoot = ""; syncToken = "";
  for (const timer of syncTimers.values()) clearTimeout(timer);
  syncTimers.clear();
}
function startSync(root, token) {
  stopSync(); syncRoot = path.resolve(root); syncToken = token;
  syncWatcher = fs.watch(syncRoot, { recursive: true }, (_event, filename) => {
    if (!filename) return;
    const filePath = path.resolve(syncRoot, String(filename));
    if (safeRelative(syncRoot, filePath)) queueUpload(filePath);
  });
  scanFolder(syncRoot);
  notify("NexVault sync enabled", "New and changed files will upload to your NexVault account. This is upload-only sync.");
  return { folder: syncRoot, state: "watching" };
}
ipcMain.handle("nexvault:choose-sync-folder", async () => {
  const result = await dialog.showOpenDialog({ properties: ["openDirectory", "createDirectory"] });
  return result.canceled ? null : result.filePaths[0];
});
ipcMain.handle("nexvault:start-sync", async (_event, args) => {
  if (!args || typeof args.folder !== "string" || typeof args.token !== "string" || args.token.length < 20) throw new Error("Sign in again before enabling sync.");
  const folder = path.resolve(args.folder), stat = await fsp.stat(folder);
  if (!stat.isDirectory()) throw new Error("Choose a folder.");
  return startSync(folder, args.token);
});
ipcMain.handle("nexvault:stop-sync", () => { stopSync(); return true; });
ipcMain.handle("nexvault:open-local-file", async (_event, filePath) => {
  if (typeof filePath !== "string") throw new Error("Invalid file path.");
  const result = await shell.openPath(path.resolve(filePath));
  if (result) throw new Error(result);
  return true;
});
ipcMain.handle("nexvault:open-file-data", async (_event, args) => {
  if (!args || typeof args.name !== "string" || typeof args.base64 !== "string" || args.base64.length > 70_000_000) throw new Error("File is too large to open with the desktop viewer.");
  const name = path.basename(args.name).replace(/[^a-zA-Z0-9._ -]/g, "_").slice(0, 120) || "NexVault-file";
  const ext = path.extname(name).slice(0, 12);
  const target = path.join(app.getPath("temp"), "NexVault-preview-" + Date.now() + ext);
  await fsp.writeFile(target, Buffer.from(args.base64, "base64"));
  const result = await shell.openPath(target);
  if (result) throw new Error(result);
  return true;
});
ipcMain.handle("nexvault:notify", (_event, args) => {
  if (!args || typeof args.title !== "string" || typeof args.body !== "string") return false;
  notify(args.title.slice(0, 80), args.body.slice(0, 240)); return true;
});
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440, height: 900, minWidth: 900, minHeight: 620, show: false,
    title: "NexVault", icon: path.join(__dirname, "assets", "nexvault.ico"), backgroundColor: "#080d18", autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true }
  });
  mainWindow.once("ready-to-show", () => mainWindow.show());
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    // Firebase Auth uses the configured authDomain (nexvault.cc) as the
    // intermediate popup URL before redirecting to Google's sign-in page.
    // Allow that Firebase handler as well as Google's provider pages.
    let isFirebaseAuthHandler = false;
    try {
      const parsed = new URL(url);
      isFirebaseAuthHandler = isNexVaultUrl(url) && parsed.pathname.startsWith("/__/auth/");
    } catch {}
    if (isFirebaseAuthHandler || isAuthProviderUrl(url)) {
      return { action: "allow", overrideBrowserWindowOptions: { width: 520, height: 720, autoHideMenuBar: true, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } } };
    }
    if (!isNexVaultUrl(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (isNexVaultUrl(url) || isAuthProviderUrl(url)) return;
    event.preventDefault(); shell.openExternal(url);
  });
  mainWindow.loadFile(APP_FILE);
}
app.whenReady().then(() => {
  app.setAppUserModelId("cc.nexvault.desktop"); createWindow();
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: "File", submenu: [{ label: "Open NexVault", click: () => mainWindow?.show() }, { label: "Stop folder sync", click: () => { stopSync(); notify("NexVault sync stopped", "Folder monitoring has stopped."); } }, { type: "separator" }, { role: "quit" }] },
    { label: "Help", submenu: [{ label: "Open NexVault website", click: () => shell.openExternal("https://nexvault.cc") }] }
  ]));
  app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on("before-quit", stopSync);
app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });