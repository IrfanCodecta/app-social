import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as api from '../api.js'
import {
  getGroup, listConversations, listGroupMessages, listGroups, listMessages,
  requestStatus, watchLatestGroupMessages, watchLatestMessages,
} from '../api.js'

test.afterEach(() => {
  delete globalThis.window
  delete globalThis.fetch
})

for (const [label, list, prefix, record] of [
  ['groups', listGroups, 'groups/', { gid: 'group-1', name: 'Planning' }],
  ['direct messages', listConversations, 'conversations/', { peer: 'peer.example', last_at: 2 }],
]) {
  test(`${label} load from the runtime directory contract rather than disappearing`, async () => {
    const reads = []
    globalThis.window = { mobius: { storage: {
      async list(path) {
        assert.equal(path, prefix)
        return [{ name: 'one', type: 'directory' }, { name: 'ignored.json', type: 'file' }]
      },
      async get(path) { reads.push(path); return record },
    } } }
    assert.deepEqual(await list(), [record])
    assert.deepEqual(reads, [`${prefix}one/meta.json`])
  })
  test(`${label} report a read failure instead of claiming the conversation is absent`, async () => {
    globalThis.window = { mobius: { storage: {
      async list() { return [{ name: 'one', type: 'directory' }] },
      async get() { throw new Error('read failed') },
    } } }
    await assert.rejects(list, /read failed/)
  })
}

for (const [label, list, prefix] of [
  ['groups', listGroups, 'groups/'],
  ['direct messages', listConversations, 'conversations/'],
]) {
  test(`${label} reload the server copy so a delivered message appears without a refresh`, async () => {
    const cached = { unread: 1, last_text: 'older' }
    const fresh = { unread: 2, last_text: 'just arrived' }
    const storage = {
      async list() { return [{ name: 'one', type: 'directory' }] },
      async get() { return cached },
      async getWithVersion(path) {
        assert.equal(path, `${prefix}one/meta.json`)
        return { value: fresh, version: 'v2' }
      },
    }
    globalThis.window = { mobius: { storage } }
    assert.deepEqual(await list(), [fresh])
    storage.getWithVersion = async () => { throw new Error('server unreachable') }
    assert.deepEqual(await list(), [cached])
  })
}

test('opening a newly created group reads its exact fresh metadata without a directory refresh', async () => {
  const group = { gid: 'new-group', name: 'Planning', members: [] }
  globalThis.window = { mobius: { storage: {
    async list() { assert.fail('navigation must not depend on a directory listing') },
    async get() { assert.fail('navigation must not use a potentially stale cache') },
    async getWithVersion(path) {
      assert.equal(path, 'groups/new-group/meta.json')
      return { value: group, version: 'v1' }
    },
  } } }
  assert.equal(await getGroup('new-group'), group)
})

test('missing or different group metadata cannot silently close the creation flow', async () => {
  for (const value of [null, { gid: 'another-group' }]) {
    globalThis.window = { mobius: { storage: { async getWithVersion() { return { value } } } } }
    await assert.rejects(() => getGroup('new-group'), /could not be opened/)
  }
})

test('request metadata is persistent while legacy conversations remain accepted', () => {
  assert.equal(requestStatus({ request_status: 'pending' }), 'pending')
  assert.equal(requestStatus({ request_status: 'declined' }), 'declined')
  assert.equal(requestStatus({ request_status: 'blocked' }), 'blocked')
  assert.equal(requestStatus({ request_status: 'accepted' }), 'accepted')
  assert.equal(requestStatus({ peer: 'legacy.example', unread: 2 }), 'accepted')
  assert.equal(requestStatus(null), 'accepted')
})

for (const [label, load, expected] of [
  ['direct', () => listMessages('peer.example', 'older-page'), '/api/services/social/conversations/peer.example/messages?limit=50&before=older-page'],
  ['group', () => listGroupMessages('deadbeef', 'older-page'), '/api/services/social/groups/deadbeef/messages?limit=50&before=older-page'],
]) {
  test(`${label} history asks Social for one bounded cursor page`, async () => {
    globalThis.window = { mobius: { storage: {} } }
    globalThis.fetch = async (url) => {
      assert.equal(url, expected)
      return {
        ok: true,
        async json() {
          return { messages: [{ id: 'one', sent_at: 1 }], next_cursor: 'next' }
        },
      }
    }
    assert.deepEqual(await load(), {
      messages: [{ id: 'one', sent_at: 1 }], next_cursor: 'next',
    })
  })
}

