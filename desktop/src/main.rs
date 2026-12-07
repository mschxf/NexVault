#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use eframe::egui;
use reqwest::blocking::Client;
use serde::Deserialize;
use std::{fs, io::{self, Read}, path::PathBuf, sync::{Arc, atomic::{AtomicBool, Ordering}, mpsc::{self, Receiver, Sender, TryRecvError}}, thread, time::Duration};

const API_BASE: &str = "https://nexvault-mu5r.onrender.com";
const FIREBASE_API_KEY: &str = "AIzaSyCVsO9OcmEdr7ZwxUvUfie1TMotLMT08f0";

#[derive(Clone, Copy, PartialEq)]
enum Page { Dashboard, Files, Uploads, Starred, Shares, Activity, Vault, ApiKeys, Settings }

#[derive(Clone, Deserialize)]
struct CloudFile {
    id: String,
    name: String,
    #[serde(default)]
    content_type: String,
    #[serde(default)]
    size: serde_json::Value,
    #[serde(default)]
    is_public: bool,
    #[serde(default)]
    uploaded: bool,
    #[serde(default)]
    folder_id: Option<String>,
    #[serde(default)]
    created_at: Option<serde_json::Value>,
}

impl CloudFile {
    fn size_text(&self) -> String {
        let n = self.size.as_u64().or_else(|| self.size.as_str().and_then(|s| s.parse().ok())).unwrap_or(0);
        if n < 1024 { format!("{n} B") }
        else if n < 1024 * 1024 { format!("{:.1} KB", n as f64 / 1024.0) }
        else if n < 1024 * 1024 * 1024 { format!("{:.1} MB", n as f64 / 1_048_576.0) }
        else { format!("{:.2} GB", n as f64 / 1_073_741_824.0) }
    }

    fn timestamp_text(&self) -> String {
        if let Some(value) = self.created_at.as_ref() {
            if let Some(raw) = value.as_i64().or_else(|| value.as_str().and_then(|s| s.parse::<i64>().ok())) {
                let millis = if raw.abs() < 100_000_000_000 { raw.saturating_mul(1000) } else { raw };
                if let Some(date) = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(millis) {
                    return date.format("%b %d, %Y · %H:%M UTC").to_string();
                }
            }
            if let Some(value) = value.as_str() { return value.to_owned(); }
        }
        "Upload date unavailable".to_owned()
    }
}

#[derive(Clone, Deserialize)]
struct ApiKey {
    id: String,
    #[serde(default = "default_key_name")]
    name: String,
    #[serde(default)]
    permissions: Vec<String>,
    #[serde(default)]
    expires_at: Option<i64>,
    #[serde(default)]
    revoked: bool,
    #[serde(default = "default_scope_all")]
    scope_all: bool,
    #[serde(default)]
    file_ids: Vec<String>,
    #[serde(default)]
    folder_ids: Vec<String>,
}
fn default_scope_all() -> bool { true }
fn default_key_name() -> String { "Unnamed key".to_owned() }

#[derive(Deserialize)]
struct LoginResponse {
    #[serde(rename = "idToken")]
    id_token: String,
    #[serde(rename = "refreshToken")]
    refresh_token: String,
}

#[derive(Deserialize)]
struct RefreshResponse {
    id_token: String,
    refresh_token: String,
}

#[derive(Deserialize)]
struct FilesResponse { files: Vec<CloudFile> }
#[derive(Clone, Deserialize)]
struct CloudFolder { id: String, name: String, parent_id: Option<String> }
#[derive(Deserialize)]
struct FoldersResponse { folders: Vec<CloudFolder> }
struct LoginBundle { token: String, refresh_token: String, files: Vec<CloudFile>, keys: Vec<ApiKey>, folders: Vec<CloudFolder>, vault_setup_mode: bool }
#[derive(Clone)]
struct UploadJob { name: String, path: PathBuf, sent: u64, total: u64, state: String }
enum UploadUpdate { Started { name:String, path:PathBuf, total:u64 }, Progress { name:String, sent:u64, total:u64 }, Finished { name:String, result:Result<(),String> }, QueueFinished }
struct ProgressReader { file: fs::File, tx: Sender<UploadUpdate>, name:String, total:u64, sent:u64, cancel:Arc<AtomicBool> }
impl Read for ProgressReader { fn read(&mut self, buffer:&mut [u8])->io::Result<usize>{if self.cancel.load(Ordering::Relaxed){return Err(io::Error::new(io::ErrorKind::Interrupted,"Upload canceled"));}let n=self.file.read(buffer)?;if n>0{self.sent=self.sent.saturating_add(n as u64);let _=self.tx.send(UploadUpdate::Progress{name:self.name.clone(),sent:self.sent,total:self.total});}Ok(n)} }
#[derive(Deserialize)]
struct KeysResponse { keys: Vec<ApiKey> }

struct NexVaultApp {
    client: Client,
    email: String,
    password: String,
    is_signup: bool,
    terms_accepted: bool,
    privacy_accepted: bool,
    token: Option<String>,
    restore_attempted: bool,
    page: Page,
    files: Vec<CloudFile>,
    keys: Vec<ApiKey>,
    new_key_name: String,
    new_key_read: bool,
    new_key_write: bool,
    new_key_days: String,
    created_key: Option<String>,
    status: String,
    busy: bool,
    search: String,
    selected_file_ids: Vec<String>,
    vault_password: String,
    vault_token: Option<String>,
    vault_files: Vec<CloudFile>,
    vault_selected_ids: Vec<String>,
    vault_delete_confirm: bool,
    vault_setup_mode: bool,
    erase_vault_confirm: bool,
    delete_selected_confirm: bool,
    login_rx: Option<Receiver<Result<LoginBundle, String>>>,
    folders: Vec<CloudFolder>,
    selected_folder: Option<String>,
    new_folder_name: String,
    editor_file: Option<CloudFile>,
    editor_text: String,
    new_key_scope_all: bool,
    new_key_file_ids: Vec<String>,
    new_key_folder_ids: Vec<String>,
    editing_key_id: Option<String>,
    edit_key_read: bool,
    edit_key_write: bool,
    edit_scope_all: bool,
    edit_file_ids: Vec<String>,
    edit_folder_ids: Vec<String>,
    dashboard: serde_json::Value,
    stars: Vec<serde_json::Value>,
    shares: Vec<serde_json::Value>,
    activity: Vec<serde_json::Value>,
    share_days: String,
    share_limit: String,
    share_password: String,
    created_share_url: Option<String>,
    preview_file: Option<CloudFile>,
    preview_text: String,
    preview_bytes: Option<Vec<u8>>,
    preview_image: Option<egui::TextureHandle>,
    preview_is_vault: bool,
    upload_rx: Option<Receiver<UploadUpdate>>,
    upload_cancel: Option<Arc<AtomicBool>>,
    upload_jobs: Vec<UploadJob>,
}

