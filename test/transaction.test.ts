import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { ArchiveDeskService, type WorkspaceRegistryLike } from '../src/host/service.ts'

const PRESENT = 'session-33333333-3333-4333-8333-333333333333'
const ABSENT = 'session-44444444-4444-4444-8444-444444444444'
const TITLED = '归档清理'
const NOW = new Date('2026-10-20T05:30:00.000Z')

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

interface FakeWorkspace {
  id: string
  title: string
  path: string
  sessionIds: string[]
  detachSession(sessionId: string): Promise<void>
  attachSession(sessionId: string): Promise<void>
}

function makeRegistry(
  archived: string[],
  workspace: FakeWorkspace,
  failArchive = false,
): WorkspaceRegistryLike {
  const set = new Set(archived)
  return {
    get archivedSessionIds() {
      return [...set]
    },
    list: () => [workspace],
    async unarchiveSession(sessionId) {
      set.delete(sessionId)
    },
    async archiveSession(sessionId) {
      if (failArchive) throw new Error('registry write failed')
      set.add(sessionId)
    },
  }
}

async function fixture(
  options: {
    /** Whether the activity waterfall reports work; a function can flip it. */
    active?: boolean | (() => boolean)
    /** Runs when the service asks the Host to stop activity. */
    onStop?: () => void | Promise<void>
    /** Override the settle delay between activity polls. */
    wait?: (ms: number) => Promise<void>
    failArchive?: boolean
    settleTimeoutMs?: number
  } = {},
) {
  const home = await mkdtemp(join(tmpdir(), 'archive-desk-tx-'))
  const sessionDir = join(home, 'sessions', '--proj--', PRESENT)
  await mkdir(sessionDir, { recursive: true })
  await writeFile(join(sessionDir, 'session.v4.jsonl.zstd'), Buffer.alloc(42))

  const cacheDir = join(home, 'storages', 'session_projcache', 'sessions')
  await mkdir(cacheDir, { recursive: true })
  await writeFile(join(cacheDir, `${PRESENT}.json`), '{}')

  const workspace: FakeWorkspace = {
    id: 'ws-1',
    title: 'TestSpace',
    path: 'D:\\Projects\\TestSpace',
    sessionIds: [PRESENT],
    async detachSession(sessionId) {
      this.sessionIds = this.sessionIds.filter((id) => id !== sessionId)
    },
    async attachSession(sessionId) {
      if (!this.sessionIds.includes(sessionId)) this.sessionIds.unshift(sessionId)
    },
  }

  const registry = makeRegistry([PRESENT, ABSENT], workspace, options.failArchive === true)
  const removed: string[] = []
  const stopped: string[] = []
  const service = new ArchiveDeskService({
    home,
    registry,
    sessionQuery: {
      load: async (id: string) => ({
        header: { id, createdAt: 900, cwd: 'D:\\Projects\\TestSpace' },
        events: [
          {
            type: 'user/message',
            time: 1_000,
            data: {
              source: { kind: 'user' },
              content: [{ type: 'text', text: '帮我把归档对话删掉' }],
            },
          },
          { type: 'session/title', time: 1_200, data: { title: TITLED } },
        ],
      }),
    },
    isActive: async () =>
      typeof options.active === 'function' ? options.active() : options.active === true,
    stopActivity: async (id) => {
      stopped.push(id)
      await options.onStop?.()
    },
    wait: options.wait ?? (async () => undefined),
    ...(options.settleTimeoutMs === undefined ? {} : { settleTimeoutMs: options.settleTimeoutMs }),
    emitRemoved: (id) => removed.push(id),
    now: () => NOW,
  })

  return { home, sessionDir, workspace, registry, removed, stopped, service }
}

test('trash delete moves the session, drops every reference and announces it', async (t) => {
  const { home, sessionDir, workspace, registry, removed, service } = await fixture()
  t.after(() => rm(home, { recursive: true, force: true }))

  const result = await service.delete({ ids: [PRESENT], mode: 'trash' })

  assert.deepEqual(result.deleted, [PRESENT])
  assert.deepEqual(result.partial, [])
  assert.equal(result.freedBytes, 42)
  assert.equal(await exists(sessionDir), false)
  assert.equal(registry.archivedSessionIds.includes(PRESENT), false)
  assert.deepEqual(workspace.sessionIds, [])
  assert.deepEqual(removed, [PRESENT])
  assert.equal(
    await exists(join(home, 'storages', 'session_projcache', 'sessions', `${PRESENT}.json`)),
    false,
  )

  const entries = await service.listTrash()
  assert.equal(entries.total, 1)
  assert.equal(entries.items[0]?.title, TITLED)
  assert.equal(entries.items[0]?.sizeBytes, 42)
  assert.equal(entries.items[0]?.originalPath, sessionDir)
})

test('purge delete removes the directory without a bin entry', async (t) => {
  const { home, sessionDir, service } = await fixture()
  t.after(() => rm(home, { recursive: true, force: true }))

  const result = await service.delete({ ids: [PRESENT], mode: 'purge' })

  assert.deepEqual(result.deleted, [PRESENT])
  assert.equal(await exists(sessionDir), false)
  assert.equal((await service.listTrash()).items.length, 0)
})

