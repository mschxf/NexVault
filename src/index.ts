import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import { randomUUID, createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { Readable } from 'node:stream';
import { query, pool } from './database.js';
import { requireAuth, hasPermission } from './auth.js';
import { uploadObject, getObject, deleteObject, permanentlyDeleteObject } from './b2.js';
import { createStorageCheckout, createBillingPortal, getBillingSummary, handleStripeWebhook, reserveStorageUpload } from './stripe.js';
import { registerAdminRoutes, registerResendWebhook } from './admin.js';

const app = express();
const port = Number(process.env.PORT || 3000);
const allowedOrigins = (process.env.CORS_ORIGIN || '')
  .split(',').map(value => value.trim()).filter(Boolean);

app.disable('x-powered-by');
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.length === 0 || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Origin not allowed by CORS'));
    }
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Authorization', 'Content-Type', 'x-vault-token'],
  maxAge: 86400
}));
app.post('/api/v1/stripe/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const signature = req.header('stripe-signature');
    if (!signature || !Buffer.isBuffer(req.body)) return res.status(400).send('Invalid Stripe webhook request');
    const event = await handleStripeWebhook(req.body, signature);
    res.json({ received: true, id: event.id });
  } catch (error) {
    console.error('Stripe webhook error:', error);
    res.status(400).send('Webhook signature or processing error');
  }
});
registerResendWebhook(app);\napp.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false, limit: '4kb' }));

const jsonError = (res: Response, status: number, error: string) => res.status(status).json({ error });
const keyHash = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
function canAccessFile(req: Request, file: { id: string; folder_id?: string | null }): boolean {
  const user = req.user;
  if (!user || user.authType !== 'api_key' || user.scopeAll) return true;
  return user.fileIds.includes(file.id) || Boolean(file.folder_id && user.folderIds.includes(file.folder_id));
}
const vaultSessions = new Map<string, { uid: string; expires: number }>();
const vaultPasswordHash = (password: string, salt: string) => scryptSync(password, salt, 64).toString('hex');
function requireVault(req: Request, res: Response): boolean {
  const token = req.header('x-vault-token') || '';
  const session = vaultSessions.get(token);
  if (!session || session.expires < Date.now() || session.uid !== req.user?.uid) {
    jsonError(res, 423, 'Personal Vault is locked. Unlock it first.');
    return false;
  }
  return true;
}

