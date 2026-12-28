const { app, BrowserWindow, shell } = require("electron");
const path = require("node:path");

const APP_URL = "https://nexvault.cc/app.html";
const APP_HOST = "nexvault.cc";

function isNexVaultUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && (url.hostname === APP_HOST || url.hostname.endsWith("." + APP_HOST));
  } catch {
    return false;
  }
}

function isGoogleAuthUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      (url.hostname === "accounts.google.com" ||
       url.hostname === "oauth2.googleapis.com" ||
       url.hostname.endsWith(".google.com"));
  } catch {
    return false;
  }
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 620,
    show: false,
    title: "NexVault",
    backgroundColor: "#080d18",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true
    }
  });

  win.once("ready-to-show", () => win.show());

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isGoogleAuthUrl(url)) {
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          width: 520,
          height: 720,
          autoHideMenuBar: true,
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true
          }
        }
      };
    }
    if (!isNexVaultUrl(url)) shell.openExternal(url);
    return { action: "deny" };
  });

  win.webContents.on("will-navigate", (event, url) => {
    if (isNexVaultUrl(url) || isGoogleAuthUrl(url)) return;
    event.preventDefault();
    shell.openExternal(url);
  });

  win.loadURL(APP_URL);
}

app.whenReady().then(() => {
  app.setAppUserModelId("cc.nexvault.desktop");
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
