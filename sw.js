/* Scope-local release pointers and content-addressed verified responses. */
const scope = new URL(self.registration.scope);
const namespace = `kitsune-offline-v1:${scope.pathname}`;
const content = () => caches.open(namespace + ':content');
const metadata = () => caches.open(namespace + ':metadata');
const key = (kind, id) => new URL(`__kitsune_cache__/${kind}/${id}`, scope).href;
const shaPattern = /^[a-f0-9]{64}$/;
let operation = null;

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

async function read(kind, id) {
  const response = await (await metadata()).match(key(kind, id));
  return response?.json();
}
async function write(kind, id, data) {
  await (await metadata()).put(key(kind, id), Response.json(data));
}
async function sha256(bytes) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, n => n.toString(16).padStart(2, '0')).join('');
}
function validateManifest(manifest, version) {
  if (manifest.schema !== 1 || manifest.version !== version || !shaPattern.test(version)
      || !Array.isArray(manifest.resources)) throw Error('Inventario offline incompatible');
  const urls = new Set();
  for (const entry of manifest.resources) {
    const url = new URL(entry.url, scope);
    if (!/^[a-zA-Z0-9_./-]+$/.test(entry.url) || entry.url.startsWith('/')
        || url.href !== scope.href + entry.url || entry.url.startsWith('__kitsune_cache__/')
        || urls.has(entry.url) || entry.version !== version || !shaPattern.test(entry.sha256)
        || !Number.isSafeInteger(entry.bytes) || entry.bytes < 1 || typeof entry.type !== 'string') {
      throw Error('El inventario offline contiene una ruta o recurso inválido');
    }
    urls.add(entry.url);
  }
  if (!urls.has('index.html')) throw Error('El inventario offline no contiene la aplicación');
  return manifest;
}
async function requestJSON(route) {
  const response = await fetch(new URL(route, scope), { cache: 'no-store', redirect: 'error' });
  if (!response.ok) throw Error(`No se pudo leer ${route} (HTTP ${response.status})`);
  return response.json();
}
async function latest() {
  const release = await requestJSON('release.json');
  if (release.schema !== 1 || !shaPattern.test(release.version) || release.inventory !== 'offline-assets.json') {
    throw Error('La versión publicada no es compatible');
  }
  const manifest = validateManifest(await requestJSON(release.inventory), release.version);
  const canonical = manifest.resources.map(({ url, sha256, bytes, type }) => ({ url, sha256, bytes, type }));
  if (await sha256(new TextEncoder().encode(JSON.stringify(canonical))) !== manifest.version) {
    throw Error('No coincide el identificador del inventario publicado');
  }
  return manifest;
}
async function cached(cache, entry, verify = false) {
  const response = await cache.match(key('data', entry.sha256));
  if (!response || Number(response.headers.get('content-length')) !== entry.bytes) return null;
  if (verify) {
    const buffer = await response.clone().arrayBuffer();
    if (buffer.byteLength !== entry.bytes || await sha256(buffer) !== entry.sha256) return null;
  }
  return response;
}
async function download(cache, entry) {
  let lastError;
  for (let retry = 0; retry < 3; retry++) {
    try {
      const url = new URL(entry.url, scope);
      url.searchParams.set('v', entry.sha256);
      const response = await fetch(url, { cache: 'no-store', redirect: 'error' });
      if (response.status !== 200) throw Error(`HTTP ${response.status}`);
      const bytes = await response.arrayBuffer();
      if (bytes.byteLength !== entry.bytes || await sha256(bytes) !== entry.sha256) throw Error('SHA-256 inválido');
      const verified = new Response(bytes, { headers: {
        'Content-Type': entry.type, 'Content-Length': String(entry.bytes),
      }});
      await cache.put(key('data', entry.sha256), verified.clone());
      return verified;
    } catch (error) {
      if (error.name === 'QuotaExceededError') throw error;
      lastError = error;
    }
  }
  throw Error(`${entry.url}: ${lastError.message}`);
}
async function missing(cache, manifest, verify = false) {
  const result = [];
  const seen = new Set();
  for (const entry of manifest?.resources ?? []) {
    if (seen.has(entry.sha256)) continue;
    seen.add(entry.sha256);
    if (!(await cached(cache, entry, verify))) result.push(entry);
  }
  return result;
}
const totalBytes = entries => entries.reduce((total, entry) => total + entry.bytes, 0);
async function status(checkNetwork) {
  const pointer = await read('state', 'current') || {};
  const cache = await content();
  const installed = pointer.active && await read('release', pointer.active);
  const activeMissing = installed ? await missing(cache, installed) : [];
  let target = pointer.staged && await read('release', pointer.staged);
  let networkError = null;
  if (checkNetwork) {
    try { target = await latest(); }
    catch (error) { networkError = error.message; }
  }
  const pending = target ? await missing(cache, target) : activeMissing;
  return {
    active: installed?.version, ready: Boolean(installed && !activeMissing.length),
    missingBytes: totalBytes(activeMissing), version: target?.version,
    staged: target?.version === pointer.staged && !pending.length && Boolean(pointer.staged),
    pendingBytes: totalBytes(pending), files: target?.resources.length, networkError,
  };
}
async function prepare(progress) {
  const pointer = await read('state', 'current') || {};
  const manifest = await latest();
  const cache = await content();
  const pending = await missing(cache, manifest, true);
  const bytes = totalBytes(pending);
  const quota = await self.navigator.storage?.estimate?.().catch(() => ({}));
  if (bytes > 0 && quota?.quota > 0 && Number.isFinite(quota?.usage) && quota.quota - quota.usage < bytes) {
    throw new DOMException('Espacio insuficiente para preparar KITSUNE', 'QuotaExceededError');
  }
  let written = 0;
  let cursor = 0;
  let failure;
  progress({ written, bytes, files: pending.length });
  async function lane() {
    while (!failure && cursor < pending.length) {
      const entry = pending[cursor++];
      try {
        await download(cache, entry);
        written += entry.bytes;
        progress({ written, bytes, files: pending.length });
      } catch (error) {
        failure ||= error;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(pending.length, 2) }, lane));
  if (failure) throw failure;
  await write('release', manifest.version, manifest);
  await write('state', 'current', { ...pointer, staged: manifest.version });
  return { version: manifest.version, written, filesDownloaded: pending.length };
}
async function activate(rollback = false, expectedVersion) {
  const pointer = await read('state', 'current') || {};
  const target = rollback ? pointer.previous : pointer.staged;
  if (expectedVersion && target !== expectedVersion) throw Error('La versión preparada cambió. Volvé a comprobarla.');
  const manifest = target && await read('release', target);
  if (!manifest || (await missing(await content(), manifest)).length) throw Error('La versión todavía está incompleta');
  await write('state', 'current', {
    active: target,
    previous: pointer.active !== target ? pointer.active : pointer.previous,
    staged: null,
  });
  return { version: target };
}
async function cleanUnreferenced() {
  const pointer = await read('state', 'current') || {};
  const keep = new Set([pointer.active, pointer.previous, pointer.staged].filter(Boolean));
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const metadataCache = await metadata();
  const live = new Set(clients.map(client => client.id));
  const clientPrefix = key('client', '');
  for (const request of await metadataCache.keys()) {
    if (!request.url.startsWith(clientPrefix)) continue;
    const id = request.url.slice(clientPrefix.length);
    if (!live.has(id)) await metadataCache.delete(request);
    else {
      const pinned = await read('client', id);
      if (pinned?.version) keep.add(pinned.version);
    }
  }
  const hashes = new Set();
  for (const version of keep) {
    const manifest = await read('release', version);
    for (const entry of manifest?.resources ?? []) hashes.add(key('data', entry.sha256));
  }
  const cache = await content();
  for (const request of await cache.keys()) {
    if (!hashes.has(request.url)) await cache.delete(request);
  }
}
self.addEventListener('message', event => {
  const port = event.ports[0];
  if (!port) return;
  event.waitUntil((async () => {
    try {
      const action = event.data?.action;
      if (action === 'status') {
        port.postMessage({ result: await status(Boolean(event.data.checkNetwork)) });
        return;
      }
      if (operation) throw Error('Ya hay una operación offline en curso');
      const tasks = {
        prepare: () => prepare(progress => port.postMessage({ progress })),
        activate: () => activate(false, event.data.version),
        rollback: () => activate(true),
        clean: () => cleanUnreferenced(),
      };
      if (!Object.hasOwn(tasks, action)) throw Error('Operación offline desconocida');
      operation = tasks[action]();
      try { port.postMessage({ result: await operation ?? {} }); }
      finally { operation = null; }
    } catch (error) {
      port.postMessage({ error: error.message, code: error.name });
    }
  })());
});

