// Version 2 measures every stored picture. Version 1 stored opaque responses
// whose sizes cannot be read, so it is deleted instead of migrated.
const CACHE_PREFIX = 'taka-astronomy:images:'
const IMAGE_CACHE = `${CACHE_PREFIX}v2`
const MAX_BYTES = 200 * 1024 * 1024
// The recency index lives in the same cache under a URL no image can use.
const INDEX_URL = 'https://taka-astronomy.invalid/image-cache-index'
const pendingImages = new Map()
// Origins whose pictures load without CORS. Their sizes are hidden, so they are not stored.
const opaqueOrigins = new Set()
let writes = Promise.resolve()
let index

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting())
})

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    try {
      const names = await caches.keys()
      await Promise.all(names
        .filter((name) => name.startsWith(CACHE_PREFIX) && name !== IMAGE_CACHE)
        .map((name) => caches.delete(name)))
    } catch (error) {
      console.warn('Old picture caches could not be removed.', error)
    }
    await self.clients.claim()
  })())
})

/**
 * Loads the recency index: a Map from picture URL to stored body bytes, in
 * least to most recently used order. Pictures in the cache without an index
 * record, such as after a failed index write, are measured and treated as oldest.
 */
async function loadIndex(cache) {
  if (index) {
    return index
  }
  let order = []
  try {
    const saved = await (await cache.match(INDEX_URL))?.json()
    if (Array.isArray(saved)) {
      order = saved.filter((entry) => Array.isArray(entry) && typeof entry[0] === 'string' &&
        Number.isFinite(entry[1]) && entry[1] >= 0)
    }
  } catch {
    // An unreadable index is rebuilt from the stored pictures below.
  }
  const urls = new Set((await cache.keys()).map((key) => key.url))
  urls.delete(INDEX_URL)
  const recorded = new Map(order.filter(([url]) => urls.has(url)))
  const loaded = new Map()
  for (const url of urls) {
    if (!recorded.has(url)) {
      const response = await cache.match(url)
      loaded.set(url, response ? (await response.blob()).size : 0)
    }
  }
  for (const [url, bytes] of recorded) {
    loaded.set(url, bytes)
  }
  index = loaded
  return index
}

function saveIndex(cache) {
  return cache.put(INDEX_URL, new Response(JSON.stringify([...index]), {
    headers: { 'Content-Type': 'application/json' },
  }))
}

// Runs cache changes one at a time so concurrent downloads cannot exceed the budget.
function queueWrite(work, message) {
  writes = writes.then(work).catch((error) => {
    // Rebuild the index from Cache Storage after any failed change.
    index = undefined
    console.warn(message, error)
  })
  return writes
}

function markUsed(cache, url) {
  return queueWrite(async () => {
    const order = await loadIndex(cache)
    const bytes = order.get(url)
    if (bytes !== undefined) {
      order.delete(url)
      order.set(url, bytes)
      await saveIndex(cache)
    }
  }, 'Picture cache order could not be saved.')
}

async function store(cache, request, response) {
  const body = await response.blob()
  if (body.size > MAX_BYTES) {
    return
  }
  const order = await loadIndex(cache)
  order.delete(request.url)
  let total = [...order.values()].reduce((sum, bytes) => sum + bytes, 0)
  try {
    for (const [url, bytes] of order) {
      if (total + body.size <= MAX_BYTES) {
        break
      }
      await cache.delete(url)
      order.delete(url)
      total -= bytes
    }
    await cache.put(request, new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    }))
    order.set(request.url, body.size)
  } finally {
    await saveIndex(cache)
  }
}

/**
 * Downloads a picture in CORS mode so its size can be measured. Hosts without
 * CORS fall back to the page's original request, which yields an opaque response.
 */
async function download(request) {
  const origin = new URL(request.url).origin
  if (!opaqueOrigins.has(origin)) {
    try {
      return await fetch(request.url, { mode: 'cors', credentials: 'omit' })
    } catch {
      // Only remember the origin once the fallback proves the host is reachable.
      const response = await fetch(request)
      opaqueOrigins.add(origin)
      return response
    }
  }
  return fetch(request)
}

async function loadImage(request) {
  let cache
  try {
    cache = await caches.open(IMAGE_CACHE)
    const cached = await cache.match(request)
    if (cached) {
      markUsed(cache, request.url)
      return cached
    }
  } catch (error) {
    console.warn('Picture cache could not be read.', error)
  }

  const response = await download(request)
  if (cache && response.ok && response.type !== 'opaque') {
    await queueWrite(() => store(cache, request, response.clone()),
      'Picture cache could not be saved.')
  }
  return response
}

self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET' || request.destination !== 'image' ||
      !request.url.startsWith('https://')) {
    return
  }
  let pending = pendingImages.get(request.url)
  if (!pending) {
    pending = loadImage(request).finally(() => pendingImages.delete(request.url))
    pendingImages.set(request.url, pending)
  }
  event.respondWith(pending.then((response) => response.clone()))
})