impl Default for NexVaultApp {
    fn default() -> Self {
        Self {
            client: Client::new(),
            email: String::new(),
            password: String::new(),
            is_signup: false,
            terms_accepted: false,
            privacy_accepted: false,
            token: None,
            restore_attempted: false,
            page: Page::Files,
            files: Vec::new(),
            keys: Vec::new(),
            new_key_name: "My Windows PC".into(),
            new_key_read: true,
            new_key_write: true,
            new_key_days: "90".into(),
            created_key: None,
            status: "Sign in to your NexVault account.".into(),
            busy: false,
            search: String::new(),
            selected_file_ids: Vec::new(),
            vault_password: String::new(),
            vault_token: None,
            vault_files: Vec::new(),
            vault_selected_ids: Vec::new(),
            vault_delete_confirm: false,
            vault_setup_mode: true,
            erase_vault_confirm: false,
            delete_selected_confirm: false,
            login_rx: None,
            folders: Vec::new(),
            selected_folder: None,
            new_folder_name: String::new(),
            editor_file: None,
            editor_text: String::new(),
            new_key_scope_all: true,
            new_key_file_ids: Vec::new(),
            new_key_folder_ids: Vec::new(),
            editing_key_id: None,
            edit_key_read: true,
            edit_key_write: false,
            edit_scope_all: true,
            edit_file_ids: Vec::new(),
            edit_folder_ids: Vec::new(),
            dashboard: serde_json::json!({}),
            stars: Vec::new(),
            shares: Vec::new(),
            activity: Vec::new(),
            share_days: "7".into(),
            share_limit: String::new(),
            share_password: String::new(),
            created_share_url: None,
            preview_file: None,
            preview_text: String::new(),
            preview_bytes: None,
            preview_image: None,
            preview_is_vault: false,
            upload_rx: None,
            upload_cancel: None,
            upload_jobs: Vec::new(),
        }
    }
}

impl NexVaultApp {
    fn api_error(response: reqwest::blocking::Response) -> String {
        let status = response.status();
        let body = response.text().unwrap_or_default();
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(&body) {
            if let Some(message) = value.get("error").and_then(|v| v.as_str()) {
                return format!("{status}: {message}");
            }
        }
        format!("{status}: {body}")
    }

    fn auth_request(&self, method: reqwest::Method, path: &str) -> reqwest::blocking::RequestBuilder {
        let request = self.client.request(method, format!("{API_BASE}{path}"));
        match &self.token {
            Some(token) => request.bearer_auth(token),
            None => request,
        }
    }

    fn vault_request(&self, method: reqwest::Method, path: &str) -> reqwest::blocking::RequestBuilder {
        let mut request = self.auth_request(method, path);
        if let Some(token) = &self.vault_token { request = request.header("x-vault-token", token); }
        request
    }

    fn check_vault_status(&mut self) {
        if let Ok(response) = self.auth_request(reqwest::Method::GET, "/api/v1/vault/status").send() {
            if response.status().is_success() {
                if let Ok(data) = response.json::<serde_json::Value>() {
                    self.vault_setup_mode = !data.get("configured").and_then(|v| v.as_bool()).unwrap_or(false);
                }
            }
        }
    }

    fn unlock_vault(&mut self) {
        let path = if self.vault_setup_mode { "/api/v1/vault/setup" } else { "/api/v1/vault/unlock" };
        let response = self.auth_request(reqwest::Method::POST, path)
            .json(&serde_json::json!({ "password": self.vault_password })).send();
        match response {
            Ok(response) if response.status().is_success() => {
                if self.vault_setup_mode {
                    self.vault_setup_mode = false;
                    self.status = "Vault password created. Unlocking…".into();
                    self.unlock_vault();
                } else {
                    match response.json::<serde_json::Value>() {
                        Ok(data) => {
                            self.vault_token = data.get("vault_token").and_then(|v| v.as_str()).map(str::to_owned);
                            self.vault_password.clear();
                            self.refresh_vault();
                        }
                        Err(e) => self.status = format!("Could not read vault response: {e}"),
                    }
                }
            }
            Ok(response) => self.status = Self::api_error(response),
            Err(e) => self.status = format!("Network error: {e}"),
        }
    }

    fn refresh_vault(&mut self) {
        match self.vault_request(reqwest::Method::GET, "/api/v1/vault/files").send() {
            Ok(response) if response.status().is_success() => match response.json::<FilesResponse>() {
                Ok(data) => { self.vault_files = data.files; self.vault_selected_ids.retain(|id| self.vault_files.iter().any(|f| &f.id == id)); self.status = format!("{} vault files loaded.", self.vault_files.len()); }
                Err(e) => self.status = format!("Could not read vault files: {e}"),
            },
            Ok(response) => { self.vault_token = None; self.status = Self::api_error(response); }
            Err(e) => self.status = format!("Network error: {e}"),
        }
    }

    fn erase_personal_vault(&mut self) {
        let response = self.auth_request(reqwest::Method::DELETE, "/api/v1/vault")
            .json(&serde_json::json!({ "confirm": "ERASE MY PERSONAL VAULT" }))
            .send();
        match response {
            Ok(response) if response.status().is_success() => {
                self.vault_token = None;
                self.vault_files.clear();
                self.vault_selected_ids.clear();
                self.vault_password.clear();
                self.vault_setup_mode = true;
                self.erase_vault_confirm = false;
                self.status = "Personal Vault erased. You can create a new one now.".into();
            }
            Ok(response) => self.status = Self::api_error(response),
            Err(e) => self.status = format!("Network error: {e}"),
        }
    }