app.get('/', (_req, res) => {
  res.type('html').send(String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#080a0c"><meta name="description" content="NexVault API documentation and request tester.">
<title>NexVault API — Developer Portal</title>
<link rel="icon" href="https://nexvault.cc/assets/nexvault-mark.svg" type="image/svg+xml">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=DM+Mono:wght@400;500&family=Manrope:wght@400;500;600;700;800&display=swap" rel="stylesheet">
<style>
:root{color-scheme:dark;--bg:#05080f;--panel:#0c1422;--panel2:#101d30;--text:#fff;--muted:#a6b5cc;--line:rgba(160,190,235,.16);--blue:#398bff;--mono:'DM Mono',monospace;font-family:Manrope,sans-serif}
*{box-sizing:border-box}html{scroll-behavior:smooth;scroll-padding-top:80px}body{margin:0;background:var(--bg);color:var(--text);min-height:100vh}a{color:inherit;text-decoration:none}
.topbar{height:68px;max-width:1180px;margin:auto;padding:0 26px;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid var(--line)}
.brand{display:flex;align-items:center;gap:9px;font-size:14px;font-weight:800;letter-spacing:.2px}.brand img{width:26px;height:26px}.acid{color:var(--blue)}
nav{display:flex;gap:25px;align-items:center;color:var(--muted);font-size:11px}nav a:hover,.footer a:hover{color:#fff}.nav-cta{padding:10px 13px;background:var(--blue);color:#fff;border-radius:4px}
main{max-width:1128px;margin:auto;padding:0 24px}.hero{padding:66px 12px 42px;display:grid;grid-template-columns:1fr auto;align-items:end;gap:24px}.eyebrow{color:#8ebcff;font:9px var(--mono);letter-spacing:1px}.hero h1{font-size:clamp(42px,5vw,62px);line-height:1.04;letter-spacing:-3px;margin:18px 0 14px}.hero h1 em{font-style:normal;color:#8ebcff}.hero p{max-width:580px;color:var(--muted);font-size:13px;line-height:1.8;margin:0}.hero-meta{font:9px/2 var(--mono);color:#8799b4;text-align:right}
.statusbar{margin:0 12px 48px;padding:15px 17px;display:flex;align-items:center;justify-content:space-between;gap:16px;background:var(--panel);border:1px solid var(--line);border-radius:4px}.statusleft{display:flex;align-items:center;gap:11px}.pulse{width:7px;height:7px;border-radius:50%;background:#69c99a}.statusleft b{font-size:11px}.statusleft small{display:block;color:var(--muted);font-size:9px;margin-top:3px}.base{font:9px var(--mono);color:#9fc5ff}
.section{padding:0 12px 62px}.sectionhead{display:flex;justify-content:space-between;align-items:end;gap:24px;margin-bottom:20px}.kicker{font:9px var(--mono);letter-spacing:1px;color:#8ebcff}h2{font-size:27px;letter-spacing:-1px;margin:8px 0 0}.sub{font-size:11px;color:var(--muted);max-width:430px;line-height:1.8}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}.tile{padding:20px;background:var(--panel);border:1px solid var(--line);border-radius:4px;min-height:135px}.tile small{font:9px var(--mono);color:#8ebcff}.tile h3{font-size:14px;margin:14px 0 7px}.tile p{font-size:10px;line-height:1.8;color:var(--muted);margin:0}
.playground{display:grid;grid-template-columns:.82fr 1.18fr;gap:13px}.panel{background:var(--panel);border:1px solid var(--line);border-radius:4px;overflow:hidden}.panel-title{padding:15px 17px;border-bottom:1px solid var(--line);display:flex;align-items:center;justify-content:space-between}.panel-title b{font-size:11px}.panel-title span{font:8px var(--mono);letter-spacing:.6px;color:#8ebcff}.controls{padding:17px;display:grid;gap:12px}.field label{display:block;color:#aabbd3;font:9px var(--mono);letter-spacing:.6px;margin-bottom:7px}.field input,.field select,.field textarea{width:100%;background:#070d17;color:#eaf1f8;border:1px solid #2a3a52;border-radius:3px;padding:10px;font:10px var(--mono);outline:none}.field input:focus,.field select:focus,.field textarea:focus{border-color:var(--blue)}.field textarea{min-height:88px;resize:vertical}.hint{font-size:9px;color:#8495ad;line-height:1.6;margin-top:6px}.run{width:100%;border:0;border-radius:3px;padding:12px;background:var(--blue);color:#fff;font:700 10px Manrope;cursor:pointer}.run:hover{background:#5da0ff}.run:disabled{opacity:.55;cursor:wait}.response{min-height:300px;background:#070d17;padding:16px}.response-top{display:flex;justify-content:space-between;align-items:center;margin-bottom:13px;font:9px var(--mono);color:#91a3bd}.response pre{white-space:pre-wrap;overflow-wrap:anywhere;color:#c8ddfa;font:10px/1.8 var(--mono);margin:0}
.endpoint-list{display:grid;gap:7px}.endpoint{display:flex;align-items:center;gap:11px;padding:11px 13px;border:1px solid var(--line);background:var(--panel);border-radius:3px}.method{width:45px;text-align:center;padding:5px 3px;border-radius:2px;font:9px var(--mono);background:#17304f;color:#a7ceff}.method.post{background:#3b301b;color:#f0cc86}.method.put{background:#1e342b;color:#9bd4b0}.endpoint code{font:10px var(--mono);color:#e3edfb}.endpoint small{margin-left:auto;color:#91a3bd;font-size:9px}
.codebox{background:#070d17;border:1px solid var(--line);border-radius:3px;padding:15px;overflow:auto}.codebox pre{font:10px/1.8 var(--mono);color:#c8ddfa;margin:0;white-space:pre-wrap}.copy{border:1px solid #34445b;background:#111d30;color:#dce8fa;border-radius:3px;padding:8px 10px;font:9px var(--mono);cursor:pointer}.copy:hover{border-color:var(--blue)}
.footer{max-width:1128px;margin:0 auto;padding:25px 26px 32px;border-top:1px solid var(--line);display:flex;justify-content:space-between;align-items:center;gap:16px;color:#8495ad;font:8px var(--mono);letter-spacing:.4px}.footer .brand{color:#fff;font:800 12px Manrope}
@media(max-width:800px){.topbar{padding:0 18px}nav{gap:13px}.hero{grid-template-columns:1fr;padding-top:48px}.hero-meta{text-align:left}.grid{grid-template-columns:1fr}.playground{grid-template-columns:1fr}.sectionhead{display:block}.sub{margin-top:11px}.statusbar{align-items:flex-start;flex-direction:column}.footer{padding:22px 18px;flex-wrap:wrap}}
@media(max-width:520px){nav a:not(.nav-cta){display:none}.hero h1{letter-spacing:-2px}.topbar{height:62px}.section{padding-left:5px;padding-right:5px}.hero{padding-left:5px;padding-right:5px}.statusbar{margin-left:5px;margin-right:5px}.footer{padding-left:8px;padding-right:8px}}
</style>
</head>
<body><div class="grain"></div>
<header class="topbar"><a class="brand" href="https://nexvault.cc"><img src="https://nexvault.cc/assets/nexvault-mark.svg" alt=""><span>NEXVAULT<span class="acid">.</span></span></a><nav><a href="#platform">Platform</a><a href="#endpoints">API Reference</a><a href="#playground">Playground</a><a href="https://api.nexvault.cc/health" target="_blank" rel="noopener">Status</a><a class="nav-cta" href="https://nexvault.cc">Open NexVault ↗</a></nav></header>
<main>
<section class="hero"><div><div class="eyebrow"><i></i> NEXVAULT API</div><h1>NexVault<br><em>API.</em></h1><p>Use the NexVault API to list files, manage folders, and connect your own applications.</p></div><div class="hero-meta">API VERSION　V1<br>BASE URL　api.nexvault.cc</div></section>
<div class="statusbar"><div class="statusleft"><i class="pulse" id="pulse"></i><div><b id="status">Checking service status…</b><small id="status-detail">Connecting to NexVault API</small></div></div><div class="base"><a href="https://api.nexvault.cc/health" target="_blank" rel="noopener">LIVE API STATUS ↗</a>　·　https://api.nexvault.cc</div></div>
<section class="section" id="platform"><div class="sectionhead"><div><div class="kicker">01 / THE PLATFORM</div><h2>Files, folders, and account access.</h2></div><p class="sub">API keys can be limited to read or write access and scoped to selected files or folders.</p></div><div class="grid">
<article class="tile"><small>01 — STORAGE</small><h3>Files & uploads</h3><p>List files, create upload sessions, send file content, and download stored files.</p></article>
<article class="tile"><small>02 — ORGANIZATION</small><h3>Folders</h3><p>List folders, create folders, and organize uploaded files into your workspace.</p></article>
<article class="tile"><small>03 — SHARING</small><h3>Share links</h3><p>Create, review, and revoke share links for files in your account.</p></article>
<article class="tile"><small>04 — DEVELOPER</small><h3>API keys</h3><p>Create and manage API keys, permissions, and access scopes from the NexVault web workspace.</p><p><a href="https://nexvault.cc/app.html" target="_blank" rel="noopener">Manage API keys ↗</a></p></article>
</div></section>
<section class="section" id="endpoints"><div class="sectionhead"><div><div class="kicker">02 / API REFERENCE</div><h2>Available endpoints.</h2></div><p class="sub">All API routes use the /api/v1 prefix. Authenticated requests use an Authorization: Bearer header.</p></div><div class="endpoint-list">
<a class="endpoint" href="https://api.nexvault.cc/health" target="_blank" rel="noopener"><span class="method">GET</span><code>/health</code><small>Service status · public ↗</small></a>
<a class="endpoint" href="https://api.nexvault.cc/api/v1/account" target="_blank" rel="noopener"><span class="method">GET</span><code>/api/v1/account</code><small>Current account · auth ↗</small></a>
<a class="endpoint" href="https://api.nexvault.cc/api/v1/files" target="_blank" rel="noopener"><span class="method">GET</span><code>/api/v1/files</code><small>List accessible files · files:read ↗</small></a>
<a class="endpoint" href="#playground"><span class="method post">POST</span><code>/api/v1/uploads</code><small>Create upload session · files:write · test below</small></a>
<a class="endpoint" href="#playground"><span class="method post">PUT</span><code>/api/v1/files/:id/content</code><small>Upload raw file bytes · files:write · test below</small></a>
<a class="endpoint" href="#playground"><span class="method">GET</span><code>/api/v1/files/:id/download</code><small>Download a file · files:read · test below</small></a>
<a class="endpoint" href="https://api.nexvault.cc/api/v1/folders" target="_blank" rel="noopener"><span class="method">GET</span><code>/api/v1/folders</code><small>List folders · auth ↗</small></a>
<a class="endpoint" href="#playground"><span class="method post">POST</span><code>/api/v1/folders</code><small>Create folder · files:write · test below</small></a>
<a class="endpoint" href="#playground"><span class="method post">PATCH</span><code>/api/v1/files/:id/folder</code><small>Move a file · files:write · test below</small></a>
<a class="endpoint" href="https://api.nexvault.cc/api/v1/shares" target="_blank" rel="noopener"><span class="method">GET</span><code>/api/v1/shares</code><small>List share links · auth ↗</small></a>
<a class="endpoint" href="#playground"><span class="method post">POST</span><code>/api/v1/files/:id/shares</code><small>Create a share link · auth · test below</small></a>
<a class="endpoint" href="#playground"><span class="method post">DELETE</span><code>/api/v1/shares/:id</code><small>Revoke a share link · auth · test below</small></a>
<a class="endpoint" href="https://api.nexvault.cc/api/v1/keys" target="_blank" rel="noopener"><span class="method">GET</span><code>/api/v1/keys</code><small>List API keys · Firebase auth ↗</small></a>
<a class="endpoint" href="#playground"><span class="method post">POST</span><code>/api/v1/keys</code><small>Create API key · Firebase auth · test below</small></a>
<a class="endpoint" href="#playground"><span class="method post">PATCH</span><code>/api/v1/keys/:id</code><small>Update API key · Firebase auth · test below</small></a>
<a class="endpoint" href="#playground"><span class="method post">DELETE</span><code>/api/v1/keys/:id</code><small>Revoke API key · Firebase auth · test below</small></a>
<a class="endpoint" href="#playground"><span class="method post">DELETE</span><code>/api/v1/keys/:id/permanent</code><small>Delete revoked key · Firebase auth · test below</small></a>
<a class="endpoint" href="https://api.nexvault.cc/api/v1/dashboard" target="_blank" rel="noopener"><span class="method">GET</span><code>/api/v1/dashboard</code><small>Dashboard summary · auth ↗</small></a>
<a class="endpoint" href="https://api.nexvault.cc/api/v1/stars" target="_blank" rel="noopener"><span class="method">GET</span><code>/api/v1/stars</code><small>Starred items · auth ↗</small></a>
<a class="endpoint" href="https://api.nexvault.cc/api/v1/activity" target="_blank" rel="noopener"><span class="method">GET</span><code>/api/v1/activity</code><small>Account activity · auth ↗</small></a>
<a class="endpoint" href="#playground"><span class="method post">POST</span><code>/api/v1/legal/accept</code><small>Accept legal terms · auth · test below</small></a>
<a class="endpoint" href="https://api.nexvault.cc/api/v1/vault/status" target="_blank" rel="noopener"><span class="method">GET</span><code>/api/v1/vault/status</code><small>Vault status · auth ↗</small></a>
<a class="endpoint" href="#playground"><span class="method post">POST</span><code>/api/v1/vault/setup</code><small>Set up Personal Vault · auth · test below</small></a>
<a class="endpoint" href="#playground"><span class="method post">POST</span><code>/api/v1/vault/unlock</code><small>Unlock Personal Vault · auth · test below</small></a>
<a class="endpoint" href="https://api.nexvault.cc/api/v1/vault/files" target="_blank" rel="noopener"><span class="method">GET</span><code>/api/v1/vault/files</code><small>List vault files · auth · unlocked vault ↗</small></a>
<a class="endpoint" href="#playground"><span class="method post">POST</span><code>/api/v1/vault/uploads</code><small>Upload to vault · auth · unlocked vault · test below</small></a>
<a class="endpoint" href="#playground"><span class="method post">DELETE</span><code>/api/v1/vault/files/:id</code><small>Delete vault file · auth · test below</small></a>
<a class="endpoint" href="#playground"><span class="method post">DELETE</span><code>/api/v1/vault</code><small>Erase Personal Vault · auth · destructive</small></a>
<a class="endpoint" href="#playground"><span class="method post">DELETE</span><code>/api/v1/files/:id</code><small>Delete a file · auth · destructive</small></a>
<a class="endpoint" href="https://api.nexvault.cc/api/v1/public/:id" target="_blank" rel="noopener"><span class="method">GET</span><code>/api/v1/public/:id</code><small>Public file access · public ↗</small></a>
<a class="endpoint" href="#playground"><span class="method post">GET</span><code>/api/v1/share/:token</code><small>Download shared file · token access</small></a>
<a class="endpoint" href="#playground"><span class="method post">POST</span><code>/api/v1/share/:token</code><small>Unlock password-protected share · token access</small></a>
</div></section>
<section class="section" id="playground"><div class="sectionhead"><div><div class="kicker">03 / INTERACTIVE TOOLS</div><h2>Send a test request.</h2></div><p class="sub">Requests are sent to the live API. The health check is public; the other endpoints require an API key.</p></div>
<div class="playground"><div class="panel"><div class="panel-title"><b>Request builder</b><span>LIVE REQUEST</span></div><div class="controls">
<div class="field"><label for="endpoint">ENDPOINT</label><select id="endpoint"><option value="health">GET　/health — Public status</option><option value="account">GET　/api/v1/account — Account</option><option value="files">GET　/api/v1/files — List files</option><option value="folders">GET　/api/v1/folders — List folders</option><option value="shares">GET　/api/v1/shares — List shares</option><option value="create-folder">POST　/api/v1/folders — Create folder</option></select></div>
<div class="field"><label for="token">API KEY</label><input id="token" type="password" placeholder="nv_… (optional for /health)" autocomplete="off"><div class="hint">Your key stays in this browser tab and is sent only to api.nexvault.cc. Never paste a key on a device you do not trust.</div></div>
<div class="field" id="body-field" hidden><label for="request-body">JSON BODY</label><textarea id="request-body">{ "name": "My new folder" }</textarea></div>
<button class="run" id="send">Send request ↗</button>
<div class="hint">The playground does not store your API key. Avoid testing destructive operations here.</div>
</div></div>
<div class="panel"><div class="panel-title"><b>Response</b><span id="response-status">WAITING FOR REQUEST</span></div><div class="response"><div class="response-top"><span id="response-time">No request sent</span><button class="copy" id="copy-response" type="button">Copy response</button></div><pre id="response">Choose an endpoint and select “Send request”.\n\nTip: /health works without an API key.</pre></div></div></div>
</section>
<section class="section"><div class="sectionhead"><div><div class="kicker">04 / QUICK START</div><h2>Example request.</h2></div><button class="copy" id="copy-example" type="button">Copy example</button></div><div class="codebox"><pre id="example">curl https://api.nexvault.cc/api/v1/files \\
  -H "Authorization: Bearer YOUR_NEXVAULT_API_KEY"</pre></div><p class="sub" style="margin-top:14px">Create API keys in the NexVault app. Use only the permissions and file access required by your integration.</p></section>
</main>
<footer class="footer"><a class="brand" href="https://nexvault.cc">NEXVAULT<span class="acid">.</span></a><span>© <span id="year"></span> NEXVAULT · DEVELOPER PLATFORM</span><a href="https://nexvault.cc">BACK TO NEXVAULT ↑</a></footer>
<script>
(function(){
 const base='https://api.nexvault.cc';
 const $=id=>document.getElementById(id);
 $('year').textContent=new Date().getFullYear();
 fetch('/health').then(r=>{if(!r.ok)throw new Error('HTTP '+r.status);return r.json()}).then(d=>{$('status').textContent='All systems operational';$('status-detail').textContent=d.service+' · '+d.status}).catch(()=>{$('status').textContent='Status unavailable';$('status-detail').textContent='Could not reach the health endpoint';$('pulse').style.background='#e87979'});
 const routes={health:{method:'GET',path:'/health',auth:false},account:{method:'GET',path:'/api/v1/account',auth:true},files:{method:'GET',path:'/api/v1/files',auth:true},folders:{method:'GET',path:'/api/v1/folders',auth:true},shares:{method:'GET',path:'/api/v1/shares',auth:true},'create-folder':{method:'POST',path:'/api/v1/folders',auth:true,body:true}};
 $('endpoint').addEventListener('change',()=>{$('body-field').hidden=!routes[$('endpoint').value].body});
 $('send').addEventListener('click',async()=>{
  const route=routes[$('endpoint').value],token=$('token').value.trim(),headers={};
  if(route.auth&&!token){$('response-status').textContent='API KEY REQUIRED';$('response').textContent='Enter a NexVault API key to call this authenticated endpoint.';return}
  if(token)headers.Authorization='Bearer '+token;
  let body;
  if(route.body){try{body=JSON.parse($('request-body').value);headers['Content-Type']='application/json'}catch(e){$('response-status').textContent='INVALID JSON';$('response').textContent=e.message;return}}
  $('send').disabled=true;$('send').textContent='Sending…';$('response-status').textContent='REQUEST IN PROGRESS';$('response').textContent='Waiting for API response…';
  const started=performance.now();
  try{
   const result=await fetch(base+route.path,{method:route.method,headers,body:body?JSON.stringify(body):undefined,cache:'no-store'});
   const text=await result.text();let pretty=text;try{pretty=JSON.stringify(JSON.parse(text),null,2)}catch(e){}
   $('response-status').textContent=result.status+' '+result.statusText;
   $('response-time').textContent=Math.round(performance.now()-started)+' ms · '+route.method+' '+route.path;
   $('response').textContent=pretty||'(empty response)';
  }catch(e){$('response-status').textContent='REQUEST FAILED';$('response-time').textContent='Network or CORS error';$('response').textContent=e.message+'\\n\\nCheck your connection and confirm the API is online.'}
  finally{$('send').disabled=false;$('send').textContent='Send request ↗'}
 });
 $('copy-response').addEventListener('click',()=>navigator.clipboard.writeText($('response').textContent).then(()=>{$('copy-response').textContent='Copied!';setTimeout(()=>$('copy-response').textContent='Copy response',1300)}));
 $('copy-example').addEventListener('click',()=>navigator.clipboard.writeText($('example').textContent).then(()=>{$('copy-example').textContent='Copied!';setTimeout(()=>$('copy-example').textContent='Copy example',1300)}));
})();
</script>
</body></html>`);
});

app.get('/health', (_req, res) => res.json({ status: 'online', service: 'NexVault API' }));

app.get('/api/v1/public/:id', async (req, res, next) => {
  try {
    const result = await query<{
      object_key: string; name: string; content_type: string; size: string; uploaded: boolean; is_vault: boolean;
    }>(
      'SELECT object_key, name, content_type, size, uploaded, is_vault FROM files WHERE id = $1 AND is_public = TRUE LIMIT 1',
      [req.params.id]
    );
    const file = result.rows[0];
    if (!file || !file.uploaded) return jsonError(res, 404, 'File not found');
    if (file.is_vault && !requireVault(req, res)) return;
    await streamDownload(file, res);
  } catch (error) { next(error); }
});

async function handlePublicShare(req: Request, res: Response, next: NextFunction) {
  try {
    const token = Array.isArray(req.params.token) ? req.params.token[0] : req.params.token;
    if (!token) return jsonError(res, 400, 'Invalid share token');
    const tokenHash = keyHash(token);
    const result = await query<{id:string;object_key:string;name:string;content_type:string;size:string;uploaded:boolean;password_salt:string|null;password_hash:string|null;expires_at:string|null;max_downloads:number|null;download_count:number}>(
      `SELECT s.id, f.object_key, f.name, f.content_type, f.size, f.uploaded, s.password_salt, s.password_hash, s.expires_at, s.max_downloads, s.download_count
       FROM share_links s JOIN files f ON f.id = s.file_id
       WHERE s.token_hash = $1 AND s.revoked = FALSE AND f.uploaded = TRUE AND f.is_vault = FALSE LIMIT 1`, [tokenHash]);
    const share = result.rows[0];
    if (!share) return jsonError(res, 404, 'Share link not found');
    if (share.expires_at && Number(share.expires_at) < Date.now()) return jsonError(res, 410, 'Share link expired');
    if (share.max_downloads !== null && share.download_count >= share.max_downloads) return jsonError(res, 410, 'Share download limit reached');
    if (share.password_hash) {
      const password = req.header('x-share-password') || req.body?.password || '';
      if (!password && req.method === 'GET') {
        res.type('html').send('<!doctype html><html><head><meta name="viewport" content="width=device-width"><title>NexVault shared file</title></head><body style="font-family:Arial;max-width:420px;margin:12vh auto;padding:24px"><h2>Protected NexVault link</h2><p>Enter the password provided by the sender.</p><form method="post" action="/api/v1/share/' + encodeURIComponent(token) + '"><input name="password" type="password" required minlength="8" style="box-sizing:border-box;width:100%;padding:12px;margin:12px 0"><button style="padding:12px 20px">Download file</button></form></body></html>');
        return;
      }
      const actual = Buffer.from(vaultPasswordHash(String(password), share.password_salt || ''), 'hex');
      const expected = Buffer.from(share.password_hash, 'hex');
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return jsonError(res, 401, 'Incorrect share password');
    }
    const updated = await query(
      'UPDATE share_links SET download_count = download_count + 1 WHERE id = $1 AND revoked = FALSE AND (max_downloads IS NULL OR download_count < max_downloads) RETURNING id',
      [share.id]);
    if (!updated.rowCount) return jsonError(res, 410, 'Share download limit reached');
    await streamDownload(share, res, 'attachment');
  } catch (error) { next(error); }
}
app.get('/api/v1/share/:token', handlePublicShare);
app.post('/api/v1/share/:token', handlePublicShare);

app.use('/api/v1', requireAuth);
registerAdminRoutes(app);
app.get('/api/v1/legal/consent', async (req,res,next) => {
  try {
    if(req.user!.authType!=='firebase')return jsonError(res,403,'A NexVault account login is required');
    await query(`CREATE TABLE IF NOT EXISTS user_legal_consents (
      user_id TEXT PRIMARY KEY,
      terms_version TEXT NOT NULL,
      privacy_version TEXT NOT NULL,
      accepted_at BIGINT NOT NULL
    )`);
    const result=await query('SELECT terms_version, privacy_version FROM user_legal_consents WHERE user_id=$1',[req.user!.uid]);
    const row=result.rows[0];
    res.json({accepted:!!row && row.terms_version==='2026-12-28' && row.privacy_version==='2026-12-28'});
  } catch(error){next(error);}
});
app.post('/api/v1/legal/consent', async (req,res,next) => {
  try {
    if(req.user!.authType!=='firebase')return jsonError(res,403,'A NexVault account login is required');
    const termsVersion=String(req.body?.terms_version||'');
    const privacyVersion=String(req.body?.privacy_version||'');
    if(termsVersion!=='2026-12-28'||privacyVersion!=='2026-12-28-analytics')return jsonError(res,400,'Please accept the current legal documents');
    await query(`CREATE TABLE IF NOT EXISTS user_legal_consents (
      user_id TEXT PRIMARY KEY,
      terms_version TEXT NOT NULL,
      privacy_version TEXT NOT NULL,
      accepted_at BIGINT NOT NULL
    )`);
    await query(`INSERT INTO user_legal_consents (user_id,terms_version,privacy_version,accepted_at)
      VALUES ($1,$2,$3,$4)
      ON CONFLICT (user_id) DO UPDATE SET terms_version=EXCLUDED.terms_version,
      privacy_version=EXCLUDED.privacy_version, accepted_at=EXCLUDED.accepted_at`,
      [req.user!.uid,termsVersion,privacyVersion,Date.now()]);
    res.json({accepted:true});
  } catch(error){next(error);}
});
app.get('/api/v1/billing', async (req, res, next) => {
  try { if(req.user!.authType!=='firebase')return jsonError(res,403,'Firebase login required');res.json(await getBillingSummary(req.user!.uid)); }
  catch(error){next(error);}
});
app.post('/api/v1/billing/checkout', async (req,res) => {
  try {
    if(req.user!.authType!=='firebase')return jsonError(res,403,'Firebase login required');
    const gb=Number(req.body?.storage_gb);
    if(!Number.isInteger(gb)||gb<100||gb>1000||gb%100!==0)return jsonError(res,400,'Choose a storage plan from 100 GB to 1 TB in 100 GB increments');
    const result=await createStorageCheckout(req.user!.uid,undefined,gb);res.json(result);
  }catch(error){const message=error instanceof Error?error.message:'Could not start checkout';jsonError(res,message.includes('not configured')?503:400,message);}
});
app.post('/api/v1/billing/portal', async (req,res) => {
  try {if(req.user!.authType!=='firebase')return jsonError(res,403,'Firebase login required');res.json(await createBillingPortal(req.user!.uid));}
  catch(error){const message=error instanceof Error?error.message:'Could not open subscription management';jsonError(res,message.includes('not configured')?503:400,message);}
});

const TERMS_VERSION = '2026-12-06';
const PRIVACY_VERSION = '2026-12-06';

app.post('/api/v1/legal/accept', async (req, res, next) => {
  try {
    if (req.user!.authType !== 'firebase') return jsonError(res, 403, 'A NexVault account is required');
    if (req.body?.terms_version !== TERMS_VERSION || req.body?.privacy_version !== PRIVACY_VERSION) {
      return jsonError(res, 400, 'Please review and accept the current Terms of Service and Privacy Policy');
    }
    await query(
      `INSERT INTO user_legal_acceptances (user_id, terms_version, privacy_version, accepted_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id) DO UPDATE SET
         terms_version = EXCLUDED.terms_version,
         privacy_version = EXCLUDED.privacy_version,
         accepted_at = EXCLUDED.accepted_at`,
      [req.user!.uid, TERMS_VERSION, PRIVACY_VERSION, Date.now()]
    );
    res.status(201).json({ success: true, terms_version: TERMS_VERSION, privacy_version: PRIVACY_VERSION });
  } catch (error) { next(error); }
});

app.use('/api/v1', (req, res, next) => {
  res.on('finish', () => {
    const user = req.user;
    if (user?.authType === 'api_key' && user.apiKeyId && req.path !== '/activity') {
      void query('INSERT INTO api_activity (id, api_key_id, user_id, method, endpoint, status_code, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [randomUUID(), user.apiKeyId, user.uid, req.method, req.path.slice(0, 240), res.statusCode, Date.now()])
        .catch(error => console.error('API activity log failed:', error));
    }
  });
  next();
});

app.get('/api/v1/vault/status', async (req, res, next) => {
  try {
    if (req.user!.authType !== 'firebase') return jsonError(res, 403, 'Firebase login required');
    const result = await query('SELECT user_id FROM vault_credentials WHERE user_id = $1 LIMIT 1', [req.user!.uid]);
    res.json({ configured: (result.rowCount ?? result.rows.length) > 0 });
  } catch (error) { next(error); }
});

app.post('/api/v1/vault/setup', async (req, res, next) => {
  try {
    if (req.user!.authType !== 'firebase') return jsonError(res, 403, 'Firebase login required');
    const password = req.body?.password;
    if (typeof password !== 'string' || password.length < 8 || password.length > 128) return jsonError(res, 400, 'Vault password must be 8 to 128 characters');
    const existing = await query('SELECT user_id FROM vault_credentials WHERE user_id = $1 LIMIT 1', [req.user!.uid]);
    if (existing.rowCount) return jsonError(res, 409, 'Personal Vault is already set up');
    const salt = randomBytes(16).toString('hex');
    await query('INSERT INTO vault_credentials (user_id, salt, password_hash, created_at) VALUES ($1, $2, $3, $4)',
      [req.user!.uid, salt, vaultPasswordHash(password, salt), Date.now()]);
    res.status(201).json({ success: true });
  } catch (error) { next(error); }
});

app.post('/api/v1/vault/unlock', async (req, res, next) => {
  try {
    if (req.user!.authType !== 'firebase') return jsonError(res, 403, 'Firebase login required');
    const password = req.body?.password;
    if (typeof password !== 'string' || password.length > 128) return jsonError(res, 400, 'Invalid vault password');
    const result = await query<{ salt: string; password_hash: string }>('SELECT salt, password_hash FROM vault_credentials WHERE user_id = $1 LIMIT 1', [req.user!.uid]);
    const credential = result.rows[0];
    if (!credential) return jsonError(res, 404, 'Personal Vault has not been set up');
    const actual = Buffer.from(vaultPasswordHash(password, credential.salt), 'hex');
    const expected = Buffer.from(credential.password_hash, 'hex');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return jsonError(res, 401, 'Incorrect vault password');
    const token = randomBytes(32).toString('hex');
    vaultSessions.set(token, { uid: req.user!.uid, expires: Date.now() + 15 * 60 * 1000 });
    res.json({ vault_token: token, expires_in: 900 });
  } catch (error) { next(error); }
});

app.delete('/api/v1/vault', async (req, res, next) => {
  let client: import('pg').PoolClient | undefined;
  try {
    if (req.user!.authType !== 'firebase') return jsonError(res, 403, 'Firebase login required');
    if (req.body?.confirm !== 'ERASE MY PERSONAL VAULT') {
      return jsonError(res, 400, 'Confirmation phrase does not match');
    }

    client = await pool.connect();
    await client.query('BEGIN');
    const files = await client.query<{ object_key: string }>(
      'SELECT object_key FROM files WHERE user_id = $1 AND is_vault = TRUE FOR UPDATE',
      [req.user!.uid]
    );

    for (const file of files.rows) {
      await permanentlyDeleteObject(file.object_key);
    }

    await client.query('DELETE FROM files WHERE user_id = $1 AND is_vault = TRUE', [req.user!.uid]);
    await client.query('DELETE FROM vault_credentials WHERE user_id = $1', [req.user!.uid]);
    await client.query('COMMIT');

    for (const [token, session] of vaultSessions) {
      if (session.uid === req.user!.uid) vaultSessions.delete(token);
    }

    res.json({ success: true, deleted_files: files.rowCount ?? files.rows.length });
  } catch (error) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (rollbackError) {
        console.error('Personal Vault erase rollback failed:', rollbackError);
      }
    }
    next(error);
  } finally {
    client?.release();
  }
});

app.get('/api/v1/vault/files', async (req, res, next) => {
  try {
    if (!requireVault(req, res)) return;
    const result = await query('SELECT id, name, content_type, size, is_public, created_at, uploaded FROM files WHERE user_id = $1 AND is_vault = TRUE ORDER BY created_at DESC', [req.user!.uid]);
    res.json({ files: result.rows });
  } catch (error) { next(error); }
});

app.delete('/api/v1/vault/files/:id', async (req, res, next) => {
  let client: import('pg').PoolClient | undefined;
  try {
    if (!requireVault(req, res)) return;
    if (req.body?.confirm !== 'DELETE VAULT FILE') return jsonError(res, 400, 'Confirmation phrase does not match');
    client = await pool.connect();
    await client.query('BEGIN');
    const found = await client.query<{ id: string; object_key: string }>(
      'SELECT id, object_key FROM files WHERE id = $1 AND user_id = $2 AND is_vault = TRUE FOR UPDATE',
      [req.params.id, req.user!.uid]
    );
    if (!found.rowCount) {
      await client.query('ROLLBACK');
      return jsonError(res, 404, 'Vault file not found');
    }
    await permanentlyDeleteObject(found.rows[0].object_key);
    await client.query('DELETE FROM files WHERE id = $1 AND user_id = $2 AND is_vault = TRUE', [req.params.id, req.user!.uid]);
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (error) {
    if (client) { try { await client.query('ROLLBACK'); } catch (rollbackError) { console.error('Vault file delete rollback failed:', rollbackError); } }
    next(error);
  } finally { client?.release(); }
});

app.post('/api/v1/vault/uploads', async (req, res, next) => {
  try {
    if (!requireVault(req, res)) return;
    if (!hasPermission(req, 'files:write')) return jsonError(res, 403, 'Forbidden');
    const name = req.body?.name;
    if (typeof name !== 'string' || !name.trim() || name.length > 255) return jsonError(res, 400, 'Invalid file name');
    const size = Number(req.body?.size);
    if (!Number.isSafeInteger(size) || size < 0 || size > 5000000000) return jsonError(res, 400, 'Invalid file size');
    const id = randomUUID();
    const objectKey = req.user!.uid + '/vault/' + id;
    const contentType = typeof req.body?.content_type === 'string' ? req.body.content_type.slice(0, 150) : 'application/octet-stream';
    const reservation=await reserveStorageUpload(req.user!.uid,size,async db=>{
      await db.query('INSERT INTO files (id, user_id, name, object_key, content_type, size, is_public, created_at, uploaded, is_vault) VALUES ($1,$2,$3,$4,$5,$6,FALSE,$7,FALSE,TRUE)',
        [id,req.user!.uid,name.trim(),objectKey,contentType,size,Date.now()]);
    });
    if(!reservation.ok)return jsonError(res,413,'Storage limit reached. Your plan includes '+reservation.storage_gb+' GB. Upgrade your storage plan to upload more.');
    res.status(201).json({file_id:id,upload_endpoint:'/api/v1/files/'+id+'/content',method:'PUT'});
  } catch (error) { next(error); }
});

app.get('/api/v1/folders', async (req, res, next) => {
  try {
    const result = await query('SELECT id, name, parent_id, created_at FROM folders WHERE user_id = $1 ORDER BY name ASC', [req.user!.uid]);
    const visible = req.user!.authType === 'api_key' && !req.user!.scopeAll
      ? result.rows.filter(folder => req.user!.folderIds.includes(folder.id))
      : result.rows;
    res.json({ folders: visible });
  } catch (error) { next(error); }
});

app.post('/api/v1/folders', async (req, res, next) => {
  try {
    if (!hasPermission(req, 'files:write')) return jsonError(res, 403, 'Forbidden');
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!name || name.length > 100 || name.includes('/') || name.includes('\\')) return jsonError(res, 400, 'Folder name must be 1 to 100 characters and cannot contain slashes');
    const parentId = typeof req.body?.parent_id === 'string' ? req.body.parent_id : null;
    if (req.user!.authType === 'api_key' && !req.user!.scopeAll && (!parentId || !req.user!.folderIds.includes(parentId))) return jsonError(res, 403, 'Scoped API keys can only create folders inside an allowed folder');
    if (parentId) {
      const parent = await query('SELECT id FROM folders WHERE id = $1 AND user_id = $2', [parentId, req.user!.uid]);
      if (!parent.rowCount) return jsonError(res, 404, 'Parent folder not found');
    }
    const id = randomUUID();
    await query('INSERT INTO folders (id, user_id, name, parent_id, created_at) VALUES ($1,$2,$3,$4,$5)', [id, req.user!.uid, name, parentId, Date.now()]);
    res.status(201).json({ id, name, parent_id: parentId });
  } catch (error) { next(error); }
});

app.patch('/api/v1/files/:id/folder', async (req, res, next) => {
  try {
    if (!hasPermission(req, 'files:write')) return jsonError(res, 403, 'Forbidden');
    const folderId = req.body?.folder_id === null ? null : (typeof req.body?.folder_id === 'string' ? req.body.folder_id : undefined);
    if (folderId === undefined) return jsonError(res, 400, 'folder_id must be a folder ID or null');
    if (folderId) {
      const folder = await query('SELECT id FROM folders WHERE id = $1 AND user_id = $2', [folderId, req.user!.uid]);
      if (!folder.rowCount) return jsonError(res, 404, 'Folder not found');
      if (req.user!.authType === 'api_key' && !req.user!.scopeAll && !req.user!.folderIds.includes(folderId)) return jsonError(res, 403, 'API key is not scoped to this folder');
    }
    const file = await query<{id:string;folder_id:string|null}>('SELECT id, folder_id FROM files WHERE id = $1 AND user_id = $2 AND is_vault = FALSE', [req.params.id, req.user!.uid]);
    if (!file.rowCount || !canAccessFile(req, file.rows[0])) return jsonError(res, 404, 'File not found');
    await query('UPDATE files SET folder_id = $1 WHERE id = $2 AND user_id = $3', [folderId, req.params.id, req.user!.uid]);
    res.json({ success: true, folder_id: folderId });
  } catch (error) { next(error); }
});

app.patch('/api/v1/files/:id/content', async (req, res, next) => {
  try {
    if (!hasPermission(req, 'files:write')) return jsonError(res, 403, 'Forbidden');
    const content = req.body?.content;
    if (typeof content !== 'string') return jsonError(res, 400, 'content must be text');
    const bytes = Buffer.from(content, 'utf8');
    if (bytes.length > 1_000_000) return jsonError(res, 413, 'Text editor limit is 1 MB');
    const result = await query<{id:string;object_key:string;content_type:string;folder_id:string|null;is_vault:boolean}>(
      'SELECT id, object_key, content_type, folder_id, is_vault FROM files WHERE id = $1 AND user_id = $2 LIMIT 1',
      [req.params.id, req.user!.uid]
    );
    const file = result.rows[0];
    if (!file || file.is_vault) return jsonError(res, 404, 'File not found');
    if (!canAccessFile(req, file)) return jsonError(res, 403, 'API key is not scoped to this file or folder');
    await uploadObject(file.object_key, Readable.from([bytes]), bytes.length, file.content_type || 'text/plain');
    await query('UPDATE files SET size = $1, content_type = $2 WHERE id = $3 AND user_id = $4', [bytes.length, 'text/plain; charset=utf-8', req.params.id, req.user!.uid]);
    res.json({ success: true, size: bytes.length });
  } catch (error) { next(error); }
});

app.get('/api/v1/dashboard', async (req, res, next) => {
  try {
    if (!hasPermission(req, 'files:read')) return jsonError(res, 403, 'Forbidden');
    const [summary, largest, recent] = await Promise.all([
      query<{file_count:string;total_bytes:string;public_count:string;private_count:string}>(
        'SELECT COUNT(*)::text AS file_count, COALESCE(SUM(size),0)::text AS total_bytes, COUNT(*) FILTER (WHERE is_public)::text AS public_count, COUNT(*) FILTER (WHERE NOT is_public)::text AS private_count FROM files WHERE user_id=$1 AND is_vault=FALSE AND uploaded=TRUE', [req.user!.uid]),
      query('SELECT id,name,size,content_type,created_at FROM files WHERE user_id=$1 AND is_vault=FALSE AND uploaded=TRUE ORDER BY size DESC LIMIT 5',[req.user!.uid]),
      query('SELECT id,name,size,content_type,created_at FROM files WHERE user_id=$1 AND is_vault=FALSE AND uploaded=TRUE ORDER BY created_at DESC LIMIT 8',[req.user!.uid])
    ]);
    res.json({summary:summary.rows[0],largest:largest.rows,recent:recent.rows});
  } catch(error){next(error);}
});

app.get('/api/v1/stars', async(req,res,next)=>{
  try {
    if(req.user!.authType!=='firebase')return jsonError(res,403,'Firebase login required');
    const result=await query('SELECT item_type,item_id,created_at FROM starred_items WHERE user_id=$1 ORDER BY created_at DESC',[req.user!.uid]);
    res.json({stars:result.rows});
  }catch(error){next(error);}
});
app.post('/api/v1/stars', async(req,res,next)=>{
  try {
    if(req.user!.authType!=='firebase')return jsonError(res,403,'Firebase login required');
    const type=req.body?.item_type;
    const id=typeof req.body?.item_id==='string'?req.body.item_id:'';
    if(!['file','folder'].includes(type)||!id) return jsonError(res,400,'item_type and item_id are required');
    const table=type==='file'?'files':'folders';
    const owned=await query(`SELECT id FROM ${table} WHERE id=$1 AND user_id=$2 ${type==='file'?'AND is_vault=FALSE':''}`,[id,req.user!.uid]);
    if(!owned.rowCount) return jsonError(res,404,'Item not found');
    await query('INSERT INTO starred_items(user_id,item_type,item_id,created_at) VALUES($1,$2,$3,$4) ON CONFLICT(user_id,item_type,item_id) DO NOTHING',[req.user!.uid,type,id,Date.now()]);
    res.status(201).json({success:true});
  }catch(error){next(error);}
});
app.delete('/api/v1/stars/:type/:id',async(req,res,next)=>{
  try{
    if(req.user!.authType!=='firebase')return jsonError(res,403,'Firebase login required');
    if(!['file','folder'].includes(req.params.type))return jsonError(res,400,'Invalid item type');
    await query('DELETE FROM starred_items WHERE user_id=$1 AND item_type=$2 AND item_id=$3',[req.user!.uid,req.params.type,req.params.id]);
    res.json({success:true});
  }catch(error){next(error);}
});

app.get('/api/v1/activity',async(req,res,next)=>{
  try{
    if(req.user!.authType!=='firebase')return jsonError(res,403,'Firebase login required');
    const result=await query(
      `SELECT a.id,a.method,a.endpoint,a.status_code,a.created_at,k.name AS key_name
       FROM api_activity a JOIN api_keys k ON k.id=a.api_key_id
       WHERE a.user_id=$1 ORDER BY a.created_at DESC LIMIT 250`,[req.user!.uid]);
    res.json({activity:result.rows});
  }catch(error){next(error);}
});

app.post('/api/v1/files/:id/shares',async(req,res,next)=>{
  try{
    if(req.user!.authType!=='firebase')return jsonError(res,403,'Firebase login required');
    const file=await query('SELECT id,name,is_vault,uploaded FROM files WHERE id=$1 AND user_id=$2',[req.params.id,req.user!.uid]);
    if(!file.rowCount||file.rows[0].is_vault||!file.rows[0].uploaded)return jsonError(res,404,'File not found');
    const days=req.body?.expires_in_days===undefined?7:Number(req.body.expires_in_days);
    const max=req.body?.max_downloads===undefined||req.body.max_downloads===null?null:Number(req.body.max_downloads);
    const password=typeof req.body?.password==='string'?req.body.password:'';
    if(!Number.isInteger(days)||days<1||days>365)return jsonError(res,400,'Expiration must be 1 to 365 days');
    if(max!==null&&(!Number.isInteger(max)||max<1||max>100000))return jsonError(res,400,'Download limit must be 1 to 100000');
    if(password&&password.length<8)return jsonError(res,400,'Share password must be at least 8 characters');
    const token=randomBytes(32).toString('base64url');
    const salt=password?randomBytes(16).toString('hex'):null;
    const id=randomUUID();
    await query('INSERT INTO share_links(id,file_id,user_id,token_hash,password_salt,password_hash,expires_at,max_downloads,download_count,revoked,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,0,FALSE,$9)',
      [id,req.params.id,req.user!.uid,keyHash(token),salt,password?scryptSync(password,salt!,64).toString('hex'):null,Date.now()+days*86400000,max,Date.now()]);
    res.status(201).json({id,url:`https://nexvault-mu5r.onrender.com/api/v1/share/${token}`,expires_at:Date.now()+days*86400000,max_downloads:max});
  }catch(error){next(error);}
});
app.get('/api/v1/shares',async(req,res,next)=>{
  try{
    const result=await query('SELECT s.id,f.name,s.expires_at,s.max_downloads,s.download_count,s.revoked,s.created_at,(s.password_hash IS NOT NULL) AS password_protected FROM share_links s JOIN files f ON f.id=s.file_id WHERE s.user_id=$1 ORDER BY s.created_at DESC',[req.user!.uid]);
    res.json({shares:result.rows});
  }catch(error){next(error);}
});
app.delete('/api/v1/shares/:id',async(req,res,next)=>{
  try{
    const result=await query('UPDATE share_links SET revoked=TRUE WHERE id=$1 AND user_id=$2 AND revoked=FALSE RETURNING id',[req.params.id,req.user!.uid]);
    if(!result.rowCount)return jsonError(res,404,'Share link not found');
    res.json({success:true});
  }catch(error){next(error);}
});

app.get('/api/v1/account', (req, res) => {
  res.json({ uid: req.user!.uid, authentication: req.user!.authType });
});

app.post('/api/v1/keys', async (req, res, next) => {
  try {
    if (req.user!.authType !== 'firebase') return jsonError(res, 403, 'Firebase login required');
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : 'My API key';
    if (!name || name.length > 64) {
      return jsonError(res, 400, 'Key name must be between 1 and 64 characters');
    }

    const requested = Array.isArray(req.body?.permissions) ? req.body.permissions : ['files:read'];
    const permissions = [...new Set(requested.filter((p: unknown) => p === 'files:read' || p === 'files:write'))];
    if (permissions.length === 0) return jsonError(res, 400, 'At least one valid permission is required');

    const rawDays = req.body?.expires_in_days;
    let expiresAt: number | null = null;
    if (rawDays !== undefined && rawDays !== null && rawDays !== '') {
      const days = Number(rawDays);
      if (!Number.isInteger(days) || days < 1 || days > 365) {
        return jsonError(res, 400, 'expires_in_days must be an integer from 1 to 365');
      }
      expiresAt = Date.now() + days * 86_400_000;
    }

    const scopeAll = req.body?.scope_all !== false;
    const fileIds = Array.isArray(req.body?.file_ids) ? req.body.file_ids.filter((v: unknown) => typeof v === 'string').slice(0, 500) : [];
    const folderIds = Array.isArray(req.body?.folder_ids) ? req.body.folder_ids.filter((v: unknown) => typeof v === 'string').slice(0, 500) : [];
    if (!scopeAll && fileIds.length === 0 && folderIds.length === 0) return jsonError(res, 400, 'Select at least one file or folder, or enable access to all files');
    if (fileIds.length) { const owned = await query('SELECT id FROM files WHERE user_id = $1 AND is_vault = FALSE AND id = ANY($2::text[])', [req.user!.uid, fileIds]); if (owned.rowCount !== fileIds.length) return jsonError(res, 400, 'One or more selected files are invalid'); }
    if (folderIds.length) { const owned = await query('SELECT id FROM folders WHERE user_id = $1 AND id = ANY($2::text[])', [req.user!.uid, folderIds]); if (owned.rowCount !== folderIds.length) return jsonError(res, 400, 'One or more selected folders are invalid'); }
    const id = randomUUID();
    const apiKey = `nv_${randomUUID().replace(/-/g, '')}${randomUUID().replace(/-/g, '')}`;
    await query(
      `INSERT INTO api_keys (id, user_id, name, key_hash, permissions, expires_at, created_at, scope_all, file_ids, folder_ids)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9::jsonb, $10::jsonb)`,
      [id, req.user!.uid, name, keyHash(apiKey), JSON.stringify(permissions), expiresAt, Date.now(), scopeAll, JSON.stringify(fileIds), JSON.stringify(folderIds)]
    );
    res.status(201).json({
      id, name, api_key: apiKey, permissions, expires_at: expiresAt, scope_all: scopeAll, file_ids: fileIds, folder_ids: folderIds,
      warning: 'Save this key now. It cannot be displayed again.'
    });
  } catch (error) { next(error); }
});

app.get('/api/v1/keys', async (req, res, next) => {
  try {
    if (req.user!.authType !== 'firebase') {
      return jsonError(res, 403, 'Firebase login required');
    }

    const result = await query(
      `SELECT id, name, permissions, expires_at, created_at, revoked, scope_all, file_ids, folder_ids
       FROM api_keys
       WHERE user_id = $1
       ORDER BY created_at DESC`,
      [req.user!.uid]
    );

    res.json({ keys: result.rows });
  } catch (error) {
    next(error);
  }
});

app.patch('/api/v1/keys/:id', async (req, res, next) => {
  try {
    if (req.user!.authType !== 'firebase') {
      return jsonError(res, 403, 'Firebase login required');
    }

    const name = req.body?.name;
    if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.trim().length > 64)) {
      return jsonError(res, 400, 'Key name must be between 1 and 64 characters');
    }

    let permissions: string[] | undefined;
    if (req.body?.permissions !== undefined) {
      if (!Array.isArray(req.body.permissions)) return jsonError(res, 400, 'Permissions must be an array');
      const validPermissions = req.body.permissions.filter((p: unknown): p is string => p === 'files:read' || p === 'files:write');
      const uniquePermissions: string[] = Array.from(new Set<string>(validPermissions));
      if (uniquePermissions.length === 0) return jsonError(res, 400, 'Select at least one permission');
      permissions = uniquePermissions;
    }
    const scopeAll = typeof req.body?.scope_all === 'boolean' ? req.body.scope_all : undefined;
    const fileIds = req.body?.file_ids === undefined ? undefined : (Array.isArray(req.body.file_ids) ? req.body.file_ids.filter((v: unknown) => typeof v === 'string').slice(0, 500) : null);
    const folderIds = req.body?.folder_ids === undefined ? undefined : (Array.isArray(req.body.folder_ids) ? req.body.folder_ids.filter((v: unknown) => typeof v === 'string').slice(0, 500) : null);
    if (fileIds === null || folderIds === null) return jsonError(res, 400, 'File and folder access lists must be arrays');
    if (scopeAll !== undefined || fileIds !== undefined || folderIds !== undefined) {
      const current = await query('SELECT scope_all, file_ids, folder_ids FROM api_keys WHERE id = $1 AND user_id = $2', [req.params.id, req.user!.uid]);
      if (!current.rows.length) return jsonError(res, 404, 'API key not found');
      const finalFiles = fileIds ?? current.rows[0].file_ids ?? [];
      const finalFolders = folderIds ?? current.rows[0].folder_ids ?? [];
      const effectiveScopeAll = scopeAll ?? Boolean(current.rows[0].scope_all);
      if (!effectiveScopeAll && finalFiles.length === 0 && finalFolders.length === 0) return jsonError(res, 400, 'Select at least one file or folder, or enable access to all files');
      if (fileIds !== undefined && fileIds.length) {
        const owned = await query('SELECT id FROM files WHERE user_id = $1 AND is_vault = FALSE AND id = ANY($2::text[])', [req.user!.uid, fileIds]);
        if (owned.rowCount !== fileIds.length) return jsonError(res, 400, 'One or more selected files are invalid');
      }
      if (folderIds !== undefined && folderIds.length) {
        const owned = await query('SELECT id FROM folders WHERE user_id = $1 AND id = ANY($2::text[])', [req.user!.uid, folderIds]);
        if (owned.rowCount !== folderIds.length) return jsonError(res, 400, 'One or more selected folders are invalid');
      }
    }

    const result = await query(
      `UPDATE api_keys
       SET name = COALESCE($1, name),
           permissions = COALESCE($2::jsonb, permissions),
           scope_all = COALESCE($3, scope_all),
           file_ids = COALESCE($4::jsonb, file_ids),
           folder_ids = COALESCE($5::jsonb, folder_ids)
       WHERE id = $6 AND user_id = $7
       RETURNING id, name, permissions, scope_all, file_ids, folder_ids`,
      [name === undefined ? null : name.trim(), permissions === undefined ? null : JSON.stringify(permissions),
       scopeAll === undefined ? null : scopeAll, fileIds === undefined ? null : JSON.stringify(fileIds),
       folderIds === undefined ? null : JSON.stringify(folderIds), req.params.id, req.user!.uid]
    );

    if (result.rows.length === 0) {
      return jsonError(res, 404, 'API key not found');
    }

    res.json({ success: true, key: result.rows[0] });
  } catch (error) {
    next(error);
  }
});

app.delete('/api/v1/keys/:id/permanent', async (req, res, next) => {
  try {
    if (req.user!.authType !== 'firebase') {
      return jsonError(res, 403, 'Firebase login required');
    }

    const result = await query(
      'DELETE FROM api_keys WHERE id = $1 AND user_id = $2 AND revoked = TRUE RETURNING id',
      [req.params.id, req.user!.uid]
    );

    if (result.rowCount === 0) {
      return jsonError(res, 404, 'Revoked API key not found');
    }

    res.json({ success: true, deleted: true, message: 'API key permanently deleted' });
  } catch (error) {
    next(error);
  }
});

app.delete('/api/v1/keys/:id', async (req, res, next) => {
  try {
    if (req.user!.authType !== 'firebase') {
      return jsonError(res, 403, 'Firebase login required');
    }

    const result = await query(
      `UPDATE api_keys
       SET revoked = TRUE
       WHERE id = $1 AND user_id = $2 AND revoked = FALSE
       RETURNING id`,
      [req.params.id, req.user!.uid]
    );

    if (result.rowCount === 0) {
      return jsonError(res, 404, 'API key not found');
    }

    res.json({ success: true, message: 'API key revoked' });
  } catch (error) {
    next(error);
  }
});

app.delete('/api/v1/files/:id', async (req, res, next) => {
  let client: import('pg').PoolClient | undefined;
  try {
    if (req.user!.authType !== 'firebase') return jsonError(res, 403, 'Sign in with your NexVault account to delete files');
    if (req.body?.confirm !== 'DELETE FILE') return jsonError(res, 400, 'File deletion confirmation is required');

    const found = await query<{ id: string; object_key: string }>(
      'SELECT id, object_key FROM files WHERE id = $1 AND user_id = $2 AND is_vault = FALSE LIMIT 1',
      [req.params.id, req.user!.uid]
    );
    const file = found.rows[0];
    if (!file) return jsonError(res, 404, 'File not found');

    await permanentlyDeleteObject(file.object_key);

    client = await pool.connect();
    await client.query('BEGIN');
    await client.query('DELETE FROM starred_items WHERE user_id = $1 AND item_type = \'file\' AND item_id = $2', [req.user!.uid, file.id]);
    await client.query('UPDATE api_keys SET file_ids = COALESCE((SELECT jsonb_agg(value) FROM jsonb_array_elements_text(file_ids) AS value WHERE value <> $1), \'[]\'::jsonb) WHERE user_id = $2', [file.id, req.user!.uid]);
    await client.query('DELETE FROM files WHERE id = $1 AND user_id = $2 AND is_vault = FALSE', [file.id, req.user!.uid]);
    await client.query('COMMIT');
    res.json({ success: true, deleted: true });
  } catch (error) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (rollbackError) {
        console.error('File deletion rollback failed:', rollbackError);
      }
    }
    next(error);
  } finally {
    client?.release();
  }
});

app.get('/api/v1/files', async (req, res, next) => {
  try {
    if (!hasPermission(req, 'files:read')) return jsonError(res, 403, 'Forbidden');
    const result = await query<{
      id: string;
      name: string;
      content_type: string;
      size: string;
      is_public: boolean;
      created_at: string;
      uploaded: boolean;
      folder_id: string | null;
    }>(
      `SELECT id, name, content_type, size, is_public, created_at, uploaded, folder_id
       FROM files WHERE user_id = $1 AND is_vault = FALSE ORDER BY created_at DESC`,
      [req.user!.uid]
    );
    res.json({ files: result.rows.filter(file => canAccessFile(req, file)) });
  } catch (error) { next(error); }
});

app.post('/api/v1/uploads', async (req, res, next) => {
  try {
    if (!hasPermission(req, 'files:write')) return jsonError(res, 403, 'Forbidden');
    const name = req.body?.name;
    if (typeof name !== 'string' || !name.trim() || name.length > 255) {
      return jsonError(res, 400, 'Invalid file name');
    }
    const size = Number(req.body?.size);
    if (!Number.isSafeInteger(size) || size < 0 || size > 5_000_000_000) {
      return jsonError(res, 400, 'Invalid file size (maximum 5 GB per upload)');
    }
    const id = randomUUID();
    const objectKey = `${req.user!.uid}/${id}`;
    const contentType = typeof req.body?.content_type === 'string'
      ? req.body.content_type.slice(0, 150)
      : 'application/octet-stream';
    const isPublic = req.body?.is_public === true;
    const folderId = typeof req.body?.folder_id === 'string' ? req.body.folder_id : null;
    if (req.user!.authType === 'api_key' && !req.user!.scopeAll && (!folderId || !req.user!.folderIds.includes(folderId))) return jsonError(res, 403, 'Scoped API keys can only upload into an explicitly allowed folder');
    if (folderId) {
      const folder = await query('SELECT id FROM folders WHERE id = $1 AND user_id = $2', [folderId, req.user!.uid]);
      if (!folder.rowCount) return jsonError(res, 404, 'Folder not found');
      if (req.user!.authType === 'api_key' && !req.user!.scopeAll && !req.user!.folderIds.includes(folderId)) return jsonError(res, 403, 'API key is not scoped to this folder');
    }

    const reservation=await reserveStorageUpload(req.user!.uid,size,async db=>{
      await db.query(`INSERT INTO files (id,user_id,name,object_key,content_type,size,is_public,created_at,uploaded,folder_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,FALSE,$9)`,
        [id,req.user!.uid,name.trim(),objectKey,contentType,size,isPublic,Date.now(),folderId]);
    });
    if(!reservation.ok)return jsonError(res,413,'Storage limit reached. Your plan includes '+reservation.storage_gb+' GB. Upgrade your storage plan to upload more.');
    res.status(201).json({
      file_id: id,
      upload_endpoint: `/api/v1/files/${id}/content`,
      method: 'PUT',
      send_as: 'raw binary request body'
    });
  } catch (error) { next(error); }
});

app.put('/api/v1/files/:id/content', async (req, res, next) => {
  let objectKey: string | undefined;
  try {
    if (!hasPermission(req, 'files:write')) return jsonError(res, 403, 'Forbidden');
    const result = await query<{
      id: string; object_key: string; size: string; content_type: string; uploaded: boolean; is_vault: boolean; folder_id: string | null;
    }>(
      'SELECT id, object_key, size, content_type, uploaded, is_vault, folder_id FROM files WHERE id = $1 AND user_id = $2 LIMIT 1',
      [req.params.id, req.user!.uid]
    );
    const file = result.rows[0];
    if (!file) return jsonError(res, 404, 'File not found');
    if (!canAccessFile(req, file)) return jsonError(res, 403, 'API key is not scoped to this file or folder');
    if (file.is_vault && !requireVault(req, res)) return;
    if (file.uploaded) return jsonError(res, 409, 'File has already been uploaded');
    const contentLength = Number(req.header('content-length'));
    if (!Number.isSafeInteger(contentLength) || contentLength !== Number(file.size)) {
      return jsonError(res, 411, 'Content-Length must match the size declared when creating the upload');
    }
    objectKey = file.object_key;
    await uploadObject(objectKey, req as unknown as Readable, contentLength, file.content_type);
    await query('UPDATE files SET uploaded = TRUE WHERE id = $1 AND user_id = $2', [file.id, req.user!.uid]);
    res.status(200).json({ file_id: file.id, uploaded: true });
  } catch (error) {
    if (objectKey) {
      try { await deleteObject(objectKey); } catch (cleanupError) { console.error('B2 cleanup failed:', cleanupError); }
    }
    next(error);
  }
});

app.get('/api/v1/files/:id/download', async (req, res, next) => {
  try {
    if (!hasPermission(req, 'files:read')) return jsonError(res, 403, 'Forbidden');
    const result = await query<{
      id: string; folder_id: string | null; object_key: string; name: string; content_type: string; size: string; uploaded: boolean; is_vault: boolean;
    }>(
      'SELECT id, object_key, name, content_type, size, uploaded, is_vault, folder_id FROM files WHERE id = $1 AND user_id = $2 LIMIT 1',
      [req.params.id, req.user!.uid]
    );
    const file = result.rows[0];
    if (!file || !file.uploaded) return jsonError(res, 404, 'File not found');
    if (!canAccessFile(req, file)) return jsonError(res, 403, 'API key is not scoped to this file or folder');
    if (file.is_vault && !requireVault(req, res)) return;
    await streamDownload(file, res, req.query.inline === 'true' ? 'inline' : 'attachment');
  } catch (error) { next(error); }
});

async function streamDownload(
  file: { object_key: string; name: string; content_type: string; size: string },
  res: Response,
  disposition: 'attachment' | 'inline' = 'attachment'
) {
  const object = await getObject(file.object_key);
  if (!object.Body) throw new Error('B2 returned an empty file body');
  res.status(200);
  res.setHeader('Content-Type', file.content_type || object.ContentType || 'application/octet-stream');
  res.setHeader('Content-Length', String(object.ContentLength ?? file.size));
  res.setHeader('Content-Disposition', `${disposition}; filename*=UTF-8''${encodeURIComponent(file.name)}`);
  res.setHeader('Cache-Control', 'private, no-store');
  (object.Body as Readable).on('error', error => res.destroy(error)).pipe(res);
}

app.use((_req, res) => jsonError(res, 404, 'Route not found'));
app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error('NexVault API error:', error);
  if (res.headersSent) { res.destroy(); return; }
  res.status(500).json({ error: 'Internal server error' });
});

const server = app.listen(port, () => console.log(`NexVault API listening on port ${port}`));

async function shutdown() {
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
