import { NOTIFY_SCHEMA, mailAction, mailInvite, pushAction, signedDownload } from './notify.js';
/* Портал ВЛНК — сервер на Cloudflare Workers.
   Дані — у базі D1 (таблиця rows: один рядок порталу = один запис JSON), файли — у сховищі R2.
   Вхід: працівники — через Google (Gmail), відповідальні від замовника — через Microsoft 365 (@tsoua.com).
   Пускає лише тих, чия адреса записана в «Персоналі» (email або корпоративна пошта); роль — з картки.
   Відповіді ті самі, що в Apps Script, тож інтерфейс порталу майже не змінюється. */

const API_VER = 'cf-1.2.2';
const ROLES = ['керівник', 'працівник', 'відвідувач'];
/** Що бачить відповідальний від замовника: обʼєкти (з телефонами замовника), завдання, склад бригад, звіти, протоколи НК. */
const VISITOR_READ = ['Обʼєкти', 'Завдання', 'Бригади', 'Звіти', 'Протоколи', 'Персонал'];
/** Поля «Персоналу», які бачить відповідальний від замовника (склад бригад), — без особистих даних. */
const VISITOR_PERSON_FIELDS = ['id', 'pib', 'posada', 'role', 'brigade', 'deleted', 'updatedAt'];
const PAGE = 2000;                 // рядків за одну відповідь синхронізації
const MAX_ROW = 1900000;           // обмеження D1 на розмір рядка (2 МБ)
const MAX_FILE = 60 * 1024 * 1024; // 60 МБ на файл
const SESSION_DAYS = 120;
/** Теки сховища для документів, сформованих порталом, і шаблонів документів (доступ — керівник і працівники). */
const GEN_DIRS = ['Звіти для замовника', 'Списання ПММ', 'Вимоги на матеріали', 'Шаблони документів', 'Документи за шаблонами', 'Сформовані документи'];
const genKeyOk = key => typeof key === 'string' && key.length < 600 && !key.includes('..') && GEN_DIRS.some(d => key.startsWith(d + '/'));
const NOT_YET = 'Ця дія ще не перенесена на сервер Cloudflare (формування документів і листи на сервері). Документи Excel можна сформувати в «Формування документів».';

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS rows (tbl TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (tbl, id)) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS rows_seq ON rows (seq)`,
  `CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, email TEXT NOT NULL, pid TEXT, method TEXT, created INTEGER, seen INTEGER)`,
  `CREATE TABLE IF NOT EXISTS logins (pid TEXT PRIMARY KEY, last INTEGER, cnt INTEGER, first INTEGER, method TEXT, seen INTEGER)`,
  `CREATE TABLE IF NOT EXISTS filemap (src TEXT PRIMARY KEY, key TEXT NOT NULL)` // файли, перенесені з Google Диска: id на Диску → ключ у R2
];
const UPSERT = `INSERT INTO rows (tbl, id, data, seq) VALUES (?1, ?2, ?3, (SELECT coalesce(max(seq), 0) + 1 FROM rows))
  ON CONFLICT (tbl, id) DO UPDATE SET data = excluded.data, seq = excluded.seq`;

const truthy = v => v === true || v === 'true' || v === 'TRUE' || v === 1 || v === '1';
const low = s => String(s || '').trim().toLowerCase();
const json = (o, status = 200, extra = {}) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra } });
const okTable = t => typeof t === 'string' && t.length > 0 && t.length <= 40 && /^[\p{L}\p{N}ʼ'_ -]+$/u.test(t);
const okId = id => (typeof id === 'string' || typeof id === 'number') && String(id).length > 0 && String(id).length <= 120;

let READY = false;
async function ensure(env) {
  if (READY) return;
  await env.DB.batch(SCHEMA.concat(NOTIFY_SCHEMA).map(s => env.DB.prepare(s)));
  READY = true;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/manifest.webmanifest' && env.ASSETS) {
      // назва застосунку на новому ресурсі: «Портал ВЛНК+»
      const r = await env.ASSETS.fetch(req);
      try { const m = await r.json(); m.name = env.APP_NAME || 'Портал ВЛНК+'; m.short_name = env.APP_SHORT || 'ВЛНК+'; return new Response(JSON.stringify(m), { headers: { 'Content-Type': 'application/manifest+json; charset=utf-8' } }); } catch (e) { return env.ASSETS.fetch(req); }
    }
    if (!url.pathname.startsWith('/api')) return env.ASSETS ? env.ASSETS.fetch(req) : new Response('Not found', { status: 404 });
    try {
      await ensure(env);
      if (url.pathname === '/api/config' && req.method === 'GET') {
        return json({ ok: true, apiVer: API_VER, googleClientId: env.GOOGLE_CLIENT_ID || '', msTenant: env.MS_TENANT || '', msClientId: env.MS_CLIENT_ID || '' });
      }
      if (url.pathname === '/api/file' && req.method === 'GET') return await getFile(env, req, url);
      if ((url.pathname === '/api/dl' || url.pathname.startsWith('/api/dl/')) && req.method === 'GET') return await signedDownload(env, url); // посилання з листа (підписане, діє 7 днів)
      if (url.pathname === '/api/push' && req.method === 'POST') {
        let pb; try { pb = JSON.parse(await req.text()); } catch (e) { return json({ ok: false, error: 'Некоректний запит' }, 400); }
        if (pb && pb.action === 'info') return json(await pushAction(env, {}, pb, url.origin));
        const pu = await auth(env, bearer(req) || (pb && pb.token));
        if (!pu) return json({ ok: false, error: 'AUTH' }, 401);
        return json(await pushAction(env, pu, pb || {}, url.origin));
      }
      if (url.pathname === '/api/upload' && (req.method === 'PUT' || req.method === 'POST')) return await upload(env, req, url);
      if (url.pathname === '/api' && req.method === 'POST') {
        const len = Number(req.headers.get('Content-Length') || 0);
        if (len > 20 * 1024 * 1024) return json({ ok: false, error: 'Запит завеликий' }, 413);
        let body;
        try { body = JSON.parse(await req.text()); } catch (e) { return json({ ok: false, error: 'Некоректний запит' }, 400); }
        const res = await action(env, body || {}, url.origin);
        if (res instanceof RawJson) return new Response(res.s, { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
        return json(res);
      }
      return json({ ok: false, error: 'Невідома адреса' }, 404);
    } catch (e) {
      console.error(e && e.stack || e);
      return json({ ok: false, error: 'Помилка сервера: ' + String(e && e.message || e) }, 500);
    }
  }
};

// ───────── дії API ─────────
async function action(env, b, origin) {
  const a = String(b.action || '');
  if (a === 'login') return login(env, b);
  const u = await auth(env, b.token);
  if (!u) return { ok: false, error: 'AUTH' };
  if (a === 'sync') return sync(env, u, b);
  if (a === 'logout') { await env.DB.prepare('DELETE FROM sessions WHERE token = ?').bind(String(b.token)).run(); return { ok: true }; }
  if (a === 'invite') return invite(env, u, b, origin);
  if (/^mail/.test(a) || a === 'resenddocs') return mailAction(env, u, b, a, origin, { getRow, canRead: t => u.role !== 'відвідувач' || VISITOR_READ.includes(t), genKeyOk, arr, uaDate });
  if (a === 'import') return importRows(env, u, b);
  if (a === 'whoami') return { ok: true, user: pubUser(u), apiVer: API_VER };
  if (a === 'requestcode') return { ok: false, error: 'Вхід за кодом на пошту замінено входом через Google або Microsoft' };
  return { ok: false, error: NOT_YET };
}

const pubUser = u => ({ email: u.email, name: u.name, personId: u.personId, role: u.role });

// ───────── вхід ─────────
const GOOGLE_JWKS = 'https://www.googleapis.com/oauth2/v3/certs';
const msJwks = env => `https://login.microsoftonline.com/${env.MS_TENANT}/discovery/v2.0/keys`;

