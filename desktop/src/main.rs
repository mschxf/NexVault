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
    let bg = egui::Color32::from_rgb(5, 7, 12);
    let panel = egui::Color32::from_rgb(12, 17, 27);
    let panel_deep = egui::Color32::from_rgb(8, 11, 18);
    let raised = egui::Color32::from_rgb(19, 29, 45);
    let acid = egui::Color32::from_rgb(35, 125, 255);
    let text = egui::Color32::from_rgb(255, 255, 255);
    let muted = egui::Color32::from_rgb(150, 165, 190);
    let line = egui::Color32::from_rgba_unmultiplied(255, 255, 255, 28);

    visuals.dark_mode = true;
    visuals.panel_fill = bg;
    visuals.window_fill = panel;
    visuals.extreme_bg_color = panel_deep;
    visuals.faint_bg_color = raised;
    visuals.code_bg_color = panel_deep;
    visuals.hyperlink_color = acid;
    visuals.warn_fg_color = egui::Color32::from_rgb(237, 196, 126);
    visuals.error_fg_color = egui::Color32::from_rgb(255, 154, 142);
    visuals.selection.bg_fill = egui::Color32::from_rgb(24, 67, 125);
    visuals.selection.stroke = egui::Stroke::new(1.0_f32, acid);

    visuals.widgets.noninteractive.bg_fill = panel;
    visuals.widgets.noninteractive.bg_stroke = egui::Stroke::new(1.0_f32, line);
    visuals.widgets.noninteractive.fg_stroke = egui::Stroke::new(1.0_f32, text);
    visuals.widgets.inactive.bg_fill = raised;
    visuals.widgets.inactive.bg_stroke = egui::Stroke::new(1.0_f32, line);
    visuals.widgets.inactive.fg_stroke = egui::Stroke::new(1.0_f32, text);
    visuals.widgets.hovered.bg_fill = egui::Color32::from_rgb(28, 74, 132);
    visuals.widgets.hovered.bg_stroke = egui::Stroke::new(1.0_f32, acid);
    visuals.widgets.hovered.fg_stroke = egui::Stroke::new(1.0_f32, text);
    visuals.widgets.active.bg_fill = acid;
    visuals.widgets.active.bg_stroke = egui::Stroke::new(1.0_f32, acid);
    visuals.widgets.active.fg_stroke = egui::Stroke::new(1.0_f32, bg);
    visuals.widgets.open.bg_fill = raised;
    visuals.widgets.open.bg_stroke = egui::Stroke::new(1.0_f32, acid);
    visuals.widgets.open.fg_stroke = egui::Stroke::new(1.0_f32, text);

    // Softer, consistent surfaces across buttons, panels, and input fields.
    visuals.widgets.noninteractive.corner_radius = egui::CornerRadius::same(8);
    visuals.widgets.inactive.corner_radius = egui::CornerRadius::same(7);
    visuals.widgets.hovered.corner_radius = egui::CornerRadius::same(7);
    visuals.widgets.active.corner_radius = egui::CornerRadius::same(7);
    visuals.widgets.open.corner_radius = egui::CornerRadius::same(7);

    let mut style = (*ctx.style()).clone();
    style.visuals = visuals;
    style.spacing.item_spacing = egui::vec2(12.0, 11.0);
    style.spacing.button_padding = egui::vec2(14.0, 9.0);
    style.spacing.interact_size = egui::vec2(42.0, 34.0);
    style.spacing.window_margin = egui::Margin::same(20);
    ctx.set_style(style);

    let _ = muted;
}

impl eframe::App for NexVaultApp {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        apply_nexvault_theme(ctx);
        let dropped=ctx.input(|input|input.raw.dropped_files.iter().filter_map(|file|file.path.clone()).collect::<Vec<_>>());
        if !dropped.is_empty(){self.queue_upload_paths(dropped);}
        let upload_messages:Vec<UploadUpdate>=if let Some(rx)=&self.upload_rx{let mut v=Vec::new();loop{match rx.try_recv(){Ok(m)=>v.push(m),Err(TryRecvError::Empty)=>break,Err(TryRecvError::Disconnected)=>break}}v}else{Vec::new()};
        let mut queue_finished=false;
        for message in upload_messages { match message { UploadUpdate::Started{name,path,total}=>{self.upload_jobs.push(UploadJob{name,path,sent:0,total,state:"Starting".into()});}, UploadUpdate::Progress{name,sent,total}=>{if let Some(j)=self.upload_jobs.iter_mut().find(|j|j.name==name){j.sent=sent;j.total=total;j.state="Uploading".into();}}, UploadUpdate::Finished{name,result}=>{if let Some(j)=self.upload_jobs.iter_mut().find(|j|j.name==name){j.state=match result{Ok(())=>"Complete".into(),Err(e) if e=="Canceled"=>"Canceled".into(),Err(e)=>format!("Failed: {e}")};if j.state=="Complete"{j.sent=j.total;}}}, UploadUpdate::QueueFinished=>queue_finished=true} }
        if queue_finished {let canceled=self.upload_cancel.as_ref().map(|c|c.load(Ordering::Relaxed)).unwrap_or(false);self.upload_rx=None;self.upload_cancel=None;self.busy=false;self.refresh_files();self.status=if canceled{"Upload queue canceled.".into()}else{"Upload queue finished.".into()};}
        let polled=self.login_rx.as_ref().map(|rx|rx.try_recv());
        match polled { Some(Ok(result))=>{self.login_rx=None;self.busy=false;match result{Ok(b)=>{if let Ok(entry)=keyring::Entry::new("NexVault","firebase_refresh_token"){let _=entry.set_password(&b.refresh_token);}self.token=Some(b.token);self.files=b.files;self.keys=b.keys;self.folders=b.folders;self.vault_setup_mode=b.vault_setup_mode;self.password.clear();self.refresh_stars();self.status=format!("Signed in. {} files loaded.",self.files.len());},Err(e)=>self.status=e}},Some(Err(TryRecvError::Disconnected))=>{self.login_rx=None;self.busy=false;self.status="Sign-in task stopped unexpectedly.".into();},Some(Err(TryRecvError::Empty))|None=>{if self.busy{ctx.request_repaint_after(Duration::from_millis(100));}}}