    fn delete_selected_vault_files(&mut self) {
        let ids = self.vault_selected_ids.clone();
        if ids.is_empty() { return; }
        for id in &ids {
            let response = self.vault_request(reqwest::Method::DELETE, &format!("/api/v1/vault/files/{id}"))
                .json(&serde_json::json!({ "confirm": "DELETE VAULT FILE" })).send();
            match response {
                Ok(r) if r.status().is_success() => {},
                Ok(r) => { self.status = Self::api_error(r); return; }
                Err(e) => { self.status = format!("Delete failed: {e}"); return; }
            }
        }
        self.vault_selected_ids.clear();
        self.vault_delete_confirm = false;
        self.status = format!("{} file(s) permanently deleted.", ids.len());
        self.refresh_vault();
    }

    fn upload_vault_file(&mut self) {
        let Some(path) = rfd::FileDialog::new().pick_file() else { return };
        let result = (|| -> Result<String, String> {
            let total = fs::metadata(&path).map_err(|e| format!("Could not inspect file: {e}"))?.len();
            if total > 5_000_000_000 { return Err("Files larger than 5 GB cannot be uploaded.".into()); }
            let name = path.file_name().ok_or("Invalid file name")?.to_string_lossy().to_string();
            let mime = mime_from_name(&name);
            let metadata = self.vault_request(reqwest::Method::POST, "/api/v1/vault/uploads")
                .json(&serde_json::json!({ "name": name, "size": total, "content_type": mime }))
                .send().map_err(|e| format!("Could not create vault upload: {e}"))?;
            if !metadata.status().is_success() { return Err(Self::api_error(metadata)); }
            let info: serde_json::Value = metadata.json().map_err(|e| format!("Invalid upload response: {e}"))?;
            let endpoint = info.get("upload_endpoint").and_then(|v| v.as_str()).ok_or("Upload endpoint missing")?;
            let file = fs::File::open(&path).map_err(|e| format!("Could not open file: {e}"))?;
            let upload = self.vault_request(reqwest::Method::PUT, endpoint)
                .header(reqwest::header::CONTENT_TYPE, mime)
                .header(reqwest::header::CONTENT_LENGTH, total.to_string())
                .body(reqwest::blocking::Body::new(file)).send().map_err(|e| format!("Upload failed: {e}"))?;
            if !upload.status().is_success() { return Err(Self::api_error(upload)); }
            Ok("Vault upload complete.".into())
        })();
        self.status = result.unwrap_or_else(|e| e);
        self.refresh_vault();
    }

    fn open_vault_preview(&mut self, ctx: &egui::Context, file: &CloudFile) {
        let response = self.vault_request(reqwest::Method::GET, &format!("/api/v1/files/{}/download?inline=true", file.id)).send();
        match response {
            Ok(r) if r.status().is_success() => match r.bytes() {
                Ok(bytes) => {
                    self.preview_image = None;
                    self.preview_text.clear();
                    if file.content_type.starts_with("image/") {
                        match image::load_from_memory(&bytes) {
                            Ok(img) => {
                                let rgba = img.to_rgba8();
                                let size = [rgba.width() as usize, rgba.height() as usize];
                                let color = egui::ColorImage::from_rgba_unmultiplied(size, rgba.as_raw());
                                self.preview_image = Some(ctx.load_texture("nexvault-vault-preview", color, egui::TextureOptions::LINEAR));
                                self.preview_text = format!("{} · {} × {}", file.name, size[0], size[1]);
                            }
                            Err(e) => self.preview_text = format!("Could not preview image: {e}"),
                        }
                    } else if file.content_type.starts_with("text/") || file.content_type.contains("json") || file.content_type.contains("xml") {
                        self.preview_text = String::from_utf8_lossy(&bytes).to_string();
                    } else {
                        self.preview_text = format!("{}\nPreview is not available for this file type yet. You can download it.", file.name);
                    }
                    self.preview_bytes = Some(bytes.to_vec());
                    self.preview_file = Some(file.clone());
                    self.preview_is_vault = true;
                }
                Err(e) => self.status = format!("Preview failed: {e}"),
            },
            Ok(r) => self.status = Self::api_error(r),
            Err(e) => self.status = format!("Preview failed: {e}"),
        }
    }

    fn download_vault_file(&mut self, file: &CloudFile) {
        let Some(path) = rfd::FileDialog::new().set_file_name(&file.name).save_file() else { return };
        match self.vault_request(reqwest::Method::GET, &format!("/api/v1/files/{}/download", file.id)).send() {
            Ok(mut response) if response.status().is_success() => match fs::File::create(&path) {
                Ok(mut output) => match io::copy(&mut response, &mut output) {
                    Ok(_) => self.status = format!("Downloaded to {}", path.display()),
                    Err(e) => self.status = format!("Download failed while saving: {e}"),
                },
                Err(e) => self.status = format!("Could not create file: {e}"),
            },
            Ok(response) => self.status = Self::api_error(response),
            Err(e) => self.status = format!("Network error: {e}"),
        }
    }

    fn restore_session(&mut self) {
        let saved = keyring::Entry::new("NexVault", "firebase_refresh_token")
            .ok().and_then(|entry| entry.get_password().ok());
        let Some(saved_refresh) = saved else { return; };
        self.busy = true;
        self.status = "Restoring your saved session…".into();
        let (tx, rx) = mpsc::channel();
        self.login_rx = Some(rx);
        thread::spawn(move || {
            let result = (|| -> Result<LoginBundle, String> {
                let client = Client::builder().timeout(Duration::from_secs(35)).build().map_err(|e| e.to_string())?;
                let response = client.post(format!("https://securetoken.googleapis.com/v1/token?key={FIREBASE_API_KEY}"))
                    .form(&[("grant_type", "refresh_token"), ("refresh_token", saved_refresh.as_str())])
                    .send().map_err(|e| format!("Session refresh failed: {e}"))?;
                if !response.status().is_success() {
                    let body = response.text().unwrap_or_default();
                    return Err(format!("Saved session expired. Please sign in again. {body}"));
                }
                let refreshed = response.json::<RefreshResponse>().map_err(|e| e.to_string())?;
                let get = |path: &str| client.get(format!("{API_BASE}{path}")).bearer_auth(&refreshed.id_token).send().map_err(|e| e.to_string());
                let fr = get("/api/v1/files")?;
                if !fr.status().is_success() { return Err(format!("File list failed: {}", fr.status())); }
                let files = fr.json::<FilesResponse>().map_err(|e| e.to_string())?.files;
                let kr = get("/api/v1/keys")?;
                let keys = if kr.status().is_success() { kr.json::<KeysResponse>().map(|v| v.keys).unwrap_or_default() } else { Vec::new() };
                let dr = get("/api/v1/folders")?;
                let folders = if dr.status().is_success() { dr.json::<FoldersResponse>().map(|v| v.folders).unwrap_or_default() } else { Vec::new() };
                let vr = get("/api/v1/vault/status")?;
                let vault_setup_mode = if vr.status().is_success() { !vr.json::<serde_json::Value>().ok().and_then(|v| v["configured"].as_bool()).unwrap_or(false) } else { true };
                Ok(LoginBundle { token: refreshed.id_token, refresh_token: refreshed.refresh_token, files, keys, folders, vault_setup_mode })
            })();
            let _ = tx.send(result);
        });
    }

