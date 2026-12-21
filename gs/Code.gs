/**
 * НК ВЛНК — сервер порталу на Google Apps Script (акаунт vlnkogts@gmail.com).
 * Дані — у таблиці Google «НК ВЛНК — дані», файли — у папці Google Диска порталу (тека ROOT_FOLDER_ID).
 * Ті самі дії, що й у сервера ВЛНК+ на Cloudflare: вхід, синхронізація, права, файли, документи, пошта, push.
 *
 * Розгортання (один раз):
 *  1. script.google.com → «Новий проєкт» → вставити цей файл замість усього тексту → зберегти (назва «НК ВЛНК»).
 *  2. Вгорі вибрати функцію «setup» → «Виконати» → надати дозволи. У журналі зʼявиться ключ перенесення.
 *  3. «Розгорнути» → «Нове розгортання» → тип «Вебзастосунок»; «Виконувати від імені» — Я; «Хто має доступ» — Усі.
 *     Скопіювати адресу вебзастосунку (…/exec) — її вписують у config.js порталу.
 *  Після змін у коді: «Розгорнути» → «Керувати розгортаннями» → ✏ → «Нова версія» (адреса не зміниться).
 */

// ═════════ налаштування ═════════
const APP = 'НК ВЛНК';
const VER = '1.9.55';      // версія API (як у сервера ВЛНК+), щоб портал не показував «застарів»
const ROOT_FOLDER_ID = '1MYIxf2G--j7FkTMfwCvdV9PG4VsjfIqM';   // папка порталу на Диску vlnkogts@gmail.com
const PORTAL_URL = 'https://vlnkogts.github.io/nk-vlnk/';     // адреса порталу (для листів і посилань)
// Client ID Google (Google Cloud Console → APIs & Services → Credentials → OAuth client ID, тип «Web application»).
// Можна вписати тут або у «Властивостях скрипта» (GOOGLE_CLIENT_ID).
const GOOGLE_CLIENT_ID_DEFAULT = '';
// Адреси керівників для першого входу (поки їх немає в «Персоналі»)
const ADMIN_EMAILS_DEFAULT = 'vlnkogts@gmail.com, winfirstwin8@gmail.com';

const ROLES = ['керівник', 'працівник', 'відвідувач'];
const VISITOR_READ = ['Обʼєкти', 'Завдання', 'Бригади', 'Звіти', 'Протоколи', 'Персонал'];
const VISITOR_PERSON_FIELDS = ['id', 'pib', 'posada', 'role', 'brigade', 'deleted', 'updatedAt'];
const GEN_DIRS = ['Звіти для замовника', 'Списання ПММ', 'Вимоги на матеріали', 'Шаблони документів', 'Документи за шаблонами', 'Сформовані документи'];
const PAGE = 2000;               // рядків за одну відповідь синхронізації
const CHUNK = 45000;             // символів у клітинці (ліміт Google Таблиць — 50 000)
const MAXCH = 40;                // клітинок на рядок даних → до ~1,8 МБ на рядок
const W = 3 + MAXCH;             // tbl, id, seq, дані…
const SESSION_DAYS = 120;
const MAX_FILE = 35 * 1024 * 1024;
const INBOX_MAX = 25, INBOX_TTL = 6 * 3600e3, SUBS_PER_PERSON = 4;

const KIND = {
  upload: { t: 'Завдання', slot: 'order' }, uploadproto: { t: 'Протоколи', slot: 'file' }, uploaddoc: { t: 'Документи', slot: 'file' },
  uploadcert: { t: 'Сертифікати', slot: 'file' }, uploadcalib: { t: 'Обладнання', slot: 'file' }, uploadpass: { t: 'Обладнання', slot: 'pass' },
  uploadeqphoto: { t: 'ФотоОбладнання', slot: 'file' }, uploadcar: { t: 'Авто', slot: 'file' }
};
const SLOT_FIELDS = {
  file: ['file', 'fileName', 'fileId'], pass: ['passFile', 'passFileName', 'passFileId'],
  order: ['orderFile', 'orderFileName', 'orderFileId'], act: ['actFile', 'actFileName', 'actFileId']
};

// ═════════ точки входу ═════════
function doGet() { return out_({ ok: true, app: APP, apiVer: VER }); }
function doPost(e) {
  let b = {};
  try { b = JSON.parse((e && e.postData && e.postData.contents) || '{}') || {}; }
  catch (err) { return out_({ ok: false, error: 'Некоректний запит' }); }
  try { return out_(route_(b)); }
  catch (err) { console.error(err && err.stack || err); return out_({ ok: false, error: 'Помилка сервера: ' + (err && err.message || err) }); }
}
function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

function route_(b) {
  const a = String(b.action || '');
  if (a === 'config') return { ok: true, apiVer: VER, app: APP, googleClientId: prop_('GOOGLE_CLIENT_ID') || GOOGLE_CLIENT_ID_DEFAULT, msTenant: prop_('MS_TENANT') || '', msClientId: prop_('MS_CLIENT_ID') || '', codeLogin: true };
  if (a === 'login') return login_(b);
  if (a === 'requestcode') return requestCode_(b);
  if (a === 'verifycode') return verifyCode_(b);
  if (a === 'push' && b.op === 'info') return pushAction_({}, b);
  if (a === 'migrate') return migrate_(b); // перенесення з ВЛНК+ за ключем перенесення
  const u = auth_(b.token);
  if (!u) return { ok: false, error: 'AUTH' };
  if (a === 'sync') return sync_(u, b);
  if (a === 'logout') { delSession_(b.token); return { ok: true }; }
  if (a === 'whoami') return { ok: true, user: pubUser_(u), apiVer: VER };
  if (a === 'invite') return invite_(u, b);
  if (a === 'import') { if (u.role !== 'керівник') return { ok: false, error: 'Лише для керівника' }; return importRows_(b.rows); }
  if (KIND[a] || a === 'importfile') return upload_(u, b, a);
  if (a === 'uploadgen') return uploadGen_(u, b);
  if (a === 'getfile' || a === 'getorder') return getFile_(u, a === 'getorder' ? { t: 'Завдання', id: b.taskId, slot: 'order' } : b);
  if (a === 'push') return pushAction_(u, b);
  if (/^mail/.test(a) || a === 'resenddocs') return mailAction_(u, b, a);
  return { ok: false, error: 'Невідома дія' };
}

