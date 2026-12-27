import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { ArchiveDeskService, type WorkspaceRegistryLike } from '../src/host/service.ts'

const PRESENT = 'session-33333333-3333-4333-8333-333333333333'
const ABSENT = 'session-44444444-4444-4444-8444-444444444444'
const DESCENDANT = 'session-77777777-7777-4777-8777-777777777777'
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
  defaultEnvironmentId: string
  directory: string
  sessionIds: string[]
  detachSession(sessionId: string): Promise<void>
  attachSession(sessionId: string): Promise<void>
}

function makeRegistry(
  archived: string[],
  workspaces: FakeWorkspace[],
  failArchive = false,
  nativeDelete?: (sessionId: string) => Promise<readonly string[]>,
): WorkspaceRegistryLike {
  const set = new Set(archived)
  const directories = new Map(
    workspaces.map((workspace) => [workspace.defaultEnvironmentId, workspace.directory]),
  )
  return {
    get archivedSessionIds() {
      return [...set]
    },
    environments: {
      mainDirectory(environmentId) {
        const directory = directories.get(environmentId)
        if (directory === undefined) throw new Error(`unknown environment: ${environmentId}`)
        return directory
      },
    },
    list: () => workspaces,
    async deleteSession(sessionId) {
      const deletedIds = nativeDelete === undefined ? [sessionId] : await nativeDelete(sessionId)
      for (const deletedId of deletedIds) {
        set.delete(deletedId)
        for (const workspace of workspaces) {
          workspace.sessionIds = workspace.sessionIds.filter((candidate) => candidate !== deletedId)
        }
      }
      return deletedIds
    },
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
    /** Put another workspace with the same main directory before the target one. */
    leadingWorkspace?: boolean
    /** Make the official deleteSession call reject with this error. */
    nativeDeleteError?: Error
    /** Additional session ids the official call reports as deleted together with the root. */
    nativeDeleteIds?: readonly string[]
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
    defaultEnvironmentId: 'env-1',
    directory: 'D:\\Projects\\TestSpace',
    sessionIds: [PRESENT],
    async detachSession(sessionId) {
      this.sessionIds = this.sessionIds.filter((id) => id !== sessionId)
    },
    async attachSession(sessionId) {
      if (!this.sessionIds.includes(sessionId)) this.sessionIds.unshift(sessionId)
    },
  }

  const workspaces: FakeWorkspace[] = [workspace]
  if (options.leadingWorkspace === true) {
    workspaces.unshift({
      id: 'ws-0',
      title: 'SharedSpace',
      defaultEnvironmentId: 'env-0',
      directory: 'D:\\Projects\\TestSpace',
      sessionIds: [],
      async detachSession(sessionId) {
        this.sessionIds = this.sessionIds.filter((id) => id !== sessionId)
      },
      async attachSession(sessionId) {
        if (!this.sessionIds.includes(sessionId)) this.sessionIds.unshift(sessionId)
      },
    })
  }

  const nativeDeleteCalls: string[] = []
  const registry = makeRegistry(
    [PRESENT, ABSENT],
    workspaces,
    options.failArchive === true,
    async (sessionId) => {
      nativeDeleteCalls.push(sessionId)
      if (options.nativeDeleteError !== undefined) throw options.nativeDeleteError
      const deletedIds = options.nativeDeleteIds ?? [sessionId]
      for (const deletedId of deletedIds) {
        await rm(join(home, 'sessions', '--proj--', deletedId), { recursive: true, force: true })
      }
      return deletedIds
    },
  )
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

  return { home, sessionDir, workspace, registry, removed, stopped, nativeDeleteCalls, service }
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

test('purge delegates permanent deletion to the registry without a bin entry', async (t) => {
  const { home, sessionDir, nativeDeleteCalls, service } = await fixture()
  t.after(() => rm(home, { recursive: true, force: true }))

  const result = await service.delete({ ids: [PRESENT], mode: 'purge' })

  assert.deepEqual(result.deleted, [PRESENT])
  assert.deepEqual(result.skipped, [])
  assert.deepEqual(result.partial, [])
  assert.equal(result.freedBytes, 42)
  assert.deepEqual(nativeDeleteCalls, [PRESENT])
  assert.equal(await exists(sessionDir), false)
  assert.equal((await service.listTrash()).items.length, 0)
})

test('purge leaves stop, cascading deletion, and registry cleanup to the official API', async (t) => {
  const { home, sessionDir, workspace, registry, removed, stopped, nativeDeleteCalls, service } =
    await fixture({ active: true, nativeDeleteIds: [PRESENT, DESCENDANT] })
  t.after(() => rm(home, { recursive: true, force: true }))

  const caches = join(home, 'storages', 'session_projcache', 'sessions')
  await writeFile(join(caches, `${DESCENDANT}.json`), '{}')

  const result = await service.delete({ ids: [PRESENT], mode: 'purge' })

  assert.deepEqual(nativeDeleteCalls, [PRESENT])
  // The plugin neither stops/polls nor touches the session directory itself.
  assert.deepEqual(stopped, [])
  assert.deepEqual(result.deleted, [PRESENT])
  assert.deepEqual(result.skipped, [])
  assert.equal(await exists(sessionDir), false)
  assert.equal(registry.archivedSessionIds.includes(PRESENT), false)
  assert.deepEqual(workspace.sessionIds, [])
  // Every id reported by the official API loses its derived cache and is announced.
  assert.deepEqual(removed, [PRESENT, DESCENDANT])
  assert.equal(await exists(join(caches, `${PRESENT}.json`)), false)
  assert.equal(await exists(join(caches, `${DESCENDANT}.json`)), false)
})

test('purge maps official deletion refusals and leaves the session intact', async (t) => {
  const refusal = new Error('session release timed out')
  refusal.name = 'WorkspaceSessionReleaseTimeoutError'
  const { home, sessionDir, workspace, registry, removed, nativeDeleteCalls, service } =
    await fixture({ nativeDeleteError: refusal })
  t.after(() => rm(home, { recursive: true, force: true }))

  const result = await service.delete({ ids: [PRESENT], mode: 'purge' })

  assert.deepEqual(nativeDeleteCalls, [PRESENT])
  assert.deepEqual(result.deleted, [])
  assert.deepEqual(result.skipped, [{ id: PRESENT, reason: 'archive/busy' }])
  assert.equal(result.freedBytes, 0)
  assert.equal(await exists(sessionDir), true)
  assert.deepEqual(workspace.sessionIds, [PRESENT])
  assert.equal(registry.archivedSessionIds.includes(PRESENT), true)
  assert.deepEqual(removed, [])
})

test('purge clears a stale archive reference when the official API reports unknown session', async (t) => {
  const unknown = new Error('session not found')
  unknown.name = 'WorkspaceUnknownSessionError'
  const { home, sessionDir, workspace, registry, removed, service } = await fixture({
    nativeDeleteError: unknown,
  })
  t.after(() => rm(home, { recursive: true, force: true }))
  await rm(sessionDir, { recursive: true, force: true })

  const result = await service.delete({ ids: [PRESENT], mode: 'purge' })

  assert.deepEqual(result.deleted, [PRESENT])
  assert.deepEqual(result.skipped, [])
  assert.equal(result.freedBytes, 0)
  assert.equal(registry.archivedSessionIds.includes(PRESENT), false)
  assert.deepEqual(workspace.sessionIds, [])
  assert.deepEqual(removed, [PRESENT])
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

test('restore prefers the recorded workspace id over a shared main directory', async (t) => {
  const { home, registry, service } = await fixture({ leadingWorkspace: true })
  t.after(() => rm(home, { recursive: true, force: true }))

  await service.delete({ ids: [PRESENT], mode: 'trash' })
  const [entry] = (await service.listTrash()).items
  assert.ok(entry)

  const result = await service.restore({ trashIds: [entry.trashId] })

  assert.deepEqual(result.restored, [entry.trashId])
  const restored = registry.list().find((workspace) => workspace.id === 'ws-1')
  const other = registry.list().find((workspace) => workspace.id === 'ws-0')
  assert.deepEqual(restored?.sessionIds, [PRESENT])
  assert.deepEqual(other?.sessionIds, [])
})

test('restore falls back to the default environment directory when the workspace id is gone', async (t) => {
  const { home, workspace, registry, service } = await fixture()
  t.after(() => rm(home, { recursive: true, force: true }))

  await service.delete({ ids: [PRESENT], mode: 'trash' })
  const [entry] = (await service.listTrash()).items
  assert.ok(entry)

  // The recorded owner was removed and recreated with the same directory but
  // a new id. DSH 0.4 exposes that directory through the environment store.
  workspace.id = 'ws-recreated'
  const result = await service.restore({ trashIds: [entry.trashId] })

  assert.deepEqual(result.restored, [entry.trashId])
  assert.deepEqual(workspace.sessionIds, [PRESENT])
  assert.equal(registry.archivedSessionIds.includes(PRESENT), true)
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
