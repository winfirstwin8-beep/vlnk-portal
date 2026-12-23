/* Портал ВЛНК+ припинив роботу: цей service worker прибирає старий застосунок і переводить на новий портал. */
const NEW_URL = 'https://domhom.github.io/nk-vlnk/';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) await caches.delete(k);
    await self.registration.unregister();
    for (const c of await self.clients.matchAll({ type: 'window' })) { try { c.navigate(NEW_URL); } catch (err) { /* вкладка сама перейде зі сторінки-заглушки */ } }
  })());
});
