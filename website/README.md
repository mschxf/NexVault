# NexVault website

A responsive, static product/download website. It is kept in `website/` so it can be hosted independently from the Render API.

## Add the Windows installer download

1. Upload the finished NexVault Windows `.exe` to your NexVault account using the desktop app or API.
2. In NexVault, create a dedicated API key:
   - Name: `NexVault Website Download`
   - Permissions: `files:read` only
   - Turn OFF access to all files.
   - Select ONLY the installer `.exe` file.
   - Do not select any folders.
   - An expiry is recommended; rotate the key when it expires.
3. Copy the new key and the installer's file ID.
4. Open `website/config.js` and replace:
   - `PASTE_INSTALLER_FILE_ID_HERE`
   - `PASTE_SINGLE_FILE_READ_ONLY_API_KEY_HERE`
5. Commit and deploy the website.

The website makes a browser request to:

`GET https://nexvault-mu5r.onrender.com/api/v1/files/FILE_ID/download`

with the dedicated key in the Authorization header. The API streams the file from private B2 storage. No Backblaze credentials are exposed.

## Security

The website download key is visible to every visitor because browser JavaScript is public. This is intentional only because the key must be restricted to exactly one file and have `files:read` permission only. Never put a full-access key, account token, or write-enabled key in this file. The API must enforce the scope; do not rely on hiding the file ID.

## Logo

The temporary mark is `assets/nexvault-mark.svg`. Replace it with your final logo later and update the two image references in `index.html`. Keep the same filename to avoid editing the HTML.

## Hosting

This is a static website. You can deploy the contents of `website/` to Firebase Hosting, Netlify, or another static host. For Firebase Hosting, set the hosting public directory to `website`.
