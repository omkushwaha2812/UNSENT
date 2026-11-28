import express from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import session from 'express-session';
import bcrypt from 'bcryptjs';
import {z} from 'zod';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import {fileURLToPath} from 'url';
import {db, usingRemote} from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const DATA = process.env.DATA_DIR || ROOT;

// ---- db helpers (libSQL is async; rows are copied to plain objects so res.json works)
const q = (sql, args = []) => db.execute({sql, args});
const all = async (sql, args) => (await q(sql, args)).rows.map(r => ({...r}));
const one = async (sql, args) => (await all(sql, args))[0];
const tx = stmts => db.batch(stmts.map(([sql, args = []]) => ({sql, args})), 'write'); // atomic
const h = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);   // express 4 async errors -> error handler

// ---- schema (idempotent; also compatible with an existing unsent.db made by the old node:sqlite version)
await db.batch([
  `CREATE TABLE IF NOT EXISTS letters(id INTEGER PRIMARY KEY AUTOINCREMENT,archive_id TEXT NOT NULL UNIQUE,department TEXT NOT NULL,title TEXT,recipient TEXT,body TEXT NOT NULL,mood TEXT,publish_consent INTEGER NOT NULL DEFAULT 0,is_read INTEGER NOT NULL DEFAULT 0,shortlisted INTEGER NOT NULL DEFAULT 0,rejected INTEGER NOT NULL DEFAULT 0,published INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  `CREATE TABLE IF NOT EXISTS public_letters(archive_id TEXT PRIMARY KEY REFERENCES letters(archive_id) ON DELETE CASCADE,department TEXT NOT NULL,title TEXT,body TEXT NOT NULL,published_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  `CREATE TABLE IF NOT EXISTS admins(id INTEGER PRIMARY KEY,admin_id TEXT UNIQUE NOT NULL,hash TEXT NOT NULL,must_change INTEGER NOT NULL DEFAULT 1)`,
  `CREATE TABLE IF NOT EXISTS questions(id INTEGER PRIMARY KEY AUTOINCREMENT,text TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  `CREATE TABLE IF NOT EXISTS sessions(sid TEXT PRIMARY KEY,sess TEXT NOT NULL,expires INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_letters_created ON letters(created_at)`,
], 'write');

await q('INSERT INTO questions(text,active) SELECT ?,1 WHERE NOT EXISTS(SELECT 1 FROM questions)', ['What is something you wish you had said when you still had the chance?']);

{ // first-time admin (atomic: only one process can create it; password is printed only by the process that did)
  const id = 'UD-' + crypto.randomBytes(3).toString('hex').toUpperCase(), pw = crypto.randomBytes(12).toString('base64url');
  const r = await q('INSERT INTO admins(admin_id,hash) SELECT ?,? WHERE NOT EXISTS(SELECT 1 FROM admins)', [id, bcrypt.hashSync(pw, 12)]);
  if (r.rowsAffected) console.log(`\n=========== FIRST-TIME ADMIN SETUP (shown once) ===========\n Admin ID : ${id}\n Password : ${pw}\n You must change this password after first login.\n ==========================================================\n`);
}

const DEPTS = ['almost-us', 'people-we-lost', 'dear-home', 'dear-myself', 'to-a-stranger', 'behind-closed-doors', 'the-good-things', 'the-last-goodbye'];
const MOODS = ['Nostalgic', 'Grateful', 'Heartbroken', 'Hopeful', 'Confused', 'Relieved', 'Bittersweet', 'Uncertain'];

class Store extends session.Store {
  get(sid, cb) { q('SELECT sess FROM sessions WHERE sid=? AND expires>?', [sid, Date.now()]).then(r => cb(null, r.rows[0] ? JSON.parse(r.rows[0].sess) : null), e => cb(e)); }
  set(sid, data, cb) { q('INSERT OR REPLACE INTO sessions(sid,sess,expires) VALUES(?,?,?)', [sid, JSON.stringify(data), Date.now() + 7 * 864e5]).then(() => cb && cb(), e => cb && cb(e)); }
  destroy(sid, cb) { q('DELETE FROM sessions WHERE sid=?', [sid]).then(() => cb && cb(), e => cb && cb(e)); }
}
setInterval(() => q('DELETE FROM sessions WHERE expires<?', [Date.now()]).catch(() => {}), 36e5).unref();

const sessionSecret = process.env.SESSION_SECRET || (() => { // prefer SESSION_SECRET env (required on Render free: its disk is wiped on restart)
  const f = path.join(DATA, '.session-secret');
  if (!fs.existsSync(f)) fs.writeFileSync(f, crypto.randomBytes(32).toString('hex'), {mode: 0o600});
  return fs.readFileSync(f, 'utf8');
})();

const app = express(); app.set('trust proxy', 1);
app.use(helmet({contentSecurityPolicy: {directives: {defaultSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'], fontSrc: ["'self'", 'https://fonts.gstatic.com'], imgSrc: ["'self'", 'data:', 'blob:'], scriptSrc: ["'self'"], connectSrc: ["'self'"], upgradeInsecureRequests: null}}}));
app.use(express.json({limit: '50kb'}));
app.use(session({name: 'unsent.sid', secret: sessionSecret, resave: false, saveUninitialized: false, store: new Store(),
  cookie: {httpOnly: true, sameSite: 'lax', secure: process.env.COOKIE_SECURE === 'true', maxAge: 7 * 864e5}}));
const api = express.Router(); app.use('/api', api);
const E = (res, c, m) => res.status(c).json({error: m});
const submitLimit = rateLimit({windowMs: 6e5, limit: 10, standardHeaders: true, message: {error: 'Too many letters in a short time. Please try again later.'}});
const loginLimit = rateLimit({windowMs: 9e5, limit: 8, message: {error: 'Too many attempts. Try again later.'}});
const newId = () => `UNS-${new Date().getFullYear()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

api.get('/config', (q_, r) => r.json({instagram: process.env.INSTAGRAM_URL || null}));
api.get('/question', h(async (_, r) => { const x = await one('SELECT id,text FROM questions WHERE active=1 ORDER BY id DESC LIMIT 1'); r.json(x || {id: 0, text: ''}); }));

const Letter = z.object({department: z.enum(DEPTS), title: z.string().trim().max(120).optional(), recipient: z.string().trim().max(80).optional(), body: z.string().trim().min(20).max(3000), mood: z.enum(MOODS).optional().or(z.literal('')), publish: z.boolean(), agree: z.literal(true)});
api.post('/letters', submitLimit, h(async (req, res) => {
  const p = Letter.safeParse(req.body); if (!p.success) return E(res, 400, 'Please check your letter: ' + p.error.issues[0].message);
  const d = p.data;
  for (let i = 0; i < 6; i++) {
    try {
      const archiveId = newId();
      await q('INSERT INTO letters(archive_id,department,title,recipient,body,mood,publish_consent) VALUES(?,?,?,?,?,?,?)', [archiveId, d.department, d.title || null, d.recipient || null, d.body, d.mood || null, d.publish ? 1 : 0]);
      return res.status(201).json({archiveId, department: d.department, publish: d.publish, createdAt: new Date().toISOString()});
    } catch (e) { if (!/constraint|unique/i.test(String(e.message))) break; }
  }
  E(res, 500, 'Could not save your letter. Please try again.');
}));

api.get('/archive', h(async (req, res) => {
  const dept = DEPTS.includes(req.query.dept) ? req.query.dept : null, s = String(req.query.q || '').slice(0, 80), dir = req.query.sort === 'asc' ? 'ASC' : 'DESC', lim = Math.min(+req.query.limit || 9, 12), off = Math.max(+req.query.offset || 0, 0);
  const w = ['1=1'], a = []; if (dept) { w.push('department=?'); a.push(dept); } if (s) { w.push('(title LIKE ? OR body LIKE ?)'); a.push(`%${s}%`, `%${s}%`); }
  const total = (await one(`SELECT COUNT(*) c FROM public_letters WHERE ${w.join(' AND ')}`, a)).c;
  const items = await all(`SELECT archive_id,department,title,substr(body,1,240) excerpt,length(body)>240 truncated,published_at FROM public_letters WHERE ${w.join(' AND ')} ORDER BY published_at ${dir} LIMIT ? OFFSET ?`, [...a, lim, off]);
  res.json({items, total});
}));
api.get('/archive/:id', h(async (req, res) => {
  const x = await one('SELECT archive_id,department,title,body,published_at FROM public_letters WHERE archive_id=?', [req.params.id]);
  x ? res.json(x) : E(res, 404, 'Letter not found');
}));

// ---- admin
const A = express.Router(); api.use('/admin', A);
A.post('/login', loginLimit, h(async (req, res) => {
  const a = await one('SELECT * FROM admins WHERE admin_id=?', [String(req.body.adminId || '').trim()]);
  const ok = bcrypt.compareSync(String(req.body.password || ''), a ? a.hash : '$2b$12$invalidinvalidinvalidinvalidinvalidinvalidinvalidinvalidi');
  if (!a || !ok) return E(res, 401, 'Invalid Admin ID or password.');
  req.session.regenerate(() => { req.session.adminId = a.id; res.json({mustChange: !!a.must_change}); });
}));
const guard = h(async (req, res, next) => {
  const a = req.session.adminId && await one('SELECT id,admin_id,must_change FROM admins WHERE id=?', [req.session.adminId]);
  if (!a) return E(res, 401, 'Unauthorized'); req.admin = a; next();
});
A.post('/logout', (q_, r) => q_.session.destroy(() => { r.clearCookie('unsent.sid'); r.json({ok: true}); }));
A.get('/me', guard, (q_, r) => r.json({adminId: q_.admin.admin_id, mustChange: !!q_.admin.must_change}));
A.post('/password', guard, h(async (req, res) => {
  const p = z.object({current: z.string(), next: z.string().min(10).max(100)}).safeParse(req.body); if (!p.success) return E(res, 400, 'New password must be at least 10 characters.');
  const a = await one('SELECT hash FROM admins WHERE id=?', [req.admin.id]); if (!bcrypt.compareSync(p.data.current, a.hash)) return E(res, 400, 'Current password is incorrect.');
  await q('UPDATE admins SET hash=?,must_change=0 WHERE id=?', [bcrypt.hashSync(p.data.next, 12), req.admin.id]); res.json({ok: true});
}));
const gate = (q_, r, n) => q_.admin.must_change ? E(r, 403, 'Change your password first.') : n();
A.use(guard, gate);

A.get('/stats', h(async (_, r) => {
  const c = async s => (await one(`SELECT COUNT(*) c FROM letters WHERE ${s}`)).c;
  const [total, today, unread, shortlisted, consent, published, byDept, rows] = await Promise.all([
    c('1=1'), c("date(created_at)=date('now')"), c('is_read=0'), c('shortlisted=1'), c('publish_consent=1'), c('published=1'),
    all('SELECT department d,COUNT(*) n FROM letters GROUP BY department ORDER BY n DESC'),
    all("SELECT date(created_at) d,COUNT(*) n FROM letters WHERE created_at>=datetime('now','-6 days','start of day') GROUP BY d"),
  ]);
  const m = Object.fromEntries(rows.map(x => [x.d, x.n]));
  const trend = [...Array(7)].map((_, i) => { const d = new Date(Date.now() - (6 - i) * 864e5).toISOString().slice(0, 10); return {day: d.slice(5), n: m[d] || 0}; });
  r.json({total, today, unread, shortlisted, consent, published, top: byDept[0]?.d || null, byDept, trend});
}));
A.get('/letters', h(async (req, res) => {
  const w = ['1=1'], a = [], f = req.query.filter;
  if (f === 'unread') w.push('is_read=0'); if (f === 'shortlisted') w.push('shortlisted=1'); if (f === 'published') w.push('published=1'); if (f === 'rejected') w.push('rejected=1');
  if (DEPTS.includes(req.query.dept)) { w.push('department=?'); a.push(req.query.dept); }
  const s = String(req.query.q || '').slice(0, 80); if (s) { w.push('(archive_id LIKE ? OR title LIKE ? OR body LIKE ?)'); a.push(`%${s}%`, `%${s}%`, `%${s}%`); }
  res.json(await all(`SELECT * FROM letters WHERE ${w.join(' AND ')} ORDER BY created_at DESC LIMIT 300`, a));
}));
A.patch('/letters/:id', h(async (req, res) => {
  const p = z.object({is_read: z.boolean().optional(), shortlisted: z.boolean().optional(), rejected: z.boolean().optional()}).safeParse(req.body); if (!p.success) return E(res, 400, 'Bad request');
  const e = Object.entries(p.data); // keys come from the zod whitelist above, never from raw input
  if (e.length) await tx(e.map(([k, val]) => [`UPDATE letters SET ${k}=? WHERE id=?`, [val ? 1 : 0, req.params.id]]));
  res.json({ok: true});
}));
A.post('/letters/:id/publish', h(async (req, res) => {
  const l = await one('SELECT * FROM letters WHERE id=?', [req.params.id]); if (!l) return E(res, 404, 'Not found'); if (!l.publish_consent) return E(res, 400, 'This author did not consent to publication.');
  const p = z.object({title: z.string().trim().max(120).optional(), body: z.string().trim().min(20).max(3000)}).safeParse(req.body); if (!p.success) return E(res, 400, 'Public text must be 20–3000 characters.');
  await tx([
    ['INSERT INTO public_letters(archive_id,department,title,body) VALUES(?,?,?,?) ON CONFLICT(archive_id) DO UPDATE SET title=excluded.title,body=excluded.body', [l.archive_id, l.department, p.data.title || null, p.data.body]],
    ['UPDATE letters SET published=1,rejected=0 WHERE id=?', [l.id]],
  ]);
  res.json({ok: true});
}));
A.post('/letters/:id/unpublish', h(async (req, res) => {
  const l = await one('SELECT archive_id FROM letters WHERE id=?', [req.params.id]); if (!l) return E(res, 404, 'Not found');
  await tx([['DELETE FROM public_letters WHERE archive_id=?', [l.archive_id]], ['UPDATE letters SET published=0 WHERE archive_id=?', [l.archive_id]]]);
  res.json({ok: true});
}));
A.delete('/letters/:id', h(async (req, res) => {
  const l = await one('SELECT archive_id FROM letters WHERE id=?', [req.params.id]); if (!l) return E(res, 404, 'Not found');
  await tx([['DELETE FROM public_letters WHERE archive_id=?', [l.archive_id]], ['DELETE FROM letters WHERE id=?', [req.params.id]]]);
  res.json({ok: true});
}));
A.get('/questions', h(async (_, r) => r.json(await all('SELECT * FROM questions ORDER BY id DESC'))));
A.post('/questions', h(async (req, res) => {
  const p = z.object({text: z.string().trim().min(10).max(220)}).safeParse(req.body); if (!p.success) return E(res, 400, 'Question must be 10–220 characters.');
  await tx([['UPDATE questions SET active=0'], ['INSERT INTO questions(text,active) VALUES(?,1)', [p.data.text]]]); res.json({ok: true});
}));
A.post('/questions/:id/activate', h(async (req, res) => {
  await tx([['UPDATE questions SET active=0'], ['UPDATE questions SET active=1 WHERE id=?', [req.params.id]]]); res.json({ok: true});
}));

api.use((q_, r) => E(r, 404, 'Not found'));
const dist = path.join(ROOT, 'dist'); if (fs.existsSync(dist)) { app.use(express.static(dist)); app.get('*', (q_, r) => r.sendFile(path.join(dist, 'index.html'))); }
app.use((err, q_, r, n) => { console.error(err); E(r, 500, 'Something went wrong.'); });
const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`unsent. API on http://localhost:${PORT}` + (fs.existsSync(dist) ? ' (serving built site)' : ' (dev: open http://localhost:5173)') + (usingRemote ? ' [db: Turso]' : ' [db: local file]')));