test('cached direct history remains readable when the local service is offline', async () => {
  globalThis.fetch = async () => { throw new TypeError('offline') }
  globalThis.window = { mobius: { storage: {
    async list(path, options) {
      assert.equal(path, 'conversations/peer.example/msgs/')
      assert.deepEqual(options, { includeContent: true })
      return [
        { path: `${path}later.json`, content: { id: 'later', sent_at: 2 } },
        { path: `${path}earlier.json`, content: { id: 'earlier', sent_at: 1 } },
      ]
    },
  } } }
  assert.deepEqual(await listMessages('peer.example'), {
    messages: [
      { id: 'earlier', sent_at: 1 },
      { id: 'later', sent_at: 2 },
    ],
    next_cursor: null,
  })
})

test('an offline history miss remains visible instead of becoming a false empty conversation', async () => {
  globalThis.fetch = async () => { throw new TypeError('offline') }
  globalThis.window = { mobius: { storage: {
    async get() { return null },
    async list() { return [] },
  } } }
  await assert.rejects(() => listMessages('peer.example'), /offline/)
})

test('history reads leave the first-paint page to the service that publishes it', async () => {
  // The service republishes the newest page on every message change, so a
  // client write could only replace it with an older response.
  const page = { messages: [{ id: 'one', sent_at: 1 }], next_cursor: 'next' }
  globalThis.window = { mobius: { storage: {
    async set() { assert.fail('the client must not write the published page') },
  } } }
  globalThis.fetch = async () => ({ ok: true, async json() { return page } })
  assert.deepEqual(await listMessages('peer.example'), page)
  assert.deepEqual(await listGroupMessages('group-1'), page)
})

test('a conversation watcher paints the device copy, then the service copy, and skips malformed pages', () => {
  const device = { messages: [{ id: 'old', sent_at: 1 }], next_cursor: null }
  const current = { messages: [{ id: 'old', sent_at: 1 }, { id: 'new', sent_at: 2 }], next_cursor: null }
  let deliver = null
  let unsubscribed = 0
  const reads = []
  globalThis.window = { mobius: { storage: {
    subscribe(path, callback) {
      assert.equal(path, 'cache/message-history/dm/peer.example.json')
      deliver = callback
      return () => { unsubscribed += 1 }
    },
    async get(path) { reads.push(path); return current },
  } } }
  const pages = []
  const watch = watchLatestMessages('peer.example', page => pages.push(page))
  deliver(device)
  deliver({ messages: 'not a page' })
  deliver(null)
  watch.recheck()
  deliver(current)
  assert.deepEqual(pages, [device, current])
  assert.deepEqual(reads, ['cache/message-history/dm/peer.example.json'])
  watch.stop()
  deliver({ messages: [], next_cursor: null })
  assert.equal(pages.length, 2)
  assert.equal(unsubscribed, 1)
})

test('group watchers read the group page path and degrade without subscriptions', () => {
  let watched = null
  globalThis.window = { mobius: { storage: {
    subscribe(path) { watched = path; return () => {} },
  } } }
  watchLatestGroupMessages('group-1', () => {}).stop()
  assert.equal(watched, 'cache/message-history/group/group-1.json')
  globalThis.window = { mobius: { storage: {} } }
  const inert = watchLatestMessages('peer.example', () => assert.fail('no subscription'))
  inert.recheck()
  inert.stop()
})

test('offline direct history reads every canonical saved message, newest included', async () => {
  globalThis.fetch = async () => { throw new TypeError('offline') }
  globalThis.window = { mobius: { storage: {
    async list(path, options) {
      assert.equal(path, 'conversations/newer.example/msgs/')
      assert.deepEqual(options, { includeContent: true })
      return [
        { content: { id: 'earlier', sent_at: 1 } },
        { content: { id: 'newer', sent_at: 2 } },
      ]
    },
  } } }

  assert.deepEqual(await listMessages('newer.example'), {
    messages: [
      { id: 'earlier', sent_at: 1 },
      { id: 'newer', sent_at: 2 },
    ],
    next_cursor: null,
  })
})

