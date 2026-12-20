// Staff work hours for "Eilat Reichman" (/hours). A separate service with its own database:
// it shares no data, code path or login with the ticket site or the year-opening party hours.
// Starts empty: no workers, no codes, no shifts. The first allowed date is set by the manager.
const fs = require('fs');
const path = require('path');

const DEFAULT_WORKERS = [];
const TZ = 'Asia/Jerusalem';

/* ---------------- time helpers (always Israel time, whatever the server's zone) ---------------- */
function nowIL() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date()).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}
const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(v || '') && !isNaN(Date.parse(v));
const isTime = v => /^([01]\d|2[0-3]):[0-5]\d$/.test(v || '');
const clean = (v, n) => String(v ?? '').trim().slice(0, n);

/* ---------------- storage ---------------- */
function pgStore(url) {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: url, max: 3, ssl: /localhost|127\.0\.0\.1/.test(url) ? false : { rejectUnauthorized: false } });
  const q = (t, p) => pool.query(t, p);
  const row = r => ({ id: String(r.id), worker: r.worker, date: r.work_date, start: r.start_t, end: r.end_t, note: r.note || '', manual: r.manual, edited: r.edited, createdBy: r.created_by || '', updatedAt: r.updated_at, approvedBy: r.approved_by || '', approvedAt: r.approved_at || null });
  return {
    async init() {
      await q(`CREATE TABLE IF NOT EXISTS eilat_hours_meta (key TEXT PRIMARY KEY, value JSONB)`);
      await q(`CREATE TABLE IF NOT EXISTS eilat_hours_shifts (
        id SERIAL PRIMARY KEY, worker TEXT NOT NULL, work_date TEXT NOT NULL, start_t TEXT NOT NULL, end_t TEXT,
        note TEXT, manual BOOLEAN NOT NULL DEFAULT false, edited BOOLEAN NOT NULL DEFAULT false, created_by TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
      // at most one open shift per worker (guards against double taps)
      await q(`CREATE UNIQUE INDEX IF NOT EXISTS eilat_hours_one_open ON eilat_hours_shifts(worker) WHERE end_t IS NULL`);
      await q(`ALTER TABLE eilat_hours_shifts ADD COLUMN IF NOT EXISTS approved_by TEXT`);
      await q(`ALTER TABLE eilat_hours_shifts ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ`);
      await q(`INSERT INTO eilat_hours_meta(key,value) VALUES('workers',$1) ON CONFLICT(key) DO NOTHING`, [JSON.stringify(DEFAULT_WORKERS)]);
    },
    async workers() { const r = await q(`SELECT value FROM eilat_hours_meta WHERE key='workers'`); return r.rows[0] ? r.rows[0].value : []; },
    async getMeta(k) { const r = await q(`SELECT value FROM eilat_hours_meta WHERE key=$1`, [k]); return r.rows[0] ? r.rows[0].value : null; },
    async setMeta(k, v) { await q(`INSERT INTO eilat_hours_meta(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`, [k, JSON.stringify(v)]); },
    async setWorkers(list) { await q(`INSERT INTO eilat_hours_meta(key,value) VALUES('workers',$1) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`, [JSON.stringify(list)]); },
    async list() { const r = await q(`SELECT * FROM eilat_hours_shifts ORDER BY work_date DESC, start_t DESC, id DESC`); return r.rows.map(row); },
    async open(worker) { const r = await q(`SELECT * FROM eilat_hours_shifts WHERE worker=$1 AND end_t IS NULL`, [worker]); return r.rows[0] ? row(r.rows[0]) : null; },
    async add(s) {
      try {
        const r = await q(`INSERT INTO eilat_hours_shifts(worker,work_date,start_t,end_t,note,manual,created_by) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
          [s.worker, s.date, s.start, s.end || null, s.note || '', !!s.manual, s.createdBy || '']);
        return row(r.rows[0]);
      } catch (e) { if (e.code === '23505') return null; throw e; }
    },
    async close(id, end) { const r = await q(`UPDATE eilat_hours_shifts SET end_t=$2, updated_at=now() WHERE id=$1 AND end_t IS NULL RETURNING *`, [id, end]); return r.rows[0] ? row(r.rows[0]) : null; },
    async update(id, s) {
      try {
        const r = await q(`UPDATE eilat_hours_shifts SET worker=$2, work_date=$3, start_t=$4, end_t=$5, note=$6, edited=true, approved_by=NULL, approved_at=NULL, updated_at=now() WHERE id=$1 RETURNING *`,
          [id, s.worker, s.date, s.start, s.end || null, s.note || '']);
        return r.rows[0] ? row(r.rows[0]) : null;
      } catch (e) { if (e.code === '23505') return 'open'; throw e; }
    },
    async remove(id) { await q(`DELETE FROM eilat_hours_shifts WHERE id=$1`, [id]); },
    async get(id) { const r = await q(`SELECT * FROM eilat_hours_shifts WHERE id=$1`, [id]); return r.rows[0] ? row(r.rows[0]) : null; },
    async approve(id, by) { const r = await q(`UPDATE eilat_hours_shifts SET approved_by=$2, approved_at=CASE WHEN $2::text IS NULL THEN NULL ELSE now() END WHERE id=$1 AND end_t IS NOT NULL RETURNING *`, [id, by]); return r.rows[0] ? row(r.rows[0]) : null; },
    async rename(from, to) { await q(`UPDATE eilat_hours_shifts SET worker=$2 WHERE worker=$1`, [from, to]); },
  };
}