// ═════════ допоміжне ═════════
const truthy_ = v => v === true || v === 'true' || v === 'TRUE' || v === 1 || v === '1';
const low_ = s => String(s || '').trim().toLowerCase();
const okTable_ = t => typeof t === 'string' && t.length > 0 && t.length <= 40 && /^[\p{L}\p{N}ʼ'_ -]+$/u.test(t);
const okId_ = id => (typeof id === 'string' || typeof id === 'number') && String(id).length > 0 && String(id).length <= 120;
const arr_ = v => { if (Array.isArray(v)) return v; try { const x = JSON.parse(v || '[]'); return Array.isArray(x) ? x : []; } catch (e) { return []; } };
const uaDate_ = d => { const m = String(d || '').match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? `${m[3]}.${m[2]}.${m[1]}` : String(d || ''); };
const esc_ = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const props_ = () => PropertiesService.getScriptProperties();
function prop_(k) { return props_().getProperty(k); }
function hex_(bytes) { return bytes.map(b => ('0' + (b & 255).toString(16)).slice(-2)).join(''); }
function randHex_(n) { let s = ''; while (s.length < n * 2) s += Utilities.getUuid().replace(/-/g, ''); return s.slice(0, n * 2); }
function admins_() { return String(prop_('ADMIN_EMAILS') || ADMIN_EMAILS_DEFAULT).split(/[\s,;]+/).map(low_).filter(Boolean); }
function withLock_(fn) { const l = LockService.getScriptLock(); l.waitLock(30000); try { return fn(); } finally { l.releaseLock(); } }

// ═════════ сховище: Google Таблиця ═════════
let SS_ = null;
function ss_() {
  if (SS_) return SS_;
  const id = prop_('SHEET_ID');
  if (!id) throw new Error('Сервер ще не налаштовано: виконайте функцію setup у редакторі скрипта');
  SS_ = SpreadsheetApp.openById(id);
  return SS_;
}
const SHEETS = {
  rows: ['tbl', 'id', 'seq'], sessions: ['token', 'email', 'pid', 'method', 'created', 'seen'], logins: ['pid', 'last', 'cnt', 'first', 'method', 'seen'],
  files: ['key', 'driveId', 'mime', 'at'], filemap: ['src', 'key'], push_subs: ['endpoint', 'pid', 'prefs', 'dev', 'at'], push_inbox: ['pid', 'msg', 'at']
};
function sh_(name) {
  const s = ss_();
  let sh = s.getSheetByName(name);
  if (!sh) { sh = s.insertSheet(name); sh.getRange(1, 1, 1, SHEETS[name].length).setValues([SHEETS[name]]); sh.setFrozenRows(1); }
  return sh;
}
/** Усі рядки аркуша (без заголовка) як масиви. */
function vals_(name, width) {
  const sh = sh_(name), n = sh.getLastRow() - 1;
  if (n <= 0) return [];
  return sh.getRange(2, 1, n, width || SHEETS[name].length).getValues();
}

/** Налаштування: створює таблицю даних у папці порталу, ключ перенесення, адреси керівників. */
function setup() {
  const p = props_();
  const folder = DriveApp.getFolderById(ROOT_FOLDER_ID);
  if (!p.getProperty('SHEET_ID')) {
    const s = SpreadsheetApp.create('НК ВЛНК — дані');
    DriveApp.getFileById(s.getId()).moveTo(folder);
    p.setProperty('SHEET_ID', s.getId());
    SS_ = s;
    Object.keys(SHEETS).forEach(sh_);
    const first = s.getSheetByName('Sheet1') || s.getSheetByName('Аркуш1') || s.getSheets().find(x => !SHEETS[x.getName()]);
    if (first && s.getSheets().length > 1) s.deleteSheet(first);
  }
  if (!p.getProperty('FILES_FOLDER_ID')) {
    const it = folder.getFoldersByName('Файли порталу');
    p.setProperty('FILES_FOLDER_ID', (it.hasNext() ? it.next() : folder.createFolder('Файли порталу')).getId());
  }
  if (!p.getProperty('ADMIN_EMAILS')) p.setProperty('ADMIN_EMAILS', ADMIN_EMAILS_DEFAULT);
  if (!p.getProperty('MIGRATE_KEY')) p.setProperty('MIGRATE_KEY', randHex_(16));
  if (!p.getProperty('SEQ')) p.setProperty('SEQ', '0');
  Logger.log('Готово. Таблиця даних: https://docs.google.com/spreadsheets/d/' + p.getProperty('SHEET_ID'));
  Logger.log('Ключ перенесення з ВЛНК+ (вписати в ВЛНК+ → Налаштування → «Перенесення в НК ВЛНК»): ' + p.getProperty('MIGRATE_KEY'));
  Logger.log('Google Client ID: ' + (p.getProperty('GOOGLE_CLIENT_ID') || GOOGLE_CLIENT_ID_DEFAULT || 'ще не вказано'));
}
/** Задати Client ID Google без редагування коду: впишіть значення і виконайте функцію. */
function setGoogleClientId() { const id = ''; if (id) { props_().setProperty('GOOGLE_CLIENT_ID', id); Logger.log('Збережено'); } else Logger.log('Впишіть Client ID у функцію setGoogleClientId'); }

// ═════════ рядки ═════════
function joinData_(r) { let s = ''; for (let i = 3; i < r.length; i++) { if (r[i] === '' || r[i] == null) break; s += String(r[i]); } return s; }
function splitData_(json) {
  const cells = [];
  for (let i = 0; i < json.length; i += CHUNK) cells.push(json.slice(i, i + CHUNK));
  if (cells.length > MAXCH) throw new Error('рядок завеликий');
  while (cells.length < MAXCH) cells.push('');
  return cells;
}
/** Індекс рядків: ключ «таблиця|id» → номер рядка аркуша; також усі значення (кеш на один запит). */
let ROWS_ = null;
function rowsAll_() {
  if (ROWS_) return ROWS_;
  const v = vals_('rows', W), idx = new Map();
  v.forEach((r, i) => idx.set(r[0] + '|' + r[1], i));
  ROWS_ = { v, idx };
  return ROWS_;
}
function getRow_(t, id) {
  const R = rowsAll_(), i = R.idx.get(t + '|' + String(id));
  if (i === undefined) return null;
  try { return JSON.parse(joinData_(R.v[i])); } catch (e) { return null; }
}
/** Запис кількох рядків з новими порядковими номерами (під блокуванням). */
function upsertMany_(list) {
  if (!list.length) return;
  withLock_(() => {
    ROWS_ = null;
    const R = rowsAll_(), sh = sh_('rows');
    let seq = Number(prop_('SEQ') || 0);
    const fresh = [];
    list.forEach(({ t, r }) => {
      seq++;
      const line = [t, String(r.id), seq].concat(splitData_(JSON.stringify(r)));
      const i = R.idx.get(t + '|' + String(r.id));
      if (i !== undefined) { sh.getRange(i + 2, 1, 1, W).setValues([line]); R.v[i] = line; }
      else { R.idx.set(t + '|' + String(r.id), R.v.length + fresh.length); fresh.push(line); }
    });
    if (fresh.length) {
      const start = sh.getLastRow() + 1;
      if (sh.getMaxColumns() < W) sh.insertColumnsAfter(sh.getMaxColumns(), W - sh.getMaxColumns());
      sh.getRange(start, 1, fresh.length, W).setValues(fresh);
      R.v = R.v.concat(fresh);
    }
    props_().setProperty('SEQ', String(seq));
  });
}
function personByEmail_(email) {
  const R = rowsAll_();
  for (const r of R.v) {
    if (r[0] !== 'Персонал') continue;
    let p; try { p = JSON.parse(joinData_(r)); } catch (e) { continue; }
    if (!p || truthy_(p.deleted)) continue;
    if ([p.email, p.emailCorp].some(e => low_(e) === email)) return p;
  }
  return null;
}

// ═════════ вхід ═════════
const pubUser_ = u => ({ email: u.email, name: u.name, personId: u.personId, role: u.role });
function userOf_(email, p, name) {
  if (p) return { email, name: p.pib || name || email, personId: p.id, role: ROLES.includes(p.role) ? p.role : 'відвідувач', person: p };
  return { email, name: name || email, personId: '', role: admins_().includes(email) ? 'керівник' : 'відвідувач', person: null };
}
function login_(b) {
  const prov = b.provider === 'microsoft' ? 'microsoft' : 'google';
  let email = '', name = '';
  try {
    if (prov === 'google') {
      const cid = prop_('GOOGLE_CLIENT_ID') || GOOGLE_CLIENT_ID_DEFAULT;
      if (!cid) return { ok: false, error: 'Вхід через Google ще не налаштовано (Client ID)' };
      const r = UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(String(b.idToken || '')), { muteHttpExceptions: true });
      if (r.getResponseCode() !== 200) throw new Error('токен недійсний');
      const c = JSON.parse(r.getContentText());
      if (c.aud !== cid) throw new Error('токен виданий іншому застосунку');
      if (!['accounts.google.com', 'https://accounts.google.com'].includes(c.iss)) throw new Error('чужий видавець');
      if (!truthy_(c.email_verified)) throw new Error('адресу Google не підтверджено');
      if (b.nonce && c.nonce && c.nonce !== b.nonce) throw new Error('вхід не підтверджено');
      email = low_(c.email); name = c.name || '';
    } else {
      // Microsoft: особу підтверджує сам Microsoft Graph (за токеном доступу)
      const tenant = prop_('MS_TENANT');
      if (!tenant || !prop_('MS_CLIENT_ID')) return { ok: false, error: 'Вхід через Microsoft не налаштовано — увійдіть за кодом на пошту' };
      const r = UrlFetchApp.fetch('https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName,displayName', { headers: { Authorization: 'Bearer ' + String(b.accessToken || '') }, muteHttpExceptions: true });
      if (r.getResponseCode() !== 200) throw new Error('Microsoft не підтвердив вхід');
      const me = JSON.parse(r.getContentText());
      email = low_(me.mail || me.userPrincipalName); name = me.displayName || '';
    }
  } catch (e) { return { ok: false, error: 'Вхід не підтверджено: ' + e.message }; }
  return startSession_(email, prov, name);
}
function startSession_(email, method, name) {
  if (!/@/.test(email)) return { ok: false, error: 'Не вдалося визначити адресу пошти' };
  const p = personByEmail_(email);
  if (!p && !admins_().includes(email)) return { ok: false, error: `Доступ не надано: адреси ${email} немає в списку порталу. Зверніться до керівника ВЛНК, щоб він вказав її у вашій картці.` };
  const token = randHex_(32), t = Date.now(), pid = p ? p.id : '';
  withLock_(() => {
    sh_('sessions').appendRow([token, email, pid, method, t, t]);
    if (pid) {
      const v = vals_('logins'), i = v.findIndex(r => String(r[0]) === String(pid)), sh = sh_('logins');
      if (i < 0) sh.appendRow([pid, t, 1, t, method, t]);
      else sh.getRange(i + 2, 2, 1, 5).setValues([[t, Number(v[i][2] || 0) + 1, v[i][3] || t, method, t]]);
    }
  });
  return { ok: true, token, user: pubUser_(userOf_(email, p, name)) };
}
/** Вхід за кодом на пошту (для відповідальних від замовника з корпоративною адресою). */
function requestCode_(b) {
  const email = low_(b.email);
  if (!/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(email)) return { ok: false, error: 'Вкажіть коректний email' };
  const c = CacheService.getScriptCache(), k = 'CODE_' + email;
  const prev = JSON.parse(c.get(k) || 'null');
  if (prev && Date.now() - prev.at < 60e3) return { ok: false, error: 'Код уже надіслано — зачекайте хвилину' };
  const p = personByEmail_(email);
  if (!p && !admins_().includes(email)) return { ok: true, msg: 'Якщо адреса є в списку порталу, на неї надійде код.' };
  const code = String(Math.floor(100000 + Math.random() * 900000));
  c.put(k, JSON.stringify({ code, at: Date.now(), tries: 0 }), 600);
  const m = sendMail_({ to: email, subject: APP + ' — код входу ' + code, html: `<p>Код входу в портал <b>${APP}</b>: <b style="font-size:20px">${code}</b></p><p>Код діє 10 хвилин. Якщо ви не входили — просто ігноруйте цей лист.</p>` });
  if (!m.ok) return m;
  return { ok: true, msg: 'Код надіслано на ' + email };
}
function verifyCode_(b) {
  const email = low_(b.email), c = CacheService.getScriptCache(), k = 'CODE_' + email;
  const s = JSON.parse(c.get(k) || 'null');
  if (!s) return { ok: false, error: 'Код застарів — отримайте новий' };
  if (s.tries >= 5) { c.remove(k); return { ok: false, error: 'Забагато спроб — отримайте новий код' }; }
  if (String(b.code || '').replace(/\D/g, '') !== s.code) { s.tries++; c.put(k, JSON.stringify(s), 600); return { ok: false, error: 'Невірний код' }; }
  c.remove(k);
  return startSession_(email, 'code', '');
}
function auth_(token) {
  token = String(token || '');
  if (!/^[a-f0-9]{64}$/.test(token)) return null;
  const v = vals_('sessions'), i = v.findIndex(r => r[0] === token);
  if (i < 0) return null;
  const [, email, pid0, , created, seen] = v[i], now = Date.now();
  if (now - Number(created) > SESSION_DAYS * 864e5) { delSession_(token); return null; }
  let p = null;
  if (pid0) { p = getRow_('Персонал', pid0); if (!p || truthy_(p.deleted) || ![p.email, p.emailCorp].some(e => low_(e) === email)) p = null; }
  else p = personByEmail_(email);
  if (!p && !admins_().includes(email)) { delSession_(token); return null; }
  if (now - Number(seen || 0) > 10 * 60e3) {
    const sh = sh_('sessions'); sh.getRange(i + 2, 3, 1, 4).setValues([[p ? p.id : '', v[i][3], created, now]]);
    if (p) { const lv = vals_('logins'), j = lv.findIndex(r => String(r[0]) === String(p.id)); if (j >= 0) sh_('logins').getRange(j + 2, 6).setValue(now); }
  }
  const u = userOf_(email, p);
  u.token = token;
  return u;
}
function delSession_(token) {
  withLock_(() => { const v = vals_('sessions'), i = v.findIndex(r => r[0] === String(token)); if (i >= 0) sh_('sessions').deleteRow(i + 2); });
}
function accessInfo_() {
  const logins = {}, seen = {};
  vals_('logins').forEach(r => { logins[r[0]] = [r[1], r[2], r[3], r[4]]; if (r[5]) seen[r[0]] = r[5]; });
  return { logins, seen, pins: [] };
}

