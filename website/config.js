/*
 * NexVault website download configuration.
 *
 * This dedicated key is intentionally public in the website bundle.
 * It must remain read-only and scoped to the Windows installer file ONLY.
 * Never use an account key or an unrestricted API key here.
 */
window.NEXVAULT_CONFIG = {
  apiBase: "https://nexvault-mu5r.onrender.com",
  installerFileId: "PASTE_INSTALLER_FILE_ID_HERE",
  publicDownloadKey: "nv_644660785b444d7eae12cad8aa5f476c3efcf46cff524ee299327cb226e28512",
  installerName: "NexVault-Setup.exe",
  // Add the Firebase Console Web App config here to enable browser sign-in.
  firebase: {
    apiKey: "AIzaSyCVsO9OcmEdr7ZwxUvUfie1TMotLMT08f0",
    authDomain: "nexvault-88765.firebaseapp.com",
    projectId: "nexvault-88765",
    storageBucket: "nexvault-88765.firebasestorage.app",
    messagingSenderId: "732940924550",
    appId: "1:732940924550:web:788e0616202140b990c307",
    measurementId: "G-H2QQ4FDQEE"
  }
};