    fn sign_in(&mut self) {
        if self.busy { return; }
        self.busy = true;
        self.status = "Signing in securely…".into();
        let email = self.email.clone(); let password = self.password.clone();
        let (tx, rx) = mpsc::channel(); self.login_rx = Some(rx);
        thread::spawn(move || {
            let result = (|| -> Result<LoginBundle, String> {
                let client = Client::builder().timeout(Duration::from_secs(35)).build().map_err(|e|e.to_string())?;
                let lr = client.post(format!("https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key={FIREBASE_API_KEY}"))
                    .json(&serde_json::json!({"email":email,"password":password,"returnSecureToken":true})).send().map_err(|e|format!("Network error: {e}"))?;
                if !lr.status().is_success() { let body=lr.text().unwrap_or_default(); let msg=serde_json::from_str::<serde_json::Value>(&body).ok().and_then(|v|v["error"]["message"].as_str().map(str::to_owned)).unwrap_or(body); return Err(format!("Sign-in failed: {msg}")); }
                let login=lr.json::<LoginResponse>().map_err(|e|e.to_string())?;
                let get=|path:&str| client.get(format!("{API_BASE}{path}")).bearer_auth(&login.id_token).send().map_err(|e|e.to_string());
                let fr=get("/api/v1/files")?; if !fr.status().is_success(){return Err(format!("File list failed: {}",fr.status()));}
                let files=fr.json::<FilesResponse>().map_err(|e|e.to_string())?.files;
                let kr=get("/api/v1/keys")?; let keys=if kr.status().is_success(){kr.json::<KeysResponse>().map(|v|v.keys).unwrap_or_default()}else{Vec::new()};
                let dr=get("/api/v1/folders")?; let folders=if dr.status().is_success(){dr.json::<FoldersResponse>().map(|v|v.folders).unwrap_or_default()}else{Vec::new()};
                let vr=get("/api/v1/vault/status")?; let vault_setup_mode=if vr.status().is_success(){!vr.json::<serde_json::Value>().ok().and_then(|v|v["configured"].as_bool()).unwrap_or(false)}else{true};
                Ok(LoginBundle{token:login.id_token,refresh_token:login.refresh_token,files,keys,folders,vault_setup_mode})
            })();
            let _=tx.send(result);
        });
    }

    fn sign_up(&mut self) {
        if self.busy { return; }
        if self.password.len() < 8 { self.status = "Use a password with at least 8 characters.".into(); return; }
        if !self.terms_accepted || !self.privacy_accepted { self.status = "You must accept both agreements to create an account.".into(); return; }
        self.busy = true;
        self.status = "Signing in securely…".into();
        let email = self.email.clone(); let password = self.password.clone();
        let (tx, rx) = mpsc::channel(); self.login_rx = Some(rx);
        thread::spawn(move || {
            let result = (|| -> Result<LoginBundle, String> {
                let client = Client::builder().timeout(Duration::from_secs(35)).build().map_err(|e|e.to_string())?;
                let lr = client.post(format!("https://identitytoolkit.googleapis.com/v1/accounts:signUp?key={FIREBASE_API_KEY}"))
                    .json(&serde_json::json!({"email":email,"password":password,"returnSecureToken":true})).send().map_err(|e|format!("Network error: {e}"))?;
                if !lr.status().is_success() { let body=lr.text().unwrap_or_default(); let msg=serde_json::from_str::<serde_json::Value>(&body).ok().and_then(|v|v["error"]["message"].as_str().map(str::to_owned)).unwrap_or(body); return Err(format!("Sign-in failed: {msg}")); }
                let login=lr.json::<LoginResponse>().map_err(|e|e.to_string())?;
                let accepted=client.post(format!("{API_BASE}/api/v1/legal/accept")).bearer_auth(&login.id_token)
                    .json(&serde_json::json!({"terms_version":"2026-12-06","privacy_version":"2026-12-06"}))
                    .send().map_err(|e|format!("Could not save agreement acceptance: {e}"))?;
                if !accepted.status().is_success() { return Err(format!("Account created, but agreement confirmation failed: {}", accepted.text().unwrap_or_default())); }
                let get=|path:&str| client.get(format!("{API_BASE}{path}")).bearer_auth(&login.id_token).send().map_err(|e|e.to_string());
                let fr=get("/api/v1/files")?; if !fr.status().is_success(){return Err(format!("File list failed: {}",fr.status()));}
                let files=fr.json::<FilesResponse>().map_err(|e|e.to_string())?.files;
                let kr=get("/api/v1/keys")?; let keys=if kr.status().is_success(){kr.json::<KeysResponse>().map(|v|v.keys).unwrap_or_default()}else{Vec::new()};
                let dr=get("/api/v1/folders")?; let folders=if dr.status().is_success(){dr.json::<FoldersResponse>().map(|v|v.folders).unwrap_or_default()}else{Vec::new()};
                let vr=get("/api/v1/vault/status")?; let vault_setup_mode=if vr.status().is_success(){!vr.json::<serde_json::Value>().ok().and_then(|v|v["configured"].as_bool()).unwrap_or(false)}else{true};
                Ok(LoginBundle{token:login.id_token,refresh_token:login.refresh_token,files,keys,folders,vault_setup_mode})
            })();
            let _=tx.send(result);
        });
    }