function fileStore(file) {
  let db = { workers: DEFAULT_WORKERS, shifts: [], seq: 0, meta: {} };
  const save = () => fs.writeFileSync(file, JSON.stringify(db));
  const stamp = () => new Date().toISOString();
  return {
    async init() { fs.mkdirSync(path.dirname(file), { recursive: true }); if (fs.existsSync(file)) db = JSON.parse(fs.readFileSync(file, 'utf8')); },
    async workers() { return db.workers; },
    async getMeta(k) { return (db.meta || {})[k] ?? null; },
    async setMeta(k, v) { db.meta = { ...(db.meta || {}), [k]: v }; save(); },
    async setWorkers(list) { db.workers = list; save(); },
    async list() { return [...db.shifts].sort((a, b) => (b.date + b.start).localeCompare(a.date + a.start) || b.id - a.id); },
    async open(worker) { return db.shifts.find(s => s.worker === worker && !s.end) || null; },
    async add(s) {
      if (!s.end && db.shifts.some(x => x.worker === s.worker && !x.end)) return null;
      const r = { id: String(++db.seq), worker: s.worker, date: s.date, start: s.start, end: s.end || null, note: s.note || '', manual: !!s.manual, edited: false, createdBy: s.createdBy || '', updatedAt: stamp() };
      db.shifts.push(r); save(); return r;
    },
    async close(id, end) { const r = db.shifts.find(s => s.id === id && !s.end); if (!r) return null; r.end = end; r.updatedAt = stamp(); save(); return r; },
    async update(id, s) {
      const r = db.shifts.find(x => x.id === id); if (!r) return null;
      if (!s.end && db.shifts.some(x => x.id !== id && x.worker === s.worker && !x.end)) return 'open';
      Object.assign(r, { worker: s.worker, date: s.date, start: s.start, end: s.end || null, note: s.note || '', edited: true, approvedBy: '', approvedAt: null, updatedAt: stamp() }); save(); return r;
    },
    async remove(id) { db.shifts = db.shifts.filter(s => s.id !== id); save(); },
    async get(id) { return db.shifts.find(s => s.id === id) || null; },
    async approve(id, by) { const r = db.shifts.find(s => s.id === id && s.end); if (!r) return null; r.approvedBy = by || ''; r.approvedAt = by ? stamp() : null; save(); return r; },
    async rename(from, to) { db.shifts.forEach(s => { if (s.worker === from) s.worker = to; }); save(); },
  };
}

