/**
 * Service Worker — Backstage Intercom PWA
 *
 * Estratégia:
 * - Ignora completamente requisições não-GET, Socket.io, rotas de API e origens externas.
 * - Network-first com fallback para cache nos ativos locais (shell do app), garantindo
 *   que atualizações cheguem rápido sem quebrar o carregamento offline do app instalado.
 */

const CACHE_NAME = 'backstage-intercom-v10b';

const APP_SHELL = [
  './',
  './index.html',
  './manifest.json',
  './config.js',
  './css/styles.css',
  './js/socket-fallback.js',
  './js/audio-cues.js',
  './js/wake-lock.js',
  './js/voice-processor.js',
  './js/webrtc.js',
  './js/qrcode.js',
  './js/app.js',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;

  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Nunca interceptar chamadas de outras origens (CDN, servidor externo de sinalização, etc.)
  if (url.origin !== self.location.origin) return;

  // Nunca interceptar sinalização ou endpoints dinâmicos do servidor
  if (
    url.pathname.startsWith('/socket.io/') ||
    url.pathname === '/health' ||
    url.pathname === '/ice-config'
  ) {
    return;
  }

  event.respondWith(
    fetch(new Request(request, { cache: 'no-cache' }))
      .then((response) => {
        if (response && response.status === 200 && response.type === 'basic') {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
        }
        return response;
      })
      .catch(() =>
        caches.match(request).then((cached) => {
          if (cached) return cached;
          if (request.mode === 'navigate') {
            return caches.match('./index.html');
          }
          return new Response('Offline', { status: 503, statusText: 'Offline' });
        })
      )
  );
});
