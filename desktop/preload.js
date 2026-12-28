const { contextBridge } = require("electron");

contextBridge.exposeInMainWorld("nexvaultDesktop", Object.freeze({
  isDesktop: true,
  platform: process.platform,
  appVersion: process.env.npm_package_version || "1.0.0"
}));