async function login(env, b) {
  const prov = b.provider === 'microsoft' ? 'microsoft' : 'google';
  let claims;
  try {
    if (prov === 'google') {
      if (!env.GOOGLE_CLIENT_ID) return { ok: false, error: 'Вхід через Google ще не налаштовано (GOOGLE_CLIENT_ID)' };
      claims = await verifyJwt(env, String(b.idToken || ''), 'google');
      if (!['accounts.google.com', 'https://accounts.google.com'].includes(claims.iss)) throw new Error('чужий видавець');
      if (claims.aud !== env.GOOGLE_CLIENT_ID) throw new Error('токен виданий іншому застосунку');
      if (!truthy(claims.email_verified)) throw new Error('адресу Google не підтверджено');
    } else {
      if (!env.MS_TENANT || !env.MS_CLIENT_ID) return { ok: false, error: 'Вхід через Microsoft ще не налаштовано (MS_TENANT, MS_CLIENT_ID)' };
      claims = await verifyJwt(env, String(b.idToken || ''), 'microsoft');
      if (claims.iss !== `https://login.microsoftonline.com/${env.MS_TENANT}/v2.0`) throw new Error('чужий видавець');
      if (claims.aud !== env.MS_CLIENT_ID) throw new Error('токен виданий іншому застосунку');
      if (claims.tid !== env.MS_TENANT) throw new Error('обліковий запис іншої організації');
    }
    const now = Date.now() / 1000;
    if (!(claims.exp > now - 60)) throw new Error('термін дії входу минув — спробуйте ще раз');
    if (claims.iat && claims.iat > now + 300) throw new Error('неправильний час входу');
    if (b.nonce && claims.nonce && claims.nonce !== b.nonce) throw new Error('вхід не підтверджено');
  } catch (e) {
    return { ok: false, error: 'Вхід не підтверджено: ' + e.message };
  }
  const email = low(prov === 'google' ? claims.email : (claims.email || claims.preferred_username || claims.upn));
  if (!/@/.test(email)) return { ok: false, error: 'Не вдалося визначити адресу пошти' };
  const p = await personByEmail(env, email);
  const admins = String(env.ADMIN_EMAILS || '').split(/[\s,;]+/).map(low).filter(Boolean);
  if (!p && !admins.includes(email)) {
    return { ok: false, error: `Доступ не надано: адреси ${email} немає в списку порталу. Зверніться до керівника ВЛНК, щоб він вказав її у вашій картці.` };
  }
  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  const t = Date.now(), pid = p ? p.id : '';
  const st = [env.DB.prepare('INSERT INTO sessions (token, email, pid, method, created, seen) VALUES (?, ?, ?, ?, ?, ?)').bind(token, email, pid, prov, t, t)];
  if (pid) st.push(env.DB.prepare(`INSERT INTO logins (pid, last, cnt, first, method, seen) VALUES (?1, ?2, 1, ?2, ?3, ?2)
    ON CONFLICT (pid) DO UPDATE SET last = ?2, cnt = cnt + 1, method = ?3, seen = ?2`).bind(pid, t, prov));
  await env.DB.batch(st);
  const u = userOf(email, p, admins, claims.name);
  return { ok: true, token, user: pubUser(u) };
}