        if !self.restore_attempted {
            self.restore_attempted = true;
            self.restore_session();
        }

        if self.token.is_none() {
            egui::CentralPanel::default().show(ctx, |ui| {
                ui.vertical_centered(|ui| {
                    ui.add_space(55.0);
                    ui.horizontal(|ui| {
                        draw_nexvault_logo(ui, 42.0);
                        ui.heading("NEXVAULT");
                    });
                    ui.label("YOUR FILES. YOUR CLOUD.");
                    ui.add_space(24.0);
                    ui.set_max_width(380.0);
                    ui.heading(if self.is_signup { "Create your account" } else { "Welcome back" });
                    ui.label(if self.is_signup { "Create an account to start using NexVault." } else { "Sign in to open your workspace." });
                    ui.add_space(14.0);
                    ui.label("Email");
                    ui.text_edit_singleline(&mut self.email);
                    ui.add_space(8.0);
                    ui.label("Password");
                    ui.add(egui::TextEdit::singleline(&mut self.password).password(true));
                    if self.is_signup {
                        ui.label(egui::RichText::new("Use at least 8 characters.").size(10.0).color(egui::Color32::from_rgb(150,165,190)));
                        ui.add_space(12.0);
                        ui.group(|ui| {
                            ui.label(egui::RichText::new("Before creating your account").strong());
                            ui.horizontal_wrapped(|ui| {
                                if ui.link("Terms of Service").clicked() {
                                    ctx.open_url(egui::OpenUrl::new_tab("https://nexvault.bg5.net/terms.html"));
                                }
                                ui.label("and");
                                if ui.link("Privacy Policy").clicked() {
                                    ctx.open_url(egui::OpenUrl::new_tab("https://nexvault.bg5.net/privacy.html"));
                                }
                            });
                            ui.checkbox(&mut self.terms_accepted, "I agree to the Terms of Service.");
                            ui.checkbox(&mut self.privacy_accepted, "I have read and agree to the Privacy Policy.");
                        });
                        ui.add_space(10.0);
                        if ui.add_enabled(!self.busy && self.terms_accepted && self.privacy_accepted, egui::Button::new("Create account").min_size([350.0, 38.0].into())).clicked() {
                            self.sign_up();
                        }
                        if ui.add_enabled(!self.busy, egui::Button::new("Back to sign in")).clicked() {
                            self.is_signup = false;
                            self.terms_accepted = false;
                            self.privacy_accepted = false;
                        }
                    } else {
                        ui.add_space(16.0);
                        if ui.add_enabled(!self.busy, egui::Button::new("Sign in").min_size([350.0, 38.0].into())).clicked() {
                            self.sign_in();
                        }
                        if ui.add_enabled(!self.busy, egui::Button::new("Create an account").min_size([350.0, 34.0].into())).clicked() {
                            self.is_signup = true;
                            self.terms_accepted = false;
                            self.privacy_accepted = false;
                        }
                    }
                    ui.add_space(12.0);
                    ui.label(&self.status);
                });
            });
            return;
        }

        { egui::SidePanel::left("sidebar").resizable(false).default_width(220.0).show(ctx, |ui| {
            ui.add_space(22.0);
            ui.horizontal(|ui| {
                draw_nexvault_logo(ui, 30.0);
                ui.heading("NEXVAULT");
            });
            ui.label(egui::RichText::new("YOUR CLOUD WORKSPACE").size(9.0).color(egui::Color32::from_rgb(130, 155, 195)));
            ui.add_space(20.0);
            if ui.add_sized([ui.available_width(), 40.0], egui::Button::new("＋   Upload files")).clicked() {
                self.page = Page::Files;
                self.upload_file();
            }
            ui.add_space(22.0);
            ui.label(egui::RichText::new("YOUR FILES").size(10.0).strong().color(egui::Color32::from_rgb(135, 155, 185)));
            ui.add_space(5.0);
            if ui.selectable_label(self.page == Page::Files, "▦   My Drive").clicked() { self.page = Page::Files; }
            if ui.selectable_label(self.page == Page::Starred, "★   Starred").clicked() { self.page = Page::Starred; self.refresh_stars(); }
            if ui.selectable_label(self.page == Page::Vault, "▣   Personal Vault").clicked() { self.page = Page::Vault; }
            ui.add_space(18.0);
            ui.label(egui::RichText::new("WORKSPACE").size(10.0).strong().color(egui::Color32::from_rgb(135, 155, 185)));
            ui.add_space(5.0);
            if ui.selectable_label(self.page == Page::Dashboard, "⌂   Overview").clicked() { self.page = Page::Dashboard; self.refresh_dashboard(); }
            ui.collapsing("More tools", |ui| {
                if ui.selectable_label(self.page == Page::Uploads, "Upload manager").clicked() { self.page = Page::Uploads; }
                if ui.selectable_label(self.page == Page::Shares, "Shared links").clicked() { self.page = Page::Shares; self.refresh_shares(); }
                if ui.selectable_label(self.page == Page::ApiKeys, "API keys").clicked() { self.page = Page::ApiKeys; self.refresh_keys(); }
                if ui.selectable_label(self.page == Page::Activity, "API activity").clicked() { self.page = Page::Activity; self.refresh_activity(); }
            });
            ui.add_space(8.0);
            if ui.selectable_label(self.page == Page::Settings, "⚙   Settings").clicked() { self.page = Page::Settings; }
            ui.with_layout(egui::Layout::bottom_up(egui::Align::LEFT), |ui| {
                if ui.button("Sign out").clicked() {
                    self.token = None; self.files.clear(); self.keys.clear(); self.password.clear(); self.vault_token = None; self.vault_files.clear();
                    if let Ok(entry)=keyring::Entry::new("NexVault","firebase_refresh_token"){let _=entry.delete_credential();}
                    self.status = "Signed out.".into();
                }
                ui.label("Connected to NexVault");
            });
        }); }