    fn refresh_dashboard(&mut self) {
        if let Ok(r)=self.auth_request(reqwest::Method::GET,"/api/v1/dashboard").send(){if r.status().is_success(){if let Ok(v)=r.json(){self.dashboard=v;}}}
    }
    fn refresh_stars(&mut self) {
        if let Ok(r)=self.auth_request(reqwest::Method::GET,"/api/v1/stars").send(){if r.status().is_success(){if let Ok(v)=r.json::<serde_json::Value>(){self.stars=v["stars"].as_array().cloned().unwrap_or_default();}}}
    }
    fn refresh_shares(&mut self) {
        if let Ok(r)=self.auth_request(reqwest::Method::GET,"/api/v1/shares").send(){if r.status().is_success(){if let Ok(v)=r.json::<serde_json::Value>(){self.shares=v["shares"].as_array().cloned().unwrap_or_default();}}}
    }
    fn refresh_activity(&mut self) {
        if let Ok(r)=self.auth_request(reqwest::Method::GET,"/api/v1/activity").send(){if r.status().is_success(){if let Ok(v)=r.json::<serde_json::Value>(){self.activity=v["activity"].as_array().cloned().unwrap_or_default();}}}
    }
    fn is_starred(&self, kind:&str, id:&str)->bool {        self.stars.iter().any(|v|v["item_type"].as_str()==Some(kind)&&v["item_id"].as_str()==Some(id))
    }
    fn toggle_star(&mut self, kind:&str, id:&str) {
        let (method,path)=if self.is_starred(kind,id){(reqwest::Method::DELETE,format!("/api/v1/stars/{kind}/{id}"))}else{(reqwest::Method::POST,"/api/v1/stars".into())};
        let mut req=self.auth_request(method,&path);
        if path=="/api/v1/stars"{req=req.json(&serde_json::json!({"item_type":kind,"item_id":id}));}
        match req.send(){Ok(r) if r.status().is_success()=>self.refresh_stars(),Ok(r)=>self.status=Self::api_error(r),Err(e)=>self.status=format!("Star action failed: {e}")}
    }
    fn create_share(&mut self,file:&CloudFile) {
        let days=self.share_days.trim().parse::<u32>().unwrap_or(7);
        let limit=if self.share_limit.trim().is_empty(){None}else{self.share_limit.trim().parse::<u32>().ok()};
        if !self.share_limit.trim().is_empty()&&limit.is_none(){self.status="Download limit must be a number.".into();return;}
        let mut body=serde_json::json!({"expires_in_days":days,"password":self.share_password});
        if let Some(v)=limit{body["max_downloads"]=serde_json::json!(v);}
        match self.auth_request(reqwest::Method::POST,&format!("/api/v1/files/{}/shares",file.id)).json(&body).send(){
            Ok(r) if r.status().is_success()=>match r.json::<serde_json::Value>(){Ok(v)=>{self.created_share_url=v["url"].as_str().map(str::to_owned);self.refresh_shares();self.status="Share link created.".into();},Err(e)=>self.status=e.to_string()},
            Ok(r)=>self.status=Self::api_error(r),Err(e)=>self.status=format!("Share creation failed: {e}")
        }
    }
    fn revoke_share(&mut self,id:&str) {
        match self.auth_request(reqwest::Method::DELETE,&format!("/api/v1/shares/{id}")).send(){Ok(r) if r.status().is_success()=>{self.refresh_shares();self.status="Share link revoked.".into();},Ok(r)=>self.status=Self::api_error(r),Err(e)=>self.status=e.to_string()}
    }
    fn open_preview(&mut self,ctx:&egui::Context,file:&CloudFile) {
        let response=self.auth_request(reqwest::Method::GET,&format!("/api/v1/files/{}/download?inline=true",file.id)).send();
        match response {
            Ok(r) if r.status().is_success()=>match r.bytes(){
                Ok(bytes)=>{
                    self.preview_image=None;
                    if file.content_type.starts_with("text/")||file.content_type.contains("json")||file.content_type.contains("xml")||file.content_type.contains("javascript"){
                        self.preview_text=String::from_utf8_lossy(&bytes).to_string();
                    } else if file.content_type.starts_with("image/") {
                        match image::load_from_memory(&bytes){Ok(img)=>{let rgba=img.to_rgba8();let size=[rgba.width() as usize,rgba.height() as usize];let color=egui::ColorImage::from_rgba_unmultiplied(size,rgba.as_raw());self.preview_image=Some(ctx.load_texture("nexvault-preview",color,egui::TextureOptions::LINEAR));self.preview_text=format!("{} — {} × {}",file.name,size[0],size[1]);},Err(e)=>self.preview_text=format!("Image preview failed: {e}")}
                    } else {
                        self.preview_text=format!("{} ({})\nUse Open with Windows to view this file in its default application.",file.name,file.content_type);
                    }
                    self.preview_bytes=Some(bytes.to_vec());
                    self.preview_file=Some(file.clone());
                },Err(e)=>self.status=format!("Preview failed: {e}")
            },Ok(r)=>self.status=Self::api_error(r),Err(e)=>self.status=format!("Preview failed: {e}")
        }
    }

    fn create_folder(&mut self) {
        let name=self.new_folder_name.trim().to_owned(); if name.is_empty(){self.status="Enter a folder name.".into();return;}
        let response=self.auth_request(reqwest::Method::POST,"/api/v1/folders").json(&serde_json::json!({"name":name,"parent_id":self.selected_folder})).send();
        match response { Ok(r) if r.status().is_success()=>{self.new_folder_name.clear();self.refresh_folders();self.status="Folder created.".into();},Ok(r)=>self.status=Self::api_error(r),Err(e)=>self.status=format!("Network error: {e}") }
    }
    fn refresh_folders(&mut self) {
        if let Ok(r)=self.auth_request(reqwest::Method::GET,"/api/v1/folders").send(){if r.status().is_success(){if let Ok(v)=r.json::<FoldersResponse>(){self.folders=v.folders;}}}
    }
    fn delete_selected_files(&mut self) {
        let ids = self.selected_file_ids.clone();
        if ids.is_empty() { return; }
        for id in &ids {
            let response = self.auth_request(reqwest::Method::DELETE, &format!("/api/v1/files/{id}"))
                .json(&serde_json::json!({"confirm": "DELETE FILE"}))
                .send();
            match response {
                Ok(r) if r.status().is_success() => {},
                Ok(r) => { self.status = Self::api_error(r); return; },
                Err(e) => { self.status = format!("Delete failed: {e}"); return; }
            }
        }
        self.selected_file_ids.clear();
        self.delete_selected_confirm = false;
        self.refresh_files();
        self.status = format!("{} file(s) permanently deleted.", ids.len());
    }

