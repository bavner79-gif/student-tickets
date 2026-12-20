// "Eilat Reichman" staff hours: a small stand-alone service (its own Render service and its own database).
// It shares no code path, login or data with the ticket site. The only external package is "pg".
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const hours = require('./hours');

const PORT = process.env.PORT || 3000;
const ON_RENDER = !!process.env.RENDER;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || (ON_RENDER ? '' : 'admin');
const ADMIN_NAME = process.env.ADMIN_NAME || 'מנהל';
const TOKEN_V = 1;
// without SESSION_SECRET, derive a stable key from the (secret) database URL, so logins survive a restart
const SECRET = process.env.SESSION_SECRET || (process.env.DATABASE_URL ? crypto.createHash('sha256').update('eilat-hours:' + process.env.DATABASE_URL).digest('hex') : crypto.randomBytes(32).toString('hex'));
const SESSION_HOURS = 14;
const PUBLIC = path.join(__dirname, 'public');

function send(res, status, body, headers = {}) {
  const isObj = typeof body === 'object' && !Buffer.isBuffer(body);
  res.writeHead(status, { 'X-Robots-Tag': 'noindex, nofollow', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY', ...(isObj ? { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } : {}), ...headers });
  res.end(isObj ? JSON.stringify(body) : body);
}
const json = (res, status, obj) => send(res, status, obj);
const redirect = (res, to) => send(res, 302, '', { Location: to });
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
function sendFile(res, file) {
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, 'Not found', { 'Content-Type': 'text/plain; charset=utf-8' });
    send(res, 200, buf, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  });
}
function readBody(req, limit = 10000) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(Object.assign(new Error('בקשה גדולה מדי'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(Object.assign(new Error('בקשה לא תקינה'), { status: 400 })); } });
    req.on('error', reject);
  });
}

/* ---------------- sessions (signed cookie) ---------------- */
const sign = p => crypto.createHmac('sha256', SECRET).update(p).digest('base64url');
function makeToken(role, station) {
  const p = Buffer.from(JSON.stringify({ v: TOKEN_V, role, station, exp: Date.now() + SESSION_HOURS * 3600e3 })).toString('base64url');
  return p + '.' + sign(p);
}
function session(req) {
  const m = /(?:^|;\s*)ehs=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return null;
  const [p, sig] = m[1].split('.');
  if (!p || !sig) return null;
  const good = sign(p);
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
  try { const s = JSON.parse(Buffer.from(p, 'base64url').toString()); return s.v === TOKEN_V && s.exp > Date.now() ? s : null; } catch { return null; }
}
const attempts = new Map();
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

async function api(req, res, url, s) {
  const route = req.method + ' ' + url.pathname;
  if (route === 'POST /api/login') {
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    const a = attempts.get(ip) || { n: 0, t: Date.now() };
    if (Date.now() - a.t > 10 * 60e3) { a.n = 0; a.t = Date.now(); }
    if (a.n >= 10) return json(res, 429, { error: 'יותר מדי ניסיונות. נסו שוב בעוד כמה דקות.' });
    const { password } = await readBody(req);
    const pw = String(password || '');
    let role = ADMIN_PASSWORD && same(pw, ADMIN_PASSWORD) ? 'admin' : null;
    const worker = role ? null : await hours.workerByCode(pw);
    if (worker) role = worker.role === 'supervisor' ? 'supervisor' : 'worker';
    if (!role) { a.n++; attempts.set(ip, a); return json(res, 401, { error: 'קוד או סיסמה שגויים' }); }
    attempts.delete(ip);
    const station = role === 'admin' ? ADMIN_NAME : worker.name;
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    res.setHeader('Set-Cookie', `ehs=${makeToken(role, station)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_HOURS * 3600}${secure}`);
    return json(res, 200, { role, station });
  }
  if (route === 'POST /api/logout') { res.setHeader('Set-Cookie', 'ehs=; Path=/; Max-Age=0'); return json(res, 200, { ok: true }); }
  if (!s) return json(res, 401, { error: 'יש להתחבר מחדש' });
  if (route === 'GET /api/me') return json(res, 200, { role: s.role, station: s.station });
  return json(res, 404, { error: 'לא נמצא' });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const s = session(req);
    if (url.pathname === '/api/hours' || url.pathname.startsWith('/api/hours/')) return await hours.api(req, res, url, s);
    if (url.pathname.startsWith('/api/')) return await api(req, res, url, s);
    if (url.pathname === '/healthz') return send(res, 200, 'ok', { 'Content-Type': 'text/plain' });
    if (url.pathname === '/robots.txt') return send(res, 200, 'User-agent: *\nDisallow: /\n', { 'Content-Type': 'text/plain' });
    if (url.pathname === '/static/style.css' || url.pathname === '/static/common.js') return sendFile(res, path.join(PUBLIC, path.basename(url.pathname)));
    if (url.pathname === '/login') return sendFile(res, path.join(__dirname, 'login.html'));
    if (url.pathname === '/hours') return s ? hours.page(res) : redirect(res, '/login');
    if (url.pathname === '/') return redirect(res, s ? '/hours' : '/login');
    return send(res, 404, 'Not found', { 'Content-Type': 'text/plain; charset=utf-8' });
  } catch (e) {
    if (!e.status) console.error(e);
    if (!res.headersSent) json(res, e.status || 500, { error: e.status ? e.message : 'שגיאה בשרת. נסו שוב.' });
  }
});

if (ON_RENDER && !process.env.DATABASE_URL) { console.error('DATABASE_URL is required on Render'); process.exit(1); }
if (!ADMIN_PASSWORD) console.warn('ADMIN_PASSWORD is not set: the manager cannot log in until it is set in Render.');
else if (ON_RENDER && ADMIN_PASSWORD.length < 10) console.warn('ADMIN_PASSWORD is short: use at least 10 characters.');
hours.init().then(() => server.listen(PORT, () => console.log(`Eilat hours on port ${PORT} (${process.env.DATABASE_URL ? 'postgres' : 'file'})`)))
  .catch(e => { console.error('Failed to start', e); process.exit(1); });
