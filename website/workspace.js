import { initializeApp } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js";
import { getAuth, onAuthStateChanged, signInWithEmailAndPassword, createUserWithEmailAndPassword, GoogleAuthProvider, GithubAuthProvider, signInWithRedirect, signInWithPopup, linkWithRedirect, linkWithPopup, signOut } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js";

const config = window.NEXVAULT_CONFIG || {};
const firebaseConfig = config.firebase || {};
const apiBase = (config.apiBase || "https://api.nexvault.cc").replace(/\/$/, "");
const $ = id => document.getElementById(id);
let auth, currentUser, folders = [], files = [], currentFolder = "", creatingAccount = false, vaultToken = "", embeddedCheckout = null, desktopSyncFolder = "";

function message(id, text, error = false) {
  const el = $(id); el.textContent = text; el.classList.toggle("error", error);
}
function friendlyError(error) {
  const code = error?.code || "";
  const map = {
    "auth/invalid-credential":"Email or password is incorrect.",
    "auth/email-already-in-use":"An account already exists with that email.",
    "auth/weak-password":"Choose a password with at least 6 characters.",
    "auth/invalid-email":"Enter a valid email address.",
    "auth/too-many-requests":"Too many attempts. Please wait and try again.",
    "auth/network-request-failed":"Network error. Check your connection.",
    "auth/popup-closed-by-user":"Google sign-in was closed before finishing.",
    "auth/popup-blocked":"The sign-in window was blocked. Allow popups and try again.",
    "auth/operation-not-supported-in-this-environment":"This sign-in method is not supported in this window. Try email sign-in or update the desktop app.",
    "auth/unauthorized-domain":"This website domain is not authorized in Firebase Authentication.",
    "auth/operation-not-allowed":"This sign-in method is not enabled in Firebase Authentication.",
    "auth/account-exists-with-different-credential":"An account already exists with this email. Sign in using your original method first."
  };
  return map[code] || error?.message || "Something went wrong.";
}
async function api(path, options = {}) {
  const token = await currentUser.getIdToken();
  const headers = new Headers(options.headers || {});
  headers.set("Authorization", "Bearer " + token);
  if (options.json !== undefined) headers.set("Content-Type", "application/json");
  const response = await fetch(apiBase + path, {
    method: options.method || "GET", headers,
    body: options.json !== undefined ? JSON.stringify(options.json) : options.body,
    cache: "no-store"
  });
  if (!response.ok) {
    let detail = "Request failed (HTTP " + response.status + ")";
    try { const data = await response.json(); if (data.error) detail = data.error; } catch {}
    throw new Error(detail);
  }
  const type = response.headers.get("content-type") || "";
  return type.includes("application/json") ? response.json() : response;
}
function formatSize(value) {
  let n = Number(value) || 0; if (n < 1024) return n + " B";
  const units = ["KB","MB","GB","TB"]; let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < units.length - 1);
  return n.toFixed(n >= 10 ? 1 : 2) + " " + units[i];
}
function formatDate(value) {
  const n = Number(value); return Number.isFinite(n) ? new Date(n).toLocaleDateString() : "—";
}
function currentFolderName() {
  return folders.find(f => f.id === currentFolder)?.name || "My Drive";
}

