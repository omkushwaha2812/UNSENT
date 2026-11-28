import {createClient} from '@libsql/client';
import path from 'path';
import fs from 'fs';

// Production (Render free): set TURSO_DATABASE_URL (libsql://...) + TURSO_AUTH_TOKEN -> data lives in Turso, survives restarts.
// Local dev: leave them unset -> uses a local SQLite file (./unsent.db, or $DATA_DIR/unsent.db).
const remote = process.env.TURSO_DATABASE_URL;
let url;
if (remote) {
  url = remote;
} else if (process.env.DATA_DIR) {
  fs.mkdirSync(process.env.DATA_DIR, {recursive: true});
  url = 'file:' + path.join(process.env.DATA_DIR, 'unsent.db').replace(/\\/g, '/');
} else {
  url = 'file:unsent.db';
}

export const db = createClient({url, authToken: process.env.TURSO_AUTH_TOKEN});
export const usingRemote = !!remote;