function userOf(email, p, admins, name) {
  if (p) return { email, name: p.pib || name || email, personId: p.id, role: ROLES.includes(p.role) ? p.role : 'відвідувач', person: p };
  // службовий вхід для першого налаштування (адреса з ADMIN_EMAILS, ще немає в «Персоналі»)
  return { email, name: name || email, personId: '', role: admins.includes(email) ? 'керівник' : 'відвідувач', person: null };
}

async function personByEmail(env, email) {
  const { results } = await env.DB.prepare("SELECT data FROM rows WHERE tbl = 'Персонал'").all();
  for (const r of results) {
    let p; try { p = JSON.parse(r.data); } catch (e) { continue; }
    if (!p || truthy(p.deleted)) continue;
    if ([p.email, p.emailCorp].some(e => low(e) === email)) return p;
  }
  return null;
}

/** Сесія → користувач (роль щоразу з картки: зміна ролі чи email діє одразу). */
async function auth(env, token) {
  token = String(token || '');
  if (!/^[a-f0-9]{64}$/.test(token)) return null;
  const s = await env.DB.prepare('SELECT * FROM sessions WHERE token = ?').bind(token).first();
  if (!s) return null;
  const now = Date.now();
  if (now - Number(s.created) > SESSION_DAYS * 864e5) { await env.DB.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run(); return null; }
  const admins = String(env.ADMIN_EMAILS || '').split(/[\s,;]+/).map(low).filter(Boolean);
  let p = null;
  if (s.pid) {
    p = await getRow(env, 'Персонал', s.pid);
    if (!p || truthy(p.deleted) || ![p.email, p.emailCorp].some(e => low(e) === s.email)) p = null;
  } else p = await personByEmail(env, s.email); // службовий вхід: картка могла зʼявитися після перенесення
  if (!p && !admins.includes(s.email)) { await env.DB.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run(); return null; }
  if (p && p.id !== s.pid) await env.DB.prepare('UPDATE sessions SET pid = ? WHERE token = ?').bind(p.id, token).run();
  if (now - Number(s.seen || 0) > 5 * 60e3) {
    const st = [env.DB.prepare('UPDATE sessions SET seen = ? WHERE token = ?').bind(now, token)];
    if (p) st.push(env.DB.prepare('UPDATE logins SET seen = ? WHERE pid = ?').bind(now, p.id));
    await env.DB.batch(st);
  }
  const u = userOf(s.email, p, admins);
  u.token = token;
  return u;
}

