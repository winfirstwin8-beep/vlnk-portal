/* Портал ВЛНК+ — листи на email і push-сповіщення на телефон (сервер Cloudflare).
   • Листи: через поштовий сервіс Brevo (безкоштовно до 300 листів на добу). Ключ API, адресу й імʼя відправника
     керівник вводить у порталі (Налаштування → «Пошта»); ключ зберігається лише на сервері й назад не видається.
     Файли до листа Brevo забирає за тимчасовим підписаним посиланням (діє 7 днів), тож сервер не перекодовує великі файли.
   • Push: як у Push.gs — сервер кладе текст у «вхідні» адресата і будить його телефон порожнім push (VAPID, ES256).
     Ключі VAPID створюються автоматично при першому зверненні й зберігаються в базі D1. */

export const NOTIFY_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, pid TEXT NOT NULL, prefs TEXT, dev TEXT, at INTEGER)`,
  `CREATE INDEX IF NOT EXISTS push_subs_pid ON push_subs (pid)`,
  `CREATE TABLE IF NOT EXISTS push_inbox (id INTEGER PRIMARY KEY AUTOINCREMENT, pid TEXT NOT NULL, msg TEXT NOT NULL, at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS push_inbox_pid ON push_inbox (pid)`
];
const INBOX_MAX = 25, INBOX_TTL = 6 * 3600e3, SUBS_PER_PERSON = 4, LINK_DAYS = 7;
const enc = new TextEncoder();
const b64u = bytes => { let s = ''; const b = new Uint8Array(bytes); for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const unb64u = s => { s = String(s).replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Uint8Array.from(atob(s), c => c.charCodeAt(0)); };
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pidOf = u => u.personId || 'e:' + u.email;

async function metaGet(env, k) { const r = await env.DB.prepare('SELECT v FROM meta WHERE k = ?').bind(k).first(); return r ? r.v : null; }
async function metaSet(env, k, v) { await env.DB.prepare('INSERT INTO meta (k, v) VALUES (?1, ?2) ON CONFLICT (k) DO UPDATE SET v = excluded.v').bind(k, v).run(); }
async function metaJson(env, k) { try { return JSON.parse(await metaGet(env, k) || 'null'); } catch (e) { return null; } }

// ═════════ підписані посилання на файли (для вкладень листів) ═════════
async function linkSecret(env) {
  let s = await metaGet(env, 'linkSecret');
  if (!s) { s = b64u(crypto.getRandomValues(new Uint8Array(32))); await metaSet(env, 'linkSecret', s); }
  return s;
}
async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(await crypto.subtle.sign('HMAC', key, enc.encode(msg)));
}
export async function signedLink(env, origin, key, name) {
  const exp = Date.now() + LINK_DAYS * 864e5;
  const sig = await hmac(await linkSecret(env), key + '|' + exp + '|' + (name || ''));
  // назва файлу — останньою частиною адреси: за розширенням (.docx, .xlsx, .pdf) Brevo визначає тип вкладення
  const nm = name || key.split('/').pop();
  return `${origin}/api/dl/${exp}/${sig}/${b64u(enc.encode(key))}/${b64u(enc.encode(name || ''))}/${encodeURIComponent(nm)}`;
}
/** Відкрите завантаження за підписаним посиланням (з листа). */
export async function signedDownload(env, url) {
  const q = url.searchParams;
  let k = q.get('k') || '', n = q.get('n') || '', e = Number(q.get('e') || 0), s = q.get('s') || '';
  const m = url.pathname.match(/^\/api\/dl\/(\d+)\/([\w-]+)\/([\w-]+)\/([\w-]*)\//);
  if (m) { e = Number(m[1]); s = m[2]; try { const dec = new TextDecoder(); k = dec.decode(unb64u(m[3])); n = m[4] ? dec.decode(unb64u(m[4])) : ''; } catch (err) { k = ''; } }
  if (!k || !s || !e || e < Date.now()) return new Response('Посилання недійсне або термін його дії минув. Відкрийте файл у порталі.', { status: 410, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  const want = await hmac(await linkSecret(env), k + '|' + e + '|' + n);
  if (want !== s) return new Response('Посилання недійсне', { status: 403, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  const o = await env.FILES.get(k);
  if (!o) return new Response('Файл відсутній у сховищі', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  const nm = n || k.split('/').pop();
  return new Response(o.body, { headers: {
    'Content-Type': (o.httpMetadata && o.httpMetadata.contentType) || 'application/octet-stream',
    'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(nm), 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store' } });
}

// ═════════ пошта (Brevo) ═════════
async function mailCfg(env) {
  const c = await metaJson(env, 'mail') || {};
  return { key: env.BREVO_KEY || c.key || '', from: env.MAIL_FROM || c.from || '', fromName: env.MAIL_FROM_NAME || c.fromName || (env.APP_NAME || 'Портал ВЛНК+') };
}
const emailsOf = s => [...new Set(String(s || '').split(/[\s,;]+/).map(x => x.trim().toLowerCase()).filter(x => /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(x)))].slice(0, 20);

/** Надіслати лист. files: [{key, name}] — вкладення з R2 (Brevo забирає їх за підписаним посиланням). */
export async function sendMail(env, origin, { to, subject, html, files = [], replyTo }) {
  const c = await mailCfg(env);
  if (!c.key || !c.from) return { ok: false, error: 'Пошту ще не налаштовано: керівник — Налаштування → «Пошта»' };
  const list = emailsOf(to);
  if (!list.length) return { ok: false, error: 'Вкажіть коректний email' };
  const links = [];
  for (const f of files.filter(f => f && f.key)) links.push({ name: f.name || String(f.key).split('/').pop(), url: await signedLink(env, origin, String(f.key), f.name || '') });
  const linksHtml = links.length ? `<p style="margin-top:16px">Файли${links.length > 1 ? '' : ''} (якщо вкладення не відкривається — завантажте за посиланням, діє ${LINK_DAYS} днів):</p><ul>${links.map(l => `<li><a href="${esc(l.url)}">${esc(l.name)}</a></li>`).join('')}</ul>` : '';
  const body = {
    sender: { email: c.from, name: c.fromName }, to: list.map(email => ({ email })), subject: String(subject || '').slice(0, 250),
    htmlContent: `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.45;color:#1b2430">${html || ''}${linksHtml}<p style="color:#7a8594;font-size:12px;margin-top:20px">Лист надіслано з порталу ${esc(env.APP_NAME || 'Портал ВЛНК+')} — ${esc(origin)}</p></div>`
  };
  if (links.length) body.attachment = links.map(l => ({ url: l.url, name: l.name }));
  if (replyTo && emailsOf(replyTo)[0]) body.replyTo = { email: emailsOf(replyTo)[0] };
  const r = await fetch(env.BREVO_URL || 'https://api.brevo.com/v3/smtp/email', { method: 'POST', headers: { 'api-key': c.key, 'Content-Type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = String(j.message || j.code || ('HTTP ' + r.status));
    if (r.status === 401) return { ok: false, error: 'Пошта: невірний ключ API Brevo' };
    if (/sender/i.test(msg)) return { ok: false, error: 'Пошта: адресу відправника не підтверджено в Brevo (Senders) — ' + msg };
    return { ok: false, error: 'Пошта: ' + msg };
  }
  return { ok: true, to: list.join(', '), id: j.messageId || '' };
}

const P = (s) => `<p>${s}</p>`;
/** Дії порталу з листами. getRow — читання рядка з бази; canRead(t) — чи може користувач читати таблицю. */
export async function mailAction(env, u, b, a, origin, { getRow, canRead, genKeyOk, arr, uaDate }) {
  const self = u.email;
  const fileOf = (row, fName, fId) => row && row[fId] ? [{ key: String(row[fId]), name: row[fName] || String(row[fId]).split('/').pop() }] : [];
  const okRow = (row) => row && !(row.deleted === true || row.deleted === 'true') ;
  if (a === 'mailcfg') {
    if (u.role !== 'керівник') return { ok: false, error: 'Лише для керівника' };
    const cur = await metaJson(env, 'mail') || {};
    if (b.set) {
      const from = String(b.from || '').trim().toLowerCase();
      if (from && !emailsOf(from).length) return { ok: false, error: 'Некоректна адреса відправника' };
      const next = { key: b.key ? String(b.key).trim() : (b.clear ? '' : cur.key || ''), from: from || cur.from || '', fromName: String(b.fromName || cur.fromName || '').trim().slice(0, 80) };
      await metaSet(env, 'mail', JSON.stringify(next));
    }
    const c = await mailCfg(env);
    return { ok: true, configured: !!(c.key && c.from), hasKey: !!c.key, from: c.from, fromName: c.fromName, fromEnv: !!env.BREVO_KEY };
  }
  if (a === 'mailtest') {
    if (u.role !== 'керівник') return { ok: false, error: 'Лише для керівника' };
    return sendMail(env, origin, { to: b.email || self, subject: 'Портал ВЛНК+ — тестовий лист', html: P('Пошта порталу працює. Цей лист надіслано з налаштувань порталу.') });
  }
  if (a === 'mailorder') {
    const t = await getRow(env, 'Завдання', b.taskId);
    if (!okRow(t) || !canRead('Завдання')) return { ok: false, error: 'Завдання не знайдено' };
    const f = fileOf(t, 'orderFileName', 'orderFileId');
    if (!f.length) return { ok: false, error: 'До завдання ще не завантажено наказ' };
    return sendMail(env, origin, { to: self, subject: 'Наказ на відрядження — ' + (t.objectShort || t.object || f[0].name), html: P(`Наказ до завдання з ${esc(uaDate(t.dateFrom))} по ${esc(uaDate(t.dateTo || t.dateFrom))}.`), files: f });
  }
  if (a === 'mailproto') {
    const p = await getRow(env, 'Протоколи', b.id);
    if (!okRow(p) || !canRead('Протоколи')) return { ok: false, error: 'Протокол не знайдено' };
    const f = fileOf(p, 'fileName', 'fileId');
    if (!f.length) return { ok: false, error: 'Файл протоколу ще не завантажено' };
    return sendMail(env, origin, { to: self, subject: 'Протокол НК ' + (p.number ? '№ ' + p.number : f[0].name), html: P(`Протокол ${esc(p.number ? '№ ' + p.number : '')} ${p.date ? 'від ' + esc(uaDate(p.date)) : ''}.`), files: f });
  }
  if (a === 'maildoc') {
    if (!canRead('Документи')) return { ok: false, error: 'Недостатньо прав' };
    const d = await getRow(env, 'Документи', b.id);
    if (!okRow(d)) return { ok: false, error: 'Документ не знайдено' };
    const f = fileOf(d, 'fileName', 'fileId');
    const text = d.text ? `<div style="white-space:pre-wrap;border-left:3px solid #ccd;padding-left:10px">${esc(String(d.text).slice(0, 20000))}</div>` : '';
    const link = d.url ? P(`Посилання: <a href="${esc(d.url)}">${esc(d.url)}</a>`) : '';
    if (!f.length && !text && !link) return { ok: false, error: 'У документі немає файлу чи тексту' };
    return sendMail(env, origin, { to: self, subject: d.title || d.name || 'Документ', html: P(esc(d.title || d.name || '')) + text + link, files: f });
  }
  if (a === 'mailcert') {
    if (!canRead('Сертифікати')) return { ok: false, error: 'Недостатньо прав' };
    const c = await getRow(env, 'Сертифікати', b.id);
    if (!okRow(c)) return { ok: false, error: 'Сертифікат не знайдено' };
    const f = fileOf(c, 'fileName', 'fileId');
    if (!f.length) return { ok: false, error: 'Скан сертифіката ще не завантажено' };
    return sendMail(env, origin, { to: self, subject: 'Сертифікат НК' + (c.number ? ' № ' + c.number : ''), html: P(`Сертифікат ${esc(c.method || '')} ${c.number ? '№ ' + esc(c.number) : ''}${c.validTo ? ', дійсний до ' + esc(uaDate(c.validTo)) : ''}.`), files: f });
  }
  if (a === 'maileqdoc') {
    if (u.role === 'відвідувач') return { ok: false, error: 'Недостатньо прав' };
    const names = { calib: 'Свідоцтво про калібрування', pass: 'Паспорт обладнання', act: 'Акт приймання-передачі' };
    if (!names[b.kind]) return { ok: false, error: 'Некоректний запит' };
    let f = [], subj = names[b.kind];
    if (b.kind === 'act') { const m = await getRow(env, 'Переміщення', b.id); f = fileOf(m, 'actFileName', 'actFileId'); if (m) subj += ' № ' + (m.actNo || '') + ' від ' + uaDate(m.date); }
    else { const e = await getRow(env, 'Обладнання', b.id); f = b.kind === 'pass' ? fileOf(e, 'passFileName', 'passFileId') : fileOf(e, 'fileName', 'fileId'); if (e) subj += ' — ' + (e.name || '') + (e.invNo ? ' інв. ' + e.invNo : ''); }
    if (!f.length) return { ok: false, error: 'Файл ще не завантажено' };
    return sendMail(env, origin, { to: b.email, subject: subj, html: P(esc(subj) + '.'), files: f, replyTo: self });
  }
  if (a === 'resenddocs') {
    if (u.role === 'відвідувач') return { ok: false, error: 'Недостатньо прав' };
    const T = { 'ЗвітиЗамовнику': 'Табеля для замовника', 'СписанняПММ': 'Списання ПММ', 'ВимогиМатеріалів': 'Вимоги на матеріали' };
    if (!T[b.table]) return { ok: false, error: 'Некоректний запит' };
    const r = await getRow(env, b.table, b.id);
    if (!okRow(r)) return { ok: false, error: 'Документи не знайдено' };
    const fs = arr(r.files), files = fs.filter(f => f.key && genKeyOk(f.key)).map(f => ({ key: f.key, name: f.name })), old = fs.filter(f => !f.key && f.url);
    if (!files.length && !old.length) return { ok: false, error: 'Немає файлів для надсилання' };
    const oldHtml = old.length ? `<p>Файли на Google Диску:</p><ul>${old.map(f => `<li><a href="${esc(f.url)}">${esc(f.name || f.url)}</a></li>`).join('')}</ul>` : '';
    return sendMail(env, origin, { to: b.email, subject: `${T[b.table]} — ${uaDate(r.dateFrom)}–${uaDate(r.dateTo)}`, html: P(`${esc(T[b.table])} за період з ${esc(uaDate(r.dateFrom))} по ${esc(uaDate(r.dateTo))}.`) + oldHtml, files, replyTo: self });
  }
  if (a === 'mailfiles') {
    // документи, щойно сформовані в браузері (Табеля для замовника, списання ПММ, вимоги, документи за шаблонами)
    if (u.role !== 'керівник') return { ok: false, error: 'Лише для керівника' };
    const files = arr(b.files).filter(f => f && f.key && genKeyOk(String(f.key))).slice(0, 20).map(f => ({ key: String(f.key), name: String(f.name || '') }));
    if (!files.length) return { ok: false, error: 'Немає файлів' };
    return sendMail(env, origin, { to: b.email, subject: String(b.subject || 'Документи з порталу ВЛНК+'), html: P(esc(String(b.text || 'Документи у вкладенні.'))), files, replyTo: self });
  }
  return { ok: false, error: 'Невідома дія' };
}

/** Лист-запрошення новій людині. */
export async function mailInvite(env, origin, u, p, email) {
  const html = P(`Вітаємо, ${esc(p.pib || '')}!`) +
    P(`${esc(u.name || 'Керівник')} запрошує вас до порталу <b>${esc(env.APP_NAME || 'Портал ВЛНК+')}</b>.`) +
    P(`Адреса порталу: <a href="${esc(origin)}/">${esc(origin)}/</a>`) +
    P(`Вхід — кнопкою «Увійти через Google» (або «Увійти через Microsoft» для корпоративної адреси) з цією адресою: <b>${esc(email)}</b>.`) +
    P('На телефоні портал можна встановити як застосунок: Chrome → меню ⋮ → «Встановити застосунок»; iPhone (Safari) → «Поділитися» → «На початковий екран».');
  return sendMail(env, origin, { to: email, subject: 'Запрошення до порталу ' + (env.APP_NAME || 'ВЛНК+'), html, replyTo: u.email });
}

// ═════════ push-сповіщення ═════════
async function vapid(env, create) {
  let v = await metaJson(env, 'vapid');
  if (!v && create) {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
    const pub = b64u(new Uint8Array([4, ...unb64u(jwk.x), ...unb64u(jwk.y)]));
    v = { jwk: { kty: 'EC', crv: 'P-256', d: jwk.d, x: jwk.x, y: jwk.y }, pub };
    await metaSet(env, 'vapid', JSON.stringify(v));
  }
  return v;
}
async function vapidJwt(env, v, aud, subject) {
  const key = await crypto.subtle.importKey('jwk', { ...v.jwk, ext: true }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const head = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64u(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 3600, sub: subject })));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(head + '.' + body));
  return head + '.' + body + '.' + b64u(sig);
}
async function wake(env, origin, subs) {
  const v = await vapid(env, false); if (!v || !subs.length) return { sent: 0, gone: 0, codes: [] };
  const jwts = {};
  const res = await Promise.all(subs.map(async s => {
    try {
      const aud = new URL(s.endpoint).origin;
      if (!jwts[aud]) jwts[aud] = await vapidJwt(env, v, aud, origin.startsWith('https://') ? origin + '/' : 'mailto:' + (env.ADMIN_EMAILS || 'admin@example.com').split(/[\s,;]+/)[0]);
      const r = await fetch(s.endpoint, { method: 'POST', headers: { TTL: '86400', Urgency: 'high', 'Content-Length': '0', Authorization: `vapid t=${jwts[aud]}, k=${v.pub}` } });
      return r.status;
    } catch (e) { return 0; }
  }));
  const gone = subs.filter((s, i) => res[i] === 404 || res[i] === 410);
  if (gone.length) await env.DB.batch(gone.map(s => env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(s.endpoint)));
  return { sent: res.filter(c => c >= 200 && c < 300).length, gone: gone.length, codes: res };
}
const shortName = pib => { const a = String(pib || '').trim().split(/\s+/); return a.length >= 3 ? a[0] + ' ' + a[1][0] + '.' + a[2][0] + '.' : String(pib || ''); };

