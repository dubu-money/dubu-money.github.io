// 앱 파일을 폰에 담아 두어 인터넷 없이도 열리게 한다. 내역 데이터는 여기서 다루지 않는다.
// 앱을 고칠 때마다 이 번호를 올린다. 번호가 바뀌면 폰이 새 파일을 통째로 받아 두고 다음에 열 때 쓴다.
const CACHE = 'budget-35';
const FILES = ['./', 'index.html', 'style.css', 'theme.js', 'lang.js', 'icons.js', 'money.js', 'import.js', 'lock.js', 'app.js', 'server.txt', 'links.txt', 'server-code.txt', 'manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png'];

// 깃허브는 옛 파일을 10분까지 내주기도 한다. 주소 끝에 번호를 붙여 이번 판의 파일만 받는다.
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f + '?v=' + CACHE, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

// 담아 둔 파일만 쓴다. 파일마다 따로 새로 받으면 옛것과 새것이 섞일 수 있다.
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(caches.open(CACHE).then((c) => c.match(e.request, { ignoreSearch: true })).then((r) => r || fetch(e.request)));
});
