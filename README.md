# NexVault API (Render / Node.js / TypeScript)

This is the Render/Node conversion of the uploaded Cloudflare Worker API. It keeps Firebase ID-token authentication and NexVault API keys, replaces Cloudflare D1 with PostgreSQL, and replaces DigitalOcean Spaces presigned URLs with server-side Backblaze B2 streaming.

## Routes

- `GET /health` — health check.
- `GET /api/v1/account` — authenticated account details.
- `POST /api/v1/keys` — Firebase-authenticated API-key creation.
- `GET /api/v1/files` — list the authenticated user's files.
- `POST /api/v1/uploads` — create file metadata and return an upload endpoint.
- `PUT /api/v1/files/:id/content` — stream raw file bytes through this API to B2.
- `GET /api/v1/files/:id/download` — stream a private file through this API.
- `GET /api/v1/public/:id` — stream a file marked public; no login required.

All authenticated routes use `Authorization: Bearer <Firebase ID token or NexVault API key>`.

## Local setup

1. Install Node.js 22 or newer.
2. Copy `.env.example` to `.env` and fill in the values.
3. Create a PostgreSQL database and run `schema.sql` against it.
4. Run `npm install`.
5. Run `npm run dev`.
6. Check `http://localhost:3000/health`.

Never commit `.env` or share B2 application keys. Use a bucket-restricted Backblaze application key with read/write access to the NexVault bucket.

## Upload protocol

1. Send authenticated JSON to `POST /api/v1/uploads`:

   `{ "name": "hello.txt", "size": 12, "content_type": "text/plain", "is_public": false }`

2. The API returns `file_id` and `upload_endpoint`.
3. Send the exact raw file bytes using `PUT /api/v1/files/FILE_ID/content`, with the same Bearer token, `Content-Type` and exact `Content-Length`.
4. The API streams the request body to B2 and marks the file uploaded.

This initial implementation uses a single S3 PutObject operation, with a maximum file size of 5 GB. Multipart uploads for larger files are not implemented yet.

## Render deployment

- Create a Render **Web Service** from this repository.
- Runtime: Node.
- Build command: `npm install && npm run build`.
- Start command: `npm start`.
- Add all environment variables from `.env.example` in Render's Environment page.
- Set `NODE_ENV=production`.
- Set `DATABASE_URL` to your PostgreSQL connection string.
- Run `schema.sql` once against that PostgreSQL database before testing API routes.

Render supplies `PORT` automatically; the server reads it.

## Important differences from the Worker API

- Cloudflare D1 is replaced by PostgreSQL.
- DigitalOcean Spaces is replaced by Backblaze B2's S3-compatible endpoint.
- Firebase ID tokens are verified locally against Google's published signing keys and the configured Firebase project ID.
- Uploads and downloads are streamed through this server; no temporary B2 URLs are returned.
- The upload contract changes: create metadata first, then PUT the raw bytes to the returned endpoint. Update the Rust app to follow this two-step flow.

The server needs to stay online while transfers are in progress. Hosting request-size, duration, and bandwidth limits still apply; test large files before relying on this for production workloads.