let previewFiles = [], previewIndex = 0, previewObjectUrl = "", previewZoom = 1;
function ensurePreview() {
  if ($("file-preview")) return;
  const overlay=document.createElement("div");
  overlay.id="file-preview";overlay.className="file-preview-overlay";overlay.hidden=true;
  overlay.innerHTML='<div class="file-preview-panel" role="dialog" aria-modal="true" aria-label="File preview"><header class="file-preview-header"><div class="file-preview-heading"><strong id="preview-name"></strong><span id="preview-meta"></span></div><div class="file-preview-tools"><button id="preview-open-windows" type="button">Open in Windows</button><button id="preview-zoom-out" type="button" aria-label="Zoom out">−</button><button id="preview-zoom-in" type="button" aria-label="Zoom in">＋</button><button id="preview-download" type="button">Download</button><button id="preview-close" type="button" aria-label="Close preview">×</button></div></header><div class="file-preview-stage"><button id="preview-previous" class="preview-nav preview-previous" type="button" aria-label="Previous file">‹</button><div id="preview-content" class="file-preview-content"></div><button id="preview-next" class="preview-nav preview-next" type="button" aria-label="Next file">›</button></div><footer class="file-preview-footer"><span id="preview-counter"></span><span>ESC to close</span></footer></div>';
  document.body.append(overlay);
  $("preview-close").addEventListener("click",closeFilePreview);
  overlay.addEventListener("click",e=>{if(e.target===overlay)closeFilePreview();});
  $("preview-download").addEventListener("click",()=>{const file=previewFiles[previewIndex];if(file)downloadFile(file);});
  $("preview-open-windows").addEventListener("click",async()=>{
    const file=previewFiles[previewIndex];if(!file||!window.nexvaultDesktop?.openFileData)return;
    try {
      const response=await api("/api/v1/files/"+encodeURIComponent(file.id)+"/download");
      const bytes=new Uint8Array(await response.arrayBuffer());let binary="";
      for(let i=0;i<bytes.length;i+=0x8000)binary+=String.fromCharCode(...bytes.subarray(i,i+0x8000));
      await window.nexvaultDesktop.openFileData(file.name,btoa(binary));
    } catch(error) { message("workspace-message","Couldn't open file in Windows: "+error.message,true); }
  });
  $("preview-previous").addEventListener("click",()=>changePreview(-1));
  $("preview-next").addEventListener("click",()=>changePreview(1));
  $("preview-zoom-in").addEventListener("click",()=>setPreviewZoom(Math.min(4,previewZoom+.25)));
  $("preview-zoom-out").addEventListener("click",()=>setPreviewZoom(Math.max(.5,previewZoom-.25)));
  document.addEventListener("keydown",e=>{
    if($("file-preview").hidden)return;
    if(e.key==="Escape")closeFilePreview();
    else if(e.key==="ArrowLeft")changePreview(-1);
    else if(e.key==="ArrowRight")changePreview(1);
  });
}
function isPreviewable(file) {
  const mime=(file.content_type||file.mime_type||"").toLowerCase();
  const ext=(file.name.split(".").pop()||"").toLowerCase();
  return mime.startsWith("image/")||mime.startsWith("audio/")||mime.startsWith("video/")||mime==="application/pdf"||mime.startsWith("text/")||
    ["png","jpg","jpeg","gif","webp","bmp","svg","avif","mp3","wav","ogg","m4a","aac","flac","opus","mp4","webm","mov","m4v","pdf","txt","md","json","csv","log","xml","yaml","yml"].includes(ext);
}
function previewKind(file) {
  const mime=(file.content_type||file.mime_type||"").toLowerCase();
  const ext=(file.name.split(".").pop()||"").toLowerCase();
  if(mime.startsWith("image/")||["png","jpg","jpeg","gif","webp","bmp","svg","avif"].includes(ext))return "image";
  if(mime.startsWith("audio/")||["mp3","wav","ogg","m4a","aac","flac","opus"].includes(ext))return "audio";
  if(mime.startsWith("video/")||["mp4","webm","mov","m4v"].includes(ext))return "video";
  if(mime==="application/pdf"||ext==="pdf")return "pdf";
  if(mime.startsWith("text/")||["txt","md","json","csv","log","xml","yaml","yml"].includes(ext))return "text";
  return "other";
}
async function openFilePreview(file,list) {
  ensurePreview();
  previewFiles=list.filter(isPreviewable);previewIndex=previewFiles.findIndex(item=>item.id===file.id);
  if(previewIndex<0)return;
  $("file-preview").hidden=false;document.body.classList.add("preview-open");
  await renderFilePreview();
}
function setPreviewZoom(value) {
  previewZoom=value;
  const image=$("preview-content").querySelector("img");
  if(image)image.style.transform="scale("+previewZoom+")";
}
function changePreview(direction) {
  if(!previewFiles.length)return;
  previewIndex=(previewIndex+direction+previewFiles.length)%previewFiles.length;
  renderFilePreview();
}
async function renderFilePreview() {
  const file=previewFiles[previewIndex],content=$("preview-content");
  if(previewObjectUrl)URL.revokeObjectURL(previewObjectUrl);
  previewObjectUrl="";previewZoom=1;content.replaceChildren();
  $("preview-name").textContent=file.name;
  $("preview-meta").textContent=formatSize(file.size)+" · "+formatDate(file.created_at);
  $("preview-counter").textContent=(previewIndex+1)+" of "+previewFiles.length;
  $("preview-previous").disabled=previewFiles.length<2;$("preview-next").disabled=previewFiles.length<2;
  const kind=previewKind(file);
  if(kind==="other"){content.textContent="Preview isn't available for this file type.";return;}
  content.textContent="Loading preview…";
  try {
    const response=await api("/api/v1/files/"+encodeURIComponent(file.id)+"/download");
    const blob=await response.blob();
    previewObjectUrl=URL.createObjectURL(blob);
    content.replaceChildren();
    if(kind==="image"){
      const img=document.createElement("img");img.src=previewObjectUrl;img.alt=file.name;img.draggable=false;
      img.addEventListener("dblclick",()=>setPreviewZoom(previewZoom===1?2:1));
      content.append(img);
    } else if(kind==="audio"){
      const player=document.createElement("div");player.className="audio-preview-card";
      const mark=document.createElement("div");mark.className="audio-preview-icon";mark.textContent="♫";
      const title=document.createElement("strong");title.textContent=file.name;
      const audio=document.createElement("audio");audio.controls=true;audio.preload="metadata";audio.src=previewObjectUrl;
      player.append(mark,title,audio);content.append(player);
    } else if(kind==="video"){
      const video=document.createElement("video");video.controls=true;video.preload="metadata";video.src=previewObjectUrl;video.className="native-media-preview";content.append(video);
    } else if(kind==="pdf"){
      const frame=document.createElement("iframe");frame.src=previewObjectUrl;frame.title=file.name;frame.className="native-pdf-preview";content.append(frame);
    } else if(kind==="text"){
      const pre=document.createElement("pre");pre.className="native-text-preview";pre.textContent=await blob.text();content.append(pre);
    }
  } catch(error) {content.textContent="Couldn't load this preview: "+error.message;}
}
function closeFilePreview() {
  if($("file-preview").hidden)return;
  $("file-preview").hidden=true;document.body.classList.remove("preview-open");
  if(previewObjectUrl)URL.revokeObjectURL(previewObjectUrl);
  previewObjectUrl="";
  $("preview-content").replaceChildren();
}
\nfunction render() {
  const query = $("file-search").value.trim().toLowerCase();
  const children = folders.filter(f => (f.parent_id || "") === currentFolder && f.name.toLowerCase().includes(query));
  const visibleFiles = files.filter(f => (f.folder_id || "") === currentFolder && f.name.toLowerCase().includes(query));
  $("folder-count").textContent = children.length;
  $("file-count").textContent = visibleFiles.length;
  $("folder-grid").replaceChildren();
  for (const folder of children) {
    const card = document.createElement("button"); card.className = "folder-card"; card.type = "button";
    const icon = document.createElement("span"); icon.className = "folder-symbol"; icon.textContent = "▰";
    const name = document.createElement("span"); name.textContent = folder.name;
    card.append(icon, name); card.addEventListener("click", () => { currentFolder = folder.id; render(); });
    $("folder-grid").append(card);
  }
  $("file-list").replaceChildren();
  for (const file of visibleFiles) {
    if (!file.uploaded) continue;
    const tr = document.createElement("tr");
    const name = document.createElement("td"); name.className = "file-name";\n    const open = document.createElement("button"); open.type="button"; open.className="file-preview-trigger"; open.textContent=file.name;\n    if(isPreviewable(file)) open.addEventListener("click",()=>openFilePreview(file,visibleFiles.filter(f=>f.uploaded))); else open.disabled=true;\n    name.append(open);
    const size = document.createElement("td"); size.textContent = formatSize(file.size);
    const date = document.createElement("td"); date.textContent = formatDate(file.created_at);
    const actions = document.createElement("td"); actions.className = "file-actions";
    const download = document.createElement("button"); download.textContent = "Download";
    download.addEventListener("click", () => downloadFile(file));
    const move = document.createElement("button"); move.textContent = "Move";
    move.addEventListener("click", () => moveFile(file));
    const remove = document.createElement("button"); remove.textContent = "Delete";
    remove.addEventListener("click", () => deleteFile(file));
    actions.append(download, move, remove); tr.append(name, size, date, actions); $("file-list").append(tr);
  }
  $("empty-state").hidden = children.length > 0 || visibleFiles.some(f => f.uploaded);
  const crumbs = $("breadcrumbs"); crumbs.replaceChildren();
  const root = document.createElement("button"); root.textContent = "My Drive"; root.addEventListener("click", () => { currentFolder = ""; render(); }); crumbs.append(root);
  if (currentFolder) {
    const chain = []; let node = folders.find(f => f.id === currentFolder);
    while (node) { chain.unshift(node); node = folders.find(f => f.id === node.parent_id); }
    for (const folder of chain) {
      const sep = document.createElement("span"); sep.textContent = "/"; sep.style.color = "var(--subtle)";
      const crumb = document.createElement("button"); crumb.textContent = folder.name;
      crumb.addEventListener("click", () => { currentFolder = folder.id; render(); }); crumbs.append(sep, crumb);
    }
  }
}
async function loadDrive() {
  message("workspace-message", "Loading your files…");
  const [f, d] = await Promise.all([api("/api/v1/folders"), api("/api/v1/files")]);
  folders = Array.isArray(f.folders) ? f.folders : [];
  files = Array.isArray(d.files) ? d.files : [];
  if (currentFolder && !folders.some(f => f.id === currentFolder)) currentFolder = "";
  render(); message("workspace-message", "");
}
function renderLinkedAccounts() {
  const providers = currentUser?.providerData || [];
  if ($("settings-account-email")) $("settings-account-email").textContent = currentUser?.email || "No email address";
  if ($("settings-account-methods")) $("settings-account-methods").textContent = providers.map(p => ({ "google.com":"Google", "github.com":"GitHub", password:"Email and password" }[p.providerId] || p.providerId)).join(", ") || "—";
  const list = $("linked-account-list");
  list.replaceChildren();
  const names = { "google.com": "Google", "github.com": "GitHub", password: "Email and password" };
  for (const provider of providers) {
    const item = document.createElement("div");
    item.className = "linked-account";
    const name = document.createElement("strong");
    name.textContent = names[provider.providerId] || provider.providerId;
    const detail = document.createElement("span");
    detail.textContent = provider.email || currentUser.email || "Connected";
    const status = document.createElement("small");
    status.textContent = "Connected";
    item.append(name, detail, status);
    list.append(item);
  }
  $("link-google").disabled = providers.some(p => p.providerId === "google.com");
  $("link-github").disabled = providers.some(p => p.providerId === "github.com");
}
async function loadApiKeys() {
  const data = await api("/api/v1/keys");
  const list = $("api-key-list");
  list.replaceChildren();
  for (const key of data.keys || []) {
    const item = document.createElement("div");
    item.className = "api-key-item";
    const info = document.createElement("div");
    info.className = "api-key-info";
    const name = document.createElement("strong");
    name.textContent = key.name;
    const meta = document.createElement("span");
    const permissions = Array.isArray(key.permissions) ? key.permissions.join(", ") : "";
    const expiry = key.expires_at ? "Expires " + new Date(Number(key.expires_at)).toLocaleDateString() : "No expiration";
    meta.textContent = permissions + " · " + expiry + (key.scope_all ? " · All files" : " · Limited access");
    const state = document.createElement("small");
    state.textContent = key.revoked ? "Revoked" : "Active";
    state.className = key.revoked ? "key-revoked" : "key-active";
    info.append(name, meta, state);
    const actions = document.createElement("div");
    actions.className = "api-key-actions";
    if (!key.revoked) {
      const rename = document.createElement("button");
      rename.type = "button";
      rename.textContent = "Rename";
      rename.addEventListener("click", async () => {
        const nextName = window.prompt("New API key name", key.name);
        if (!nextName || !nextName.trim() || nextName.trim() === key.name) return;
        try {
          await api("/api/v1/keys/" + encodeURIComponent(key.id), {method:"PATCH", json:{name:nextName.trim()}});
          await loadApiKeys();
          message("api-key-message", "API key renamed.");
        } catch (e) { message("api-key-message", e.message, true); }
      });
      const revoke = document.createElement("button");
      revoke.type = "button";
      revoke.textContent = "Revoke";
      revoke.className = "danger-button";
      revoke.addEventListener("click", async () => {
        if (!window.confirm("Revoke API key “" + key.name + "”? Apps using it will stop working.")) return;
        try {
          await api("/api/v1/keys/" + encodeURIComponent(key.id), {method:"DELETE"});
          await loadApiKeys();
          message("api-key-message", "API key revoked.");
        } catch (e) { message("api-key-message", e.message, true); }
      });
      actions.append(rename, revoke);
    } else {
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "Delete permanently";
      remove.className = "danger-button";
      remove.addEventListener("click", async () => {
        if (!window.confirm("Permanently delete revoked API key “" + key.name + "”? This only removes it from your key history.")) return;
        remove.disabled = true;
        try {
          await api("/api/v1/keys/" + encodeURIComponent(key.id) + "/permanent", {method:"DELETE"});
          await loadApiKeys();
          message("api-key-message", "Revoked API key permanently deleted.");
        } catch (e) {
          remove.disabled = false;
          message("api-key-message", e.message, true);
        }
      });
      actions.append(remove);
    }
    item.append(info, actions);
    list.append(item);
  }
  if (!list.children.length) {
    const empty = document.createElement("p");
    empty.className = "empty-state";
    empty.textContent = "You haven't created any API keys yet.";
    list.append(empty);
  }
}
async function linkAccount(providerName) {
  const provider = providerName === "google" ? new GoogleAuthProvider() : new GithubAuthProvider();
  if (providerName === "github") {
    provider.addScope("read:user");
    provider.addScope("user:email");
  }
  try {
    message("linked-account-message", "Redirecting to " + (providerName === "google" ? "Google" : "GitHub") + "…");
    if (window.nexvaultDesktop?.isDesktop) await linkWithPopup(currentUser, provider);
    else await linkWithRedirect(currentUser, provider);
  } catch (e) {
    message("linked-account-message", friendlyError(e), true);
  }
}
async function downloadFile(file) {
  try {
    const response = await api("/api/v1/files/" + encodeURIComponent(file.id) + "/download");
    const blob = await response.blob(); const url = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href = url; a.download = file.name; document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (e) { message("workspace-message", e.message, true); }
}
async function uploadFiles(fileList) {
  const selected = Array.from(fileList || []); if (!selected.length) return;
  $("upload-progress").hidden = false;
  for (let i = 0; i < selected.length; i++) {
    const file = selected[i];
    try {
      $("upload-progress-label").textContent = "Uploading " + file.name + " (" + (i + 1) + "/" + selected.length + ")";
      $("upload-progress-bar").value = i / selected.length * 100;
      const created = await api("/api/v1/uploads", {method:"POST", json:{
        name:file.name, size:file.size, content_type:file.type || "application/octet-stream",
        folder_id:currentFolder || null, is_public:false
      }});
      await api(created.upload_endpoint, {method:"PUT", headers:{"Content-Type":file.type || "application/octet-stream"}, body:file});
    } catch (e) { message("workspace-message", "Could not upload " + file.name + ": " + e.message, true); }
  }
  $("upload-progress-bar").value = 100; $("file-picker").value = ""; if(window.nexvaultDesktop)window.nexvaultDesktop.notify("NexVault upload complete",selected.length+" file(s) uploaded.");
  await loadDrive(); $("upload-progress").hidden = true;
}
async function createFolder() {
  const name = window.prompt("Folder name");
  if (!name || !name.trim()) return;
  try { await api("/api/v1/folders", {method:"POST", json:{name:name.trim(), parent_id:currentFolder || null}}); await loadDrive(); }
  catch(e) { message("workspace-message", e.message, true); }
}
async function moveFile(file) {
  const choices = folders.map((folder, index) => (index + 1) + ". " + folder.name);
  const selected = window.prompt("Enter the destination folder number, or 0 for My Drive:\n" + choices.join("\n"));
  if (selected === null) return;
  const choice = selected.trim() ? Number(selected.trim()) : 0;
  const folderId = choice === 0 ? null : folders[choice - 1]?.id;
  if (!Number.isInteger(choice) || choice < 0 || (choice > 0 && !folderId)) {
    message("workspace-message", "Choose a valid folder number.", true); return;
  }
  try { await api("/api/v1/files/" + encodeURIComponent(file.id) + "/folder", {method:"PATCH", json:{folder_id:folderId}}); await loadDrive(); }
  catch(e) { message("workspace-message", e.message, true); }
}
async function deleteFile(file) {
  if (!window.confirm('Permanently delete "' + file.name + '"? This cannot be undone.')) return;
  try { await api("/api/v1/files/" + encodeURIComponent(file.id), {method:"DELETE", json:{confirm:"DELETE FILE"}}); await loadDrive(); }
  catch(e) { message("workspace-message", e.message, true); }
}
$("google-sign-in").addEventListener("click", async () => {
  const button = $("google-sign-in");
  button.disabled = true;
  message("auth-message", "Redirecting to Google…");
  try {
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({ prompt: "select_account" });
    if (window.nexvaultDesktop?.isDesktop) await signInWithPopup(auth, provider);
    else await signInWithRedirect(auth, provider);
  } catch (e) {
    button.disabled = false;
    message("auth-message", friendlyError(e), true);
  }
});

$("github-sign-in").addEventListener("click", async () => {
  const button = $("github-sign-in");
  button.disabled = true;
  
  message("auth-message", "Signing in with GitHub…");
  try {
    const provider = new GithubAuthProvider();
    provider.addScope("read:user");
    provider.addScope("user:email");
    if (window.nexvaultDesktop?.isDesktop) await signInWithPopup(auth, provider);
    else await signInWithRedirect(auth, provider);
  } catch (e) {
    button.disabled = false;
    message("auth-message", friendlyError(e), true);
  }
});

$("auth-form").addEventListener("submit", async event => {
  event.preventDefault(); const button = $("auth-submit"); button.disabled = true;
  message("auth-message", creatingAccount ? "Creating account…" : "Signing in…");
  try {
    const email = $("auth-email").value.trim(), password = $("auth-password").value;
    if (creatingAccount) await createUserWithEmailAndPassword(auth, email, password);
    else await signInWithEmailAndPassword(auth, email, password);
  } catch(e) { message("auth-message", friendlyError(e), true); }
  finally { button.disabled = false; }
});
$("auth-toggle").addEventListener("click", () => {
  creatingAccount = !creatingAccount;
  $("auth-title").textContent = creatingAccount ? "Create your NexVault account" : "Sign in to NexVault";
  $("auth-submit").textContent = creatingAccount ? "Create account" : "Sign in";
  $("auth-toggle").textContent = creatingAccount ? "Already have an account? Sign in" : "Create an account";
  $("auth-password").autocomplete = creatingAccount ? "new-password" : "current-password";
  message("auth-message", "");
});
$("api-key-form").addEventListener("submit", async event => {
  event.preventDefault();
  const name = $("api-key-name").value.trim();
  const permissions = [];
  if ($("api-key-read").checked) permissions.push("files:read");
  if ($("api-key-write").checked) permissions.push("files:write");
  if (!permissions.length) { message("api-key-message", "Select at least one permission.", true); return; }
  const button = $("api-key-form").querySelector("button[type=submit]");
  button.disabled = true;
  message("api-key-message", "Creating API key…");
  try {
    const days = $("api-key-expiry").value;
    const result = await api("/api/v1/keys", {method:"POST", json:{name, permissions, expires_in_days:days || null}});
    $("new-api-key-value").value = result.api_key;
    $("new-api-key").hidden = false;
    $("api-key-name").value = "";
    await loadApiKeys();
    message("api-key-message", "API key created.");
  } catch (e) { message("api-key-message", e.message, true); }
  finally { button.disabled = false; }
});
$("copy-api-key").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText($("new-api-key-value").value); $("copy-api-key").textContent = "Copied"; }
  catch { $("new-api-key-value").select(); message("api-key-message", "Select and copy the key manually."); }
});
$("link-google").addEventListener("click", () => linkAccount("google"));
$("link-github").addEventListener("click", () => linkAccount("github"));
$("sign-out").addEventListener("click", () => signOut(auth));
$("new-folder").addEventListener("click", createFolder);
$("file-picker").addEventListener("change", e => uploadFiles(e.target.files));
$("file-search").addEventListener("input", render);\nwindow.addEventListener("beforeunload",()=>{if(previewObjectUrl)URL.revokeObjectURL(previewObjectUrl);});