const store = process.env.DATABASE_URL ? pgStore(process.env.DATABASE_URL) : fileStore(path.join(process.env.DATA_DIR || path.join(__dirname, 'data'), 'eilat-hours.json'));
let ready = false;

/* ---------------- HTTP ---------------- */
function json(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'X-Robots-Tag': 'noindex', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function body(req, limit = 20000) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(Object.assign(new Error('בקשה גדולה מדי'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(Object.assign(new Error('בקשה לא תקינה'), { status: 400 })); } });
    req.on('error', reject);
  });
}

// The first date staff may report. Set by the manager on the page (or HOURS_START_DATE); until then reporting is closed.
async function startDate() { const v = await store.getMeta('startDate'); return isDate(v) ? v : isDate(process.env.HOURS_START_DATE) ? process.env.HOURS_START_DATE : ''; }
const dmyOf = d => d.split('-').reverse().join('.');

// Validates a full shift sent by the manager or a manual entry. Returns an error message or null.
function checkShift(s, workers, { allowOpen, START_DATE }) {
  if (!workers.includes(s.worker)) return 'יש לבחור עובד מהרשימה';
  if (!isDate(s.date)) return 'תאריך לא תקין';
  if (!START_DATE) return 'עדיין לא נקבע תאריך שממנו מותר לדווח. פנו למנהל.';
  if (s.date < START_DATE) return `אפשר לדווח רק מ-${dmyOf(START_DATE)} והלאה`;
  if (s.date > nowIL().date) return 'אי אפשר לדווח על תאריך עתידי';
  if (!isTime(s.start)) return 'שעת התחלה לא תקינה';
  if (s.end ? !isTime(s.end) : !allowOpen) return 'שעת סיום לא תקינה';
  if (s.end && s.end === s.start) return 'שעת הסיום זהה לשעת ההתחלה';
  return null;
}

// Workers are stored as [{name, code}] (older data: plain names). A code is the worker's personal login.
async function roster() {
  return (await store.workers()).map(w => typeof w === 'string' ? { name: w, code: '', role: 'worker' } : { name: String(w.name || ''), code: String(w.code || ''), role: w.role === 'supervisor' ? 'supervisor' : 'worker' }).filter(w => w.name);
}

// Personal codes can be seeded from the HOURS_CODES env var ("name:code;name:code") so they never live in git.
// A seeded code fills an empty slot only; codes the manager set on the page are never overwritten.
async function seedCodes() {
  const pairs = String(process.env.HOURS_CODES || '').split(/[;\n]/).map(x => x.trim()).filter(Boolean).map(x => {
    const i = x.lastIndexOf(':'); return { name: x.slice(0, i).trim(), code: x.slice(i + 1).trim() };
  }).filter(p => p.name && /^\d{4,8}$/.test(p.code));
  if (!pairs.length) return;
  const list = await roster(); let changed = false;
  for (const p of pairs) {
    if (list.some(x => x.code === p.code)) continue;
    const w = list.find(x => x.name === p.name);
    if (!w) { list.push(p); changed = true; } else if (!w.code) { w.code = p.code; changed = true; }
  }
  if (changed) await store.setWorkers(list);
}

// Used by the login: { name, role } for a personal code, or null. A "supervisor" (e.g. the shift manager)
// also adds hours for others, approves shifts and adds workers; deleting, the start date and roles stay with the manager.
async function workerByCode(code) {
  if (!ready || !/^\d{4,8}$/.test(code || '')) return null;
  const w = (await roster()).find(x => x.code && x.code === code);
  return w ? { name: w.name, role: w.role } : null;
}

