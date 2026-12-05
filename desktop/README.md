# NexVault Desktop (Windows)

Native Rust desktop client for the NexVault API.

## Included in this first build

- Firebase email/password sign-in
- Cloud file listing
- Private file uploads and downloads
- API key creation, listing, renaming, and revocation
- Google Drive-inspired light interface with sidebar and file search
- Password-protected Personal Vault with 15-minute unlock sessions and a dedicated full-workspace view
- Background sign-in so authentication and initial loading do not freeze the window
- Folder creation and folder-based file organization
- In-app text editor for common text formats (`.txt`, `.md`, `.json`, `.html`, `.css`, `.js`, `.ts`, `.rs`, `.toml`, `.xml`, `.csv`, `.yml`, `.yaml`)
- API keys restricted to selected files and folders, enforced by the backend
- No file-delete action or file-deletion API; stored objects are retained
- Storage overview with total file count, used bytes, public/private counts, largest files, and recent uploads
- Multi-file upload queue with background uploads, byte-level progress, drag-and-drop, and retry for failed uploads
- Shareable links with optional password, expiration, download limit, and revocation
- In-app text and image previews; PDFs, audio, and video can be opened with the Windows default application
- API-key activity history showing endpoint, HTTP method, response status, key name, and timestamp
- Starred files and folders for quick access

The app talks to the NexVault API at `https://nexvault-mu5r.onrender.com`. File bytes are sent through the API; Backblaze credentials are never placed in the desktop app.

## Requirements

- Windows 10 or 11
- Rust stable (install from https://rustup.rs)
- Microsoft C++ Build Tools (Visual Studio Build Tools, Desktop development with C++)

## Run from PowerShell

From the repository folder:

```powershell
cd desktop
cargo run
```

## Build the Windows executable

```powershell
cd desktop
cargo build --release
```

The executable will be:

```
desktop\target\release\nexvault-desktop.exe
```

## Notes

- Firebase credentials are entered into the sign-in form. The password is cleared after login; the ID token remains in memory only and is not written to disk.
- API keys are only displayed immediately after creation. Copy the key and store it securely.
- The Personal Vault uses a separate password (minimum 8 characters). The server stores a salted scrypt password hash, never the plaintext password. Vault unlock tokens expire after 15 minutes.
- Apply `migrations/002_personal_vault.sql`, `migrations/003_folders_and_key_scopes.sql`, and `migrations/004_sharing_dashboard_activity_stars.sql` to the Render PostgreSQL database before using the Personal Vault, folders, sharing, API activity, or starred items.
- Uploads use the API's two-step protocol: create metadata, then PUT the exact raw bytes with Content-Length.

- Text editor saves replace the existing object's current content; Backblaze bucket versioning may retain older object versions according to bucket lifecycle settings.
- API keys default to access to all files for compatibility. Select specific files/folders when creating a restricted key. A restricted key can upload new files only into a folder explicitly included in its scope.

- Upload manager supports multi-file selection, drag-and-drop, background uploads, byte-level progress, and retrying failed items. Pause/resume is planned for a later update.
- Text and common image formats are previewed inside NexVault. PDF/audio/video files are downloaded to a temporary file and opened with the Windows default application.
- API activity records request metadata only. It does not store authorization headers, API key values, or request bodies.
