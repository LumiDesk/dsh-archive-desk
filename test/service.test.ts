import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  ArchiveDeskService,
  snippetFromEvents,
  titleFromEvents,
  type SessionEventLike,
  type WorkspaceLike,
  type WorkspaceRegistryLike,
} from '../src/host/service.ts'

const PRESENT = 'session-11111111-1111-4111-8111-111111111111'
const MISSING = 'session-22222222-2222-4222-8222-222222222222'

const events: SessionEventLike[] = [
  {
    type: 'user/message',
    time: 1_000,
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: '帮我把归档对话删掉' }] },
  },
  { type: 'assistant/message', time: 1_100, data: { role: 'assistant', content: [] } },
  { type: 'session/title', time: 1_200, data: { title: '归档清理' } },
]

test('title comes from the latest session/title event', () => {
  assert.equal(titleFromEvents(events), '归档清理')
  assert.equal(titleFromEvents([]), undefined)
  assert.equal(
    titleFromEvents([{ type: 'session/title', data: { title: '  ' } }, ...events]),
    '归档清理',
  )
})

test('snippet takes the first user-authored text only', () => {
  assert.equal(snippetFromEvents(events), '帮我把归档对话删掉')
  assert.equal(
    snippetFromEvents([
      {
        type: 'user/message',
        data: { source: { kind: 'command' }, content: [{ type: 'text', text: 'ignored' }] },
      },
    ]),
    '',
  )
})

function makeRegistry(
  archived: string[],
  workspaces: WorkspaceLike[] = [],
  directories: Record<string, string> = {},
): WorkspaceRegistryLike {
  const set = new Set(archived)
  return {
    get archivedSessionIds() {
      return [...set]
    },
    environments: {
      mainDirectory(environmentId) {
        const directory = directories[environmentId]
        if (directory === undefined) throw new Error(`unknown environment: ${environmentId}`)
        return directory
      },
    },
    list: () => workspaces,
    async deleteSession(sessionId) {
      set.delete(sessionId)
      return [sessionId]
    },
    async unarchiveSession(sessionId) {
      set.delete(sessionId)
    },
    async archiveSession(sessionId) {
      set.add(sessionId)
    },
  }
}

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'archive-desk-service-'))
  const sessionDir = join(home, 'sessions', '--proj--', PRESENT)
  await mkdir(sessionDir, { recursive: true })
  await writeFile(join(sessionDir, 'session.v4.jsonl.zstd'), Buffer.alloc(42))

  const registry = makeRegistry(
    [PRESENT, MISSING],
    [
      {
        id: 'ws-1',
        title: 'TestSpace',
        defaultEnvironmentId: 'env-1',
        sessionIds: [PRESENT],
      },
    ],
    { 'env-1': 'D:\\Projects\\TestSpace' },
  )
  const service = new ArchiveDeskService({
    home,
    registry,
    sessionQuery: {
      load: async (id: string) => {
        if (id !== PRESENT) throw new Error('not found')
        return { header: { id, createdAt: 900, cwd: 'D:\\Projects\\TestSpace' }, events }
      },
    },
  })

  return { home, sessionDir, registry, service }
}

test('list describes present and dangling sessions', async (t) => {
  const { home, service } = await fixture()
  t.after(() => rm(home, { recursive: true, force: true }))

  const result = await service.list()

  assert.equal(result.total, 2)
  assert.equal(result.totalBytes, 42)
  assert.equal(result.missing, 1)
  assert.equal(result.missingTotal, 1)
  assert.equal(result.items[0]?.id, PRESENT)
  assert.equal(result.items[0]?.title, '归档清理')
  assert.equal(result.items[0]?.snippet, '帮我把归档对话删掉')
  assert.equal(result.items[0]?.workspaceTitle, 'TestSpace')
  assert.equal(result.items[0]?.sizeBytes, 42)
  assert.equal(result.items[0]?.status, 'ok')
  assert.equal(result.items[0]?.updatedAt, 1_200)

  const dangling = result.items.find((item) => item.id === MISSING)
  assert.equal(dangling?.status, 'missing')
  assert.equal(dangling?.sizeBytes, 0)
  assert.equal(dangling?.snippet, '')
})

test('list filters, sorts newest first and paginates', async (t) => {
  const { home, service } = await fixture()
  t.after(() => rm(home, { recursive: true, force: true }))

  assert.equal((await service.list({ query: '归档' })).total, 1)
  assert.equal((await service.list({ query: 'nothing-matches' })).total, 0)

  const page = await service.list({ offset: 1, limit: 1 })
  assert.equal(page.total, 2)
  assert.equal(page.items.length, 1)
  // Dangling references sort after readable sessions.
  assert.equal(page.items[0]?.id, MISSING)

  const bySize = await service.list({ sort: 'size' })
  assert.equal(bySize.items[0]?.id, PRESENT)
  const byTitle = await service.list({ sort: 'title' })
  assert.equal(byTitle.items[0]?.title, '归档清理')
})

