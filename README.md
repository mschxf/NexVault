# NexVault

NexVault is a desktop file manager for keeping your files organized in one place. It brings everyday file management and API access together in a single app.

## What you can do

- **Manage your files** — browse your vault, create folders, and organize your uploads.
- **Find files quickly** — use search, timestamps, and starred files to get back to things you use often.
- **Upload files** — add files to your vault and track their progress in the upload queue.
- **Manage transfers** — monitor uploads and cancel the queue when needed.
- **Share files** — create and manage share links for files.
- **Use API keys** — create keys for apps and projects, choose read or write access, and limit a key to selected files or folders.
- **Review your storage** — see an overview of your files and storage usage.

## The desktop app

The main NexVault client is a Windows desktop application built with Rust. The goal is to make your cloud files feel like they're in a familiar file manager, without making you work through a complicated dashboard.

The interface includes a file and folder view, search, starred items, timestamps, upload progress, sharing tools, storage information, and API key management.

## API access

NexVault also provides an API for working with files from other applications and projects.

API keys can be configured with:
- Read access
- Write access
- Access to all files, or only selected files and folders

Keep API keys private. Only give a key the permissions its application actually needs.

## Project layout

- `desktop/` — Rust desktop application.
- `src/` — NexVault API source.
- `website/` — NexVault website.
- `schema.sql` — database schema.

## Development

### Desktop app

You need Rust and Cargo installed.

```powershell
cd desktop
cargo run
```

To build a release executable:

```powershell
cargo build --release
```

The executable is created at:

```text
desktop/target/release/nexvault-desktop.exe
```

### API

You need Node.js and npm installed. Copy `.env.example` to `.env`, fill in the required configuration, then install dependencies and start the development server:

```bash
npm install
npm run dev
```

Do not commit your `.env` file or publish API keys and other credentials.

## Status

NexVault is actively being developed. Features and setup steps may change as the app grows.