async function api(req, res, url, s) {
  if (!s) return json(res, 401, { error: 'יש להתחבר מחדש' });
  if (!ready) return json(res, 503, { error: 'מערכת השעות עדיין עולה. נסו שוב בעוד רגע.' });
  const admin = s.role === 'admin', sup = s.role === 'supervisor', isWorker = s.role === 'worker';
  const staffMgr = admin || sup;   // sees everyone, reports for anyone, approves, adds workers
  if (!staffMgr && !isWorker) return json(res, 403, { error: 'עמוד השעות מיועד לעובדים עם קוד אישי ולמנהל. צאו והיכנסו עם הקוד האישי.' });
  const route = req.method + ' ' + url.pathname;
  const list = await roster();
  const workers = list.map(w => w.name);
  if ((isWorker || sup) && !list.some(w => w.name === s.station && (sup ? w.role === 'supervisor' : true))) return json(res, 403, { error: 'הקוד האישי או ההרשאה כבר לא פעילים. פנו למנהל.' });
  // A worker always reports for themselves; the manager picks the name.
  const who = b => isWorker ? s.station : clean(b.worker, 60);
  const START_DATE = await startDate();

  if (route === 'GET /api/hours') {
    const shifts = (await store.list()).filter(x => staffMgr || x.worker === s.station);
    return json(res, 200, { admin, sup, staffMgr, self: s.station, me: isWorker ? s.station : '', workers: staffMgr ? workers : [s.station], codes: staffMgr ? list.map(w => ({ name: w.name, code: w.code, role: w.role })) : undefined, startDate: START_DATE, now: nowIL(), shifts });
  }

  // Clock in / clock out with the server's clock (Israel time).
  if (route === 'POST /api/hours/clock') {
    const b = await body(req);
    const worker = who(b);
    if (!workers.includes(worker)) return json(res, 400, { error: 'יש לבחור עובד מהרשימה' });
    const now = nowIL();
    if (!START_DATE) return json(res, 409, { error: 'עדיין לא נקבע תאריך שממנו מותר לדווח. פנו למנהל.' });
    if (now.date < START_DATE) return json(res, 409, { error: `אפשר לדווח רק מ-${dmyOf(START_DATE)} והלאה` });
    const open = await store.open(worker);
    if (open) {
      if (b.action === 'in') return json(res, 409, { error: `${worker} כבר במשמרת מאז ${open.start}` });
      return json(res, 200, { action: 'out', shift: await store.close(open.id, now.time) });
    }
    if (b.action === 'out') return json(res, 409, { error: `${worker} לא במשמרת כרגע` });
    const shift = await store.add({ worker, date: now.date, start: now.time, createdBy: s.station || '' });
    if (!shift) return json(res, 409, { error: `${worker} כבר במשמרת` });
    return json(res, 200, { action: 'in', shift });
  }

  // A forgotten shift, added after the fact (marked "manual").
  if (route === 'POST /api/hours/manual') {
    const b = await body(req);
    const sh = { worker: who(b), date: clean(b.date, 10), start: clean(b.start, 5), end: clean(b.end, 5), note: clean(b.note, 200), manual: true, createdBy: s.station || '' };
    const err = checkShift(sh, workers, { allowOpen: false, START_DATE });
    if (err) return json(res, 400, { error: err });
    return json(res, 200, { shift: await store.add(sh) });
  }

  // ---- manager and supervisor ----
  if (!staffMgr) return json(res, 403, { error: 'הפעולה מותרת רק למנהל' });

  // Approve a finished shift (or take the approval back). A supervisor does not approve her own hours.
  let ma;
  if ((ma = /^\/api\/hours\/(\d+)\/approve$/.exec(url.pathname)) && req.method === 'POST') {
    const b = await body(req);
    const sh = await store.get(ma[1]);
    if (!sh) return json(res, 404, { error: 'המשמרת לא נמצאה' });
    if (!sh.end) return json(res, 409, { error: 'אפשר לאשר רק משמרת שהסתיימה' });
    if (sup && sh.worker === s.station) return json(res, 403, { error: 'את השעות שלך מאשר המנהל' });
    return json(res, 200, { shift: await store.approve(sh.id, b.approved === false ? null : s.station) });
  }

  // Save the worker list: [{name, code, from}]. "from" is the old name, so a rename carries the shifts along.
  if (route === 'PUT /api/hours/workers') {
    const b = await body(req);
    const rows = (Array.isArray(b.workers) ? b.workers : []).slice(0, 50).map(w => ({ name: clean(w && w.name, 60), code: clean(w && w.code, 8), from: clean(w && w.from, 60), role: clean(w && w.role, 12) }));
    if (rows.some(w => !w.name)) return json(res, 400, { error: 'לכל עובד צריך שם' });
    if (new Set(rows.map(w => w.name)).size !== rows.length) return json(res, 400, { error: 'יש שם שמופיע פעמיים' });
    if (rows.some(w => w.code && !/^\d{4,8}$/.test(w.code))) return json(res, 400, { error: 'קוד אישי צריך להיות 4 עד 8 ספרות' });
    const codes = rows.map(w => w.code).filter(Boolean);
    if (new Set(codes).size !== codes.length) return json(res, 400, { error: 'לשני עובדים יש אותו קוד' });
    // only the manager grants or removes the supervisor role; a supervisor's save keeps everyone's role as it was
    const roleOf = w => admin ? (w.role === 'supervisor' ? 'supervisor' : 'worker') : ((list.find(x => x.name === (w.from || w.name)) || {}).role || 'worker');
    if (sup) {
      // a supervisor may not remove or rename another supervisor (or herself), nor change their code
      for (const x of list.filter(x => x.role === 'supervisor')) {
        const r = rows.find(w => (w.from || w.name) === x.name);
        if (!r || r.name !== x.name || r.code !== x.code) return json(res, 403, { error: 'שינוי של בעלי הרשאת אחראית רק דרך המנהל' });
      }
    }
    for (const w of rows) if (w.from && w.from !== w.name && workers.includes(w.from)) await store.rename(w.from, w.name);
    const out = rows.map(w => ({ name: w.name, code: w.code, role: roleOf(w) }));
    await store.setWorkers(out);
    return json(res, 200, { workers: out });
  }

  // ---- manager only ----
  if (!admin && (route === 'PUT /api/hours/start-date' || req.method === 'DELETE' || req.method === 'PUT' && /^\/api\/hours\/\d+$/.test(url.pathname))) return json(res, 403, { error: 'הפעולה מותרת רק למנהל' });

  // The first date staff may report from
  if (route === 'PUT /api/hours/start-date') {
    const b = await body(req);
    const d = clean(b.date, 10);
    if (!isDate(d)) return json(res, 400, { error: 'תאריך לא תקין' });
    await store.setMeta('startDate', d);
    return json(res, 200, { startDate: d });
  }

  let m;
  if ((m = /^\/api\/hours\/(\d+)$/.exec(url.pathname))) {
    const id = m[1];
    if (req.method === 'DELETE') { await store.remove(id); return json(res, 200, { ok: true }); }
    if (req.method === 'PUT') {
      const b = await body(req);
      const sh = { worker: clean(b.worker, 60), date: clean(b.date, 10), start: clean(b.start, 5), end: clean(b.end, 5), note: clean(b.note, 200) };
      // the manager may keep a name that was since removed from the list, on an old shift
      const err = checkShift(sh, sh.worker ? workers.concat(sh.worker) : workers, { allowOpen: true, START_DATE });
      if (err) return json(res, 400, { error: err });
      const r = await store.update(id, sh);
      if (r === 'open') return json(res, 409, { error: `ל${sh.worker} כבר יש משמרת פתוחה. צריך שעת סיום.` });
      if (!r) return json(res, 404, { error: 'המשמרת לא נמצאה' });
      return json(res, 200, { shift: r });
    }
  }
  return json(res, 404, { error: 'לא נמצא' });
}

function page(res) {
  // The Render build moves known pages into public/; this one may sit at the root or in public/.
  const f = [path.join(__dirname, 'hours.html'), path.join(__dirname, 'public', 'hours.html')].find(p => fs.existsSync(p));
  if (!f) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Not found'); }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Robots-Tag': 'noindex' });
  fs.createReadStream(f).pipe(res);
}

module.exports = {
  init: () => store.init().then(seedCodes).then(() => { ready = true; console.log('Hours module ready'); }),
  api, page, workerByCode,
  _test: { nowIL, checkShift, store },
};
