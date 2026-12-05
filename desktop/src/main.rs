#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use eframe::egui;
use reqwest::blocking::Client;
use serde::Deserialize;
use std::{fs, path::PathBuf};

const API_BASE: &str = "https://nexvault-mu5r.onrender.com";
const FIREBASE_API_KEY: &str = "AIzaSyCVsO9OcmEdr7ZwxUvUfie1TMotLMT08f0";

#[derive(Clone, Copy, PartialEq)]
enum Page { Files, Vault, ApiKeys, Settings }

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
}

impl CloudFile {
    fn size_text(&self) -> String {
        let n = self.size.as_u64().or_else(|| self.size.as_str().and_then(|s| s.parse().ok())).unwrap_or(0);
        if n < 1024 { format!("{n} B") }
        else if n < 1024 * 1024 { format!("{:.1} KB", n as f64 / 1024.0) }
        else if n < 1024 * 1024 * 1024 { format!("{:.1} MB", n as f64 / 1_048_576.0) }
        else { format!("{:.2} GB", n as f64 / 1_073_741_824.0) }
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
}
fn default_key_name() -> String { "Unnamed key".to_owned() }

#[derive(Deserialize)]
struct LoginResponse {
    #[serde(rename = "idToken")]
    id_token: String,
}

#[derive(Deserialize)]
struct FilesResponse { files: Vec<CloudFile> }
#[derive(Deserialize)]
struct KeysResponse { keys: Vec<ApiKey> }

struct NexVaultApp {
    client: Client,
    email: String,
    password: String,
    token: Option<String>,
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
    vault_password: String,
    vault_token: Option<String>,
    vault_files: Vec<CloudFile>,
    vault_setup_mode: bool,
}

impl Default for NexVaultApp {
    fn default() -> Self {
        Self {
            client: Client::new(),
            email: String::new(),
            password: String::new(),
            token: None,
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
            vault_password: String::new(),
            vault_token: None,
            vault_files: Vec::new(),
            vault_setup_mode: true,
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
                Ok(data) => { self.vault_files = data.files; self.status = format!("{} vault files loaded.", self.vault_files.len()); }
                Err(e) => self.status = format!("Could not read vault files: {e}"),
            },
            Ok(response) => { self.vault_token = None; self.status = Self::api_error(response); }
            Err(e) => self.status = format!("Network error: {e}"),
        }
    }

    fn upload_vault_file(&mut self) {
        let Some(path) = rfd::FileDialog::new().pick_file() else { return };
        let result = (|| -> Result<String, String> {
            let bytes = fs::read(&path).map_err(|e| format!("Could not read file: {e}"))?;
            let name = path.file_name().ok_or("Invalid file name")?.to_string_lossy().to_string();
            let mime = mime_from_name(&name);
            let metadata = self.vault_request(reqwest::Method::POST, "/api/v1/vault/uploads")
                .json(&serde_json::json!({ "name": name, "size": bytes.len(), "content_type": mime }))
                .send().map_err(|e| format!("Could not create vault upload: {e}"))?;
            if !metadata.status().is_success() { return Err(Self::api_error(metadata)); }
            let info: serde_json::Value = metadata.json().map_err(|e| format!("Invalid upload response: {e}"))?;
            let endpoint = info.get("upload_endpoint").and_then(|v| v.as_str()).ok_or("Upload endpoint missing")?;
            let upload = self.vault_request(reqwest::Method::PUT, endpoint)
                .header(reqwest::header::CONTENT_TYPE, mime)
                .header(reqwest::header::CONTENT_LENGTH, bytes.len().to_string())
                .body(bytes).send().map_err(|e| format!("Upload failed: {e}"))?;
            if !upload.status().is_success() { return Err(Self::api_error(upload)); }
            Ok("Vault upload complete.".into())
        })();
        self.status = result.unwrap_or_else(|e| e);
        self.refresh_vault();
    }