async function loadBilling(){
  try{
    const b=await api("/api/v1/billing"),used=Number(b.used_bytes||0);
    const gb=used/1024/1024/1024;
    $("billing-usage").textContent=gb.toFixed(gb>=10?1:2)+" GB used of "+b.storage_gb+" GB";
    const sub=b.subscription;
    $("billing-plan-detail").textContent=sub?(sub.cancel_at_period_end?"Your plan is scheduled to end after this billing period.":"Your "+sub.storage_gb+" GB subscription is "+sub.status+"."):"Free plan · 10 GB";
    $("manage-subscription").hidden=!b.customer_id;
    const prices=Object.fromEntries(Array.from({length:10},(_,index)=>[(index+1)*100,index+1]));
    const grid=$("storage-plan-grid");grid.replaceChildren();
    for(const size of Object.keys(prices).map(Number)){
      const card=document.createElement("article");card.className="storage-plan-card";
      const title=document.createElement("strong");title.textContent=size+" GB";
      const price=document.createElement("div");price.className="storage-plan-price";price.textContent="$"+prices[size];
      const period=document.createElement("span");period.textContent=" / month";price.append(period);
      const note=document.createElement("p");note.textContent="Total storage capacity";
      const button=document.createElement("button");button.type="button";button.className="button";button.textContent=sub?"Current plan managed in portal":"Choose plan";button.disabled=Boolean(sub);button.addEventListener("click",()=>startStorageCheckout(size));
      card.append(title,price,note,button);grid.append(card);
    }
  }catch(e){$("billing-usage").textContent="Unable to load storage";message("billing-message",e.message,true);}
}
async function startStorageCheckout(storageGb){
  if(!config.stripePublishableKey||!window.Stripe){message("billing-message","Stripe Checkout is not configured on this website.",true);return;}
  const buttons=$("storage-plan-grid").querySelectorAll("button");buttons.forEach(b=>b.disabled=true);message("billing-message","Preparing secure checkout…");
  try{
    const result=await api("/api/v1/billing/checkout",{method:"POST",json:{storage_gb:storageGb}});
    if(embeddedCheckout){embeddedCheckout.destroy();embeddedCheckout=null;}
    $("checkout-panel").hidden=false;$("stripe-checkout").replaceChildren();
    embeddedCheckout=await window.Stripe(config.stripePublishableKey).initEmbeddedCheckout({clientSecret:result.client_secret});
    embeddedCheckout.mount("#stripe-checkout");
    message("billing-message","Complete your payment below. Storage is added after Stripe confirms the subscription.");
    $("checkout-panel").scrollIntoView({behavior:"smooth",block:"start"});
  }catch(e){message("billing-message",e.message,true);buttons.forEach(b=>b.disabled=false);}
}
$("manage-subscription").addEventListener("click",async()=>{
  const button=$("manage-subscription");button.disabled=true;
  try{const result=await api("/api/v1/billing/portal",{method:"POST",json:{}});window.location.assign(result.url);}
  catch(e){message("billing-message",e.message,true);button.disabled=false;}
});
$("close-checkout").addEventListener("click",()=>{if(embeddedCheckout){embeddedCheckout.destroy();embeddedCheckout=null;}$("checkout-panel").hidden=true;$("stripe-checkout").replaceChildren();});
function showSidebarPage(id){
  const main=document.querySelector(".workspace-main");
  main.querySelector("#files-area").style.display=id==="files-area"?"block":"none";
  main.querySelectorAll(".workspace-extra").forEach(el=>el.style.display=el.id===id?"block":"none");
  $("api-keys-section").style.display=id==="api-keys-section"?"block":"none";
  $("settings-section").style.display=id==="settings-section"?"block":"none";
  document.querySelectorAll(".side-tab").forEach(button=>button.classList.toggle("active",button.dataset.target===id));
  if(id==="dashboard-area")loadSidebarDashboard();
  if(id==="starred-area")loadSidebarStars();
  if(id==="shares-area")loadSidebarShares();
  if(id==="activity-area")loadSidebarActivity();
  if(id==="vault-area")checkSidebarVault();
  if(id==="uploads-area")$("sidebar-file-picker").focus();
  if(id==="api-keys-section")loadApiKeys();
  if(id==="storage-area")loadBilling();
}
function sidebarRows(id,items,format){
  const list=$(id);list.replaceChildren();
  if(!items.length){list.textContent="Nothing here yet.";return;}
  for(const item of items){const row=document.createElement("div");row.textContent=format(item);list.append(row);}
}
async function loadSidebarDashboard(){
 try{const d=await api("/api/v1/dashboard"),s=d.summary||{},root=$("sidebar-dashboard-stats");root.replaceChildren();
 const stats=[["Files",s.file_count||0],["Storage",formatSize(s.total_bytes||0)],["Public",s.public_count||0],["Private",s.private_count||0]];
 for(const pair of stats){const card=document.createElement("div");card.className="stat-card";const label=document.createElement("span");label.textContent=pair[0];const value=document.createElement("strong");value.textContent=pair[1];card.append(label,value);root.append(card);}
 sidebarRows("sidebar-dashboard-recent",d.recent||[],x=>x.name+" · "+formatSize(x.size));
 }catch(e){$("sidebar-dashboard-recent").textContent=e.message;}
}