// ───────── перевірка підпису токена входу (RS256) ─────────
const JWKS = {};
async function jwks(env, prov, force) {
  if (env.TEST_JWKS) return JSON.parse(env.TEST_JWKS)[prov]; // лише для локальних тестів
  const url = prov === 'google' ? GOOGLE_JWKS : msJwks(env);
  const c = JWKS[url];
  if (c && !force && c.exp > Date.now()) return c.keys;
  const r = await fetch(url, { cf: { cacheTtl: 3600 } });
  if (!r.ok) throw new Error('не вдалося отримати ключі перевірки');
  const j = await r.json();
  JWKS[url] = { keys: j.keys || [], exp: Date.now() + 3600e3 };
  return JWKS[url].keys;
}
const b64uBytes = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const b64uJson = s => JSON.parse(new TextDecoder().decode(b64uBytes(s)));
async function verifyJwt(env, tok, prov) {
  const parts = tok.split('.');
  if (parts.length !== 3) throw new Error('некоректний токен');
  const head = b64uJson(parts[0]);
  if (head.alg !== 'RS256') throw new Error('непідтримуваний підпис');
  let keys = await jwks(env, prov);
  let k = keys.find(x => x.kid === head.kid);
  if (!k && !env.TEST_JWKS) { keys = await jwks(env, prov, true); k = keys.find(x => x.kid === head.kid); }
  if (!k) throw new Error('невідомий ключ підпису');
  const key = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: k.n, e: k.e, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64uBytes(parts[2]), new TextEncoder().encode(parts[0] + '.' + parts[1]));
  if (!ok) throw new Error('підпис недійсний');
  return b64uJson(parts[1]);
}
const hex = u8 => [...u8].map(x => x.toString(16).padStart(2, '0')).join('');

// ───────── рядки ─────────
async function getRow(env, t, id) {
  const r = await env.DB.prepare('SELECT data FROM rows WHERE tbl = ? AND id = ?').bind(t, String(id)).first();
  if (!r) return null;
  try { return JSON.parse(r.data); } catch (e) { return null; }
}
const upsert = (env, t, row) => env.DB.prepare(UPSERT).bind(t, String(row.id), JSON.stringify(row));

/** Чи може користувач записати рядок; повертає рядок для запису (з захищеними полями) або null. */
function allowWrite(u, t, r) {
  if (u.role === 'керівник') return r;
  if (u.role === 'відвідувач') {
    // відповідальний від замовника може лише додавати й оновлювати протоколи НК (не видаляти)
    return t === 'Протоколи' && !truthy(r.deleted) ? r : null;
  }
  if (t === 'Персонал') {
    // працівник змінює лише власну картку; роль і адреси входу змінює тільки керівник
    if (!u.person || String(r.id) !== String(u.person.id) || truthy(r.deleted)) return null;
    return { ...r, role: u.person.role, email: u.person.email, emailCorp: u.person.emailCorp };
  }
  return r;
}