test('reads titles through readSession and its `session` header shape', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'archive-desk-service-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  await mkdir(join(home, 'sessions', '--proj--', PRESENT), { recursive: true })

  const service = new ArchiveDeskService({
    home,
    registry: makeRegistry([PRESENT]),
    sessionQuery: {
      readSession: async (id: string) => ({
        session: { id, createdAt: 900, cwd: 'D:\\Projects\\TestSpace' },
        events,
      }),
    },
  })

  const result = await service.list()
  assert.equal(result.items[0]?.title, '归档清理')
  assert.equal(result.items[0]?.snippet, '帮我把归档对话删掉')
  assert.equal(result.items[0]?.cwd, 'D:\\Projects\\TestSpace')
  assert.equal(result.items[0]?.updatedAt, 1_200)
  assert.equal(result.missing, 0)
})

test('only in-flight work makes a row running; being loaded is not a status', async (t) => {
  const { home } = await fixture()
  t.after(() => rm(home, { recursive: true, force: true }))

  // A session the Host still holds in memory reports no activity. That used to
  // render as "open" and block deletion forever; it is now a plain deletable
  // row, because "loaded" says nothing about what the user sees.
  const idle = new ArchiveDeskService({
    home,
    registry: makeRegistry([PRESENT]),
    isActive: async () => false,
  })
  assert.equal((await idle.list()).items[0]?.status, 'ok')

  const running = new ArchiveDeskService({
    home,
    registry: makeRegistry([PRESENT]),
    isActive: async () => true,
  })
  assert.equal((await running.list()).items[0]?.status, 'running')

  // An unknown Host (activity probe throws) must not be read as idle.
  const unknown = new ArchiveDeskService({
    home,
    registry: makeRegistry([PRESENT]),
    isActive: async () => {
      throw new Error('no waterfall')
    },
  })
  assert.equal((await unknown.list()).items[0]?.status, 'running')
})

test('list clamps an oversized page and inspect describes a selection', async (t) => {
  const { home, service } = await fixture()
  t.after(() => rm(home, { recursive: true, force: true }))

  const page = await service.list({ limit: 10_000 })
  assert.equal(page.limit, 100)

  const inspected = await service.inspect({
    ids: [PRESENT, MISSING, 'session-99999999-9999-4999-8999-999999999999'],
  })
  assert.equal(inspected.total, 2)
  assert.equal(inspected.missing, 1)
  assert.equal(inspected.running, 0)
  assert.equal(inspected.notSettled, 0)
  assert.equal(inspected.deletable, 2)
  assert.deepEqual(inspected.notArchived, ['session-99999999-9999-4999-8999-999999999999'])
})

test('unarchive removes the archive reference but keeps the files', async (t) => {
  const { home, sessionDir, registry, service } = await fixture()
  t.after(() => rm(home, { recursive: true, force: true }))

  const unknown = 'session-99999999-9999-4999-8999-999999999999'
  const result = await service.unarchive({ ids: [PRESENT, MISSING, unknown] })

  assert.deepEqual(result.unarchived, [PRESENT])
  assert.deepEqual(result.skipped, [
    { id: MISSING, reason: 'archive/not-found' },
    { id: unknown, reason: 'archive/not-archived' },
  ])
  assert.equal(registry.archivedSessionIds.includes(PRESENT), false)
  await access(sessionDir)
})

test('the summary cache is reused across service instances', async (t) => {
  const { home } = await fixture()
  t.after(() => rm(home, { recursive: true, force: true }))

  let reads = 0
  const first = new ArchiveDeskService({
    home,
    registry: makeRegistry([PRESENT]),
    sessionQuery: {
      readSession: async (id: string) => {
        reads += 1
        return { session: { id, createdAt: 900 }, events }
      },
    },
  })
  assert.equal((await first.list()).items[0]?.title, '归档清理')
  await first.flushCache()

  const second = new ArchiveDeskService({
    home,
    registry: makeRegistry([PRESENT]),
    sessionQuery: {
      readSession: async () => {
        reads += 1
        throw new Error('cache miss')
      },
    },
  })
  assert.equal((await second.list()).items[0]?.title, '归档清理')
  assert.equal(reads, 1)
})
