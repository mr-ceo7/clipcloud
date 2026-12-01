// ClipCloud service worker: offline app shell + Android share target.
// API and WebSocket traffic is never cached (it is encrypted, live data).
const SHELL = 'clipcloud-shell-v4';
const SHELL_FILES = ['/', '/css/app.css', '/js/app.js', '/js/crypto.js', '/js/rekey.js', '/vendor/nacl-fast.min.js',
    '/manifest.webmanifest', '/icons/icon.svg', '/icons/icon-192.png'];

self.addEventListener('install', (e) => {
    e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
    e.waitUntil(caches.keys()
        .then((keys) => Promise.all(keys.filter((k) => k.startsWith('clipcloud-shell-') && k !== SHELL).map((k) => caches.delete(k))))
        .then(() => self.clients.claim()));
});

async function receiveShare(request) {
    const form = await request.formData();
    const inbox = await caches.open('clipcloud-share');
    const stamp = Date.now();
    const parts = [...new Set([form.get('title'), form.get('text'), form.get('url')]
        .filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim()))];
    // Many apps put the URL inside `text` as well; don't send it twice.
    const text = parts.filter((p, i) => !parts.some((q, j) => j !== i && q.includes(p))).join('\n');
    if (text) await inbox.put(`/_share/${stamp}-text`, new Response(text, { headers: { 'x-kind': 'text' } }));
    let n = 0;
    for (const file of form.getAll('image')) {
        if (file instanceof File && file.size)
            await inbox.put(`/_share/${stamp}-img-${n++}`, new Response(file, { headers: { 'x-kind': 'image', 'content-type': file.type } }));
    }
    return Response.redirect('/?shared=1', 303);
}

self.addEventListener('fetch', (e) => {
    const url = new URL(e.request.url);
    if (url.origin !== location.origin) return;
    if (e.request.method === 'POST' && url.pathname === '/share') {
        e.respondWith(receiveShare(e.request));
        return;
    }
    if (e.request.method !== 'GET' || url.pathname.startsWith('/api/') || url.pathname === '/ws') return;
    // Network first so updates land immediately; cache when offline.
    e.respondWith(fetch(e.request).then((res) => {
        if (res.ok && SHELL_FILES.includes(url.pathname)) {
            const copy = res.clone();
            caches.open(SHELL).then((c) => c.put(e.request, copy));
        }
        return res;
    }).catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match('/'))));
});