    fn download_vault_file(&mut self, file: &CloudFile) {
        let Some(path) = rfd::FileDialog::new().set_file_name(&file.name).save_file() else { return };
        match self.vault_request(reqwest::Method::GET, &format!("/api/v1/files/{}/download", file.id)).send() {
            Ok(response) if response.status().is_success() => match response.bytes() {
                Ok(bytes) => self.status = fs::write(&path, &bytes).map(|_| format!("Downloaded to {}", path.display())).unwrap_or_else(|e| format!("Could not save file: {e}")),
                Err(e) => self.status = format!("Download failed: {e}"),
            },
            Ok(response) => self.status = Self::api_error(response),
            Err(e) => self.status = format!("Network error: {e}"),
        }
    }

    fn sign_in(&mut self) {
        self.busy = true;
        self.status = "Signing in…".into();
        let result = self.client
            .post(format!("https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key={FIREBASE_API_KEY}"))
            .json(&serde_json::json!({
                "email": self.email,
                "password": self.password,
                "returnSecureToken": true
            }))
            .send();

        match result {
            Ok(response) if response.status().is_success() => {
                match response.json::<LoginResponse>() {
                    Ok(login) => {
                        self.token = Some(login.id_token);
                        self.check_vault_status();
                        self.password.clear();
                        self.status = "Signed in. Loading your cloud files…".into();
                        self.refresh_files();
                        self.refresh_keys();
                    }
                    Err(e) => self.status = format!("Could not read sign-in response: {e}"),
                }
            }
            Ok(response) => self.status = Self::api_error(response),
            Err(e) => self.status = format!("Network error: {e}"),
        }
        self.busy = false;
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
        let Some(path) = rfd::FileDialog::new().pick_file() else { return };
        self.busy = true;
        self.status = format!("Preparing upload: {}", path.file_name().unwrap_or_default().to_string_lossy());
        let result = self.upload_path(path);
        self.status = result.unwrap_or_else(|e| e);
        self.refresh_files();
        self.busy = false;
    }

    fn upload_path(&self, path: PathBuf) -> Result<String, String> {
        let bytes = fs::read(&path).map_err(|e| format!("Could not read file: {e}"))?;
        let name = path.file_name().ok_or("Invalid file name")?.to_string_lossy().to_string();
        let mime = mime_from_name(&name);
        let metadata = self.auth_request(reqwest::Method::POST, "/api/v1/uploads")
            .json(&serde_json::json!({
                "name": name,
                "size": bytes.len(),
                "content_type": mime,
                "is_public": false
            }))
            .send().map_err(|e| format!("Could not create upload: {e}"))?;
        if !metadata.status().is_success() { return Err(Self::api_error(metadata)); }
        let info: serde_json::Value = metadata.json().map_err(|e| format!("Invalid upload response: {e}"))?;
        let endpoint = info.get("upload_endpoint").and_then(|v| v.as_str()).ok_or("Upload endpoint missing")?;
        let upload = self.auth_request(reqwest::Method::PUT, endpoint)
            .header(reqwest::header::CONTENT_TYPE, mime)
            .header(reqwest::header::CONTENT_LENGTH, bytes.len().to_string())
            .body(bytes)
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
            Ok(response) if response.status().is_success() => match response.bytes() {
                Ok(bytes) => match fs::write(&path, &bytes) {
                    Ok(()) => self.status = format!("Downloaded to {}", path.display()),
                    Err(e) => self.status = format!("Could not save file: {e}"),
                },
                Err(e) => self.status = format!("Download failed: {e}"),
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

        let mut body = serde_json::json!({ "name": name, "permissions": permissions });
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

    fn revoke_key(&mut self, id: &str) {
        let response = self.auth_request(reqwest::Method::DELETE, &format!("/api/v1/keys/{id}")).send();
        match response {
            Ok(response) if response.status().is_success() => { self.status = "API key revoked.".into(); self.refresh_keys(); }
            Ok(response) => self.status = Self::api_error(response),
            Err(e) => self.status = format!("Network error: {e}"),
        }
    }
}

fn mime_from_name(name: &str) -> &'static str {
    match name.rsplit('.').next().unwrap_or("").to_ascii_lowercase().as_str() {
        "txt" => "text/plain", "json" => "application/json", "html" => "text/html",
        "png" => "image/png", "jpg" | "jpeg" => "image/jpeg", "gif" => "image/gif",
        "pdf" => "application/pdf", "zip" => "application/zip", "md" => "text/markdown",
        _ => "application/octet-stream",
    }
}

impl eframe::App for NexVaultApp {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        ctx.set_visuals(egui::Visuals::light());

