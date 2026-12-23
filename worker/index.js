// Портал ВЛНК+ припинив роботу (23.12.2026). Сервер більше не приймає даних: /api відповідає 410,
// усі сторінки ведуть на новий портал «НК ВЛНК». Дані в D1 (vlnk) і R2 (vlnk-files) не видаляються.
// Повна попередня версія сервера — в історії гілки cloudflare (коміт до «Припинення роботи ВЛНК+»).
const NEW_URL = 'https://domhom.github.io/nk-vlnk/';
const MSG = 'Портал ВЛНК+ припинив роботу. Працюйте в новому порталі «НК ВЛНК»: ' + NEW_URL;
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      return new Response(JSON.stringify({ ok: false, closed: true, error: MSG, url: NEW_URL }), {
        status: 410, headers: { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', 'cache-control': 'no-store' }
      });
    }
    if (url.pathname === '/manifest.webmanifest') return Response.redirect(NEW_URL + 'manifest.webmanifest', 302);
    return env.ASSETS.fetch(req);
  }
};