    fn move_file_to_selected_folder(&mut self, file_id: &str) {
        let response = self.auth_request(reqwest::Method::PATCH, &format!("/api/v1/files/{file_id}/folder"))
            .json(&serde_json::json!({"folder_id": self.selected_folder}))
            .send();
        match response {
            Ok(r) if r.status().is_success() => { self.status = "File moved.".into(); self.refresh_files(); }
            Ok(r) => self.status = Self::api_error(r),
            Err(e) => self.status = format!("Move failed: {e}"),
        }
    }

    fn open_editor(&mut self,file:&CloudFile) {
        let ext=file.name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
        if !matches!(ext.as_str(),"txt"|"md"|"json"|"html"|"css"|"js"|"ts"|"rs"|"toml"|"xml"|"csv"|"yml"|"yaml"){self.status="This file type is not supported by the text editor.".into();return;}
        match self.auth_request(reqwest::Method::GET,&format!("/api/v1/files/{}/download",file.id)).send(){Ok(r) if r.status().is_success()=>match r.text(){Ok(t)=>{self.editor_text=t;self.editor_file=Some(file.clone());},Err(e)=>self.status=format!("Read failed: {e}")},Ok(r)=>self.status=Self::api_error(r),Err(e)=>self.status=format!("Network error: {e}")}
    }
    fn save_editor(&mut self) {
        let Some(file)=self.editor_file.clone() else{return;};
        let r=self.auth_request(reqwest::Method::PATCH,&format!("/api/v1/files/{}/content",file.id)).json(&serde_json::json!({"content":self.editor_text})).send();
        match r{Ok(r) if r.status().is_success()=>{self.status="Changes saved to NexVault.".into();self.refresh_files();},Ok(r)=>self.status=Self::api_error(r),Err(e)=>self.status=format!("Save failed: {e}")}
    }

    fn refresh_files(&mut self) {
        match self.auth_request(reqwest::Method::GET, "/api/v1/files").send() {
            Ok(response) if response.status().is_success() => match response.json::<FilesResponse>() {
                Ok(data) => { self.files = data.files; self.status = format!("{} cloud files loaded.", self.files.len()); }
                Err(e) => self.status = format!("Could not read files: {e}"),
            },
            Ok(response) => self.status = Self::api_error(response),
            Err(e) => self.status = format!("Network error: {e}"),
        }
    }

    fn refresh_keys(&mut self) {
        match self.auth_request(reqwest::Method::GET, "/api/v1/keys").send() {
            Ok(response) if response.status().is_success() => match response.json::<KeysResponse>() {
                Ok(data) => self.keys = data.keys,
                Err(e) => self.status = format!("Could not read API keys: {e}"),
            },
            Ok(response) => self.status = Self::api_error(response),
            Err(e) => self.status = format!("Network error: {e}"),
        }
    }

    fn upload_file(&mut self) {
        let Some(paths)=rfd::FileDialog::new().pick_files() else{return;};
        self.queue_upload_paths(paths);
    }

    fn queue_upload_paths(&mut self, paths:Vec<PathBuf>) {
        if self.upload_rx.is_some() { self.status="An upload queue is already running.".into(); return; }
        if paths.is_empty(){return;}
        let client=self.client.clone();
        let token=self.token.clone().unwrap_or_default();
        let folder=self.selected_folder.clone();
        let cancel=Arc::new(AtomicBool::new(false));
        let worker_cancel=cancel.clone();
        let (tx,rx)=mpsc::channel();
        self.upload_rx=Some(rx);
        self.upload_cancel=Some(cancel);
        self.busy=true;
        self.status=format!("Queued {} upload(s)…",paths.len());
        self.upload_jobs.clear();
        thread::spawn(move||{
            for path in paths {
                let name=path.file_name().unwrap_or_default().to_string_lossy().to_string();
                if worker_cancel.load(Ordering::Relaxed) {
                    let _=tx.send(UploadUpdate::Started{name:name.clone(),path:path.clone(),total:0});
                    let _=tx.send(UploadUpdate::Finished{name,result:Err("Canceled".into())});
                    continue;
                }
                let result=(||->Result<(),String>{
                    let metadata=fs::metadata(&path).map_err(|e|format!("Could not inspect file: {e}"))?;
                    let total=metadata.len();
                    if total > 5_000_000_000 { return Err("Files larger than 5 GB cannot be uploaded.".into()); }
                    let file=fs::File::open(&path).map_err(|e|format!("Could not open file: {e}"))?;
                    let _=tx.send(UploadUpdate::Started{name:name.clone(),path:path.clone(),total});
                    if worker_cancel.load(Ordering::Relaxed){return Err("Canceled".into());}
                    let mime=mime_from_name(&name);
                    let meta=client.post(format!("{API_BASE}/api/v1/uploads")).bearer_auth(&token)
                        .json(&serde_json::json!({"name":name,"size":total,"content_type":mime,"is_public":false,"folder_id":folder}))
                        .send().map_err(|e|format!("Metadata request failed: {e}"))?;
                    if !meta.status().is_success(){let body=meta.text().unwrap_or_default();return Err(format!("Create upload failed: {body}"));}
                    let data=meta.json::<serde_json::Value>().map_err(|e|e.to_string())?;
                    let endpoint=data["upload_endpoint"].as_str().ok_or("Upload endpoint missing")?;
                    let reader=ProgressReader{file,tx:tx.clone(),name:name.clone(),total,sent:0,cancel:worker_cancel.clone()};
                    let upload=client.put(format!("{API_BASE}{endpoint}")).bearer_auth(&token)
                        .header(reqwest::header::CONTENT_TYPE,mime)
                        .header(reqwest::header::CONTENT_LENGTH,total.to_string())
                        .body(reqwest::blocking::Body::new(reader)).send().map_err(|e|if worker_cancel.load(Ordering::Relaxed){"Canceled".into()}else{format!("Upload failed: {e}")})?;
                    if !upload.status().is_success(){return Err(upload.text().unwrap_or_else(|_|"Upload failed".into()));}
                    Ok(())
                })();
                let result=if worker_cancel.load(Ordering::Relaxed){Err("Canceled".into())}else{result};
                let _=tx.send(UploadUpdate::Finished{name,result});
            }
            let _=tx.send(UploadUpdate::QueueFinished);
        });
    }

