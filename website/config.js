/*
 * NexVault website download configuration.
 *
 * Create a dedicated API key in NexVault:
 *   Name: NexVault Website Download
 *   Permissions: files:read ONLY
 *   Access scope: selected files ONLY
 *   Selected files: the Windows installer .exe ONLY
 *
 * Paste that key and the installer's file ID below.
 * This key is intentionally public in the website bundle. It MUST remain
 * read-only and scoped to this one installer file. Never use an account key,
 * an unrestricted API key, or a key with files:write permission here.
 */
window.NEXVAULT_CONFIG = {
  apiBase: "https://nexvault-mu5r.onrender.com",
  installerFileId: "PASTE_INSTALLER_FILE_ID_HERE",
  publicDownloadKey: "PASTE_SINGLE_FILE_READ_ONLY_API_KEY_HERE",
  installerName: "NexVault-Setup.exe"
};