async function loadSidebarStars(){
 try{const d=await api("/api/v1/stars");sidebarRows("sidebar-starred-list",(d.stars||[]).map(s=>{const item=s.item_type==="file"?files.find(f=>f.id===s.item_id):folders.find(f=>f.id===s.item_id);return item?{name:item.name,type:s.item_type}:null;}).filter(Boolean),x=>(x.type==="folder"?"Folder · ":"File · ")+x.name);}
 catch(e){$("sidebar-starred-list").textContent=e.message;}
}
async function loadSidebarShares(){
 try{const d=await api("/api/v1/shares");sidebarRows("sidebar-shares-list",d.shares||[],x=>x.name+" · "+(x.revoked?"Revoked":(x.download_count||0)+" downloads"));}
 catch(e){$("sidebar-shares-list").textContent=e.message;}
}
async function loadSidebarActivity(){
 try{const d=await api("/api/v1/activity");sidebarRows("sidebar-activity-list",d.activity||[],x=>x.method+" "+x.endpoint+" · "+x.status_code+" · "+(x.key_name||"API key"));}
 catch(e){$("sidebar-activity-list").textContent=e.message;}
}
async function checkSidebarVault(){
 try{
  const d=await api("/api/v1/vault/status");
  $("sidebar-vault-status").textContent=d.configured?"Your Personal Vault is ready.":"Your Personal Vault has not been created yet.";
  $("vault-setup-panel").hidden=d.configured;
  $("vault-unlock-panel").hidden=!d.configured||Boolean(vaultToken);
  $("vault-content").hidden=!vaultToken;
  if(vaultToken)await loadVaultFiles();
 }catch(e){$("sidebar-vault-status").textContent=e.message;}
}
async function loadVaultFiles(){
 try{
  const data=await vaultApi("/api/v1/vault/files");
  const list=$("vault-file-list");list.replaceChildren();
  for(const file of data.files||[]){
   const item=document.createElement("div");item.className="vault-file-item";
   const info=document.createElement("div");info.className="vault-file-info";
   const name=document.createElement("strong");name.textContent=file.name;
   const meta=document.createElement("small");meta.textContent=formatSize(file.size)+" · "+formatDate(file.created_at);
   info.append(name,meta);
   const actions=document.createElement("div");actions.className="vault-file-actions";
   const download=document.createElement("button");download.type="button";download.textContent="Download";download.addEventListener("click",()=>downloadVaultFile(file));
   const remove=document.createElement("button");remove.type="button";remove.textContent="Delete";remove.className="danger-button";remove.addEventListener("click",()=>deleteVaultFile(file));
   actions.append(download,remove);item.append(info,actions);list.append(item);
  }
  if(!list.children.length){const empty=document.createElement("p");empty.className="empty-state";empty.textContent="Your Personal Vault is empty. Upload a file to get started.";list.append(empty);}
 }catch(e){
  if(e.message.includes("locked")||e.message.includes("423")){vaultToken="";$("vault-content").hidden=true;$("vault-unlock-panel").hidden=false;}
  message("vault-message",e.message,true);
 }
}
async function vaultApi(path,options={}){
 const headers={...(options.headers||{}),"X-Vault-Token":vaultToken};
 return api(path,{...options,headers});
}
async function unlockVault(password){
 const result=await api("/api/v1/vault/unlock",{method:"POST",json:{password}});
 vaultToken=result.vault_token;
 $("vault-unlock-panel").hidden=true;$("vault-setup-panel").hidden=true;$("vault-content").hidden=false;
 $("vault-unlock-password").value="";
 await loadVaultFiles();
}
async function downloadVaultFile(file){
 try{
  const response=await vaultApi("/api/v1/files/"+encodeURIComponent(file.id)+"/download");
  const blob=await response.blob(),url=URL.createObjectURL(blob),a=document.createElement("a");
  a.href=url;a.download=file.name;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),60000);
 }catch(e){message("vault-message",e.message,true);}
}
async function deleteVaultFile(file){
 if(!window.confirm('Permanently delete "'+file.name+'" from your Personal Vault? This cannot be undone.'))return;
 try{await vaultApi("/api/v1/vault/files/"+encodeURIComponent(file.id),{method:"DELETE",json:{confirm:"DELETE VAULT FILE"}});await loadVaultFiles();message("vault-message","Vault file deleted.");}
 catch(e){message("vault-message",e.message,true);}
}
async function uploadVaultFiles(fileList){
 const selected=Array.from(fileList||[]);if(!selected.length)return;
 const picker=$("vault-file-picker");
 for(let i=0;i<selected.length;i++){
  const file=selected[i];
  try{
   message("vault-message","Uploading "+file.name+" ("+(i+1)+"/"+selected.length+")…");
   const created=await vaultApi("/api/v1/vault/uploads",{method:"POST",json:{name:file.name,size:file.size,content_type:file.type||"application/octet-stream"}});
   await vaultApi(created.upload_endpoint,{method:"PUT",headers:{"Content-Type":file.type||"application/octet-stream"},body:file});
  }catch(e){message("vault-message","Could not upload "+file.name+": "+e.message,true);picker.value="";return;}
 }
 picker.value="";await loadVaultFiles();message("vault-message","Upload complete.");
}
function lockVault(){
 vaultToken="";
 $("vault-content").hidden=true;$("vault-unlock-panel").hidden=false;$("vault-message").textContent="";
 $("vault-unlock-password").value="";
}

