# NexVault Desktop (Electron)

The NexVault desktop app is built with Electron and uses the same NexVault workspace as the website.

## Features

- Native Windows desktop window and installer
- Uses the NexVault web workspace at https://nexvault.cc/app.html
- Sign in with the same NexVault account used on the website
- Reuses the website's file browser, uploads, previews, Personal Vault, API keys, sharing, and settings
- Google sign-in popups are supported
- External links open in the system browser
- Node.js integration is disabled in the workspace renderer for security

## Requirements

- Windows 10 or 11
- Node.js 22 or newer (for development/building)

## Run in development

From the repository root:

```powershell
cd desktop
npm install
npm start
```

## Build Windows installers

```powershell
cd desktop
npm install
npm run dist
```

Build outputs are written to `desktop/release`. The build produces an NSIS installer and a portable executable.

## Important

The desktop app currently loads the hosted NexVault workspace, so an internet connection is required. Website updates are reflected in the desktop app without rebuilding the Electron executable. Account authentication and file operations continue to use NexVault's existing hosted services.
