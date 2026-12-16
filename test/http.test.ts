import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'

import { Context } from '@deepseek-ai/cordis'

import { apply, endpointOf, ROUTE_PATH } from '../src/host/index.ts'

test('endpointOf accepts one segment under the route', () => {
  assert.equal(endpointOf('/archive-desk/status'), 'status')
  assert.equal(endpointOf('/archive-desk/list'), 'list')
  assert.equal(endpointOf('/archive-desk/inspect'), 'inspect')
  assert.equal(endpointOf('/archive-desk/unarchive'), 'unarchive')
  assert.equal(endpointOf('/archive-desk/listTrash'), 'listTrash')
  assert.equal(endpointOf('/archive-desk/status?x=1'), 'status')
})

test('endpointOf rejects anything outside the route shape', () => {
  assert.equal(endpointOf(undefined), undefined)
  assert.equal(endpointOf('/'), undefined)
  assert.equal(endpointOf('/archive-desk'), undefined)
  assert.equal(endpointOf('/archive-desk/'), undefined)
  assert.equal(endpointOf('/archive-desk/a/b'), undefined)
  assert.equal(endpointOf('/other/status'), undefined)
  assert.equal(endpointOf('/archive-desk/../apix'), undefined)
})

interface RegisteredRoute {
  kind: string
  path: string
  auth?: string
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
}

test('the plugin activates on current Cordis and registers an auth-required route without connection', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'archive-desk-http-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(async () => {
    // Let the fire-and-forget activation diagnostics finish before removing
    // the temporary home they write under.
    await new Promise((resolve) => setTimeout(resolve, 30))
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  })

  let route: RegisteredRoute | undefined
  const registeredTools: unknown[] = []

  const ctx = new Context()
  ctx.provide('webServer', {
    register(options: RegisteredRoute) {
      route = options
      return () => undefined
    },
    getOrigin: () => 'http://127.0.0.1',
  })
  ctx.provide('tools', {
    register(definition: unknown) {
      registeredTools.push(definition)
      return () => undefined
    },
  })

  // Real Cordis activation: the plugin must wait only for services it actually
  // uses. DSH 0.3 removed connection.requestRejection and no longer provides
  // connection for this admission path.
  const fiber = ctx.plugin({ apply })
  await fiber
  t.after(() => fiber.dispose())

  assert.equal(registeredTools.length, 1)
  assert.ok(route)
  assert.equal(route.kind, 'prefix')
  assert.equal(route.path, ROUTE_PATH)
  // WebServer admits requests before the handler runs. The handler itself must
  // not reach for `connection.requestRejection`, which no longer exists.
  assert.equal(route.auth, 'required')

  const req = Readable.from(['{}']) as IncomingMessage
  Object.assign(req, { method: 'POST', url: '/archive-desk/status' })
  const headers: Record<string, string> = {}
  let body = ''
  const res = {
    statusCode: 0,
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value
    },
    end(chunk?: string) {
      body = chunk ?? ''
    },
  } as unknown as ServerResponse

  await route.handler(req, res)

  assert.equal(res.statusCode, 200)
  assert.match(headers['content-type'] ?? '', /application\/json/)
  const envelope = JSON.parse(body) as { ok?: boolean; value?: { name?: string } }
  assert.equal(envelope.ok, true)
  assert.equal(envelope.value?.name, 'archive-desk')
})