test('canonical group history owns offline recovery', async () => {
  globalThis.fetch = async () => { throw new TypeError('offline') }
  globalThis.window = { mobius: { storage: {
    async list(path, options) {
      assert.equal(path, 'groups/group-1/msgs/')
      assert.deepEqual(options, { includeContent: true })
      return [
        { content: { id: 'earlier', sent_at: 1 } },
        { content: { id: 'newer', sent_at: 2 } },
      ]
    },
  } } }

  assert.deepEqual(await listGroupMessages('group-1'), {
    messages: [
      { id: 'earlier', sent_at: 1 },
      { id: 'newer', sent_at: 2 },
    ],
    next_cursor: null,
  })
})

test('a stalled history request ends at its deadline and uses canonical saved messages', async () => {
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout
  const saved = { id: 'saved', sent_at: 1 }
  globalThis.window = { mobius: { storage: {
    async list(path, options) {
      assert.equal(path, 'conversations/timeout.example/msgs/')
      assert.deepEqual(options, { includeContent: true })
      return [{ content: saved }]
    },
  } } }
  globalThis.setTimeout = (callback) => { queueMicrotask(callback); return 1 }
  globalThis.clearTimeout = () => {}
  globalThis.fetch = (_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
  })

  try {
    assert.deepEqual(await listMessages('timeout.example'), {
      messages: [saved], next_cursor: null,
    })
  } finally {
    globalThis.setTimeout = originalSetTimeout
    globalThis.clearTimeout = originalClearTimeout
  }
})

test('offline history matches service ordering at a tied page boundary', async () => {
  const ids = Array.from({ length: 53 }, (_, n) => 'm' + String(n).padStart(2, '0'))
  globalThis.fetch = async () => { throw new TypeError('offline') }
  globalThis.window = { mobius: { storage: {
    async list() {
      return [
        ...ids.toReversed().map(id => ({ content: { id, sent_at: 4 } })),
        { content: { id: 'legacy', sent_at: '999' } },
        { content: { sent_at: 99 } },
      ]
    },
  } } }
  const page = await listMessages('peer.example')
  assert.deepEqual(page.messages.map(message => message.id), ids.slice(-50))
  assert.equal(page.next_cursor, null)
})

test('offline group history bounds missing body reads and keeps the latest messages', async () => {
  let active = 0
  let peak = 0
  globalThis.fetch = async () => { throw new TypeError('offline') }
  globalThis.window = { mobius: { storage: {
    async list() {
      return Array.from({ length: 102 }, (_, n) => ({ path: String(101 - n) }))
    },
    async get(path) {
      peak = Math.max(peak, ++active)
      await new Promise(resolve => setImmediate(resolve))
      active--
      if (path === '98') throw new Error('unreadable')
      return { id: path, sent_at: Number(path) }
    },
  } } }
  const page = await listGroupMessages('group')
  assert.ok(peak <= 8, 'concurrent reads: ' + peak)
  const expected = Array.from({ length: 51 }, (_, n) => n + 51).filter(n => n !== 98)
  assert.deepEqual(page.messages.map(message => message.sent_at), expected)
})

test('conversation metadata reads stay bounded without changing list order', async () => {
  let active = 0
  let peak = 0
  const dirs = Array.from({ length: 35 }, (_, i) => ({ type: 'directory', name: String(i) }))
  globalThis.window = { mobius: { storage: {
    async list() { return dirs },
    async getWithVersion(path) {
      peak = Math.max(peak, ++active)
      await new Promise(resolve => setImmediate(resolve))
      active--
      return { value: { gid: path.split('/')[1] } }
    },
  } } }
  const groups = await listGroups()
  assert.ok(peak <= 8, 'concurrent reads: ' + peak)
  assert.deepEqual(groups.map(group => group.gid), dirs.map(entry => entry.name))
})

const settle = () => new Promise(resolve => setImmediate(resolve))

// Storage whose reads stay open until released; `held` picks which ones.
function heldReads(names, { held = () => true, entry, value }) {
  const started = []
  const waiting = []
  const read = async (path) => {
    started.push(path)
    if (held(path)) await new Promise(resolve => waiting.push(resolve))
    return value(path)
  }
  globalThis.window = { mobius: { storage: {
    async list(prefix) { return names.map(name => entry(prefix, name)) },
    get: read,
    async getWithVersion(path) { return { value: await read(path) } },
  } } }
  return { started, release: () => waiting.splice(0).forEach(resolve => resolve()) }
}

