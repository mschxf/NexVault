# NexVault Desktop

NexVault Desktop opens the NexVault workspace and adds Windows-native tools.

## Features
- NexVault account sign-in and hosted workspace
- Choose a local folder for automatic upload monitoring
- Windows notifications for sync successes and errors
- Open local files with their Windows default viewer
- CLI for listing, uploading, downloading, and initial folder uploads

## Folder sync
Sign in, open **Settings → Desktop sync**, and choose a folder. Existing files are uploaded when sync starts; new and changed files are uploaded privately to the root of your NexVault drive.

**This first version is upload-only.** It does not download remote changes, mirror folder structure, or delete cloud files when local files are deleted. Avoid selecting folders containing secrets or files you do not want uploaded. Do not select your entire user profile, Windows folder, or application folders. Sync runs while the desktop app is open. Use **File → Stop folder sync** to stop it.

## CLI
Requires Node.js 22 or newer. From PowerShell in the repository: change to the desktop folder, run npm install, then npm link. Set your API key with: $env:NEXVAULT_API_KEY = "nv_your_api_key". Commands: nexvault list; nexvault upload .\hello.txt; nexvault download FILE_ID .\downloaded-file.txt; nexvault sync .\MyFolder.

Create a restricted API key in NexVault **Settings → API Keys** and grant only the permissions needed. The CLI sync command performs a one-time upload; ongoing monitoring is provided by the desktop app.

## Build
From the desktop folder run npm install, then npm run dist. Outputs are written to desktop/release (NSIS installer and portable executable).

## Notes
The workspace requires an internet connection. Website updates appear without rebuilding Electron. Keep API keys private and never paste them into public logs or source code.