    fn upload_path(&self, path: PathBuf) -> Result<String, String> {
        let total = fs::metadata(&path).map_err(|e| format!("Could not inspect file: {e}"))?.len();
        if total > 5_000_000_000 { return Err("Files larger than 5 GB cannot be uploaded.".into()); }
        let name = path.file_name().ok_or("Invalid file name")?.to_string_lossy().to_string();
        let mime = mime_from_name(&name);
        let metadata = self.auth_request(reqwest::Method::POST, "/api/v1/uploads")
            .json(&serde_json::json!({
                "name": name,
                "size": total,
                "content_type": mime,
                "is_public": false,
                "folder_id": self.selected_folder
            }))
            .send().map_err(|e| format!("Could not create upload: {e}"))?;
        if !metadata.status().is_success() { return Err(Self::api_error(metadata)); }
        let info: serde_json::Value = metadata.json().map_err(|e| format!("Invalid upload response: {e}"))?;
        let endpoint = info.get("upload_endpoint").and_then(|v| v.as_str()).ok_or("Upload endpoint missing")?;
        let file = fs::File::open(&path).map_err(|e| format!("Could not open file: {e}"))?;
        let upload = self.auth_request(reqwest::Method::PUT, endpoint)
            .header(reqwest::header::CONTENT_TYPE, mime)
            .header(reqwest::header::CONTENT_LENGTH, total.to_string())
            .body(reqwest::blocking::Body::new(file))
            .send().map_err(|e| format!("Upload failed: {e}"))?;
        if !upload.status().is_success() { return Err(Self::api_error(upload)); }
        Ok("Upload complete.".into())
    }

    fn download_file(&mut self, file: &CloudFile) {
        let Some(path) = rfd::FileDialog::new().set_file_name(&file.name).save_file() else { return };
        self.busy = true;
        self.status = format!("Downloading {}…", file.name);
        let result = self.auth_request(reqwest::Method::GET, &format!("/api/v1/files/{}/download", file.id)).send();
        match result {
            Ok(mut response) if response.status().is_success() => match fs::File::create(&path) {
                Ok(mut output) => match io::copy(&mut response, &mut output) {
                    Ok(_) => self.status = format!("Downloaded to {}", path.display()),
                    Err(e) => self.status = format!("Download failed while saving: {e}"),
                },
                Err(e) => self.status = format!("Could not create file: {e}"),
            },
            Ok(response) => self.status = Self::api_error(response),
            Err(e) => self.status = format!("Network error: {e}"),
        }
        self.busy = false;
    }

    fn create_key(&mut self) {
        let name = self.new_key_name.trim().to_owned();
        if name.is_empty() { self.status = "Enter a name for this API key.".into(); return; }
        let mut permissions = Vec::new();
        if self.new_key_read { permissions.push("files:read"); }
        if self.new_key_write { permissions.push("files:write"); }
        if permissions.is_empty() { self.status = "Select at least one permission.".into(); return; }
        let days: Option<u32> = if self.new_key_days.trim().is_empty() { None } else { self.new_key_days.trim().parse().ok() };
        if !self.new_key_days.trim().is_empty() && days.is_none() { self.status = "Expiration must be a number of days.".into(); return; }

        let scope_all=self.new_key_scope_all; let file_ids=self.new_key_file_ids.clone(); let folder_ids=self.new_key_folder_ids.clone();
        if !scope_all && file_ids.is_empty() && folder_ids.is_empty(){self.status="Select at least one file or folder, or choose all files.".into();return;}
        let mut body = serde_json::json!({ "name": name, "permissions": permissions, "scope_all":scope_all, "file_ids":file_ids, "folder_ids":folder_ids });
        if let Some(days) = days { body["expires_in_days"] = serde_json::json!(days); }
        let response = self.auth_request(reqwest::Method::POST, "/api/v1/keys").json(&body).send();
        match response {
            Ok(response) if response.status().is_success() => {
                match response.json::<serde_json::Value>() {
                    Ok(data) => {
                        self.created_key = data.get("api_key").and_then(|v| v.as_str()).map(str::to_owned);
                        self.status = "API key created. Copy it now; it cannot be shown again.".into();
                        self.refresh_keys();
                    }
                    Err(e) => self.status = format!("Could not read API key response: {e}"),
                }
            }
            Ok(response) => self.status = Self::api_error(response),
            Err(e) => self.status = format!("Network error: {e}"),
        }
    }

    fn rename_key(&mut self, id: &str, name: &str) {
        let response = self.auth_request(reqwest::Method::PATCH, &format!("/api/v1/keys/{id}"))
            .json(&serde_json::json!({ "name": name })).send();
        match response {
            Ok(response) if response.status().is_success() => { self.status = "API key renamed.".into(); self.refresh_keys(); }
            Ok(response) => self.status = Self::api_error(response),
            Err(e) => self.status = format!("Network error: {e}"),
        }
    }

    fn save_key_access(&mut self) {
        let Some(id) = self.editing_key_id.clone() else { return; };
        let mut permissions = Vec::new();
        if self.edit_key_read { permissions.push("files:read"); }
        if self.edit_key_write { permissions.push("files:write"); }
        if permissions.is_empty() { self.status = "Select at least one permission.".into(); return; }
        if !self.edit_scope_all && self.edit_file_ids.is_empty() && self.edit_folder_ids.is_empty() {
            self.status = "Select at least one file or folder, or allow all files.".into(); return;
        }
        let body = serde_json::json!({
            "permissions": permissions,
            "scope_all": self.edit_scope_all,
            "file_ids": self.edit_file_ids,
            "folder_ids": self.edit_folder_ids
        });
        let response = self.auth_request(reqwest::Method::PATCH, &format!("/api/v1/keys/{id}")).json(&body).send();
        match response {
            Ok(response) if response.status().is_success() => {
                self.status = "API key access updated.".into();
                self.editing_key_id = None;
                self.refresh_keys();
            }
            Ok(response) => self.status = Self::api_error(response),
            Err(e) => self.status = format!("Network error: {e}"),
        }
    }

