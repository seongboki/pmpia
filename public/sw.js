/* PMPia 서비스 워커
   - 홈 화면 앱 설치용. 화면 파일은 항상 서버에서 새로 받고(네트워크 우선), 서버에 닿지 않을 때만 마지막 화면을 보여 줌
   - /api/ 요청(데이터 · 로그인 · 첨부)은 절대 저장하지 않음 */
const CACHE = 'pmpia-shell-v2';
const SHELL = ['/', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  const nav = req.mode === 'navigate';
  // 화면 이동은 앱 화면('/')일 때만 '/' 키로 저장 (manifest·sw.js 등을 직접 열어도 앱 화면이 덮이지 않게)
  const isShell = url.pathname === '/' || url.pathname === '/index.html';
  const key = nav ? (isShell ? '/' : null) : req;
  const offline = () => new Response('서버에 연결할 수 없습니다. 인터넷 연결을 확인하세요.', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  e.respondWith(
    fetch(req).then(res => {
      if (res.ok && res.type === 'basic' && key) { const copy = res.clone(); e.waitUntil(caches.open(CACHE).then(c => c.put(key, copy))); }
      // 서버(터널) 5xx 이면 저장된 앱 화면을 대신 보여 줌
      if (nav && res.status >= 500) return caches.match('/').then(r => r || res);
      return res;
    }).catch(() => caches.match(nav ? '/' : req).then(r => r || offline()))
  );
});
