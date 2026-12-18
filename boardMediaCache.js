import { getBoardMedia, getReplyMedia } from './api.js'

// A board thumbnail never changes for its post and index. Social's frame is a
// sandboxed, opaque-origin document, and Chrome gives each such document its
// own HTTP cache partition, so even a cacheable response is fetched again on
// every launch. App storage is answered from the device instead, so saved
// thumbnails paint at once. Only the newest THUMBNAIL_LIMIT are kept; the list
// lives in memory for the session and is written back at most once a second.
export const THUMBNAIL_LIMIT = 60
const INDEX_PATH = 'cache/board-thumbnails/index.json'
const INDEX_WRITE_DELAY_MS = 1000
const thumbnailPath = (postId, index, replyId) => replyId
  ? `cache/board-thumbnails/reply/${encodeURIComponent(postId)}/${encodeURIComponent(replyId)}.webp`
  : `cache/board-thumbnails/${encodeURIComponent(postId)}-${index ?? 0}.webp`

const appStorage = () => globalThis.window?.mobius?.storage
const caches = new WeakMap()

function cacheFor(store) {
  if (!caches.has(store)) {
    const paths = Promise.resolve(store.get(INDEX_PATH))
      .then(saved => (Array.isArray(saved?.paths) ? [...saved.paths] : []), () => [])
    caches.set(store, { paths, pending: new Map(), indexWrite: null })
  }
  return caches.get(store)
}

async function rememberThumbnail(store, cache, path, blob) {
  const paths = await cache.paths
  await store.setBlob(path, blob)
  const known = paths.indexOf(path)
  if (known !== -1) paths.splice(known, 1)
  paths.push(path)
  const expired = paths.splice(0, Math.max(0, paths.length - THUMBNAIL_LIMIT))
  clearTimeout(cache.indexWrite)
  cache.indexWrite = setTimeout(() => {
    Promise.resolve(store.set(INDEX_PATH, { paths: [...paths] })).catch(() => {})
  }, INDEX_WRITE_DELAY_MS)
  await Promise.all(expired.map(item => Promise.resolve(store.remove(item)).catch(() => null)))
}

export async function boardThumbnail(postId, index, replyId) {
  const store = appStorage()
  const path = thumbnailPath(postId, index, replyId)
  const usable = typeof store?.getBlob === 'function' && typeof store?.setBlob === 'function'
    && typeof store?.get === 'function' && typeof store?.set === 'function'
  const fetchThumbnail = () => replyId
    ? getReplyMedia(postId, replyId, { thumbnail: true })
    : getBoardMedia(postId, index, { thumbnail: true })
  if (!usable) return fetchThumbnail()

  const cache = cacheFor(store)
  if (cache.pending.has(path)) return cache.pending.get(path)

  // A prefetch and a reader can need the same blob. Return it immediately,
  // but keep sharing the result until the device cache can serve it.
  const release = () => cache.pending.delete(path)
  let saving
  async function load() {
    if ((await cache.paths).includes(path)) {
      try {
        const saved = await store.getBlob(path)
        if (saved?.size) return saved
      } catch { /* fall through to the service */ }
    }
    const blob = await fetchThumbnail()
    if (blob?.size) saving = rememberThumbnail(store, cache, path, blob)
    return blob
  }
  const pending = load()
  cache.pending.set(path, pending)
  try {
    return await pending
  } finally {
    if (saving) saving.then(release, release)
    else release()
  }
}
