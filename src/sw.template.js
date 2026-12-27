const CACHE = 'page-__VERSION__'
const FILES = __FILES__
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()))
})
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(ks => Promise.all(ks.filter(k => (k.startsWith('page-') && k !== CACHE) || k === 'files-v1').map(k => caches.delete(k))))
    .then(() => self.clients.claim()))
})
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url)
  if (e.request.method !== 'GET' || url.origin !== location.origin) return
  if (e.request.mode === 'navigate') {
    // Newest page when online, saved page when not
    e.respondWith(fetch(e.request).catch(() => caches.match(url.pathname).then(r => r || caches.match('/'))))
  } else if (FILES.includes(url.pathname)) {
    e.respondWith(caches.match(url.pathname).then(r => r || fetch(e.request)))
  }
})
