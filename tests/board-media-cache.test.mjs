import test from 'node:test'
import assert from 'node:assert/strict'

import { THUMBNAIL_LIMIT, boardThumbnail } from '../boardMediaCache.js'

// Social's sandboxed frame gets a fresh HTTP cache every launch, so saved
// thumbnails in app storage are what make a reopened board paint at once.
function storage(initial = {}) {
  const values = new Map(Object.entries(initial))
  const removed = []
  return {
    values,
    removed,
    async getBlob(path) { return values.get(path) || null },
    async setBlob(path, blob) { values.set(path, blob) },
    async get(path) { return values.get(path) || null },
    async set(path, value) { values.set(path, value) },
    async remove(path) { values.delete(path); removed.push(path) },
  }
}

test('a saved thumbnail paints without asking the service', async () => {
  const saved = new Blob(['saved'])
  globalThis.window = { mobius: { storage: storage({
    'cache/board-thumbnails/post-1-0.webp': saved,
    'cache/board-thumbnails/index.json': { paths: ['cache/board-thumbnails/post-1-0.webp'] },
  }) } }
  globalThis.fetch = async () => assert.fail('the saved thumbnail must be used')
  try {
    assert.equal(await boardThumbnail('post-1', 0), saved)
  } finally {
    delete globalThis.window
    delete globalThis.fetch
  }
})

test('an unsaved thumbnail goes straight to the service without a storage miss', async () => {
  const store = storage()
  store.getBlob = async () => assert.fail('a thumbnail missing from the index is not read')
  globalThis.window = { mobius: { storage: store } }
  globalThis.fetch = async () => ({ ok: true, async blob() { return new Blob(['fresh']) } })
  try {
    assert.equal(await (await boardThumbnail('post-new', 0)).text(), 'fresh')
  } finally {
    delete globalThis.window
    delete globalThis.fetch
  }
})

test('reply thumbnails use their parent-scoped route and cannot reuse a post thumbnail', async () => {
  const store = storage({
    'cache/board-thumbnails/post-1-0.webp': new Blob(['post photo']),
    'cache/board-thumbnails/index.json': { paths: ['cache/board-thumbnails/post-1-0.webp'] },
  })
  globalThis.window = { mobius: { storage: store } }
  let requested
  globalThis.fetch = async (path) => {
    requested = path
    return { ok: true, async blob() { return new Blob(['reply photo']) } }
  }
  try {
    assert.equal(await (await boardThumbnail('post-1', undefined, 'reply-1')).text(), 'reply photo')
    assert.match(requested, /reply-media\/post-1\/reply-1\?thumbnail=true$/)
    await new Promise(resolve => setTimeout(resolve, 1100))
    const { paths } = store.values.get('cache/board-thumbnails/index.json')
    assert.ok(paths.includes('cache/board-thumbnails/reply/post-1/reply-1.webp'))
    assert.ok(paths.includes('cache/board-thumbnails/post-1-0.webp'))
  } finally {
    delete globalThis.window
    delete globalThis.fetch
  }
})

test('new thumbnails are saved once and only the newest are kept', async () => {
  const store = storage()
  let requests = 0
  globalThis.window = { mobius: { storage: store } }
  globalThis.fetch = async () => {
    requests += 1
    return { ok: true, async blob() { return new Blob([`thumb-${requests}`]) } }
  }
  try {
    for (let post = 0; post <= THUMBNAIL_LIMIT; post += 1) {
      await boardThumbnail(`post-${post}`)
    }
    await boardThumbnail('post-5')
    // The index is written back once, after a short quiet period.
    await new Promise(resolve => setTimeout(resolve, 1100))
  } finally {
    delete globalThis.window
    delete globalThis.fetch
  }
  assert.equal(requests, THUMBNAIL_LIMIT + 1)
  const { paths } = store.values.get('cache/board-thumbnails/index.json')
  assert.equal(paths.length, THUMBNAIL_LIMIT)
  assert.deepEqual(store.removed, ['cache/board-thumbnails/post-0-0.webp'])
  assert.ok(!paths.includes('cache/board-thumbnails/post-0-0.webp'))
})


