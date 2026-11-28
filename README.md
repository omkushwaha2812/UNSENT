# unsent. — The Unsent Department

## Run (local)
```
npm install
npm run build
npm start          # open http://localhost:3001
# or dev mode: npm run dev   # open http://localhost:5173
```
Local mode stores data in `./unsent.db` (a SQLite file, via libSQL). Node 22 (tested).
First start prints the Admin ID + password ONCE in the terminal. Admin: `/admin/login`
Reset password: `npm run reset-admin`
Optional env: `INSTAGRAM_URL=https://instagram.com/yourhandle`  `COOKIE_SECURE=true` (when served over HTTPS)  `SESSION_SECRET=...`  `DATA_DIR=...`

## Database
| Env vars | Where data lives |
|---|---|
| none | local file `unsent.db` (dev) |
| `TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN` | Turso (hosted libSQL) — survives restarts/redeploys, free tier available |

`npm run reset-admin` uses the same rules, so it can reset the admin password on Turso from your own machine (set the two env vars first).

## Deploy 100% free (Render + Turso)
Render's free plan has no persistent disk and sleeps after 15 min idle, so the database must live outside it (Turso).

1. **Turso**: create a database, then copy its URL (`libsql://…`) and create an auth token.
   CLI: `turso db create unsent` · `turso db show unsent --url` · `turso db tokens create unsent`
2. **Create the admin once, from your own machine** (so the password shows in your terminal, not Render logs):
   - PowerShell: `$env:TURSO_DATABASE_URL="libsql://…"; $env:TURSO_AUTH_TOKEN="…"; npm install; npm start`
   - Copy the printed Admin ID + password, then stop the server (Ctrl+C).
3. **Render** → New → Web Service → connect your GitHub repo:
   - Build: `npm install && npm run build`   Start: `npm start`   Instance type: **Free**
   - Env: `NODE_VERSION=22`, `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`, `SESSION_SECRET=<long random string>`, `COOKIE_SECURE=true`, `INSTAGRAM_URL=<optional>`
4. Open `https://<your-service>.onrender.com/admin/login`, log in with the ID/password from step 2, set a new password.

Notes: the first request after idle takes ~1 min (cold start). Set `SESSION_SECRET` — without it a secret file is written to Render's temporary disk and admin sessions reset on every restart.