export async function pushAction(env, u, b, origin) {
  const a = String(b.action || ''), pid = pidOf(u);
  if (a === 'info') { const v = await vapid(env, true); return { ok: true, key: v.pub, server: 'cloudflare' }; }
  if (a === 'subscribe') {
    const s = b.sub || {};
    if (!/^https:\/\//.test(String(s.endpoint || '')) || !s.keys) return { ok: false, error: 'Немає підписки' };
    await env.DB.prepare('INSERT INTO push_subs (endpoint, pid, prefs, dev, at) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT (endpoint) DO UPDATE SET pid = excluded.pid, prefs = excluded.prefs, dev = excluded.dev, at = excluded.at')
      .bind(String(s.endpoint), pid, JSON.stringify(b.prefs || {}), String(b.device || '').slice(0, 60), Date.now()).run();
    // не більше 4 пристроїв на людину — найстаріші прибираємо
    const { results } = await env.DB.prepare('SELECT endpoint FROM push_subs WHERE pid = ? ORDER BY at DESC').bind(pid).all();
    const extra = (results || []).slice(SUBS_PER_PERSON);
    if (extra.length) await env.DB.batch(extra.map(x => env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(x.endpoint)));
    return { ok: true };
  }
  if (a === 'unsubscribe') {
    if (b.endpoint) await env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ? AND pid = ?').bind(String(b.endpoint), pid).run();
    return { ok: true };
  }
  if (a === 'inbox') {
    const { results } = await env.DB.prepare('SELECT id, msg, at FROM push_inbox WHERE pid = ? ORDER BY id').bind(pid).all();
    const rows = results || [];
    await env.DB.prepare('DELETE FROM push_inbox WHERE pid = ? OR at < ?').bind(pid, Date.now() - INBOX_TTL).run();
    return { ok: true, items: rows.filter(r => r.at > Date.now() - INBOX_TTL).slice(-INBOX_MAX).map(r => { try { return JSON.parse(r.msg); } catch (e) { return null; } }).filter(Boolean) };
  }
  if (a === 'test') {
    const { results } = await env.DB.prepare('SELECT * FROM push_subs WHERE pid = ?').bind(pid).all();
    if (!(results || []).length) return { ok: false, error: 'На цьому акаунті немає підписаних пристроїв' };
    await env.DB.prepare('INSERT INTO push_inbox (pid, msg, at) VALUES (?, ?, ?)').bind(pid, JSON.stringify({ title: '🔔 ' + (env.APP_NAME || 'Портал ВЛНК+') + ' — тестове сповіщення', body: 'Сповіщення на телефон працюють.', href: '#/notifs', kind: 'test', at: Date.now() }), Date.now()).run();
    const w = await wake(env, origin, results);
    return { ok: true, ...w };
  }
  if (a === 'status') {
    const n = await env.DB.prepare('SELECT count(*) AS n, count(DISTINCT pid) AS p FROM push_subs').first();
    const mine = await env.DB.prepare('SELECT dev, at FROM push_subs WHERE pid = ? ORDER BY at DESC').bind(pid).all();
    return { ok: true, devices: n ? n.n : 0, people: n ? n.p : 0, mine: (mine.results || []) };
  }
  if (a === 'notify') {
    if (u.role === 'відвідувач') return { ok: false, error: 'Немає доступу' };
    const evs = (Array.isArray(b.events) ? b.events : []).slice(0, 30).filter(e => e && e.title);
    if (!evs.length) return { ok: true, sent: 0 };
    const { results } = await env.DB.prepare('SELECT * FROM push_subs WHERE pid <> ?').bind(pid).all();
    const by = shortName(u.name), now = Date.now(), msgs = {}, subsToWake = {};
    (results || []).forEach(sub => {
      let p = {}; try { p = JSON.parse(sub.prefs || '{}') || {}; } catch (e) { p = {}; }
      evs.forEach(e => {
        if (e.kind === 'news' && p.news === false) return;
        if (e.kind === 'mat' && p.mats === false) return;
        if (e.kind === 'task' || e.kind === 'mat') {
          const mode = p.tasks || 'mine';
          if (e.kind === 'task' && mode === 'off') return;
          if (mode === 'mine' && Array.isArray(e.mine) && e.mine.length && !e.mine.includes(sub.pid)) return;
        }
        const k = sub.pid + '|' + e.title + '|' + (e.body || '');
        msgs[k] = { pid: sub.pid, m: { title: String(e.title).slice(0, 120), body: String(e.body || '').slice(0, 400), href: String(e.href || '#/notifs').slice(0, 120), kind: e.kind, by, at: now } };
        subsToWake[sub.endpoint] = sub;
      });
    });
    const ins = Object.values(msgs);
    if (!ins.length) return { ok: true, sent: 0 };
    await env.DB.batch(ins.map(x => env.DB.prepare('INSERT INTO push_inbox (pid, msg, at) VALUES (?, ?, ?)').bind(x.pid, JSON.stringify(x.m), now)));
    const w = await wake(env, origin, Object.values(subsToWake));
    return { ok: true, sent: w.sent, gone: w.gone };
  }
  return { ok: false, error: 'Невідома дія' };
}
