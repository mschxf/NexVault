# NexVault Desktop (Windows)

Native Rust desktop client for the NexVault API.

## Included in this first build

- Firebase email/password sign-in
- Cloud file listing
- Private file uploads and downloads
- API key creation, listing, renaming, and revocation
- Dark desktop interface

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
- The first version uploads files as private. Public sharing controls and a mounted virtual drive are planned for later versions.
- Uploads use the API's two-step protocol: create metadata, then PUT the exact raw bytes with Content-Length.