test('delete stops in-flight work, then removes the session', async (t) => {
  let active = 1
  const { home, sessionDir, stopped, service } = await fixture({
    active: () => active > 0,
    onStop: () => {
      active = 0
    },
  })
  t.after(() => rm(home, { recursive: true, force: true }))

  const result = await service.delete({ ids: [PRESENT], mode: 'trash' })

  assert.deepEqual(result.deleted, [PRESENT])
  assert.deepEqual(result.skipped, [])
  assert.deepEqual(stopped, [PRESENT])
  assert.equal(await exists(sessionDir), false)
})

test('delete awaits an asynchronous stop request before polling for settled activity', async (t) => {
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let active = true
  let waits = 0
  const { home, stopped, service } = await fixture({
    active: () => active,
    onStop: async () => {
      await gate
      active = false
    },
    wait: async () => {
      waits += 1
    },
  })
  t.after(() => rm(home, { recursive: true, force: true }))

  const pending = service.delete({ ids: [PRESENT] })
  await new Promise((resolve) => setImmediate(resolve))

  assert.deepEqual(stopped, [PRESENT])
  // The previous `emit()` call fired async listeners without waiting. It
  // started polling (and incrementing `waits`) before the stop had settled.
  assert.equal(waits, 0)

  release()
  const result = await pending
  assert.deepEqual(result.deleted, [PRESENT])
  assert.equal(waits, 1)
})

test('delete skips a session whose activity never settles', async (t) => {
  const { home, sessionDir, service } = await fixture({
    active: true,
    settleTimeoutMs: 0,
  })
  t.after(() => rm(home, { recursive: true, force: true }))

  const result = await service.delete({ ids: [PRESENT] })

  assert.deepEqual(result.deleted, [])
  assert.deepEqual(result.skipped, [{ id: PRESENT, reason: 'archive/busy' }])
  assert.equal(await exists(sessionDir), true)
})

test('delete skips unarchived ids and serializes concurrent calls', async (t) => {
  const { home, service } = await fixture()
  t.after(() => rm(home, { recursive: true, force: true }))

  const unknown = await service.delete({
    ids: ['session-55555555-5555-4555-8555-555555555555'],
  })
  assert.deepEqual(unknown.skipped, [
    { id: 'session-55555555-5555-4555-8555-555555555555', reason: 'archive/not-archived' },
  ])

  const [first, second] = await Promise.all([
    service.delete({ ids: [PRESENT] }),
    service.delete({ ids: [PRESENT] }),
  ])
  const deleted = [...first.deleted, ...second.deleted]
  const skipped = [...first.skipped, ...second.skipped]
  assert.deepEqual(deleted, [PRESENT])
  assert.equal(
    skipped.some((entry) => entry.reason === 'archive/busy'),
    true,
  )
})

test('restore puts the session back and re-archives it', async (t) => {
  const { home, sessionDir, workspace, registry, service } = await fixture()
  t.after(() => rm(home, { recursive: true, force: true }))

  await service.delete({ ids: [PRESENT], mode: 'trash' })
  const [entry] = (await service.listTrash()).items
  assert.ok(entry)

  const result = await service.restore({ trashIds: [entry.trashId] })

  assert.deepEqual(result.restored, [entry.trashId])
  assert.equal(await exists(sessionDir), true)
  assert.equal(registry.archivedSessionIds.includes(PRESENT), true)
  assert.deepEqual(workspace.sessionIds, [PRESENT])
  assert.equal((await service.listTrash()).items.length, 0)
})

test('a failed re-archive rolls the payload back into the bin', async (t) => {
  const { home, sessionDir, workspace, service } = await fixture({ failArchive: true })
  t.after(() => rm(home, { recursive: true, force: true }))

  await service.delete({ ids: [PRESENT], mode: 'trash' })
  const [entry] = (await service.listTrash()).items
  assert.ok(entry)

  const result = await service.restore({ trashIds: [entry.trashId] })

  assert.equal(result.restored.length, 0)
  assert.equal(result.failed[0]?.trashId, entry.trashId)
  assert.equal(await exists(sessionDir), false)
  assert.deepEqual(workspace.sessionIds, [])
  const remaining = await service.listTrash()
  assert.equal(remaining.items.length, 1)
  assert.equal(remaining.items[0]?.status, 'ready')
})

test('emptyTrash purges every entry and reports the freed bytes', async (t) => {
  const { home, service } = await fixture()
  t.after(() => rm(home, { recursive: true, force: true }))

  await service.delete({ ids: [PRESENT], mode: 'trash' })
  const result = await service.emptyTrash()

  assert.equal(result.purged.length, 1)
  assert.equal(result.freedBytes, 42)
  assert.equal((await service.listTrash()).items.length, 0)
})

test('cleanDangling drops references whose directory is gone', async (t) => {
  const { home, registry, service } = await fixture()
  t.after(() => rm(home, { recursive: true, force: true }))

  const result = await service.cleanDangling()

  assert.deepEqual(result.removed, [ABSENT])
  assert.equal(registry.archivedSessionIds.includes(ABSENT), false)
  assert.equal(registry.archivedSessionIds.includes(PRESENT), true)
})