        if self.token.is_none() {
            egui::CentralPanel::default().show(ctx, |ui| {
                ui.vertical_centered(|ui| {
                    ui.add_space(90.0);
                    ui.heading("NEXVAULT");
                    ui.label("Your files. Your cloud.");
                    ui.add_space(28.0);
                    ui.set_max_width(360.0);
                    ui.label("Email");
                    ui.text_edit_singleline(&mut self.email);
                    ui.add_space(8.0);
                    ui.label("Password");
                    ui.add(egui::TextEdit::singleline(&mut self.password).password(true));
                    ui.add_space(16.0);
                    if ui.add_enabled(!self.busy, egui::Button::new("Sign in").min_size([340.0, 38.0].into())).clicked() {
                        self.sign_in();
                    }
                    ui.add_space(12.0);
                    ui.label(&self.status);
                });
            });
            return;
        }

        egui::SidePanel::left("sidebar").resizable(false).default_width(190.0).show(ctx, |ui| {
            ui.add_space(16.0);
            ui.heading("NexVault");
            ui.label("MY CLOUD DRIVE");
            ui.add_space(30.0);
            if ui.button("＋  New upload").clicked() && self.page == Page::Files { self.upload_file(); }
            ui.add_space(10.0);
            if ui.selectable_label(self.page == Page::Files, "⌂  My Drive").clicked() { self.page = Page::Files; }
            if ui.selectable_label(self.page == Page::Vault, "▣  Personal Vault").clicked() { self.page = Page::Vault; }
            if ui.selectable_label(self.page == Page::ApiKeys, "⚿  API keys").clicked() { self.page = Page::ApiKeys; }
            if ui.selectable_label(self.page == Page::Settings, "⚙  Settings").clicked() { self.page = Page::Settings; }
            ui.with_layout(egui::Layout::bottom_up(egui::Align::LEFT), |ui| {
                if ui.button("Sign out").clicked() {
                    self.token = None; self.files.clear(); self.keys.clear(); self.password.clear(); self.vault_token = None; self.vault_files.clear();
                    self.status = "Signed out.".into();
                }
                ui.label("Connected to NexVault");
            });
        });