async function sync(env, u, b) {
  const changes = Array.isArray(b.changes) ? b.changes.slice(0, 2000) : [];
  const rejected = [], stmts = [], mine = new Set();
  const byKey = new Map();
  for (const c of changes) {
    if (!c || !okTable(c.t) || !c.r || typeof c.r !== 'object' || !okId(c.r.id)) continue;
    let r = allowWrite(u, c.t, c.r);
    if (r && JSON.stringify(r).length > MAX_ROW) r = null;
    if (!r) { rejected.push({ t: c.t, id: String(c.r.id) }); continue; }
    byKey.set(c.t + '|' + r.id, { t: c.t, r });
  }
  // передача обладнання змінює власника в «Обладнанні»
  for (const { t, r } of [...byKey.values()]) {
    if (t !== 'Переміщення' || truthy(r.deleted) || !r.equipId) continue;
    if (byKey.has('Обладнання|' + r.equipId)) continue;
    const e = await getRow(env, 'Обладнання', r.equipId);
    if (!e) continue;
    const ne = { ...e, holderType: r.toType, holderId: r.toId, condition: r.condition, updatedAt: Date.now(), updatedBy: u.email };
    byKey.set('Обладнання|' + e.id, { t: 'Обладнання', r: ne, server: true });
  }
  for (const [k, { t, r, server }] of byKey) { stmts.push(upsert(env, t, r)); if (!server) mine.add(k); }
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));

  // зміни з часу останньої синхронізації (за порядковим номером запису; індекс rows_seq)
  const since = Math.max(0, Math.floor(Number(b.since) || 0));
  const vis = u.role === 'відвідувач';
  const q = vis
    ? `SELECT tbl, id, data, seq FROM rows WHERE seq > ?1 AND tbl IN (${VISITOR_READ.map((_, i) => '?' + (i + 3)).join(',')}) ORDER BY seq LIMIT ?2`
    : 'SELECT tbl, id, data, seq FROM rows WHERE seq > ?1 ORDER BY seq LIMIT ?2';
  const { results } = await env.DB.prepare(q).bind(since, PAGE, ...(vis ? VISITOR_READ : [])).all();
  const groups = {};
  let last = since;
  for (const r of results) {
    last = r.seq;
    if (mine.has(r.tbl + '|' + r.id)) continue;
    let d = r.data;
    if (vis && r.tbl === 'Персонал' && r.id !== u.personId) {
      try { const p = JSON.parse(d), m = {}; VISITOR_PERSON_FIELDS.forEach(f => { if (p[f] !== undefined) m[f] = p[f]; }); d = JSON.stringify(m); } catch (e) { continue; }
    }
    (groups[r.tbl] = groups[r.tbl] || []).push(d);
  }
  const out = { ok: true, serverTime: last, more: results.length === PAGE, apiVer: API_VER, user: pubUser(u), rejected };
  if (u.role === 'керівник') out.access = await accessInfo(env);
  // рядки вже лежать у базі як JSON — збираємо відповідь без повторного розбору (менше процесорного часу)
  const s = JSON.stringify(out);
  const data = Object.keys(groups).map(t => JSON.stringify(t) + ':[' + groups[t].join(',') + ']').join(',');
  return new RawJson(s.slice(0, -1) + ',"data":{' + data + '}}');
}
class RawJson { constructor(s) { this.s = s; } }

async function accessInfo(env) {
  const { results } = await env.DB.prepare('SELECT pid, last, cnt, first, method, seen FROM logins').all();
  const logins = {}, seen = {};
  results.forEach(r => { logins[r.pid] = [r.last, r.cnt, r.first, r.method]; if (r.seen) seen[r.pid] = r.seen; });
  return { logins, seen, pins: [] };
}

/** Запрошення: керівник вказує адресу для входу (листи не надсилаються — людина просто входить через Google чи Microsoft). */
async function invite(env, u, b, origin) {
  if (u.role !== 'керівник') return { ok: false, error: 'Лише для керівника' };
  const p = await getRow(env, 'Персонал', b.personId);
  if (!p) return { ok: false, error: 'Людину не знайдено' };
  const email = low(b.email);
  if (!/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(email)) return { ok: false, error: 'Вкажіть коректний email' };
  const other = await personByEmail(env, email);
  if (other && other.id !== p.id) return { ok: false, error: 'Цей email уже вказано в іншої людини' };
  const row = { ...p, email, invitedAt: Date.now(), invitedBy: u.name, updatedAt: Date.now(), updatedBy: u.email };
  await upsert(env, 'Персонал', row).run();
  let mailed = false, mailError = '';
  if (b.send) { const m = await mailInvite(env, origin, u, row, email); mailed = !!m.ok; if (!m.ok) mailError = m.error; }
  return { ok: true, row, mailed, mailError, access: await accessInfo(env) };
}

/** Перенесення рядків з Google-порталу (лише керівник). */
async function importRows(env, u, b) {
  if (u.role !== 'керівник') return { ok: false, error: 'Лише для керівника' };
  const rows = Array.isArray(b.rows) ? b.rows.slice(0, 1000) : [];
  const st = [];
  let bad = 0;
  // посилання на вже перенесені файли замінюємо ключами R2 (повторне перенесення не губить файли)
  const { results: fm } = await env.DB.prepare('SELECT src, key FROM filemap').all();
  const map = new Map(fm.map(x => [x.src, x.key]));
  for (const x of rows) {
    if (!x || !okTable(x.t) || !x.r || !okId(x.r.id)) { bad++; continue; }
    const r = { ...x.r, id: String(x.r.id) };
    for (const [fUrl, , fId] of Object.values(SLOT_FIELDS)) if (r[fId] && map.has(String(r[fId]))) { r[fId] = map.get(String(r[fId])); r[fUrl] = ''; }
    if (r.versions) { const vs = arr(r.versions); let ch = false; vs.forEach(v => { if (v.fileId && map.has(String(v.fileId))) { v.fileId = map.get(String(v.fileId)); v.file = ''; ch = true; } }); if (ch) r.versions = JSON.stringify(vs); }
    if (JSON.stringify(r).length > MAX_ROW) { bad++; continue; }
    st.push(upsert(env, x.t, r));
  }
  for (let i = 0; i < st.length; i += 100) await env.DB.batch(st.slice(i, i + 100));
  return { ok: true, saved: st.length, bad };
}