test('hyphenated parent and reply IDs never share a thumbnail cache entry', async () => {
  const oldPath = 'cache/board-thumbnails/reply-abcdef12-abcdef12-abcdef12.webp'
  const store = storage({
    [oldPath]: new Blob(['ambiguous legacy photo']),
    'cache/board-thumbnails/index.json': { paths: [oldPath] },
  })
  globalThis.window = { mobius: { storage: store } }
  let requests = 0
  globalThis.fetch = async () => {
    requests += 1
    return { ok: true, async blob() { return new Blob([`photo-${requests}`]) } }
  }
  try {
    assert.equal(await (await boardThumbnail('abcdef12', undefined, 'abcdef12-abcdef12')).text(), 'photo-1')
    assert.equal(await (await boardThumbnail('abcdef12-abcdef12', undefined, 'abcdef12')).text(), 'photo-2')
    assert.equal(await (await boardThumbnail('abcdef12', undefined, 'abcdef12-abcdef12')).text(), 'photo-1')
    assert.equal(requests, 2)
    await new Promise(resolve => setTimeout(resolve, 1100))
    const { paths } = store.values.get('cache/board-thumbnails/index.json')
    assert.ok(paths.includes('cache/board-thumbnails/reply/abcdef12/abcdef12-abcdef12.webp'))
    assert.ok(paths.includes('cache/board-thumbnails/reply/abcdef12-abcdef12/abcdef12.webp'))
  } finally {
    delete globalThis.window
    delete globalThis.fetch
  }
})

function useStore(t, store) {
  globalThis.window = { mobius: { storage: store } }
  t.after(() => { delete globalThis.window; delete globalThis.fetch })
}

test('simultaneous thumbnail readers share the same service request through the cache write', async t => {
  const store = storage()
  useStore(t, store)
  let release
  const writing = new Promise(resolve => { release = resolve })
  let requests = 0, writes = 0
  globalThis.fetch = async () => {
    requests++
    return Response.json('thumbnail')
  }
  store.setBlob = async (path, blob) => {
    writes++
    await writing
    store.values.set(path, blob)
  }
  try {
    const reads = Array.from({ length: 12 }, () => boardThumbnail('one', 0))
    const [first] = await Promise.all(reads)
    const next = await boardThumbnail('one')
    assert.equal(requests, 1)
    assert.equal(writes, 1)
    assert.equal(next, first)
  } finally {
    release()
  }
})

test('failed thumbnail requests are shared but do not prevent a later retry', async t => {
  useStore(t, storage())
  let requests = 0
  globalThis.fetch = async () => {
    requests++
    throw new Error('offline')
  }
  const reads = await Promise.allSettled([boardThumbnail('one'), boardThumbnail('one')])
  assert.deepEqual(reads.map(read => read.status), ['rejected', 'rejected'])
  assert.equal(requests, 1)
  globalThis.fetch = async () => new Response('fresh')
  assert.equal(await (await boardThumbnail('one')).text(), 'fresh')
})

test('two stores keep independent thumbnail requests and index writes', async t => {
  const first = storage(), second = storage()
  useStore(t, first)
  let requests = 0
  globalThis.fetch = async () => new Response(String(++requests))
  const a = boardThumbnail('one')
  window.mobius.storage = second
  const b = boardThumbnail('one')
  await Promise.all([a, b])
  assert.equal(requests, 2)
  await new Promise(resolve => setTimeout(resolve, 1100))
  for (const store of [first, second]) {
    assert.deepEqual(store.values.get('cache/board-thumbnails/index.json')?.paths, ['cache/board-thumbnails/one-0.webp'])
  }
})

test('a failed cache write does not pin the response in memory', async t => {
  const store = storage()
  useStore(t, store)
  store.setBlob = async () => { throw new Error('device full') }
  let requests = 0
  globalThis.fetch = async () => new Response(String(++requests))
  assert.equal(await (await boardThumbnail('one')).text(), '1')
  await new Promise(setImmediate)
  assert.equal(await (await boardThumbnail('one')).text(), '2')
})
