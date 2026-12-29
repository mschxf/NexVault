const fs = require("node:fs");
const path = require("node:path");

const source = path.resolve(__dirname, "..", "website");
const destination = path.join(__dirname, "app");
if (!fs.existsSync(path.join(source, "app.html"))) throw new Error("Website workspace was not found at " + source);
fs.rmSync(destination, { recursive: true, force: true });
fs.cpSync(source, destination, { recursive: true });
const htmlPath = path.join(destination, "app.html");
let html = fs.readFileSync(htmlPath, "utf8");
html = html
  .replaceAll('href="/assets/', 'href="./assets/')
  .replaceAll('href="/styles.css"', 'href="./styles.css"')
  .replaceAll('href="/workspace.css"', 'href="./workspace.css"')
  .replaceAll('src="/config.js', 'src="./config.js')
  .replaceAll('src="/workspace.js', 'src="./workspace.js')
  .replaceAll('href="/terms"', 'href="https://nexvault.cc/terms"')
  .replaceAll('href="/privacy"', 'href="https://nexvault.cc/privacy"')
  .replace('<title>NexVault — Web workspace</title>', '<title>NexVault Desktop</title>');
fs.writeFileSync(htmlPath, html);
console.log("Bundled NexVault workspace into desktop/app.");