// ═════════ синхронізація ═════════
function allowWrite_(u, t, r) {
  if (u.role === 'керівник') return r;
  if (u.role === 'відвідувач') return t === 'Протоколи' && !truthy_(r.deleted) ? r : null;
  if (t === 'Персонал') {
    if (!u.person || String(r.id) !== String(u.person.id) || truthy_(r.deleted)) return null;
    return Object.assign({}, r, { role: u.person.role, email: u.person.email, emailCorp: u.person.emailCorp });
  }
  return r;
}
function sync_(u, b) {
  const changes = Array.isArray(b.changes) ? b.changes.slice(0, 2000) : [];
  const rejected = [], byKey = new Map(), mine = new Set();
  changes.forEach(c => {
    if (!c || !okTable_(c.t) || !c.r || typeof c.r !== 'object' || !okId_(c.r.id)) return;
    let r = allowWrite_(u, c.t, c.r);
    if (r && JSON.stringify(r).length > CHUNK * MAXCH) r = null;
    if (!r) { rejected.push({ t: c.t, id: String(c.r.id) }); return; }
    byKey.set(c.t + '|' + r.id, { t: c.t, r });
  });
  // передача обладнання змінює власника в «Обладнанні»
  [...byKey.values()].forEach(({ t, r }) => {
    if (t !== 'Переміщення' || truthy_(r.deleted) || !r.equipId || byKey.has('Обладнання|' + r.equipId)) return;
    const e = getRow_('Обладнання', r.equipId); if (!e) return;
    byKey.set('Обладнання|' + e.id, { t: 'Обладнання', r: Object.assign({}, e, { holderType: r.toType, holderId: r.toId, condition: r.condition, updatedAt: Date.now(), updatedBy: u.email }), server: true });
  });
  byKey.forEach((x, k) => { if (!x.server) mine.add(k); });
  upsertMany_([...byKey.values()]);
  ROWS_ = null;
  const since = Math.max(0, Math.floor(Number(b.since) || 0));
  const vis = u.role === 'відвідувач';
  const list = rowsAll_().v.filter(r => Number(r[2]) > since && (!vis || VISITOR_READ.includes(r[0]))).sort((a, c) => a[2] - c[2]);
  const page = list.slice(0, PAGE), data = {};
  let last = since;
  page.forEach(r => {
    last = Number(r[2]);
    if (mine.has(r[0] + '|' + r[1])) return;
    let d; try { d = JSON.parse(joinData_(r)); } catch (e) { return; }
    if (vis && r[0] === 'Персонал' && String(r[1]) !== String(u.personId)) { const m = {}; VISITOR_PERSON_FIELDS.forEach(f => { if (d[f] !== undefined) m[f] = d[f]; }); d = m; }
    (data[r[0]] = data[r[0]] || []).push(d);
  });
  const res = { ok: true, serverTime: last, more: list.length > PAGE, apiVer: VER, user: pubUser_(u), rejected, data };
  if (u.role === 'керівник') res.access = accessInfo_();
  return res;
}
function invite_(u, b) {
  if (u.role !== 'керівник') return { ok: false, error: 'Лише для керівника' };
  const p = getRow_('Персонал', b.personId);
  if (!p) return { ok: false, error: 'Людину не знайдено' };
  const email = low_(b.email);
  if (!/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(email)) return { ok: false, error: 'Вкажіть коректний email' };
  const other = personByEmail_(email);
  if (other && other.id !== p.id) return { ok: false, error: 'Цей email уже вказано в іншої людини' };
  const row = Object.assign({}, p, { email, invitedAt: Date.now(), invitedBy: u.name, updatedAt: Date.now(), updatedBy: u.email });
  upsertMany_([{ t: 'Персонал', r: row }]);
  let mailed = false, mailError = '';
  if (b.send) {
    const m = sendMail_({ to: email, replyTo: u.email, subject: 'Запрошення до порталу ' + APP, html:
      `<p>Вітаємо, ${esc_(p.pib || '')}!</p><p>${esc_(u.name || 'Керівник')} запрошує вас до порталу <b>${APP}</b>.</p>` +
      `<p>Адреса порталу: <a href="${PORTAL_URL}">${PORTAL_URL}</a></p>` +
      `<p>Вхід — кнопкою «Увійти через Google» з адресою <b>${esc_(email)}</b> або «Увійти за кодом на пошту».</p>` +
      '<p>На телефоні портал можна встановити як застосунок: Chrome → меню ⋮ → «Встановити застосунок»; iPhone (Safari) → «Поділитися» → «На початковий екран».</p>' });
    mailed = !!m.ok; if (!m.ok) mailError = m.error;
  }
  return { ok: true, row, mailed, mailError, access: accessInfo_() };
}
function importRows_(rows) {
  rows = Array.isArray(rows) ? rows.slice(0, 1000) : [];
  const map = new Map(vals_('filemap').map(r => [String(r[0]), String(r[1])]));
  const list = []; let bad = 0;
  rows.forEach(x => {
    if (!x || !okTable_(x.t) || !x.r || !okId_(x.r.id)) { bad++; return; }
    const r = Object.assign({}, x.r, { id: String(x.r.id) });
    Object.values(SLOT_FIELDS).forEach(([fUrl, , fId]) => { if (r[fId] && map.has(String(r[fId]))) { r[fId] = map.get(String(r[fId])); r[fUrl] = ''; } });
    if (r.fileKey && map.has(String(r.fileKey))) r.fileKey = map.get(String(r.fileKey)); // шаблони й документи за шаблонами
    if (r.versions) { const vs = arr_(r.versions); let ch = false; vs.forEach(v => { if (v.fileId && map.has(String(v.fileId))) { v.fileId = map.get(String(v.fileId)); v.file = ''; ch = true; } }); if (ch) r.versions = JSON.stringify(vs); }
    if (Array.isArray(r.files) || (typeof r.files === 'string' && /^\[/.test(r.files))) { const fs = arr_(r.files); let ch = false; fs.forEach(f => { if (f.key && map.has(String(f.key))) { f.key = map.get(String(f.key)); f.url = '#/gfile/' + encodeURIComponent(f.key); ch = true; } }); if (ch) r.files = JSON.stringify(fs); }
    list.push({ t: x.t, r });
  });
  upsertMany_(list);
  return { ok: true, saved: list.length, bad };
}

// ═════════ файли (Google Диск) ═════════
const safeName_ = s => String(s || '').replace(/[\\/:*?"<>|#%\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim().replace(/^\.+|\.+$/g, '').slice(0, 150) || 'Файл';
const extOf_ = (name, mime) => (String(name || '').match(/\.[A-Za-z0-9]{2,5}$/) || [''])[0] || (/pdf/.test(mime) ? '.pdf' : /jpe?g/.test(mime) ? '.jpg' : /png/.test(mime) ? '.png' : '');
function folderFor_(parts) {
  let f = DriveApp.getFolderById(prop_('FILES_FOLDER_ID'));
  parts.forEach(n => { const it = f.getFoldersByName(n); f = it.hasNext() ? it.next() : f.createFolder(n); });
  return f;
}
function fileRec_(key) { const v = vals_('files'); const r = v.find(x => x[0] === key); return r ? { key: r[0], id: r[1], mime: r[2] } : null; }
function freeKey_(folders, name) {
  const keys = new Set(vals_('files').map(r => r[0])), base = folders.join('/') + '/';
  let key = base + name;
  if (!keys.has(key)) return key;
  const m = name.match(/^(.*?)(\.[A-Za-z0-9]{2,5})?$/);
  for (let i = 2; i < 200; i++) { key = base + m[1] + ' (' + i + ')' + (m[2] || ''); if (!keys.has(key)) return key; }
  return base + m[1] + ' ' + Date.now() + (m[2] || '');
}
function putFile_(key, bytes, mime) {
  const parts = key.split('/'), name = parts.pop();
  const f = folderFor_(parts).createFile(Utilities.newBlob(bytes, mime || 'application/octet-stream', name));
  withLock_(() => sh_('files').appendRow([key, f.getId(), mime || '', Date.now()]));
  return key;
}
function readFile_(key) {
  const rec = fileRec_(String(key));
  if (!rec) return null;
  const blob = DriveApp.getFileById(rec.id).getBlob();
  return { blob, name: key.split('/').pop(), mime: rec.mime || blob.getContentType() };
}
function filePlace_(t, p, slot, origName, mime, by) {
  const o = p.objectId ? getRow_('Обʼєкти', p.objectId) || {} : {};
  const ext = extOf_(origName, mime);
  let folders, name;
  if (slot === 'order') { folders = ['Накази', o.short || 'Без обʼєкта']; name = 'Наказ' + (p.orderNo ? ' № ' + p.orderNo : '') + ' — ' + (o.short || '') + ' — Б' + (p.brigade || '') + ' ' + (p.dateFrom || ''); }
  else if (t === 'Протоколи') {
    folders = ['Протоколи НК', o.short || 'Без обʼєкта'];
    name = 'Протокол' + (p.number ? ' № ' + p.number : '') + ' — ' + (p.method || 'НК') + ' — ' + (o.short || '') + ' ' + (p.date || '');
    if (p.fileId) name += ' — оновлена версія ' + (arr_(p.versions).length + 2) + ' від ' + uaDate_(new Date().toISOString()) + (by ? ' (' + by + ')' : '');
  } else if (t === 'Документи') { folders = ['Інструкції та НД', p.kind || 'Інше']; name = String(p.title || 'Документ').slice(0, 120) + (p.version ? ' (ред. ' + p.version + ')' : ''); }
  else if (t === 'Сертифікати') { const pp = getRow_('Персонал', p.personId) || {}; folders = ['Сертифікати НК', pp.pib || 'Без ПІБ']; name = 'Сертифікат ' + (p.method || 'НК') + (p.level ? ' ' + p.level + ' рів.' : '') + (p.number ? ' № ' + p.number : '') + ' — ' + (pp.pib || ''); }
  else if (t === 'ФотоОбладнання') { folders = ['Обладнання', 'Фото']; name = 'Фото ' + (p.stage || '') + ' ' + (p.date || '') + ' ' + p.id; }
  else if (t === 'Авто') { folders = ['Авто', [p.name, p.plate].filter(Boolean).join(' ') || 'Без назви']; name = 'Техпаспорт ' + [p.name, p.plate, p.regSeries, p.regNo].filter(Boolean).join(' '); }
  else if (t === 'Обладнання') { folders = ['Обладнання', p.name || p.invNo || 'Без назви']; name = (slot === 'pass' ? 'Паспорт ' : 'Свідоцтво про калібрування ') + (p.name || '') + (p.invNo ? ' інв. ' + p.invNo : ''); }
  else { folders = [t]; name = origName || p.id; }
  return { folders: folders.map(safeName_), name: safeName_(name) + ext };
}
function upload_(u, b, a) {
  const imp = a === 'importfile';
  const k = imp ? { t: b.t, slot: b.slot || 'file' } : KIND[a];
  if (!k || !okTable_(k.t) || !SLOT_FIELDS[k.slot]) return { ok: false, error: 'Невідома дія' };
  if (imp && u.role !== 'керівник') return { ok: false, error: 'Лише для керівника' };
  if (u.role === 'відвідувач' && a !== 'uploadproto') return { ok: false, error: 'Недостатньо прав' };
  return storeFile_(u, k, imp, a === 'upload' ? b.taskId : b.id, b);
}
function storeFile_(u, k, imp, id, b) {
  const p = getRow_(k.t, id);
  if (!p) return { ok: false, error: imp ? 'NOROW' : (k.t === 'Завдання' ? 'NOTASK' : 'NOROW') };
  const bytes = Utilities.base64Decode(String(b.data || ''));
  if (!bytes.length) return { ok: false, error: 'Порожній файл' };
  if (bytes.length > MAX_FILE) return { ok: false, error: 'Файл завеликий (понад 35 МБ)' };
  const mime = String(b.mime || 'application/octet-stream').slice(0, 100), origName = String(b.name || '').slice(0, 200), by = String(b.by || u.name || '').slice(0, 80);
  const [fUrl, fName, fId] = SLOT_FIELDS[k.slot];
  if (imp) {
    const src = String(b.src || '').slice(0, 300);
    const had = src ? vals_('filemap').find(r => String(r[0]) === src) : null;
    let key = had && had[1];
    if (!key) {
      const pl = filePlace_(k.t, Object.assign({}, p, { fileId: '' }), k.slot, origName, mime, '');
      key = putFile_(freeKey_(pl.folders, origName ? safeName_(origName) : pl.name), bytes, mime);
      if (src) withLock_(() => sh_('filemap').appendRow([src, key]));
    }
    ROWS_ = null;
    const cur = getRow_(k.t, id) || p;
    let row;
    if (b.ver) {
      const vs = arr_(cur.versions), v = vs.find(x => String(x.v) === String(b.ver));
      if (!v) return { ok: false, error: 'Версію не знайдено' };
      Object.assign(v, { fileId: key, file: '' }); row = Object.assign({}, cur, { versions: JSON.stringify(vs) });
    } else row = Object.assign({}, cur, { [fUrl]: '', [fId]: key, [fName]: cur[fName] || origName || key.split('/').pop() });
    upsertMany_([{ t: k.t, r: row }]);
    return { ok: true, key, row };
  }
  const pl = filePlace_(k.t, p, k.slot, origName, mime, by);
  const key = putFile_(freeKey_(pl.folders, pl.name), bytes, mime);
  const label = key.split('/').pop(), patch = { [fUrl]: '', [fName]: label, [fId]: key };
  if (k.t === 'Протоколи' && k.slot === 'file' && p.fileId) {
    const vs = arr_(p.versions);
    vs.push({ v: vs.length + 1, fileName: p.fileName || '', fileId: p.fileId, file: '', at: p.verAt || '', by: p.verBy || p.enteredBy || '' });
    Object.assign(patch, { versions: JSON.stringify(vs), verAt: Date.now(), verBy: by });
  }
  upsertMany_([{ t: k.t, r: Object.assign({}, p, patch, { updatedAt: Date.now(), updatedBy: u.email }) }]);
  return { ok: true, file: Object.assign({ id: p.id }, patch), label, cacheId: key };
}
const genKeyOk_ = key => typeof key === 'string' && key.length < 600 && key.indexOf('..') < 0 && GEN_DIRS.some(d => key.indexOf(d + '/') === 0);
function uploadGen_(u, b) {
  const dir = String(b.dir || '').split('/').map(safeName_).filter(Boolean).slice(0, 4);
  if (!dir.length || !GEN_DIRS.includes(dir[0])) return { ok: false, error: 'Некоректна тека' };
  if (u.role === 'відвідувач' || (u.role !== 'керівник' && dir[0] !== 'Сформовані документи')) return { ok: false, error: 'Недостатньо прав' };
  const bytes = Utilities.base64Decode(String(b.data || ''));
  if (!bytes.length) return { ok: false, error: 'Порожній файл' };
  if (bytes.length > MAX_FILE) return { ok: false, error: 'Файл завеликий (понад 35 МБ)' };
  const key = putFile_(freeKey_(dir, safeName_(String(b.name || 'Документ').slice(0, 200))), bytes, String(b.mime || 'application/octet-stream').slice(0, 100));
  return { ok: true, key, name: key.split('/').pop() };
}
function getFile_(u, b) {
  if (b.key) {
    if (u.role === 'відвідувач' || !genKeyOk_(String(b.key))) return { ok: false, error: 'Недостатньо прав' };
    const f = readFile_(String(b.key));
    if (!f) return { ok: false, error: 'Файл відсутній у сховищі' };
    return { ok: true, data: Utilities.base64Encode(f.blob.getBytes()), name: f.name, mime: f.mime, fileId: String(b.key) };
  }
  const t = b.table || b.t, slot = b.slot || 'file';
  if (!okTable_(t) || !SLOT_FIELDS[slot]) return { ok: false, error: 'Некоректний запит' };
  if (u.role === 'відвідувач' && !VISITOR_READ.includes(t)) return { ok: false, error: 'Недостатньо прав' };
  const p = getRow_(t, b.id || '');
  if (!p || (truthy_(p.deleted) && u.role !== 'керівник')) return { ok: false, error: 'Файл не знайдено' };
  const [, fName, fId] = SLOT_FIELDS[slot];
  let key = p[fId], name = p[fName];
  if (b.ver) { const v = arr_(p.versions).find(x => String(x.v) === String(b.ver)); if (!v) return { ok: false, error: 'Версію не знайдено' }; key = v.fileId; name = v.fileName; }
  if (!key) return { ok: false, error: 'Файл не знайдено' };
  const f = readFile_(String(key));
  if (!f) return { ok: false, error: 'Файл відсутній у сховищі' };
  return { ok: true, data: Utilities.base64Encode(f.blob.getBytes()), name: name || f.name, mime: f.mime, fileId: String(key) };
}

// ═════════ перенесення з ВЛНК+ (за ключем, без входу) ═════════
function migrate_(b) {
  const key = prop_('MIGRATE_KEY');
  if (!key || String(b.key || '') !== key) return { ok: false, error: 'Невірний ключ перенесення' };
  const sys = { email: 'migrate', name: 'Перенесення', personId: '', role: 'керівник', person: null };
  if (b.op === 'rows') return importRows_(b.rows);
  if (b.op === 'file') return storeFile_(sys, { t: b.t, slot: b.slot || 'file' }, true, b.id, b);
  if (b.op === 'genfile') {
    // сформовані документи й шаблони: той самий ключ, щоб посилання в рядках працювали
    const src = String(b.src || '');
    if (!genKeyOk_(src)) return { ok: false, error: 'Некоректний ключ файлу' };
    const had = vals_('filemap').find(r => String(r[0]) === src);
    if (had) return { ok: true, key: had[1], skipped: true };
    const parts = src.split('/'), name = parts.pop();
    const k = putFile_(freeKey_(parts.map(safeName_), safeName_(name)), Utilities.base64Decode(String(b.data || '')), String(b.mime || 'application/octet-stream'));
    withLock_(() => sh_('filemap').appendRow([src, k]));
    return { ok: true, key: k };
  }
  if (b.op === 'have') return { ok: true, src: vals_('filemap').map(r => String(r[0])) };
  if (b.op === 'mailcfg') { const c = mailCfg_(); return { ok: true, configured: !!(c.key && c.from) }; }
  if (b.op === 'stat') { const n = {}; rowsAll_().v.forEach(r => { n[r[0]] = (n[r[0]] || 0) + 1; }); return { ok: true, rows: n, files: vals_('files').length }; }
  return { ok: false, error: 'Невідома дія' };
}

// ═════════ пошта: Brevo (якщо налаштовано) або Gmail (MailApp, до 100 отримувачів на добу) ═════════
function mailCfg_() { const c = JSON.parse(prop_('MAIL') || '{}'); return { key: c.key || '', from: c.from || '', fromName: c.fromName || APP }; }
const emailsOf_ = s => [...new Set(String(s || '').split(/[\s,;]+/).map(low_).filter(x => /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(x)))].slice(0, 20);
/** files: [{key, name}] — вкладення з Диска. */
function sendMail_(o) {
  const list = emailsOf_(o.to);
  if (!list.length) return { ok: false, error: 'Вкажіть коректний email' };
  const atts = (o.files || []).map(f => { const r = readFile_(String(f.key)); return r ? { name: f.name || r.name, blob: r.blob } : null; }).filter(Boolean);
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.45;color:#1b2430">${o.html || ''}<p style="color:#7a8594;font-size:12px;margin-top:20px">Лист надіслано з порталу ${APP} — ${PORTAL_URL}</p></div>`;
  const c = mailCfg_();
  if (c.key && c.from) {
    const body = { sender: { email: c.from, name: c.fromName }, to: list.map(email => ({ email })), subject: String(o.subject || '').slice(0, 250), htmlContent: html };
    if (atts.length) body.attachment = atts.map(a => ({ name: a.name, content: Utilities.base64Encode(a.blob.getBytes()) }));
    if (o.replyTo && emailsOf_(o.replyTo)[0]) body.replyTo = { email: emailsOf_(o.replyTo)[0] };
    const r = UrlFetchApp.fetch('https://api.brevo.com/v3/smtp/email', { method: 'post', contentType: 'application/json', headers: { 'api-key': c.key, accept: 'application/json' }, payload: JSON.stringify(body), muteHttpExceptions: true });
    const code = r.getResponseCode(); let j = {}; try { j = JSON.parse(r.getContentText()); } catch (e) { /* */ }
    if (code >= 300) return { ok: false, error: code === 401 ? 'Пошта: невірний ключ API Brevo' : 'Пошта: ' + (j.message || j.code || 'HTTP ' + code) };
    return { ok: true, to: list.join(', '), id: j.messageId || '' };
  }
  if (MailApp.getRemainingDailyQuota() < list.length) return { ok: false, error: 'Вичерпано добовий ліміт листів Gmail — налаштуйте Brevo (Налаштування → Пошта)' };
  const opt = { htmlBody: html, name: APP };
  if (atts.length) opt.attachments = atts.map(a => a.blob.copyBlob().setName(a.name));
  if (o.replyTo && emailsOf_(o.replyTo)[0]) opt.replyTo = emailsOf_(o.replyTo)[0];
  MailApp.sendEmail(list.join(','), String(o.subject || '').slice(0, 250), 'Відкрийте лист у форматі HTML', opt);
  return { ok: true, to: list.join(', ') };
}
const P_ = s => `<p>${s}</p>`;
function mailAction_(u, b, a) {
  const self = u.email;
  const canRead = t => u.role !== 'відвідувач' || VISITOR_READ.includes(t);
  const fileOf = (row, fName, fId) => row && row[fId] ? [{ key: String(row[fId]), name: row[fName] || String(row[fId]).split('/').pop() }] : [];
  const okRow = row => row && !truthy_(row.deleted);
  if (a === 'mailcfg') {
    if (u.role !== 'керівник') return { ok: false, error: 'Лише для керівника' };
    const cur = mailCfg_();
    if (b.set) {
      const from = low_(b.from);
      if (from && !emailsOf_(from).length) return { ok: false, error: 'Некоректна адреса відправника' };
      props_().setProperty('MAIL', JSON.stringify({ key: b.key ? String(b.key).trim() : (b.clear ? '' : cur.key), from: from || cur.from, fromName: String(b.fromName || cur.fromName || '').trim().slice(0, 80) }));
    }
    const c = mailCfg_();
    // без Brevo листи йдуть з Gmail акаунта порталу (до 100 отримувачів на добу)
    const gm = Session.getEffectiveUser().getEmail();
    return { ok: true, configured: true, hasKey: !!c.key, from: c.key && c.from ? c.from : gm + ' (Gmail, ще ' + MailApp.getRemainingDailyQuota() + ' листів сьогодні)', fromName: c.fromName, fromEnv: false };
  }
  if (a === 'mailtest') { if (u.role !== 'керівник') return { ok: false, error: 'Лише для керівника' }; return sendMail_({ to: b.email || self, subject: APP + ' — тестовий лист', html: P_('Пошта порталу працює.') }); }
  if (a === 'mailorder') {
    const t = getRow_('Завдання', b.taskId); if (!okRow(t)) return { ok: false, error: 'Завдання не знайдено' };
    const f = fileOf(t, 'orderFileName', 'orderFileId'); if (!f.length) return { ok: false, error: 'До завдання ще не завантажено наказ' };
    return sendMail_({ to: self, subject: 'Наказ на відрядження — ' + f[0].name, html: P_(`Наказ до завдання з ${uaDate_(t.dateFrom)} по ${uaDate_(t.dateTo || t.dateFrom)}.`), files: f });
  }
  if (a === 'mailproto') {
    const p = getRow_('Протоколи', b.id); if (!okRow(p) || !canRead('Протоколи')) return { ok: false, error: 'Протокол не знайдено' };
    const f = fileOf(p, 'fileName', 'fileId'); if (!f.length) return { ok: false, error: 'Файл протоколу ще не завантажено' };
    return sendMail_({ to: self, subject: 'Протокол НК ' + (p.number ? '№ ' + p.number : f[0].name), html: P_(`Протокол ${esc_(p.number ? '№ ' + p.number : '')} ${p.date ? 'від ' + uaDate_(p.date) : ''}.`), files: f });
  }
  if (a === 'maildoc') {
    if (!canRead('Документи')) return { ok: false, error: 'Недостатньо прав' };
    const d = getRow_('Документи', b.id); if (!okRow(d)) return { ok: false, error: 'Документ не знайдено' };
    const f = fileOf(d, 'fileName', 'fileId');
    const text = d.text ? `<div style="white-space:pre-wrap;border-left:3px solid #ccd;padding-left:10px">${esc_(String(d.text).slice(0, 20000))}</div>` : '';
    const link = d.url ? P_(`Посилання: <a href="${esc_(d.url)}">${esc_(d.url)}</a>`) : '';
    if (!f.length && !text && !link) return { ok: false, error: 'У документі немає файлу чи тексту' };
    return sendMail_({ to: self, subject: d.title || d.name || 'Документ', html: P_(esc_(d.title || d.name || '')) + text + link, files: f });
  }
  if (a === 'mailcert') {
    if (!canRead('Сертифікати')) return { ok: false, error: 'Недостатньо прав' };
    const c = getRow_('Сертифікати', b.id); if (!okRow(c)) return { ok: false, error: 'Сертифікат не знайдено' };
    const f = fileOf(c, 'fileName', 'fileId'); if (!f.length) return { ok: false, error: 'Скан сертифіката ще не завантажено' };
    return sendMail_({ to: self, subject: 'Сертифікат НК' + (c.number ? ' № ' + c.number : ''), html: P_(`Сертифікат ${esc_(c.method || '')} ${c.number ? '№ ' + esc_(c.number) : ''}.`), files: f });
  }
  if (a === 'maileqdoc') {
    if (u.role === 'відвідувач') return { ok: false, error: 'Недостатньо прав' };
    const names = { calib: 'Свідоцтво про калібрування', pass: 'Паспорт обладнання', act: 'Акт приймання-передачі' };
    if (!names[b.kind]) return { ok: false, error: 'Некоректний запит' };
    let f = [], subj = names[b.kind];
    if (b.kind === 'act') { const m = getRow_('Переміщення', b.id); f = fileOf(m, 'actFileName', 'actFileId'); if (m) subj += ' № ' + (m.actNo || '') + ' від ' + uaDate_(m.date); }
    else { const e = getRow_('Обладнання', b.id); f = b.kind === 'pass' ? fileOf(e, 'passFileName', 'passFileId') : fileOf(e, 'fileName', 'fileId'); if (e) subj += ' — ' + (e.name || '') + (e.invNo ? ' інв. ' + e.invNo : ''); }
    if (!f.length) return { ok: false, error: 'Файл ще не завантажено' };
    return sendMail_({ to: b.email, subject: subj, html: P_(esc_(subj) + '.'), files: f, replyTo: self });
  }
  if (a === 'resenddocs') {
    if (u.role === 'відвідувач') return { ok: false, error: 'Недостатньо прав' };
    const T = { 'ЗвітиЗамовнику': 'Табеля для замовника', 'СписанняПММ': 'Списання ПММ', 'ВимогиМатеріалів': 'Вимоги на матеріали' };
    if (!T[b.table]) return { ok: false, error: 'Некоректний запит' };
    const r = getRow_(b.table, b.id); if (!okRow(r)) return { ok: false, error: 'Документи не знайдено' };
    const files = arr_(r.files).filter(f => f.key && genKeyOk_(f.key)).map(f => ({ key: f.key, name: f.name }));
    if (!files.length) return { ok: false, error: 'Немає файлів для надсилання' };
    return sendMail_({ to: b.email, subject: `${T[b.table]} — ${uaDate_(r.dateFrom)}–${uaDate_(r.dateTo)}`, html: P_(`${T[b.table]} за період з ${uaDate_(r.dateFrom)} по ${uaDate_(r.dateTo)}.`), files, replyTo: self });
  }
  if (a === 'mailfiles') {
    if (u.role === 'відвідувач') return { ok: false, error: 'Недостатньо прав' };
    const files = arr_(b.files).filter(f => f && f.key && genKeyOk_(String(f.key))).slice(0, 20).map(f => ({ key: String(f.key), name: String(f.name || '') }));
    if (!files.length) return { ok: false, error: 'Немає файлів' };
    return sendMail_({ to: b.email, subject: String(b.subject || 'Документи з порталу ' + APP), html: P_(esc_(String(b.text || 'Документи у вкладенні.'))), files, replyTo: self });
  }
  return { ok: false, error: 'Невідома дія' };
}

// ═════════ push-сповіщення (VAPID ES256; ключі створює керівник у порталі) ═════════
const pidOf_ = u => u.personId || 'e:' + u.email;
const shortName_ = pib => { const a = String(pib || '').trim().split(/\s+/); return a.length >= 3 ? a[0] + ' ' + a[1][0] + '.' + a[2][0] + '.' : String(pib || ''); };
function pushAction_(u, b) {
  const op = String(b.op || ''), pid = u.email ? pidOf_(u) : '';
  if (op === 'info') return { ok: true, key: prop_('VAPID_PUB') || '', server: 'gas' };
  if (op === 'setvapid') {
    if (u.role !== 'керівник') return { ok: false, error: 'Ключі створює керівник' };
    const j = b.jwk || {};
    if (j.kty !== 'EC' || j.crv !== 'P-256' || !j.d || !j.x || !j.y) return { ok: false, error: 'Невірний ключ' };
    if (prop_('VAPID_PUB') && !b.replace) return { ok: false, error: 'Ключі вже створено', key: prop_('VAPID_PUB') };
    const pub = b64u_([4].concat(unb64u_(j.x), unb64u_(j.y)));
    props_().setProperties({ VAPID_D: j.d, VAPID_PUB: pub });
    if (b.replace) withLock_(() => { const sh = sh_('push_subs'); if (sh.getLastRow() > 1) sh.deleteRows(2, sh.getLastRow() - 1); });
    return { ok: true, key: pub };
  }
  if (op === 'subscribe') {
    const s = b.sub || {};
    if (!/^https:\/\//.test(String(s.endpoint || '')) || !s.keys) return { ok: false, error: 'Немає підписки' };
    withLock_(() => {
      const sh = sh_('push_subs'), v = vals_('push_subs');
      const i = v.findIndex(r => r[0] === s.endpoint), line = [String(s.endpoint), pid, JSON.stringify(b.prefs || {}), String(b.device || '').slice(0, 60), Date.now()];
      if (i >= 0) sh.getRange(i + 2, 1, 1, 5).setValues([line]); else sh.appendRow(line);
      const mine = vals_('push_subs').map((r, k) => ({ r, k })).filter(x => x.r[1] === pid).sort((a, c) => c.r[4] - a.r[4]).slice(SUBS_PER_PERSON);
      mine.map(x => x.k).sort((a, c) => c - a).forEach(k => sh.deleteRow(k + 2));
    });
    return { ok: true };
  }
  if (op === 'unsubscribe') {
    if (b.endpoint) withLock_(() => { const v = vals_('push_subs'), i = v.findIndex(r => r[0] === b.endpoint && r[1] === pid); if (i >= 0) sh_('push_subs').deleteRow(i + 2); });
    return { ok: true };
  }
  if (op === 'inbox') {
    let items = [];
    withLock_(() => {
      const sh = sh_('push_inbox'), v = vals_('push_inbox'), now = Date.now(), del = [];
      v.forEach((r, k) => { if (r[0] === pid) { if (now - r[2] < INBOX_TTL) { try { items.push(JSON.parse(r[1])); } catch (e) { /* */ } } del.push(k); } else if (now - r[2] > INBOX_TTL) del.push(k); });
      del.sort((a, c) => c - a).forEach(k => sh.deleteRow(k + 2));
    });
    return { ok: true, items: items.slice(-INBOX_MAX) };
  }
  if (op === 'test') {
    const subs = vals_('push_subs').filter(r => r[1] === pid).map(r => ({ endpoint: r[0], pid: r[1] }));
    if (!subs.length) return { ok: false, error: 'На цьому акаунті немає підписаних пристроїв' };
    withLock_(() => sh_('push_inbox').appendRow([pid, JSON.stringify({ title: '🔔 ' + APP + ' — тестове сповіщення', body: 'Сповіщення на телефон працюють.', href: '#/notifs', kind: 'test', at: Date.now() }), Date.now()]));
    return Object.assign({ ok: true }, wake_(subs));
  }
  if (op === 'status') {
    const v = vals_('push_subs');
    return { ok: true, devices: v.length, people: new Set(v.map(r => r[1])).size, mine: v.filter(r => r[1] === pid).map(r => ({ dev: r[3], at: r[4] })) };
  }
  if (op === 'notify') {
    if (u.role === 'відвідувач') return { ok: false, error: 'Немає доступу' };
    const evs = (Array.isArray(b.events) ? b.events : []).slice(0, 30).filter(e => e && e.title);
    if (!evs.length) return { ok: true, sent: 0 };
    const by = shortName_(u.name), now = Date.now(), msgs = {}, toWake = {};
    vals_('push_subs').filter(r => r[1] !== pid).forEach(r => {
      let p = {}; try { p = JSON.parse(r[2] || '{}') || {}; } catch (e) { p = {}; }
      evs.forEach(e => {
        if (e.kind === 'news' && p.news === false) return;
        if (e.kind === 'mat' && p.mats === false) return;
        if (e.kind === 'task' || e.kind === 'mat') {
          const mode = p.tasks || 'mine';
          if (e.kind === 'task' && mode === 'off') return;
          if (mode === 'mine' && Array.isArray(e.mine) && e.mine.length && e.mine.indexOf(r[1]) < 0) return;
        }
        msgs[r[1] + '|' + e.title + '|' + (e.body || '')] = [r[1], JSON.stringify({ title: String(e.title).slice(0, 120), body: String(e.body || '').slice(0, 400), href: String(e.href || '#/notifs').slice(0, 120), kind: e.kind, by, at: now }), now];
        toWake[r[0]] = { endpoint: r[0], pid: r[1] };
      });
    });
    const lines = Object.values(msgs);
    if (!lines.length) return { ok: true, sent: 0 };
    withLock_(() => { const sh = sh_('push_inbox'); sh.getRange(sh.getLastRow() + 1, 1, lines.length, 3).setValues(lines); });
    const w = wake_(Object.values(toWake));
    return { ok: true, sent: w.sent, gone: w.gone };
  }
  return { ok: false, error: 'Невідома дія' };
}
function wake_(subs) {
  const pub = prop_('VAPID_PUB'); if (!pub || !subs.length) return { sent: 0, gone: 0 };
  const jwts = {};
  const reqs = subs.map(s => {
    const aud = s.endpoint.match(/^https:\/\/[^\/]+/)[0];
    jwts[aud] = jwts[aud] || vapidJwt_(aud);
    return { url: s.endpoint, method: 'post', muteHttpExceptions: true, payload: '', headers: { TTL: '86400', Urgency: 'high', Authorization: 'vapid t=' + jwts[aud] + ', k=' + pub } };
  });
  const res = UrlFetchApp.fetchAll(reqs), gone = [];
  res.forEach((r, i) => { const c = r.getResponseCode(); if (c === 404 || c === 410) gone.push(subs[i].endpoint); });
  if (gone.length) withLock_(() => { const v = vals_('push_subs'); v.map((r, k) => gone.indexOf(r[0]) >= 0 ? k : -1).filter(k => k >= 0).sort((a, c) => c - a).forEach(k => sh_('push_subs').deleteRow(k + 2)); });
  return { sent: res.length - gone.length, gone: gone.length };
}
function vapidJwt_(aud) {
  const c = CacheService.getScriptCache(), ck = 'JWT_' + hex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, aud)), hit = c.get(ck);
  if (hit) return hit;
  const d = prop_('VAPID_D'); if (!d) throw new Error('Не створено ключі VAPID');
  const head = b64u_(bytesOf_('{"typ":"JWT","alg":"ES256"}'));
  const body = b64u_(bytesOf_(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 3600, sub: PORTAL_URL })));
  const input = head + '.' + body;
  const jwt = input + '.' + b64u_(es256Sign_(unb64u_(d), bytesOf_(input)));
  c.put(ck, jwt, 3000);
  return jwt;
}
function bytesOf_(s) { return Utilities.newBlob(String(s)).getBytes().map(b => b & 255); }
function b64u_(bytes) { return Utilities.base64EncodeWebSafe(bytes.map(b => b > 127 ? b - 256 : b)).replace(/=+$/, ''); }
function unb64u_(s) { s = String(s).replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Utilities.base64Decode(s).map(b => b & 255); }
function sha256b_(bytes) { return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, bytes.map(b => b > 127 ? b - 256 : b)).map(b => b & 255); }
function hmac_(key, msg) { return Utilities.computeHmacSignature(Utilities.MacAlgorithm.HMAC_SHA_256, msg.map(b => b > 127 ? b - 256 : b), key.map(b => b > 127 ? b - 256 : b)).map(b => b & 255); }
// ECDSA P-256 з детермінованим k (RFC 6979)
const EC_P = BigInt('0xffffffff00000001000000000000000000000000ffffffffffffffffffffffff');
const EC_N = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');
const EC_A = EC_P - BigInt(3);
const EC_G = [BigInt('0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296'), BigInt('0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5')];
function mod_(a, m) { const r = a % m; return r < BigInt(0) ? r + m : r; }
function inv_(a, m) { let lm = BigInt(1), hm = BigInt(0), low = mod_(a, m), high = m; while (low > BigInt(1)) { const r = high / low; const nm = hm - lm * r, nw = high - low * r; hm = lm; high = low; lm = nm; low = nw; } return mod_(lm, m); }
function jDouble_(P) {
  const X = P[0], Y = P[1], Z = P[2]; if (Y === BigInt(0)) return [BigInt(0), BigInt(1), BigInt(0)];
  const ysq = mod_(Y * Y, EC_P), S = mod_(BigInt(4) * X * ysq, EC_P), M = mod_(BigInt(3) * X * X + EC_A * Z * Z * Z * Z, EC_P);
  const nx = mod_(M * M - BigInt(2) * S, EC_P), ny = mod_(M * (S - nx) - BigInt(8) * ysq * ysq, EC_P), nz = mod_(BigInt(2) * Y * Z, EC_P);
  return [nx, ny, nz];
}
function jAdd_(P, Q) {
  if (P[2] === BigInt(0)) return Q; if (Q[2] === BigInt(0)) return P;
  const U1 = mod_(P[0] * Q[2] * Q[2], EC_P), U2 = mod_(Q[0] * P[2] * P[2], EC_P), S1 = mod_(P[1] * Q[2] * Q[2] * Q[2], EC_P), S2 = mod_(Q[1] * P[2] * P[2] * P[2], EC_P);
  if (U1 === U2) return S1 !== S2 ? [BigInt(0), BigInt(1), BigInt(0)] : jDouble_(P);
  const H = mod_(U2 - U1, EC_P), R = mod_(S2 - S1, EC_P), H2 = mod_(H * H, EC_P), H3 = mod_(H * H2, EC_P), U1H2 = mod_(U1 * H2, EC_P);
  const nx = mod_(R * R - H3 - BigInt(2) * U1H2, EC_P), ny = mod_(R * (U1H2 - nx) - S1 * H3, EC_P), nz = mod_(H * P[2] * Q[2], EC_P);
  return [nx, ny, nz];
}
function jMul_(k) {
  let R = [BigInt(0), BigInt(1), BigInt(0)], Q = [EC_G[0], EC_G[1], BigInt(1)];
  while (k > BigInt(0)) { if (k & BigInt(1)) R = jAdd_(R, Q); Q = jDouble_(Q); k >>= BigInt(1); }
  const zi = inv_(R[2], EC_P); return [mod_(R[0] * zi * zi, EC_P), mod_(R[1] * zi * zi * zi, EC_P)];
}
function big_(bytes) { let h = '0x'; bytes.forEach(b => { h += ('0' + b.toString(16)).slice(-2); }); return BigInt(h); }
function be32_(n) { let h = n.toString(16); while (h.length < 64) h = '0' + h; const out = []; for (let i = 0; i < 64; i += 2) out.push(parseInt(h.substr(i, 2), 16)); return out; }
function es256Sign_(dBytes, msg) {
  const d = big_(dBytes), z = mod_(big_(sha256b_(msg)), EC_N), x = be32_(d), hb = be32_(z);
  let V = [], K = []; for (let i = 0; i < 32; i++) { V.push(1); K.push(0); }
  K = hmac_(K, V.concat([0], x, hb)); V = hmac_(K, V);
  K = hmac_(K, V.concat([1], x, hb)); V = hmac_(K, V);
  for (;;) {
    V = hmac_(K, V);
    const k = big_(V);
    if (k > BigInt(0) && k < EC_N) {
      const r = mod_(jMul_(k)[0], EC_N);
      if (r !== BigInt(0)) { let s = mod_(inv_(k, EC_N) * (z + r * d), EC_N); if (s !== BigInt(0)) { if (s > EC_N / BigInt(2)) s = EC_N - s; return be32_(r).concat(be32_(s)); } }
    }
    K = hmac_(K, V.concat([0])); V = hmac_(K, V);
  }
}
