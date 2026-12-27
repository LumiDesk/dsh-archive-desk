import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { Context } from '@deepseek-ai/cordis'

import { createService } from '../src/host/index.ts'
import type { WorkspaceRegistryLike } from '../src/host/service.ts'

const PRESENT = 'session-66666666-6666-4666-8666-666666666666'

interface SessionStopRequest {
  sessionIds?: readonly string[]
  sessionId?: string
}

interface SessionActivityRequest {
  sessionId: string
}

type ActivityListener = (
  request: SessionActivityRequest,
  next: () => Promise<readonly unknown[]>,
) => Promise<readonly unknown[]>

type StopListener = (request: SessionStopRequest) => void | Promise<void>

interface EventHost {
  on(name: 'workspace/session-activity', listener: ActivityListener): () => void
  on(name: 'workspace/session-stop', listener: StopListener): () => void
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

test('Host adapters stop a session with the DSH 0.4 sessionIds request', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'archive-desk-host-'))
  const sessionDir = join(home, 'sessions', '--proj--', PRESENT)
  await mkdir(sessionDir, { recursive: true })
  await writeFile(join(sessionDir, 'session.v4.jsonl.zstd'), Buffer.alloc(42))
  t.after(() => rm(home, { recursive: true, force: true }))

  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })

  let active = true
  const stopRequests: SessionStopRequest[] = []
  const workspace = {
    id: 'ws-1',
    title: 'TestSpace',
    defaultEnvironmentId: 'env-1',
    sessionIds: [PRESENT],
    async detachSession(sessionId: string) {
      this.sessionIds = this.sessionIds.filter((id) => id !== sessionId)
    },
    async attachSession(sessionId: string) {
      if (!this.sessionIds.includes(sessionId)) this.sessionIds.unshift(sessionId)
    },
  }
  const registry: WorkspaceRegistryLike = {
    archivedSessionIds: [PRESENT],
    environments: { mainDirectory: () => 'D:\\Projects\\TestSpace' },
    list: () => [workspace],
    async deleteSession(sessionId) {
      return [sessionId]
    },
    async unarchiveSession() {},
    async archiveSession() {},
  }

  const ctx = new Context()
  ctx.provide('workspaceRegistry', registry)
  const events = ctx as unknown as EventHost
  events.on('workspace/session-activity', async (_request, next) => {
    const remaining = await next()
    return active ? [{ kind: 'turn' }] : remaining
  })
  events.on('workspace/session-stop', async (rawRequest) => {
    const request = rawRequest as SessionStopRequest
    stopRequests.push(request)
    // A DSH 0.3 listener would read `sessionId` here and never stop the work.
    if (request.sessionIds?.includes(PRESENT) === true) active = false
  })

  const result = await createService(ctx).delete({ ids: [PRESENT], mode: 'trash' })

  assert.deepEqual(stopRequests, [{ sessionIds: [PRESENT] }])
  assert.deepEqual(result.deleted, [PRESENT])
  assert.deepEqual(result.skipped, [])
  assert.equal(await exists(sessionDir), false)
  assert.deepEqual(workspace.sessionIds, [])
})
