import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import {db, usingRemote} from './db.js';

// Works on the local file DB or on Turso (set TURSO_DATABASE_URL + TURSO_AUTH_TOKEN before running).
const a = (await db.execute('SELECT id,admin_id FROM admins LIMIT 1')).rows[0];
if (!a) { console.log('No admin yet. Start the server once first.'); process.exit(1); }
const pw = crypto.randomBytes(12).toString('base64url');
await db.batch([
  {sql: 'UPDATE admins SET hash=?,must_change=1 WHERE id=?', args: [bcrypt.hashSync(pw, 12), a.id]},
  {sql: 'DELETE FROM sessions', args: []},
], 'write');
console.log(`\nDB: ${usingRemote ? 'Turso' : 'local file'}\nAdmin ID: ${a.admin_id}\nNew password: ${pw}\n(You must change it after login.)\n`);
process.exit(0);