        egui::TopBottomPanel::top("topbar").show(ctx, |ui| {
            ui.horizontal(|ui| {
                ui.heading(match self.page { Page::Files => "My Drive", Page::Vault => "Personal Vault", Page::ApiKeys => "API keys", Page::Settings => "Settings" });
                ui.add_sized([260.0, 28.0], egui::TextEdit::singleline(&mut self.search).hint_text("Search in Drive"));
                ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                    if ui.button("Refresh").clicked() {
                        if self.page == Page::Files { self.refresh_files(); } else if self.page == Page::Vault { if self.vault_token.is_some() { self.refresh_vault(); } } else if self.page == Page::ApiKeys { self.refresh_keys(); }
                    }
                });
            });
        });

        egui::CentralPanel::default().show(ctx, |ui| {
            match self.page {
                Page::Files => {
                    ui.horizontal(|ui| {
                        ui.label("Files stored in your private NexVault bucket.");
                        if ui.add_enabled(!self.busy, egui::Button::new("＋ Upload file")).clicked() { self.upload_file(); }
                    });
                    ui.separator();
                    if self.files.is_empty() {
                        ui.add_space(30.0);
                        ui.vertical_centered(|ui| { ui.heading("No files yet"); ui.label("Upload a file to get started."); });
                    } else {
                        let search = self.search.to_lowercase();
                        let files = self.files.clone();
                        egui::ScrollArea::vertical().show(ui, |ui| {
                            egui::Grid::new("files_grid").striped(true).show(ui, |ui| {
                                ui.strong("Name"); ui.strong("Size"); ui.strong("Visibility"); ui.strong("Status"); ui.strong(""); ui.end_row();
                                for file in files.into_iter().filter(|f| f.name.to_lowercase().contains(&search)) {
                                    ui.label(&file.name);
                                    ui.label(file.size_text());
                                    ui.label(if file.is_public { "Public" } else { "Private" });
                                    ui.label(if file.uploaded { "Ready" } else { "Uploading" });
                                    if ui.add_enabled(file.uploaded && !self.busy, egui::Button::new("Download")).clicked() {
                                        self.download_file(&file);
                                    }
                                    ui.end_row();
                                }
                            });
                        });
                    }
                }
                Page::Vault => {
                    if self.vault_token.is_none() {
                        ui.add_space(35.0);
                        ui.vertical_centered(|ui| {
                            ui.heading("🔒  Personal Vault");
                            ui.label("A private area protected by a separate password.");
                            ui.add_space(14.0);
                            ui.set_max_width(360.0);
                            ui.add(egui::TextEdit::singleline(&mut self.vault_password).password(true).hint_text("Vault password"));
                            ui.add_space(8.0);
                            if ui.button(if self.vault_setup_mode { "Create Personal Vault" } else { "Unlock Vault" }).clicked() {
                                if self.vault_password.len() < 8 { self.status = "Use at least 8 characters.".into(); }
                                else { self.unlock_vault(); }
                            }
                            if ui.button(if self.vault_setup_mode { "I already have a vault — unlock" } else { "Set up a new vault" }).clicked() {
                                self.vault_setup_mode = !self.vault_setup_mode;
                            }
                        });
                    } else {
                        ui.horizontal(|ui| {
                            ui.label("Only visible while unlocked. Automatically locks after 15 minutes.");
                            if ui.button("＋ Add to vault").clicked() { self.upload_vault_file(); }
                            if ui.button("Lock now").clicked() { self.vault_token = None; self.vault_files.clear(); self.status = "Personal Vault locked.".into(); }
                        });
                        ui.separator();
                        let search = self.search.to_lowercase();
                        let files = self.vault_files.clone();
                        egui::Grid::new("vault_grid").striped(true).show(ui, |ui| {
                            ui.strong("Name"); ui.strong("Size"); ui.strong("Status"); ui.strong(""); ui.end_row();
                            for file in files.into_iter().filter(|f| f.name.to_lowercase().contains(&search)) {
                                ui.label(&file.name); ui.label(file.size_text()); ui.label(if file.uploaded { "Ready" } else { "Uploading" });
                                if ui.button("Download").clicked() { self.download_vault_file(&file); }
                                ui.end_row();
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
                    for key in &mut self.keys {
                        ui.horizontal(|ui| {
                            ui.add_enabled(!key.revoked, egui::TextEdit::singleline(&mut key.name).desired_width(180.0));
                            ui.label(key.permissions.join(", "));
                            if key.revoked { ui.colored_label(egui::Color32::GRAY, "Revoked"); }
                            else {
                                if ui.button("Rename").clicked() { rename = Some((key.id.clone(), key.name.clone())); }
                                if ui.button("Revoke").clicked() { revoke = Some(key.id.clone()); }
                            }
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
                    ui.label("Your Firebase session is kept in memory for this app session.");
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
            .with_inner_size([1100.0, 720.0])
            .with_min_inner_size([800.0, 540.0])
            .with_title("NexVault"),
        ..Default::default()
    };
    eframe::run_native("NexVault", options, Box::new(|_cc| Ok(Box::new(NexVaultApp::default()))))
}