const directories = {
  entry: (_prefix, name) => ({ type: 'directory', name }),
  value: path => ({ gid: path.split('/')[1] }),
}

test('two slow conversation reads never delay the others or change the list order', async () => {
  const names = Array.from({ length: 17 }, (_, n) => `g${n}`)
  const reads = heldReads(names, { ...directories, held: path => /\/g[08]\//.test(path) })
  const list = listGroups()
  await settle()
  assert.equal(reads.started.length, 17)
  reads.release()
  assert.deepEqual((await list).map(group => group.gid), names)
})

test('slow saved messages never delay the others or change the latest page', async () => {
  const names = Array.from({ length: 60 }, (_, n) => String(n))
  globalThis.fetch = async () => { throw new TypeError('offline') }
  const reads = heldReads(names, {
    held: path => path === '0' || path === '59',
    entry: (_prefix, name) => ({ path: name }),
    value: path => ({ id: path, sent_at: Number(path) }),
  })
  const history = listMessages('peer.example')
  await settle()
  assert.equal(reads.started.length, 60)
  reads.release()
  assert.deepEqual((await history).messages.map(message => message.id), names.slice(-50))
})

test('a failed conversation read starts no further reads for the discarded list', async () => {
  const names = Array.from({ length: 30 }, (_, n) => `g${n}`)
  const reads = heldReads(names, {
    ...directories,
    held: path => !path.includes('/g0/'),
    value: (path) => {
      if (path.includes('/g0/')) throw new Error('read failed')
      return {}
    },
  })
  await assert.rejects(listGroups, /read failed/)
  reads.release()
  await settle()
  assert.equal(new Set(reads.started).size, 8)
})

function inbox() {
  const source = readFileSync(new URL('../index.jsx', import.meta.url), 'utf8')
  const between = (start, end) => {
    const from = source.indexOf(start)
    const to = source.indexOf(end, from)
    assert.ok(from >= 0 && to > from, `${start} exists`)
    return source.slice(from, to)
  }
  const deps = {
    api, conversationLoad: { current: 0 }, navHandle: { current: null }, hasPrivateAccess: true,
    setConversations: (value) => { deps.conversations = value }, setGroups: (value) => { deps.groups = value },
    setMessagesState: (value) => { deps.state = value }, setThread() {},
  }
  return Object.assign(deps, Function('deps', `with (deps) {
    ${between('async function loadConversations()', '  useEffect(')}
    return { loadConversations, onAccessChange() {
      ${between('if (hasPrivateAccess) loadConversations()', '  }, [hasPrivateAccess, version])')}
    } }
  }`)(deps))
}

test('losing private access starts no further inbox reads', async () => {
  const reads = heldReads(Array.from({ length: 20 }, (_, n) => `g${n}`), directories)
  const view = inbox()
  const load = view.loadConversations()
  await settle()
  assert.equal(reads.started.length, 16, 'eight for each list')
  view.hasPrivateAccess = false
  view.onAccessChange()
  reads.release()
  await settle()
  assert.equal(reads.started.length, 16)
  await load
  assert.deepEqual([view.conversations, view.groups, view.state], [[], [], 'loading'])
})

test('a newer inbox refresh ends the older one and still publishes both full lists', async () => {
  const reads = heldReads(Array.from({ length: 20 }, (_, n) => `g${n}`), directories)
  const view = inbox()
  const older = view.loadConversations()
  await settle()
  const newer = view.loadConversations()
  let newerDone = false
  newer.then(() => { newerDone = true })
  while (!newerDone) { reads.release(); await settle() }
  await older
  assert.equal(reads.started.length, 16 + 40, 'the older refresh stops at its open reads')
  assert.deepEqual([view.conversations.length, view.groups.length, view.state], [20, 20, 'ready'])
})

test('one failed inbox list ends the reads of the list it discards', async () => {
  const reads = heldReads(Array.from({ length: 20 }, (_, n) => `g${n}`), {
    ...directories,
    held: path => path.startsWith('groups/'),
    value: (path) => {
      if (path.startsWith('conversations/')) throw new Error('read failed')
      return {}
    },
  })
  const view = inbox()
  await view.loadConversations()
  assert.equal(view.state, 'error')
  const { length } = reads.started
  reads.release()
  await settle()
  assert.equal(reads.started.length, length)
})