    fn revoke_key(&mut self, id: &str) {
        let response = self.auth_request(reqwest::Method::DELETE, &format!("/api/v1/keys/{id}")).send();
        match response {
            Ok(response) if response.status().is_success() => { self.status = "API key revoked.".into(); self.refresh_keys(); }
            Ok(response) => self.status = Self::api_error(response),
            Err(e) => self.status = format!("Network error: {e}"),
        }
    }
}

fn draw_nexvault_logo(ui: &mut egui::Ui, size: f32) {
    let (rect, _) = ui.allocate_exact_size(egui::vec2(size, size), egui::Sense::hover());
    let painter = ui.painter();
    let black = egui::Color32::from_rgb(5, 7, 12);
    let blue = egui::Color32::from_rgb(35, 125, 255);
    painter.rect_filled(rect, egui::CornerRadius::same(7), blue);
    let folder = egui::Rect::from_min_size(
        egui::pos2(rect.left() + size * 0.13, rect.top() + size * 0.34),
        egui::vec2(size * 0.74, size * 0.48),
    );
    painter.rect_filled(folder, egui::CornerRadius::same(4), black);
    let tab = egui::Rect::from_min_size(
        egui::pos2(rect.left() + size * 0.18, rect.top() + size * 0.22),
        egui::vec2(size * 0.30, size * 0.20),
    );
    painter.rect_filled(tab, egui::CornerRadius::same(3), black);
    let cloud_y = rect.top() + size * 0.55;
    painter.circle_filled(egui::pos2(rect.left() + size * 0.43, cloud_y), size * 0.13, blue);
    painter.circle_filled(egui::pos2(rect.left() + size * 0.58, cloud_y - size * 0.07), size * 0.17, blue);
    painter.circle_filled(egui::pos2(rect.left() + size * 0.70, cloud_y), size * 0.12, blue);
    painter.rect_filled(
        egui::Rect::from_min_max(
            egui::pos2(rect.left() + size * 0.32, cloud_y),
            egui::pos2(rect.left() + size * 0.79, cloud_y + size * 0.13),
        ),
        egui::CornerRadius::ZERO,
        blue,
    );
}

fn mime_from_name(name: &str) -> &'static str {
    match name.rsplit('.').next().unwrap_or("").to_ascii_lowercase().as_str() {
        "txt" => "text/plain", "json" => "application/json", "html" => "text/html",
        "png" => "image/png", "jpg" | "jpeg" => "image/jpeg", "gif" => "image/gif",
        "pdf" => "application/pdf", "zip" => "application/zip", "md" => "text/markdown",
        _ => "application/octet-stream",
    }
}


fn apply_nexvault_theme(ctx: &egui::Context) {
    let mut visuals = egui::Visuals::dark();
    let blue = egui::Color32::from_rgb(17, 82, 181);
    let blue_deep = egui::Color32::from_rgb(11, 61, 145);
    let blue_raised = egui::Color32::from_rgb(28, 105, 215);
    let black = egui::Color32::from_rgb(5, 8, 15);
    let text = egui::Color32::WHITE;
    let line = egui::Color32::from_rgba_unmultiplied(255, 255, 255, 42);

    visuals.dark_mode = true;
    visuals.panel_fill = blue_deep;
    visuals.window_fill = black;
    visuals.extreme_bg_color = black;
    visuals.faint_bg_color = blue_raised;
    visuals.code_bg_color = black;
    visuals.hyperlink_color = text;
    visuals.warn_fg_color = egui::Color32::from_rgb(255, 215, 140);
    visuals.error_fg_color = egui::Color32::from_rgb(255, 145, 145);
    visuals.selection.bg_fill = blue_raised;
    visuals.selection.stroke = egui::Stroke::new(1.0, text);
    visuals.widgets.noninteractive.bg_fill = blue;
    visuals.widgets.noninteractive.bg_stroke = egui::Stroke::new(1.0, line);
    visuals.widgets.noninteractive.fg_stroke = egui::Stroke::new(1.0, text);
    visuals.widgets.inactive.bg_fill = black;
    visuals.widgets.inactive.bg_stroke = egui::Stroke::new(1.0, line);
    visuals.widgets.inactive.fg_stroke = egui::Stroke::new(1.0, text);
    visuals.widgets.hovered.bg_fill = blue_raised;
    visuals.widgets.hovered.bg_stroke = egui::Stroke::new(1.0, text);
    visuals.widgets.hovered.fg_stroke = egui::Stroke::new(1.0, text);
    visuals.widgets.active.bg_fill = blue_raised;
    visuals.widgets.active.bg_stroke = egui::Stroke::new(1.0, text);
    visuals.widgets.active.fg_stroke = egui::Stroke::new(1.0, text);
    visuals.widgets.open.bg_fill = black;
    visuals.widgets.open.bg_stroke = egui::Stroke::new(1.0, blue_raised);
    visuals.widgets.open.fg_stroke = egui::Stroke::new(1.0, text);
    visuals.widgets.noninteractive.corner_radius = egui::CornerRadius::same(8);
    visuals.widgets.inactive.corner_radius = egui::CornerRadius::same(7);
    visuals.widgets.hovered.corner_radius = egui::CornerRadius::same(7);
    visuals.widgets.active.corner_radius = egui::CornerRadius::same(7);
    visuals.widgets.open.corner_radius = egui::CornerRadius::same(7);
    let mut style = (*ctx.style()).clone();
    style.visuals = visuals;
    style.spacing.item_spacing = egui::vec2(12.0, 11.0);
    style.spacing.button_padding = egui::vec2(14.0, 9.0);
    ctx.set_style(style);
}
fn main() -> eframe::Result<()> {
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_maximized(true)
            .with_inner_size([1100.0, 720.0])
            .with_min_inner_size([800.0, 540.0])
            .with_title("NexVault"),
        ..Default::default()
    };
    eframe::run_native("NexVault", options, Box::new(|_cc| Ok(Box::new(NexVaultApp::default()))))
}