async function ranged(request, response, entry) {
  const header = request.headers.get('Range');
  if (!header) return response;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  const size = entry.bytes;
  const start = match?.[1] ? Number(match[1]) : Math.max(0, size - Number(match?.[2]));
  const end = match?.[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  if (!match || (!match[1] && !match[2]) || !Number.isSafeInteger(start) || start < 0 || start > end) {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
  }
  const blob = (await response.blob()).slice(start, end + 1, entry.type);
  return new Response(blob, { status: 206, headers: {
    'Content-Type': entry.type, 'Content-Length': String(blob.size),
    'Content-Range': `bytes ${start}-${end}/${size}`, 'Accept-Ranges': 'bytes',
  }});
}
async function serve(event, relative) {
  const navigation = event.request.mode === 'navigate';
  let version;
  if (navigation) {
    version = (await read('state', 'current'))?.active;
    if (!relative) relative = 'index.html';
  } else if (event.clientId) {
    version = (await read('client', event.clientId))?.version;
  }
  if (!version) {
    if (event.resultingClientId) await write('client', event.resultingClientId, {});
    return fetch(event.request);
  }
  const manifest = await read('release', version);
  const entry = manifest?.resources.find(resource => resource.url === relative);
  if (!entry) return new Response('Recurso fuera de la versión activa', { status: 404 });
  try {
    const cache = await content();
    if (navigation) {
      const shell = manifest.resources.filter(resource =>
        resource.url === relative || /^assets\/.*\.(?:js|css)$/.test(resource.url));
      if ((await missing(cache, { resources: shell })).length) {
        try {
          const online = await fetch(event.request, { cache: 'no-store' });
          if (online.ok) {
            if (event.resultingClientId) await write('client', event.resultingClientId, {});
            return online;
          }
        } catch {
          // Keep trying the pinned version when the server is unreachable.
        }
      }
      if (event.resultingClientId) await write('client', event.resultingClientId, { version });
    }
    const response = await cached(cache, entry) || await download(cache, entry);
    // A shared content hash may be represented at routes with distinct media types.
    const headers = new Headers(response.headers);
    headers.set('Content-Type', entry.type);
    return ranged(event.request, new Response(response.body, { headers }), entry);
  } catch {
    return new Response('Recurso offline incompleto. Conectate para recuperar KITSUNE.', { status: 503 });
  }
}
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return;
  const relative = url.pathname.slice(scope.pathname.length);
  if (relative.startsWith('__kitsune_cache__/')) {
    event.respondWith(new Response(null, { status: 404 }));
    return;
  }
  if (relative === 'release.json' || relative === 'offline-assets.json') return;
  event.respondWith(serve(event, relative));
});