// ───────── файли (R2) ─────────
const KIND = {
  upload: { t: 'Завдання', slot: 'order' }, uploadproto: { t: 'Протоколи', slot: 'file' }, uploaddoc: { t: 'Документи', slot: 'file' },
  uploadcert: { t: 'Сертифікати', slot: 'file' }, uploadcalib: { t: 'Обладнання', slot: 'file' }, uploadpass: { t: 'Обладнання', slot: 'pass' },
  uploadeqphoto: { t: 'ФотоОбладнання', slot: 'file' }, uploadcar: { t: 'Авто', slot: 'file' }
};
const SLOT_FIELDS = {
  file: ['file', 'fileName', 'fileId'], pass: ['passFile', 'passFileName', 'passFileId'],
  order: ['orderFile', 'orderFileName', 'orderFileId'], act: ['actFile', 'actFileName', 'actFileId']
};
const safeName = s => String(s || '').replace(/[\\/:*?"<>|#%\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim().replace(/^\.+|\.+$/g, '').slice(0, 150) || 'Файл';
const extOf = (name, mime) => (String(name || '').match(/\.[A-Za-z0-9]{2,5}$/) || [''])[0] || (/pdf/.test(mime) ? '.pdf' : /jpe?g/.test(mime) ? '.jpg' : /png/.test(mime) ? '.png' : '');
const uaDate = d => { const m = String(d || '').match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? `${m[3]}.${m[2]}.${m[1]}` : String(d || ''); };
const arr = v => { if (Array.isArray(v)) return v; try { const x = JSON.parse(v || '[]'); return Array.isArray(x) ? x : []; } catch (e) { return []; } };
const bearer = req => String(req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');

/** Тека й назва файлу в архіві (як у Google Диску / SharePoint), щоб копія архіву була зрозумілою. */
async function filePlace(env, t, p, slot, origName, mime, by) {
  const o = p.objectId ? (await getRow(env, 'Обʼєкти', p.objectId)) || {} : {};
  const ext = extOf(origName, mime);
  let folders, name;
  if (slot === 'order') {
    folders = ['Накази', o.short || 'Без обʼєкта'];
    name = 'Наказ' + (p.orderNo ? ' № ' + p.orderNo : '') + ' — ' + (o.short || '') + ' — Б' + (p.brigade || '') + ' ' + (p.dateFrom || '');
  } else if (t === 'Протоколи') {
    folders = ['Протоколи НК', o.short || 'Без обʼєкта'];
    name = 'Протокол' + (p.number ? ' № ' + p.number : '') + ' — ' + (p.method || 'НК') + ' — ' + (o.short || '') + ' ' + (p.date || '');
    if (p.fileId) name += ' — оновлена версія ' + (arr(p.versions).length + 2) + ' від ' + uaDate(new Date().toISOString()) + (by ? ' (' + by + ')' : '');
  } else if (t === 'Документи') {
    folders = ['Інструкції та НД', p.kind || 'Інше'];
    name = String(p.title || 'Документ').slice(0, 120) + (p.version ? ' (ред. ' + p.version + ')' : '');
  } else if (t === 'Сертифікати') {
    const pp = (await getRow(env, 'Персонал', p.personId)) || {};
    folders = ['Сертифікати НК', pp.pib || 'Без ПІБ'];
    name = 'Сертифікат ' + (p.method || 'НК') + (p.level ? ' ' + p.level + ' рів.' : '') + (p.number ? ' № ' + p.number : '') + ' — ' + (pp.pib || '');
  } else if (t === 'ФотоОбладнання') {
    folders = ['Обладнання', 'Фото'];
    name = 'Фото ' + (p.stage || '') + ' ' + (p.date || '') + ' ' + p.id;
  } else if (t === 'Авто') {
    folders = ['Авто', [p.name, p.plate].filter(Boolean).join(' ') || 'Без назви'];
    name = 'Техпаспорт ' + [p.name, p.plate, p.regSeries, p.regNo].filter(Boolean).join(' ');
  } else if (t === 'Обладнання') {
    folders = ['Обладнання', p.name || p.invNo || 'Без назви'];
    name = (slot === 'pass' ? 'Паспорт ' : 'Свідоцтво про калібрування ') + (p.name || '') + (p.invNo ? ' інв. ' + p.invNo : '');
  } else {
    folders = [t];
    name = origName || p.id;
  }
  return { folders: folders.map(safeName), name: safeName(name) + ext };
}
async function freeKey(env, folders, name) {
  const base = folders.join('/') + '/';
  let key = base + name;
  if (!(await env.FILES.head(key))) return key;
  const m = name.match(/^(.*?)(\.[A-Za-z0-9]{2,5})?$/);
  for (let i = 2; i < 50; i++) { key = base + m[1] + ' (' + i + ')' + (m[2] || ''); if (!(await env.FILES.head(key))) return key; }
  return base + m[1] + ' ' + Date.now() + (m[2] || '');
}

async function upload(env, req, url) {
  const u = await auth(env, bearer(req));
  if (!u) return json({ ok: false, error: 'AUTH' });
  const q = url.searchParams, a = q.get('action') || '';
  if (a === 'uploadgen') {
    // сформований документ або шаблон: тека з GEN_DIRS, назва — як дав портал
    const dir = String(q.get('dir') || '').split('/').map(safeName).filter(Boolean).slice(0, 4);
    if (!dir.length || !GEN_DIRS.includes(dir[0])) return json({ ok: false, error: 'Некоректна тека' });
    // працівник може зберігати лише документи з «Формування документів» (щоб надіслати їх на пошту)
    if (u.role === 'відвідувач' || (u.role !== 'керівник' && dir[0] !== 'Сформовані документи')) return json({ ok: false, error: 'Недостатньо прав' });
    const glen = Number(req.headers.get('Content-Length') || 0);
    if (glen > MAX_FILE) return json({ ok: false, error: 'Файл завеликий (понад 60 МБ)' });
    const gbytes = await req.arrayBuffer();
    if (!gbytes.byteLength) return json({ ok: false, error: 'Порожній файл' });
    if (gbytes.byteLength > MAX_FILE) return json({ ok: false, error: 'Файл завеликий (понад 60 МБ)' });
    const gmime = String(q.get('mime') || 'application/octet-stream').slice(0, 100);
    const gkey = await freeKey(env, dir, safeName(String(q.get('name') || 'Документ').slice(0, 200)));
    await env.FILES.put(gkey, gbytes, { httpMetadata: { contentType: gmime }, customMetadata: { by: u.email } });
    return json({ ok: true, key: gkey, name: gkey.split('/').pop() });
  }
  const imp = a === 'importfile';
  const k = imp ? { t: q.get('t'), slot: q.get('slot') || 'file' } : KIND[a];
  if (!k || !okTable(k.t) || !SLOT_FIELDS[k.slot]) return json({ ok: false, error: 'Невідома дія' });
  if (imp && u.role !== 'керівник') return json({ ok: false, error: 'Лише для керівника' });
  if (u.role === 'відвідувач' && a !== 'uploadproto') return json({ ok: false, error: 'Недостатньо прав' });
  if (u.role === 'працівник' && k.t === 'Персонал') return json({ ok: false, error: 'Недостатньо прав' });
  const len = Number(req.headers.get('Content-Length') || 0);
  if (len > MAX_FILE) return json({ ok: false, error: 'Файл завеликий (понад 60 МБ)' });
  const id = q.get('id') || '';
  const p = await getRow(env, k.t, id);
  if (!p) return json({ ok: false, error: a === 'upload' ? 'NOTASK' : 'NOROW' });
  const mime = String(q.get('mime') || 'application/octet-stream').slice(0, 100);
  const origName = String(q.get('name') || '').slice(0, 200);
  const by = String(q.get('by') || u.name || '').slice(0, 80);
  const bytes = await req.arrayBuffer();
  if (!bytes.byteLength) return json({ ok: false, error: 'Порожній файл' });
  if (bytes.byteLength > MAX_FILE) return json({ ok: false, error: 'Файл завеликий (понад 60 МБ)' });
  const [fUrl, fName, fId] = SLOT_FIELDS[k.slot];

  if (imp) {
    // перенесення: зберегти файл з наявною назвою, привʼязати до рядка або до версії протоколу
    const ver = q.get('ver'), src = String(q.get('src') || '').slice(0, 200);
    const had = src ? await env.DB.prepare('SELECT key FROM filemap WHERE src = ?').bind(src).first() : null;
    let key = had && had.key;
    if (!key) {
      const pl = await filePlace(env, k.t, { ...p, fileId: '' }, k.slot, origName, mime, '');
      key = await freeKey(env, pl.folders, origName ? safeName(origName) : pl.name);
      await env.FILES.put(key, bytes, { httpMetadata: { contentType: mime }, customMetadata: { table: k.t, id: String(p.id), by: u.email } });
      if (src) await env.DB.prepare('INSERT OR REPLACE INTO filemap (src, key) VALUES (?, ?)').bind(src, key).run();
    }
    const cur = (await getRow(env, k.t, id)) || p;
    let row;
    if (ver) {
      const vs = arr(cur.versions); const v = vs.find(x => String(x.v) === String(ver));
      if (!v) return json({ ok: false, error: 'Версію не знайдено' });
      Object.assign(v, { fileId: key, file: '' });
      row = { ...cur, versions: JSON.stringify(vs) };
    } else row = { ...cur, [fUrl]: '', [fId]: key, [fName]: cur[fName] || origName || key.split('/').pop() };
    await upsert(env, k.t, row).run();
    return json({ ok: true, key, row });
  }

  const pl = await filePlace(env, k.t, p, k.slot, origName, mime, by);
  const key = await freeKey(env, pl.folders, pl.name);
  await env.FILES.put(key, bytes, { httpMetadata: { contentType: mime }, customMetadata: { table: k.t, id: String(p.id), by: u.email } });
  const label = key.split('/').pop();
  const patch = { [fUrl]: '', [fName]: label, [fId]: key };
  if (k.t === 'Протоколи' && k.slot === 'file' && p.fileId) {
    const vs = arr(p.versions);
    vs.push({ v: vs.length + 1, fileName: p.fileName || '', fileId: p.fileId, file: '', at: p.verAt || '', by: p.verBy || p.enteredBy || '' });
    Object.assign(patch, { versions: JSON.stringify(vs), verAt: Date.now(), verBy: by });
  }
  const row = { ...p, ...patch, updatedAt: Date.now(), updatedBy: u.email };
  await upsert(env, k.t, row).run();
  return json({ ok: true, file: { id: p.id, ...patch }, label, cacheId: key });
}

async function getFile(env, req, url) {
  const u = await auth(env, bearer(req));
  if (!u) return json({ ok: false, error: 'AUTH' }, 401);
  const q = url.searchParams, t = q.get('t') || '', slot = q.get('slot') || 'file';
  if (q.get('key')) {
    // сформовані документи й шаблони — за ключем у сховищі
    const k = q.get('key');
    if (u.role === 'відвідувач' || !genKeyOk(k)) return json({ ok: false, error: 'Недостатньо прав' }, 403);
    const o = await env.FILES.get(k);
    if (!o) return json({ ok: false, error: 'Файл відсутній у сховищі' }, 404);
    const nm = k.split('/').pop();
    return new Response(o.body, { headers: {
      'Content-Type': (o.httpMetadata && o.httpMetadata.contentType) || 'application/octet-stream',
      'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(nm),
      'X-File-Name': encodeURIComponent(nm), 'X-File-Id': encodeURIComponent(k), 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store' } });
  }
  if (!okTable(t) || !SLOT_FIELDS[slot]) return json({ ok: false, error: 'Некоректний запит' }, 400);
  if (u.role === 'відвідувач' && !VISITOR_READ.includes(t)) return json({ ok: false, error: 'Недостатньо прав' }, 403);
  const p = await getRow(env, t, q.get('id') || '');
  if (!p || (truthy(p.deleted) && u.role !== 'керівник')) return json({ ok: false, error: 'Файл не знайдено' }, 404);
  const [, fName, fId] = SLOT_FIELDS[slot];
  let key = p[fId], name = p[fName];
  const ver = q.get('ver');
  if (ver) {
    const v = arr(p.versions).find(x => String(x.v) === String(ver));
    if (!v) return json({ ok: false, error: 'Версію не знайдено' }, 404);
    key = v.fileId; name = v.fileName;
  }
  if (!key) return json({ ok: false, error: 'Файл не знайдено' }, 404);
  const obj = await env.FILES.get(String(key));
  if (!obj) return json({ ok: false, error: 'Файл відсутній у сховищі' }, 404);
  name = name || String(key).split('/').pop();
  return new Response(obj.body, {
    headers: {
      'Content-Type': (obj.httpMetadata && obj.httpMetadata.contentType) || 'application/octet-stream',
      'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(name),
      'X-File-Name': encodeURIComponent(name), 'X-File-Id': encodeURIComponent(key),
      'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store'
    }
  });
}
