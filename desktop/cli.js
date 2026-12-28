#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const API = (process.env.NEXVAULT_API_URL || "https://api.nexvault.cc").replace(/\/$/, "");
const key = process.env.NEXVAULT_API_KEY;
const args = process.argv.slice(2), command = args.shift();
function help() {
 console.log("NexVault CLI\nUsage: nexvault list | upload <file> [--public] | download <file-id> <destination> | sync <folder>\nSet NEXVAULT_API_KEY to a NexVault API key first.");
}
async function request(route, options = {}) {
 if (!key) throw new Error("Set NEXVAULT_API_KEY to a NexVault API key first.");
 const response = await fetch(API + route, { ...options, headers: { Authorization: "Bearer " + key, ...(options.headers || {}) } });
 if (!response.ok) { let msg = "HTTP " + response.status; try { msg = (await response.json()).error || msg; } catch {} throw new Error(msg); }
 return response;
}
async function upload(filePath, isPublic = false) {
 const absolute = path.resolve(filePath), stat = fs.statSync(absolute);
 if (!stat.isFile()) throw new Error("Not a file: " + absolute);
 const name = path.basename(absolute);
 const response = await request("/api/v1/uploads", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, size: stat.size, content_type: "application/octet-stream", is_public: isPublic }) });
 const created = await response.json(), target = new URL(created.upload_endpoint, API);
 const sent = await fetch(target, { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: fs.readFileSync(absolute) });
 if (!sent.ok) throw new Error("Upload failed for " + name + " (HTTP " + sent.status + ")");
 console.log("Uploaded " + name);
}
async function main() {
 if (command === "list") {
  const data = await (await request("/api/v1/files")).json();
  for (const f of data.files || []) console.log(String(f.id || "").padEnd(28) + " " + String(f.name || "") + " (" + (f.size || 0) + " bytes)");
 } else if (command === "upload") {
  if (!args[0]) return help(); await upload(args[0], args.includes("--public"));
 } else if (command === "download") {
  if (!args[0] || !args[1]) return help();
  const response = await request("/api/v1/files/" + encodeURIComponent(args[0]) + "/download"), dest = path.resolve(args[1]);
  fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, Buffer.from(await response.arrayBuffer())); console.log("Downloaded to " + dest);
 } else if (command === "sync") {
  if (!args[0]) return help();
  const root = path.resolve(args[0]); if (!fs.statSync(root).isDirectory()) throw new Error("Choose a folder.");
  const walk = async dir => {
   for (const e of await fs.promises.readdir(dir, { withFileTypes: true })) {
    if (e.name.startsWith(".") || e.name === "node_modules") continue;
    const full = path.join(dir, e.name); if (e.isDirectory()) await walk(full); else if (e.isFile()) await upload(full);
   }
  };
  await walk(root); console.log("Initial upload completed. For ongoing monitoring, use the desktop app.");
 } else help();
}
main().catch(e => { console.error("NexVault:", e.message); process.exitCode = 1; });