function loadGooglePickerLibrary(){
 return new Promise((resolve,reject)=>{
  if(!window.gapi||!window.google?.accounts?.oauth2){reject(new Error("Google sign-in libraries did not load. Refresh the page and try again."));return;}
  window.gapi.load("picker",{callback:resolve,onerror:()=>reject(new Error("Google Picker could not load.")),timeout:10000,ontimeout:()=>reject(new Error("Google Picker timed out while loading."))});
 });
}
function getGoogleDriveAccessToken(){
 return new Promise((resolve,reject)=>{
  const client=window.google.accounts.oauth2.initTokenClient({
   client_id:config.googleDriveClientId,
   scope:"https://www.googleapis.com/auth/drive.file",
   callback:response=>{
    if(response?.access_token)resolve(response.access_token);
    else reject(new Error(response?.error_description||response?.error||"Google authorization was not completed."));
   },
   error_callback:error=>reject(new Error(error?.message||"Google authorization was closed."))
  });
  client.requestAccessToken({prompt:"consent"});
 });
}
async function fetchGoogleDriveFile(file,accessToken){
 const fileUrl="https://www.googleapis.com/drive/v3/files/"+encodeURIComponent(file.id);
 const metadataResponse=await fetch(fileUrl+"?supportsAllDrives=true&fields=id,name,mimeType,size,capabilities(canDownload)",{headers:{Authorization:"Bearer "+accessToken}});
 if(!metadataResponse.ok){
  let detail="";
  try{const problem=await metadataResponse.json();detail=problem.error?.message||problem.error_description||"";}catch{}
  if(metadataResponse.status===404)throw new Error("Google Drive says this selected file is not available to NexVault (404). Try selecting a file in My Drive, not a shortcut or shared-drive item. "+detail);
  if(metadataResponse.status===403)throw new Error("Google Drive denied access to "+(file.name||"the selected file")+". Check that the Drive API is enabled and reconnect Google Drive. "+detail);
  throw new Error("Could not read "+(file.name||"the selected file")+" from Google Drive (HTTP "+metadataResponse.status+"). "+detail);
 }
 const metadata=await metadataResponse.json();
 if(metadata.capabilities?.canDownload===false)throw new Error("Google Drive does not allow downloading "+(metadata.name||file.name)+".");
 let url="https://www.googleapis.com/drive/v3/files/"+encodeURIComponent(file.id)+"?alt=media";
 let name=metadata.name||file.name||"Google Drive import";
 let mime=metadata.mimeType||file.mimeType||"application/octet-stream";
 const exports={
  "application/vnd.google-apps.document":{mime:"application/pdf",extension:".pdf"},
  "application/vnd.google-apps.spreadsheet":{mime:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",extension:".xlsx"},
  "application/vnd.google-apps.presentation":{mime:"application/vnd.openxmlformats-officedocument.presentationml.presentation",extension:".pptx"},
  "application/vnd.google-apps.drawing":{mime:"application/pdf",extension:".pdf"}
 };
 if(exports[mime]){
  const output=exports[mime];
  url="https://www.googleapis.com/drive/v3/files/"+encodeURIComponent(file.id)+"/export?mimeType="+encodeURIComponent(output.mime);
  if(!name.toLowerCase().endsWith(output.extension))name+=output.extension;
  mime=output.mime;
 }
 const response=await fetch(url,{headers:{Authorization:"Bearer "+accessToken}});
 if(!response.ok)throw new Error("Google Drive could not export "+name+". Some large Google Docs files may need to be downloaded separately.");
 const blob=await response.blob();
 return new File([blob],name,{type:blob.type||mime,lastModified:Date.now()});
}
async function importFromGoogleDrive(){
 const button=$("google-drive-import");
 button.disabled=true;
 message("google-drive-message","Connecting to Google Drive…");
 try{
  if(!config.googleDriveClientId||!config.googlePickerApiKey)throw new Error("Google Drive import is not configured in website/config.js.");
  await loadGooglePickerLibrary();
  const accessToken=await getGoogleDriveAccessToken();
  message("google-drive-message","Choose the files you want to copy into NexVault.");
  const view=new window.google.picker.DocsView(window.google.picker.ViewId.DOCS)
   .setIncludeFolders(true).setSelectFolderEnabled(false);
  const picker=new window.google.picker.PickerBuilder()
   .addView(view)
   .enableFeature(window.google.picker.Feature.MULTISELECT_ENABLED)
   .setOAuthToken(accessToken)
   .setDeveloperKey(config.googlePickerApiKey)
   .setAppId(config.googleCloudProjectNumber)
   .setOrigin(window.location.origin)
   .setCallback(async data=>{
    if(data.action===window.google.picker.Action.CANCEL){message("google-drive-message","Import cancelled.");button.disabled=false;return;}
    if(data.action!==window.google.picker.Action.PICKED)return;
    const selected=(data.docs||[]).filter(item=>item.mimeType!=="application/vnd.google-apps.folder");
    if(!selected.length){message("google-drive-message","Select one or more files. Folder imports are not supported yet.");button.disabled=false;return;}
    try{
     message("google-drive-message","Preparing "+selected.length+" file(s)…");
     const imported=[];
     for(let i=0;i<selected.length;i++){
      message("google-drive-message","Downloading "+selected[i].name+" ("+(i+1)+"/"+selected.length+")…");
      imported.push(await fetchGoogleDriveFile(selected[i],accessToken));
     }
     message("google-drive-message","Uploading copies to NexVault…");
     await uploadFiles(imported);
     message("google-drive-message","Import finished. Your selected copies were added to "+(currentFolder?currentFolderName():"My Drive")+".");
    }catch(error){message("google-drive-message",error.message,true);}
    finally{button.disabled=false;}
   })
   .build();
  picker.setVisible(true);
 }catch(error){message("google-drive-message",error.message,true);button.disabled=false;}
}
document.querySelectorAll(".side-tab").forEach(button=>button.addEventListener("click",()=>showSidebarPage(button.dataset.target)));
$("header-settings").addEventListener("click",()=>showSidebarPage("settings-section"));
$("apps-create-key").addEventListener("click",()=>showSidebarPage("api-keys-section"));
$("google-drive-import").addEventListener("click",importFromGoogleDrive);
document.querySelectorAll("[data-app-action=api]").forEach(button=>button.addEventListener("click",()=>showSidebarPage("api-keys-section")));
$("sidebar-file-picker").addEventListener("change",async e=>{await uploadFiles(e.target.files);showSidebarPage("uploads-area");});
$("vault-setup-form").addEventListener("submit",async e=>{
 e.preventDefault();const password=$("vault-setup-password").value;
 if(password!==$("vault-setup-confirm").value){message("vault-message","The passwords do not match.",true);return;}
 const button=$("vault-setup-form").querySelector("button");button.disabled=true;
 try{await api("/api/v1/vault/setup",{method:"POST",json:{password}});$("vault-setup-password").value="";$("vault-setup-confirm").value="";await unlockVault(password);$("sidebar-vault-status").textContent="Your Personal Vault is ready.";}
 catch(err){message("vault-message",err.message,true);}
 finally{button.disabled=false;}
});
$("vault-unlock-form").addEventListener("submit",async e=>{
 e.preventDefault();const button=$("vault-unlock-form").querySelector("button");button.disabled=true;
 try{await unlockVault($("vault-unlock-password").value);$("sidebar-vault-status").textContent="Your Personal Vault is unlocked in this browser.";}
 catch(err){message("vault-message",err.message,true);}
 finally{button.disabled=false;}
});
$("vault-lock").addEventListener("click",lockVault);
$("vault-file-picker").addEventListener("change",e=>uploadVaultFiles(e.target.files));

if (!firebaseConfig.apiKey || !firebaseConfig.authDomain || !firebaseConfig.projectId) {
  $("auth-view").hidden = false;
  $("auth-form").hidden = true; $("auth-toggle").hidden = true;
  message("auth-message", "Web sign-in needs the Firebase Web App configuration added to website/config.js. The workspace is ready; add the config to enable account access.", true);
} else {
  try {
    const app = initializeApp(firebaseConfig); auth = getAuth(app);
    async function loadWorkspaceAfterConsent() {
  $("terms-modal").hidden = true;
  $("drive-view").hidden = false;
  try {
    renderLinkedAccounts();
    await Promise.all([loadDrive(),loadApiKeys(),loadBilling()]);
    showSidebarPage("files-area");
    if(new URLSearchParams(window.location.search).get("billing")==="return"){
      showSidebarPage("storage-area");
      message("billing-message","Payment submitted. Stripe is confirming your subscription; storage updates automatically after confirmation.");
      let count=0;const refresh=async()=>{await loadBilling();if(++count<5)setTimeout(refresh,2500);};setTimeout(refresh,1500);
    }
  } catch(e) { message("workspace-message", e.message + " If this is a CORS error, add https://nexvault.cc to the Render CORS_ORIGIN setting.", true); }
}
$("legal-agree-checkbox").addEventListener("change", () => {
  $("legal-agree-button").disabled = !$("legal-agree-checkbox").checked;
});
$("legal-agree-button").addEventListener("click", async () => {
  const button=$("legal-agree-button");
  if(!$("legal-agree-checkbox").checked || !currentUser)return;
  button.disabled=true;
  message("legal-modal-message","Saving your agreement…");
  try {
    await api("/api/v1/legal/consent",{method:"POST",json:{terms_version:"2026-12-28",privacy_version:"2026-12-28-analytics"}});
    await loadWorkspaceAfterConsent();
  } catch(e) {
    message("legal-modal-message",e.message+" Please try again.",true);
    button.disabled=false;
  }
});

if (window.nexvaultDesktop?.isDesktop) {
  $("desktop-sync-card").hidden = false;
  $("desktop-sync-choose").addEventListener("click", async () => {
    try {
      const folder = await window.nexvaultDesktop.chooseSyncFolder();
      if (!folder) return;
      const token = await currentUser.getIdToken();
      await window.nexvaultDesktop.startSync(folder, token);
      desktopSyncFolder = folder;
      $("desktop-sync-folder").textContent = "Watching: " + folder;
      $("desktop-sync-stop").hidden = false;
      message("desktop-sync-message", "Sync is running. New and changed files will upload.");
    } catch (error) { message("desktop-sync-message", error.message, true); }
  });
  $("desktop-sync-stop").addEventListener("click", async () => {
    await window.nexvaultDesktop.stopSync();
    desktopSyncFolder = "";
    $("desktop-sync-folder").textContent = "No folder selected.";
    $("desktop-sync-stop").hidden = true;
    message("desktop-sync-message", "Folder sync stopped.");
  });
  window.nexvaultDesktop.onSyncStatus(status => {
    if (status.state === "uploaded") message("desktop-sync-message", "Uploaded: " + status.name);
    else if (status.state === "error") message("desktop-sync-message", "Sync error for " + status.name + ": " + status.error, true);
  });
}

$("legal-signout-button").addEventListener("click",()=>signOut(auth));
onAuthStateChanged(auth, async user => {
  currentUser = user;
  $("auth-view").hidden = !!user;
  $("drive-view").hidden = true;
  $("terms-modal").hidden = true;
  $("sign-out").hidden = !user;
  $("header-settings").hidden = !user;
  $("account-email").textContent = user?.email || "";
  if(user) {
    try {
      const consent=await api("/api/v1/legal/consent");
      if(consent.accepted) await loadWorkspaceAfterConsent();
      else {
        $("terms-modal").hidden=false;
        $("legal-agree-checkbox").checked=false;
        $("legal-agree-button").disabled=true;
        message("legal-modal-message","Please review the documents and agree to continue.");
      }
    } catch(e) {
      message("auth-message","Could not verify your Terms of Service agreement: "+e.message,true);
      await signOut(auth);
    }
  } else {
    if(window.nexvaultDesktop?.isDesktop) await window.nexvaultDesktop.stopSync();
    desktopSyncFolder="";
    vaultToken="";folders=[];files=[];currentFolder="";
    $("api-key-list").replaceChildren();$("linked-account-list").replaceChildren();$("new-api-key").hidden=true;
  }
});;
  } catch(e) { message("auth-message", "Firebase setup error: " + friendlyError(e), true); }
}