        { egui::TopBottomPanel::top("topbar").show(ctx, |ui| {
            ui.horizontal(|ui| {
                ui.heading(match self.page { Page::Dashboard => "Overview", Page::Files => "My Drive", Page::Uploads => "Upload manager", Page::Starred => "Starred", Page::Shares => "Shared links", Page::Activity => "API activity", Page::Vault => "Personal Vault", Page::ApiKeys => "API keys", Page::Settings => "Settings" });
                ui.add_space(18.0);
                ui.label(egui::RichText::new("⌕").size(18.0).color(egui::Color32::from_rgb(55,145,255)));
                ui.add_sized([360.0, 36.0], egui::TextEdit::singleline(&mut self.search).hint_text("Search your files and folders…"));
                ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                    if ui.button("Refresh").clicked() {
                        if self.page == Page::Files { self.refresh_files(); } else if self.page == Page::Vault { if self.vault_token.is_some() { self.refresh_vault(); } } else if self.page == Page::ApiKeys { self.refresh_keys(); } else if self.page == Page::Dashboard { self.refresh_dashboard(); } else if self.page == Page::Starred { self.refresh_stars(); } else if self.page == Page::Shares { self.refresh_shares(); } else if self.page == Page::Activity { self.refresh_activity(); }
                    }
                });
            });
        }); }

        egui::CentralPanel::default().show(ctx, |ui| {
            match self.page {
                Page::Dashboard => {
                    if !self.upload_jobs.is_empty() {
                        ui.heading("Upload queue");
                        for job in &self.upload_jobs {
                            let fraction = if job.total == 0 { 1.0 } else { job.sent as f32 / job.total as f32 };
                            let percent = (fraction * 100.0).round() as u32;
                            ui.horizontal(|ui| { ui.label(&job.name); ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| { ui.label(format!("{} · {}%", job.state, percent)); }); });
                        }
                        ui.separator();
                    }
                    ui.heading("Storage overview");
                    let summary = &self.dashboard["summary"];
                    let file_count = summary["file_count"].as_str().unwrap_or("0");
                    let total_bytes = summary["total_bytes"].as_str().and_then(|v| v.parse::<u64>().ok()).unwrap_or(0);
                    let storage_text = if total_bytes >= 1_073_741_824 { format!("{:.2} GB", total_bytes as f64 / 1_073_741_824.0) }
                        else if total_bytes >= 1_048_576 { format!("{:.1} MB", total_bytes as f64 / 1_048_576.0) }
                        else if total_bytes >= 1024 { format!("{:.1} KB", total_bytes as f64 / 1024.0) }
                        else { format!("{total_bytes} B") };
                    ui.horizontal_wrapped(|ui| {
                        ui.group(|ui| { ui.label("Files stored"); ui.heading(file_count); });
                        ui.group(|ui| { ui.label("Folders"); ui.heading(self.folders.len().to_string()); });
                        ui.group(|ui| { ui.label("Storage used"); ui.heading(storage_text); });
                        ui.group(|ui| { ui.label("Public files"); ui.heading(summary["public_count"].as_str().unwrap_or("0")); });
                        ui.group(|ui| { ui.label("Private files"); ui.heading(summary["private_count"].as_str().unwrap_or("0")); });
                    });
                    let mut type_counts = std::collections::BTreeMap::<String, usize>::new();
                    for file in &self.files {
                        let kind = file.name.rsplit('.').next().filter(|ext| file.name.contains('.') && !ext.is_empty())
                            .map(|ext| format!(".{}", ext.to_lowercase())).unwrap_or_else(|| "No extension".to_owned());
                        *type_counts.entry(kind).or_insert(0) += 1;
                    }
                    ui.separator();
                    ui.heading("File types");
                    if type_counts.is_empty() { ui.label("No uploaded files yet."); }
                    else {
                        let mut types: Vec<_> = type_counts.into_iter().collect();
                        types.sort_by(|a, b| b.1.cmp(&a.1));
                        for (kind, count) in types { ui.horizontal(|ui| { ui.label(kind); ui.add(egui::ProgressBar::new(count as f32 / self.files.len().max(1) as f32).text(format!("{count} files"))); }); }
                    }
                    ui.separator();
                    ui.heading("Largest files");
                    for file in self.dashboard["largest"].as_array().cloned().unwrap_or_default() {
                        ui.label(format!("{} — {} bytes", file["name"].as_str().unwrap_or("File"), file["size"]));
                    }
                    ui.separator();
                    ui.heading("Recent uploads");
                    for file in self.dashboard["recent"].as_array().cloned().unwrap_or_default() {
                        ui.label(format!("{} — {}", file["name"].as_str().unwrap_or("File"), file["created_at"].as_str().unwrap_or("")));
                    }
                }
                Page::Uploads => {
                    ui.heading("Upload manager");
                    if self.upload_rx.is_some() && ui.button("Cancel upload queue").clicked(){if let Some(cancel)=&self.upload_cancel{cancel.store(true,Ordering::Relaxed);self.status="Canceling uploads…".into();}}
                    if self.upload_jobs.is_empty(){ui.label("No uploads in this session yet.");}
                    let mut retry_path:Option<PathBuf>=None;
                    for job in &self.upload_jobs { let fraction=if job.total==0{0.0}else{job.sent as f32/job.total as f32};let percent=(fraction*100.0).round() as u32;ui.group(|ui|{ui.horizontal(|ui|{ui.strong(&job.name);ui.label(format!("{} · {}%",job.state,percent));if job.state.starts_with("Failed:")&&ui.button("Retry").clicked(){retry_path=Some(job.path.clone());}});}); }
                    if let Some(path)=retry_path{self.queue_upload_paths(vec![path]);}
                    if ui.button("Clear completed uploads").clicked(){self.upload_jobs.retain(|j|j.state!="Complete"&&!j.state.starts_with("Failed:"));}
                }
                Page::Starred => {
                    ui.heading("Starred files and folders");
                    ui.label(egui::RichText::new("Your saved shortcuts, all in one place.").color(egui::Color32::from_rgb(150,165,190)));
                    let search = self.search.to_lowercase();
                    for item in self.stars.clone(){
                        let kind=item["item_type"].as_str().unwrap_or("");
                        let id=item["item_id"].as_str().unwrap_or("");
                        if kind=="file" {
                            if let Some(file)=self.files.iter().find(|f|f.id==id).cloned() {
                                if !file.name.to_lowercase().contains(&search) { continue; }
                                egui::Frame::group(ui.style()).fill(egui::Color32::from_rgb(12,19,31)).show(ui,|ui|{
                                    ui.horizontal(|ui|{
                                        ui.label(egui::RichText::new("★").color(egui::Color32::from_rgb(55, 145, 255)).size(18.0));
                                        ui.vertical(|ui|{
                                            ui.label(egui::RichText::new(&file.name).strong());
                                            ui.label(egui::RichText::new(format!("{} · {}",file.size_text(),file.timestamp_text())).size(10.0).color(egui::Color32::from_rgb(150, 165, 190)));
                                        });
                                        if ui.button("Open").clicked(){self.open_preview(ctx,&file);}
                                        if ui.button("Unstar").clicked(){self.toggle_star("file",id);}
                                    });
                                });
                            }
                        } else if let Some(folder_name)=self.folders.iter().find(|f|f.id==id).map(|f|f.name.clone()) {
                            if !folder_name.to_lowercase().contains(&search) { continue; }
                            ui.horizontal(|ui|{
                                ui.label(egui::RichText::new(format!("★  📁 {}",folder_name)).color(egui::Color32::from_rgb(55,145,255)));
                                if ui.button("Unstar").clicked(){self.toggle_star("folder",id);}
                            });
                        }
                    }
                }
                Page::Shares => {
                    ui.heading("Shared links");ui.label("Links can have an expiration, optional password, and download limit.");
                    if let Some(url)=self.created_share_url.clone(){ui.group(|ui|{ui.label("New share link — copy it now");ui.monospace(&url);if ui.button("Copy link").clicked(){ctx.copy_text(url.clone());}});}
                    ui.horizontal(|ui|{ui.label("Expiration days");ui.text_edit_singleline(&mut self.share_days);ui.label("Download limit (blank = unlimited)");ui.text_edit_singleline(&mut self.share_limit);});
                    ui.horizontal(|ui|{ui.label("Optional password (8+ chars)");ui.add(egui::TextEdit::singleline(&mut self.share_password).password(true));});
                    ui.label("Create a link from My Drive using the Share button on a file.");
                    ui.separator();for share in self.shares.clone(){ui.horizontal(|ui|{ui.label(share["name"].as_str().unwrap_or("File"));ui.label(format!("{}/{} downloads",share["download_count"],share["max_downloads"]));ui.label(if share["revoked"].as_bool().unwrap_or(false){"Revoked"}else{"Active"});if !share["revoked"].as_bool().unwrap_or(false){if ui.button("Revoke").clicked(){self.revoke_share(share["id"].as_str().unwrap_or(""));}}});}
                }
                Page::Activity => {
                    ui.heading("API key activity");ui.label("Requests made with your API keys. Only metadata is logged; file contents and credentials are never recorded.");ui.separator();
                    for entry in self.activity.clone(){ui.horizontal(|ui|{ui.label(entry["key_name"].as_str().unwrap_or("API key"));ui.label(entry["method"].as_str().unwrap_or("GET"));ui.label(entry["endpoint"].as_str().unwrap_or("/"));ui.label(format!("HTTP {}",entry["status_code"]));ui.label(entry["created_at"].to_string());});}
                }
                Page::Files => {
                    if let Some(file)=self.preview_file.clone(){ui.horizontal(|ui|{ui.heading(format!("Preview: {}",file.name));if ui.button("Open with Windows").clicked(){if let Some(bytes)=&self.preview_bytes{let path=std::env::temp_dir().join(&file.name);if fs::write(&path,bytes).is_ok(){let _=std::process::Command::new("cmd").arg("/C").arg("start").arg("").arg(path.as_os_str()).spawn();}}}if ui.button("Close preview").clicked(){self.preview_file=None;self.preview_image=None;self.preview_bytes=None;}});ui.separator();if let Some(texture)=&self.preview_image{ui.centered_and_justified(|ui|{ui.image((texture.id(),texture.size_vec2()));});}else{ui.add(egui::TextEdit::multiline(&mut self.preview_text).desired_rows(28).desired_width(f32::INFINITY).interactive(false));}} else if let Some(file)=self.editor_file.clone(){ui.horizontal(|ui|{ui.heading(format!("Editing: {}",file.name));if ui.button("Back to Drive").clicked(){self.editor_file=None;}if ui.button("Save changes").clicked(){self.save_editor();}});ui.add(egui::TextEdit::multiline(&mut self.editor_text).code_editor().desired_rows(30).desired_width(f32::INFINITY));} else {
                    ui.horizontal(|ui| {
                        ui.vertical(|ui| {
                            ui.label(egui::RichText::new("YOUR STORAGE").size(9.0).color(egui::Color32::from_rgb(130, 150, 180)));
                            ui.label(egui::RichText::new("All your files in one place").size(13.0));
                        });
                        ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                            if ui.add_enabled(!self.busy, egui::Button::new("＋  Upload files")).clicked() { self.upload_file(); }
                        });
                    });
                    ui.add_space(12.0);
                    ui.horizontal(|ui| {
                        ui.label(egui::RichText::new("Folder").color(egui::Color32::from_rgb(150,165,190)));
                        egui::ComboBox::from_id_salt("folder_picker").selected_text(self.selected_folder.as_ref().and_then(|id|self.folders.iter().find(|f|&f.id==id).map(|f|f.name.clone())).unwrap_or_else(||"All files".into())).show_ui(ui,|ui|{if ui.selectable_label(self.selected_folder.is_none(),"All files").clicked(){self.selected_folder=None;}for folder in &self.folders{if ui.selectable_label(self.selected_folder.as_ref()==Some(&folder.id),&folder.name).clicked(){self.selected_folder=Some(folder.id.clone());}}});
                        ui.add_space(8.0);
                        ui.add_sized([190.0, 30.0], egui::TextEdit::singleline(&mut self.new_folder_name).hint_text("New folder name"));
                        if ui.button("＋ Folder").clicked(){self.create_folder();}
                        if let Some(folder_id)=self.selected_folder.clone(){if ui.button("☆ Star folder").clicked(){self.toggle_star("folder",&folder_id);}}
                    });
                    ui.add_space(12.0);
                    ui.horizontal(|ui| {
                        ui.label(egui::RichText::new("NAME").size(9.0).color(egui::Color32::from_rgb(130, 150, 180)));
                        ui.add_space(260.0);
                        ui.label(egui::RichText::new("SIZE").size(9.0).color(egui::Color32::from_rgb(130, 150, 180)));
                        ui.add_space(55.0);
                        ui.label(egui::RichText::new("VISIBILITY").size(9.0).color(egui::Color32::from_rgb(130, 150, 180)));
                        ui.add_space(65.0);
                        ui.label(egui::RichText::new("LAST UPLOADED").size(9.0).color(egui::Color32::from_rgb(130, 150, 180)));
                    });
                    if !self.selected_file_ids.is_empty() {
                        ui.separator();
                        ui.horizontal_wrapped(|ui| {
                            ui.label(format!("{} selected", self.selected_file_ids.len()));
                            let selected = self.selected_file_ids.clone();
                            if selected.len() == 1 {
                                if let Some(file) = self.files.iter().find(|f| f.id == selected[0]).cloned() {
                                    if ui.add_enabled(file.uploaded && !self.busy, egui::Button::new("Preview")).clicked() { self.open_preview(ctx, &file); }
                                    if ui.add_enabled(file.uploaded && !self.busy, egui::Button::new("Edit")).clicked() { self.open_editor(&file); }
                                    if ui.add_enabled(file.uploaded && !self.busy, egui::Button::new("Download")).clicked() { self.download_file(&file); }
                                }
                            }
                            if ui.add_enabled(!self.busy, egui::Button::new("Move to current folder")).clicked() {
                                for id in &selected { self.move_file_to_selected_folder(id); }
                                self.selected_file_ids.clear();
                            }
                            if !self.delete_selected_confirm {
                                if ui.add_enabled(!self.busy, egui::Button::new("Delete")).clicked() { self.delete_selected_confirm = true; }
                            } else {
                                ui.colored_label(egui::Color32::from_rgb(255, 120, 110), "Permanently delete selected files?");
                                if ui.add_enabled(!self.busy, egui::Button::new("Confirm delete")).clicked() { self.delete_selected_files(); }
                                if ui.button("Cancel").clicked() { self.delete_selected_confirm = false; }
                            }
                            if ui.button("Clear selection").clicked() { self.selected_file_ids.clear(); self.delete_selected_confirm = false; }
                        });
                    }
                    ui.separator();
                    let search = self.search.to_lowercase();
                    let files = self.files.clone();
                    let visible_files: Vec<CloudFile> = files.into_iter().filter(|f| {
                        f.name.to_lowercase().contains(&search)
                        && self.selected_folder.as_ref().map(|id|f.folder_id.as_deref()==Some(id.as_str())).unwrap_or(true)
                    }).collect();
                    if visible_files.is_empty() {
                        ui.add_space(38.0);
                        ui.vertical_centered(|ui| {
                            ui.heading(if self.files.is_empty() { "Your drive is empty" } else { "No matching files" });
                            ui.label(if self.files.is_empty() { "Upload your first file to get started." } else { "Try another search or choose a different folder." });
                        });
                    } else {
                        egui::ScrollArea::vertical().show(ui, |ui| {
                            for file in &visible_files {
                                let starred = self.is_starred("file", &file.id);
                                let mut selected = self.selected_file_ids.contains(&file.id);
                                egui::Frame::group(ui.style())
                                    .fill(if selected { egui::Color32::from_rgb(20, 38, 62) } else { egui::Color32::from_rgb(12, 19, 31) })
                                    .stroke(egui::Stroke::new(1.0_f32, egui::Color32::from_rgba_unmultiplied(255,255,255,22)))
                                    .inner_margin(egui::Margin::same(10))
                                    .show(ui, |ui| {
                                        ui.horizontal(|ui| {
                                            if ui.checkbox(&mut selected, "").changed() {
                                                if selected { self.selected_file_ids.push(file.id.clone()); }
                                                else { self.selected_file_ids.retain(|id| id != &file.id); }
                                                self.delete_selected_confirm = false;
                                            }
                                            let is_image = file.content_type.starts_with("image/");
                                            let icon = if is_image { "▧" } else { "▤" };
                                            let icon_color = if is_image { egui::Color32::from_rgb(90,175,255) } else { egui::Color32::from_rgb(55,145,255) };
                                            if ui.add_enabled(file.uploaded && !self.busy, egui::Button::new(egui::RichText::new(icon).size(25.0).color(icon_color)).frame(false)).clicked() {
                                                self.open_preview(ctx, file);
                                            }
                                            ui.vertical(|ui| {
                                                if ui.add_enabled(file.uploaded && !self.busy, egui::Button::new(egui::RichText::new(&file.name).strong().size(13.0)).frame(false)).clicked() {
                                                    self.open_preview(ctx, file);
                                                }
                                                ui.label(egui::RichText::new(format!("{}  ·  {}", file.size_text(), if file.is_public {"Public"} else {"Private"})).size(10.0).color(egui::Color32::from_rgb(150, 165, 190)));
                                            });
                                            ui.add_space(18.0);
                                            ui.label(file.timestamp_text());
                                            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                                                if ui.button(if starred {"★"} else {"☆"}).clicked() { self.toggle_star("file", &file.id); }
                                                if ui.add_enabled(file.uploaded && !self.busy, egui::Button::new("Download")).clicked() { self.download_file(file); }
                                                if ui.add_enabled(file.uploaded && !self.busy, egui::Button::new("Preview")).clicked() { self.open_preview(ctx, file); }
                                            });
                                        });
                                    });
                                ui.add_space(4.0);
                            }
                        });
                    }
                    }
                }
                Page::Vault => {
                    ui.heading("Personal Vault");
                    ui.label("A private place for files you want to keep protected.");
                    ui.separator();
                    if self.vault_token.is_none() {
                        ui.vertical_centered(|ui|{ui.add_space(60.0);
                        ui.vertical_centered(|ui| {
                            ui.heading("Unlock your Vault");
                            ui.label("Enter your Vault password to see your private files.");
                            ui.add_space(14.0);
                            ui.set_max_width(360.0);
                            ui.add(egui::TextEdit::singleline(&mut self.vault_password).password(true).hint_text("Vault password"));
                            ui.add_space(8.0);
                            if ui.button(if self.vault_setup_mode { "Create Personal Vault" } else { "Unlock Vault" }).clicked() {
                                if self.vault_password.len() < 8 { self.status = "Use at least 8 characters.".into(); }
                                else { self.unlock_vault(); }
                            }
                            if !self.vault_setup_mode {
                                ui.label(egui::RichText::new("One Personal Vault is available for each account.").size(10.0).color(egui::Color32::from_rgb(150,165,190)));
                            }
                        });});
                        ui.add_space(18.0);
                        ui.collapsing("Forgot your vault password? — Erase Personal Vault", |ui| {
                            ui.label("This permanently deletes every file in your Personal Vault from Backblaze B2, removes its file records, and resets the vault password. Your other NexVault files are not affected.");
                            if !self.erase_vault_confirm {
                                if ui.button("Erase Personal Vault…").clicked() {
                                    self.erase_vault_confirm = true;
                                }
                            } else {
                                ui.colored_label(egui::Color32::from_rgb(255, 120, 110), "This cannot be undone.");
                                ui.horizontal(|ui| {
                                    if ui.button("Cancel").clicked() { self.erase_vault_confirm = false; }
                                    if ui.button("Permanently erase vault").clicked() {
                                        self.erase_personal_vault();
                                    }
                                });
                            }
                        });
                    } else if self.preview_is_vault {
                        if let Some(file) = self.preview_file.clone() {
                            ui.horizontal(|ui| {
                                ui.heading(&file.name);
                                if ui.button("Back to Vault").clicked() {
                                    self.preview_file = None; self.preview_image = None; self.preview_bytes = None;
                                    self.preview_is_vault = false;
                                }
                                if ui.button("Download").clicked() { self.download_vault_file(&file); }
                            });
                            ui.separator();
                            if let Some(texture) = &self.preview_image {
                                egui::ScrollArea::both().show(ui, |ui| {
                                    ui.centered_and_justified(|ui| { ui.image((texture.id(), texture.size_vec2())); });
                                });
                            } else {
                                ui.add(egui::TextEdit::multiline(&mut self.preview_text).desired_rows(24).desired_width(f32::INFINITY).interactive(false));
                            }
                        }
                    } else {
                        ui.horizontal(|ui| {
                            ui.heading("My private files");
                            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                                if ui.button("Lock").clicked() {
                                    self.vault_token = None; self.vault_files.clear(); self.vault_selected_ids.clear();
                                    self.preview_is_vault = false; self.status = "Vault locked.".into();
                                }
                                if ui.button("＋ Upload").clicked() { self.upload_vault_file(); }
                            });
                        });
                        ui.label("Your private files are only visible while your Vault is unlocked.");
                        ui.separator();
                        let search = self.search.to_lowercase();
                        let files = self.vault_files.clone();
                        let visible: Vec<CloudFile> = files.into_iter().filter(|f| f.name.to_lowercase().contains(&search)).collect();
                        ui.horizontal(|ui| {
                            let mut all_selected = !visible.is_empty() && visible.iter().all(|f| self.vault_selected_ids.contains(&f.id));
                            if ui.checkbox(&mut all_selected, "Select all").changed() {
                                if all_selected {
                                    for f in &visible { if !self.vault_selected_ids.contains(&f.id) { self.vault_selected_ids.push(f.id.clone()); } }
                                } else {
                                    self.vault_selected_ids.retain(|id| !visible.iter().any(|f| &f.id == id));
                                }
                            }
                            ui.label(format!("{} selected", self.vault_selected_ids.len()));
                            if !self.vault_selected_ids.is_empty() {
                                if !self.vault_delete_confirm {
                                    if ui.button("Delete selected").clicked() { self.vault_delete_confirm = true; }
                                } else {
                                    ui.colored_label(egui::Color32::from_rgb(255, 120, 110), "Permanently delete?");
                                    if ui.button("Confirm delete").clicked() { self.delete_selected_vault_files(); }
                                    if ui.button("Cancel").clicked() { self.vault_delete_confirm = false; }
                                }
                                if ui.button("Clear").clicked() { self.vault_selected_ids.clear(); self.vault_delete_confirm = false; }
                            }
                        });
                        ui.separator();
                        if visible.is_empty() {
                            ui.add_space(28.0);
                            ui.vertical_centered(|ui| {
                                ui.heading(if self.search.trim().is_empty() { "Your Vault is empty" } else { "No files found" });
                                ui.label(if self.search.trim().is_empty() { "Upload a file to get started." } else { "Try a different search." });
                                if self.search.trim().is_empty() && ui.button("＋ Upload your first file").clicked() { self.upload_vault_file(); }
                            });
                        }
                        egui::ScrollArea::vertical().show(ui, |ui| {
                            for file in visible {
                                egui::Frame::group(ui.style()).show(ui, |ui| {
                                    ui.horizontal(|ui| {
                                        let mut selected = self.vault_selected_ids.contains(&file.id);
                                        if ui.checkbox(&mut selected, "").changed() {
                                            if selected { self.vault_selected_ids.push(file.id.clone()); }
                                            else { self.vault_selected_ids.retain(|id| id != &file.id); }
                                            self.vault_delete_confirm = false;
                                        }
                                        let icon = if file.content_type.starts_with("image/") { "▧" } else { "▤" };
                                        if ui.add_enabled(file.uploaded, egui::Button::new(icon).frame(false)).clicked() {
                                            self.open_vault_preview(ctx, &file);
                                        }
                                        ui.vertical(|ui| {
                                            if ui.add_enabled(file.uploaded, egui::Button::new(egui::RichText::new(&file.name).strong()).frame(false)).clicked() {
                                                self.open_vault_preview(ctx, &file);
                                            }
                                            ui.label(format!("{}  ·  {}", file.size_text(), if file.uploaded { "Ready" } else { "Uploading" }));
                                        });
                                        ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                                            if ui.add_enabled(file.uploaded, egui::Button::new("Preview")).clicked() { self.open_vault_preview(ctx, &file); }
                                            if ui.add_enabled(file.uploaded, egui::Button::new("Download")).clicked() { self.download_vault_file(&file); }
                                        });
                                    });
                                });
                                ui.add_space(3.0);
                            }
                        });
                    }
                }
                Page::ApiKeys => {
                    ui.heading("Manage API access");
                    ui.label("Keys are shown only once when created. Keep them private.");
                    ui.separator();
                    ui.group(|ui| {
                        ui.label("Create a new key");
                        ui.horizontal(|ui| { ui.label("Name"); ui.text_edit_singleline(&mut self.new_key_name); });
                        ui.horizontal(|ui| {
                            ui.checkbox(&mut self.new_key_read, "Read files");
                            ui.checkbox(&mut self.new_key_write, "Upload files");
                        });
                        ui.horizontal(|ui| { ui.label("Expires in days (blank = never)"); ui.text_edit_singleline(&mut self.new_key_days); });
                        ui.checkbox(&mut self.new_key_scope_all, "Allow this key to access all files and folders");
                        if !self.new_key_scope_all {
                            ui.label("Select allowed files:");
                            for file in &self.files {
                                let mut selected = self.new_key_file_ids.contains(&file.id);
                                if ui.checkbox(&mut selected, &file.name).changed() {
                                    if selected { self.new_key_file_ids.push(file.id.clone()); }
                                    else { self.new_key_file_ids.retain(|id| id != &file.id); }
                                }
                            }
                            ui.label("Select allowed folders:");
                            for folder in &self.folders {
                                let mut selected = self.new_key_folder_ids.contains(&folder.id);
                                if ui.checkbox(&mut selected, format!("📁 {}", folder.name)).changed() {
                                    if selected { self.new_key_folder_ids.push(folder.id.clone()); }
                                    else { self.new_key_folder_ids.retain(|id| id != &folder.id); }
                                }
                            }
                        }
                        if ui.add_enabled(!self.busy, egui::Button::new("Create API key")).clicked() { self.create_key(); }
                    });
                    if let Some(key) = self.created_key.clone() {
                        ui.group(|ui| {
                            ui.colored_label(egui::Color32::LIGHT_GREEN, "Copy this key now — it will not be displayed again.");
                            ui.monospace(&key);
                            if ui.button("Copy key").clicked() { ctx.copy_text(key.clone()); }
                            if ui.button("Dismiss").clicked() { self.created_key = None; }
                        });
                    }
                    ui.add_space(12.0);
                    ui.heading("Existing keys");
                    let mut rename: Option<(String, String)> = None;
                    let mut revoke: Option<String> = None;
                    let mut edit_access: Option<ApiKey> = None;
                    for key in &mut self.keys {
                        ui.horizontal(|ui| {
                            ui.add_enabled(!key.revoked, egui::TextEdit::singleline(&mut key.name).desired_width(180.0));
                            ui.label(key.permissions.join(", "));
                            if key.revoked { ui.colored_label(egui::Color32::GRAY, "Revoked"); }
                            else {
                                if ui.button("Rename").clicked() { rename = Some((key.id.clone(), key.name.clone())); }
                                if ui.button("Edit access").clicked() { edit_access = Some(key.clone()); }
                                if ui.button("Revoke").clicked() { revoke = Some(key.id.clone()); }
                            }
                        });
                    }
                    if let Some(key) = edit_access {
                        self.editing_key_id = Some(key.id);
                        self.edit_key_read = key.permissions.iter().any(|p| p == "files:read");
                        self.edit_key_write = key.permissions.iter().any(|p| p == "files:write");
                        self.edit_scope_all = key.scope_all;
                        self.edit_file_ids = key.file_ids;
                        self.edit_folder_ids = key.folder_ids;                    }
                    if self.editing_key_id.is_some() {
                        ui.separator();
                        ui.heading("Edit API key access");
                        ui.horizontal(|ui| {
                            ui.checkbox(&mut self.edit_key_read, "Read files");
                            ui.checkbox(&mut self.edit_key_write, "Upload files");
                        });
                        ui.checkbox(&mut self.edit_scope_all, "Allow access to all files and folders");
                        if !self.edit_scope_all {
                            ui.label("Allowed files:");
                            for file in &self.files {
                                let mut selected = self.edit_file_ids.contains(&file.id);
                                if ui.checkbox(&mut selected, &file.name).changed() {
                                    if selected { self.edit_file_ids.push(file.id.clone()); }
                                    else { self.edit_file_ids.retain(|id| id != &file.id); }
                                }
                            }
                            ui.label("Allowed folders:");
                            for folder in &self.folders {
                                let mut selected = self.edit_folder_ids.contains(&folder.id);
                                if ui.checkbox(&mut selected, format!("📁 {}", folder.name)).changed() {
                                    if selected { self.edit_folder_ids.push(folder.id.clone()); }
                                    else { self.edit_folder_ids.retain(|id| id != &folder.id); }
                                }
                            }
                        }
                        ui.horizontal(|ui| {
                            if ui.button("Save access").clicked() { self.save_key_access(); }
                            if ui.button("Cancel").clicked() { self.editing_key_id = None; }
                        });
                    }
                    if let Some((id, name)) = rename { self.rename_key(&id, &name); }
                    if let Some(id) = revoke { self.revoke_key(&id); }
                }
                Page::Settings => {
                    ui.heading("Application settings");
                    ui.label("API endpoint");
                    ui.monospace(API_BASE);
                    ui.separator();
                    ui.label("Account sign-in uses Firebase Authentication.");
                    ui.label("Remember me is enabled. Your refresh token is stored in Windows Credential Manager.");
                    ui.label("Virtual drive mounting will be added in a later build.");
                }
            }
            ui.add_space(12.0);
            ui.separator();
            ui.label(&self.status);
        });
    }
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