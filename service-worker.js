// TeachMate School Portal - Service Worker (portal + head teacher dashboard + admin dashboard)
// Pages: network-first (so security fixes and new versions arrive straight away), cached copy when offline.
// Static files: cache-first. Firebase / Firestore / payments are never intercepted.

const CACHE_VERSION = 'tm-portal-v13';
const CACHE_NAME = `${CACHE_VERSION}-shell`;

const APP_SHELL = [
  './',
  './index.html',
  './headteacher.html',
  './admin.html',
  './office.css',
  './office.js',
  './manifest.json',
  './homework/homework.css',
  './homework/homework.js',
  './homework/homework-identity.js',
  './homework/office-integration.js',
  // shared mathematics layer (lives in the TeachMate teacher app repository, same GitHub Pages origin)
  'https://joelphiri2939-cpu.github.io/TE/homework/math/tm-math.js',
  'https://joelphiri2939-cpu.github.io/TE/homework/Paper/paper-viewer.js',
  'https://joelphiri2939-cpu.github.io/TE/homework/Paper/paper-viewer.css',
  'https://joelphiri2939-cpu.github.io/TE/homework/Paper/vendor/pdf.min.js',
  'https://joelphiri2939-cpu.github.io/TE/homework/Paper/vendor/pdf.worker.min.js',
  'https://joelphiri2939-cpu.github.io/TE/homework/math/tm-math.css',
  'https://joelphiri2939-cpu.github.io/TE/homework/math/Vendor/katex.min.js',
  'https://joelphiri2939-cpu.github.io/TE/homework/math/Vendor/katex.min.css',
  'https://joelphiri2939-cpu.github.io/TE/homework/math/Vendor/fonts/KaTeX_AMS-Regular.woff2',
  'https://joelphiri2939-cpu.github.io/TE/homework/math/Vendor/fonts/KaTeX_Caligraphic-Bold.woff2',
  'https://joelphiri2939-cpu.github.io/TE/homework/math/Vendor/fonts/KaTeX_Caligraphic-Regular.woff2',
  'https://joelphiri2939-cpu.github.io/TE/homework/math/Vendor/fonts/KaTeX_Fraktur-Bold.woff2',
  'https://joelphiri2939-cpu.github.io/TE/homework/math/Vendor/fonts/KaTeX_Fraktur-Regular.woff2',
  'https://joelphiri2939-cpu.github.io/TE/homework/math/Vendor/fonts/KaTeX_Main-Bold.woff2',
  'https://joelphiri2939-cpu.github.io/TE/homework/math/Vendor/fonts/KaTeX_Main-BoldItalic.woff2',
  'https://joelphiri2939-cpu.github.io/TE/homework/math/Vendor/fonts/KaTeX_Main-Italic.woff2',
  'https://joelphiri2939-cpu.github.io/TE/homework/math/Vendor/fonts/KaTeX_Main-Regular.woff2',
  'https://joelphiri2939-cpu.github.io/TE/homework/math/Vendor/fonts/KaTeX_Math-BoldItalic.woff2',
  'https://joelphiri2939-cpu.github.io/TE/homework/math/Vendor/fonts/KaTeX_Math-Italic.woff2',
  'https://joelphiri2939-cpu.github.io/TE/homework/math/Vendor/fonts/KaTeX_SansSerif-Bold.woff2',
  'https://joelphiri2939-cpu.github.io/TE/homework/math/Vendor/fonts/KaTeX_SansSerif-Italic.woff2',
  'https://joelphiri2939-cpu.github.io/TE/homework/math/Vendor/fonts/KaTeX_SansSerif-Regular.woff2',
  'https://joelphiri2939-cpu.github.io/TE/homework/math/Vendor/fonts/KaTeX_Script-Regular.woff2',
  'https://joelphiri2939-cpu.github.io/TE/homework/math/Vendor/fonts/KaTeX_Size1-Regular.woff2',
  'https://joelphiri2939-cpu.github.io/TE/homework/math/Vendor/fonts/KaTeX_Size2-Regular.woff2',
  'https://joelphiri2939-cpu.github.io/TE/homework/math/Vendor/fonts/KaTeX_Size3-Regular.woff2',
  'https://joelphiri2939-cpu.github.io/TE/homework/math/Vendor/fonts/KaTeX_Size4-Regular.woff2',
  'https://joelphiri2939-cpu.github.io/TE/homework/math/Vendor/fonts/KaTeX_Typewriter-Regular.woff2',
  './icons/icon-192-1.png',
  './icons/icon-512-1.png'
];

const NETWORK_ONLY_HOSTS = [
  'firestore.googleapis.com',
  'firebaseio.com',
  'firebaseinstallations.googleapis.com',
  'identitytoolkit.googleapis.com',
  'securetoken.googleapis.com',
  'googleapis.com',
  'gstatic.com',
  'onrender.com'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      // one missing file must not stop the whole install
      .then((cache) => Promise.all(APP_SHELL.map((u) => cache.add(u).catch((e) => console.warn('[SW] skip', u, e)))))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => (k.startsWith('tm-headteacher-') || k.startsWith('tm-portal-')) && k !== CACHE_NAME)
          .map((k) => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (NETWORK_ONLY_HOSTS.some((h) => url.hostname.includes(h))) return;
  if (url.origin !== self.location.origin) return;

  const isPage = request.mode === 'navigate' || url.pathname.endsWith('.html') || url.pathname.endsWith('/');

  if (isPage) {
    event.respondWith(
      fetch(request)
        .then((res) => {
          if (res && res.status === 200 && res.type === 'basic') {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(request, copy));
          }
          return res;
        })
        .catch(() => caches.match(request, { ignoreSearch: true }).then((hit) => hit || caches.match('./index.html')))
    );
    return;
  }

  event.respondWith(
    caches.match(request).then((hit) => hit || fetch(request).then((res) => {
      if (res && res.status === 200 && res.type === 'basic') {
        const copy = res.clone();
        caches.open(CACHE_NAME).then((c) => c.put(request, copy));
      }
      return res;
    }))
  );
});