/**
 * dsh-archive-desk — Host half.
 *
 * Scaffold stage: the plugin answers one `status` request and nothing else.
 * Destructive operations land in `src/host/service.ts` once the design in
 * docs/设计.md is confirmed; every one of them is reachable from both the Web UI
 * and the Agent tool through the same service method.
 *
 * Transport note: this plugin registers its own prefix route instead of using
 * `connection.rpc.handle()`. That helper registers through the Connection
 * service's own context, which cannot read `webServer` in a composed profile
 * (observed: `cannot get property "webServer" without inject`), so it fails on
 * the first call. The route declares `auth: 'required'`; WebServer now owns
 * HTTP admission, and `connection.requestRejection()` was removed in DSH
 * 0.2.2-rc.2.
 *
 * @see docs/设计.md §4.2 (transport), §6 (delete transaction), §10 (compat)
 */
import type { IncomingMessage, ServerResponse } from 'node:http'

import type { Context } from '@deepseek-ai/cordis'

import { PROBED_AT_BOOT, recordBoot, type BootStage } from './diagnostics.ts'
import { ArchiveDeskError, resolveDshHome } from './paths.ts'
import {
  ArchiveDeskService,
  type DeleteRequest,
  type InspectRequest,
  type ListRequest,
  type PurgeRequest,
  type RestoreRequest,
  type SessionQueryLike,
  type TrashListRequest,
  type UnarchiveRequest,
  type WorkspaceRegistryLike,
} from './service.ts'
import { toolDefinition } from './tool.ts'

/** HTTP prefix this plugin owns. The Client half must use the same string. */
export const ROUTE_PATH = '/archive-desk'

/** Loader entry name; also the display key under the Plugin Manager. */
export const name = 'archive-desk'

/** Service keys the delete transaction depends on (docs/设计.md §10). */
export const PROBED_SERVICES = PROBED_AT_BOOT

export type ProbedService = (typeof PROBED_SERVICES)[number]

export type Capabilities = Record<ProbedService, boolean>

/** Requests above this size are refused before parsing. */
const MAX_BODY_BYTES = 64 * 1024

/**
 * The subset of the Host services this plugin uses. Declared locally until the
 * service layer needs the upstream package types; importing every
 * `@deepseek-ai/dsh-*` package only to type a few methods is not worth the
 * dependency weight.
 */
interface WebServerLike {
  register(route: {
    kind: 'prefix'
    path: string
    auth: 'required'
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

export interface StatusPayload {
  ok: true
  name: string
  capabilities: Capabilities
}

export interface SuccessEnvelope {
  ok: true
  value: unknown
}

export interface ErrorEnvelope {
  ok: false
  error: { code: string; message: string }
}

/**
 * Probe the Host services the delete transaction depends on.
 *
 * @param ctx - any Host context that can read services; the plugin context works.
 */
export function probeCapabilities(ctx: Context): Capabilities {
  const capabilities = {} as Capabilities
  for (const key of PROBED_SERVICES) capabilities[key] = ctx.get(key) !== undefined
  return capabilities
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(body))
}

function sendError(res: ServerResponse, status: number, code: string, message: string): void {
  const envelope: ErrorEnvelope = { ok: false, error: { code, message } }
  sendJson(res, status, envelope)
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    size += buffer.length
    if (size > MAX_BODY_BYTES) {
      throw new ArchiveDeskError('archive/bad-request', 'request body exceeds the size limit')
    }
    chunks.push(buffer)
  }
  if (size === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } catch {
    throw new ArchiveDeskError('archive/bad-request', 'request body is not JSON')
  }
}

/** `/archive-desk/list` → `list`; anything else → `undefined`. */
export function endpointOf(url: string | undefined): string | undefined {
  const pathname = new URL(url ?? '/', 'http://localhost').pathname
  const prefix = `${ROUTE_PATH}/`
  if (!pathname.startsWith(prefix)) return undefined
  const endpoint = pathname.slice(prefix.length)
  if (endpoint.length === 0 || endpoint.includes('/')) return undefined
  return endpoint
}

/** One service per plugin context, so `busy` and the summary cache are shared. */
const services = new WeakMap<Context, ArchiveDeskService>()

/**
 * Build the service from whatever the Host currently exposes. Every dependency
 * is optional: a profile without `workspaceRegistry` still answers `status` and
 * reports what is missing instead of failing the request.
 *
 * The instance is memoized per context. Creating one per request silently
 * defeated the per-id `busy` guard, because two HTTP calls could each hold a
 * different instance and race the same session directory.
 */
export function createService(ctx: Context): ArchiveDeskService {
  const existing = services.get(ctx)
  if (existing !== undefined) return existing
  const service = buildService(ctx)
  services.set(ctx, service)
  return service
}

/**
 * Whether the Host reports work in flight for one session.
 *
 * This is the only signal that may block a delete. "Loaded in memory" is not
 * one: the Host keeps every session it has seen for the process lifetime, and
 * archiving never unloads a session, so a loaded-but-idle archived row would
 * otherwise be undeletable forever with no action the user could take.
 */
async function sessionActivity(ctx: Context, id: string): Promise<boolean> {
  const host = ctx as unknown as {
    waterfall?(
      name: string,
      payload: { sessionId: string },
      fallback: () => Promise<readonly unknown[]>,
    ): Promise<readonly unknown[]>
  }
  if (typeof host.waterfall !== 'function') {
    // Unknown host: fall back to the Agent's own running flag rather than
    // treating every loaded session as active.
    const agent = ctx.get('agents') as
      { get(id: string): { status?: unknown } | undefined } | undefined
    return agent?.get(id)?.status === 'running'
  }
  try {
    const activity = await host.waterfall('workspace/session-activity', { sessionId: id }, () =>
      Promise.resolve([]),
    )
    return activity.length > 0
  } catch {
    // Do not let a delete through when the Host cannot answer.
    return true
  }
}

/**
 * Ask the Host to stop one session's work the way its own archiving does.
 *
 * `workspace/session-stop` is a declared Host event with per-family providers:
 * the Agent cancels a running turn (without keeping its inbox), the job seam
 * kills the session's jobs, the schedule seam deletes its stored tasks, and the
 * subagent runtime cancels its descendants. Emitted before a delete so nothing
 * can wake the session and write its log back after the directory is gone.
 */
async function stopSessionActivity(ctx: Context, id: string): Promise<void> {
  try {
    // This event is declared `parallel`: await every provider's stop request
    // before polling activity. `emit()` would fire async listeners but not wait
    // for them, so a slow cancellation could race the first idle poll.
    await (ctx as unknown as { parallel(event: string, payload: unknown): Promise<void> }).parallel(
      'workspace/session-stop',
      // DSH 0.4 changed the stop request from one sessionId to a list of ids;
      // providers now also release the live Agent and its write handle.
      { sessionIds: [id] },
    )
  } catch {
    // A Host without the stop seam still lets the activity poll decide.
  }
}

function buildService(ctx: Context): ArchiveDeskService {
  const registry = ctx.get('workspaceRegistry') as WorkspaceRegistryLike | undefined
  const sessionQuery = ctx.get('sessionQuery') as SessionQueryLike | undefined

  return new ArchiveDeskService({
    home: resolveDshHome(),
    registry,
    sessionQuery,
    isActive: (id) => sessionActivity(ctx, id),
    stopActivity: (id) => stopSessionActivity(ctx, id),
    emitRemoved: (id) => {
      // Declared Host event: `api-session/removed(sessionId)` drops the row
      // from every connected sidebar without waiting for a restart.
      try {
        ;(ctx as unknown as { emit(event: string, sessionId: string): void }).emit(
          'api-session/removed',
          id,
        )
      } catch {
        // The next list refresh still converges.
      }
    },
  })
}

/**
 * Dispatch one endpoint call. Shared by the HTTP route today and by any future
 * in-process caller (the Agent tool uses the same service behind it).
 */
export async function dispatch(ctx: Context, endpoint: string, payload: unknown): Promise<unknown> {
  if (endpoint === 'status') {
    const value: StatusPayload = { ok: true, name, capabilities: probeCapabilities(ctx) }
    return value
  }

  const service = createService(ctx)
  switch (endpoint) {
    case 'list':
      return service.list((payload ?? {}) as ListRequest)
    case 'inspect':
      return service.inspect((payload ?? {}) as InspectRequest)
    case 'unarchive':
      return service.unarchive((payload ?? {}) as UnarchiveRequest)
    case 'listTrash':
      return service.listTrash((payload ?? {}) as TrashListRequest)
    case 'delete':
      return service.delete((payload ?? {}) as DeleteRequest)
    case 'restore':
      return service.restore((payload ?? {}) as RestoreRequest)
    case 'purgeTrash':
      return service.purgeTrash((payload ?? {}) as PurgeRequest)
    case 'emptyTrash':
      return service.emptyTrash()
    case 'cleanDangling':
      return service.cleanDangling()
    default:
      throw new ArchiveDeskError(
        'archive/bad-request',
        `unknown endpoint ${JSON.stringify(endpoint)}`,
      )
  }
}

/**
 * Register the plugin's Host surface.
 *
 * A profile bundle can be mounted into a running process, so the Web server is
 * reached through a deferred injection rather than a property read at apply
 * time. Every activation records its stage under the plugin's data directory,
 * because the desktop build exposes no host log.
 *
 * @param ctx - plugin context; every registration made through it is disposed
 *   when the plugin unloads.
 */
export function apply(ctx: Context): void {
  const home = resolveDshHome()
  const boot = (stage: BootStage, error?: string): void => {
    void recordBoot(home, {
      at: new Date().toISOString(),
      stage,
      pid: process.pid,
      services: probeCapabilities(ctx),
      ...(error === undefined ? {} : { error }),
    })
  }

  boot('apply-start')

  // Finish or undo trash entries interrupted by an earlier crash. This runs
  // before the first request; using a one-off service keeps the memoized
  // request service from being built before its Host dependencies exist.
  void buildService(ctx).recoverTrash()

  // WebServer owns route admission now: `auth: 'required'` rejects requests
  // before this handler runs unless the configured authentication provider
  // admitted them. Do not inject `connection` here; it no longer exposes
  // `requestRejection`, and requiring it would block the route on an unrelated
  // service.
  ctx.inject(['webServer'], (webCtx) => {
    boot('injected')

    let webServer: WebServerLike
    try {
      // The injected context resolves services as properties; the local
      // interface keeps that contract without the upstream service types.
      const deps = webCtx as unknown as {
        webServer: WebServerLike
      }
      webServer = deps.webServer
    } catch (error) {
      boot('bind-error', error instanceof Error ? error.message : String(error))
      return
    }

    try {
      const dispose = webServer.register({
        kind: 'prefix',
        path: ROUTE_PATH,
        auth: 'required',
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            res.setHeader('allow', 'POST')
            res.statusCode = 405
            res.end()
            return
          }
          const endpoint = endpointOf(req.url)
          if (endpoint === undefined) {
            sendError(res, 404, 'archive/bad-request', 'unknown endpoint')
            return
          }
          try {
            const payload = await readJsonBody(req)
            const value = await dispatch(ctx, endpoint, payload)
            const envelope: SuccessEnvelope = { ok: true, value }
            sendJson(res, 200, envelope)
          } catch (error) {
            if (error instanceof ArchiveDeskError) {
              sendError(res, 400, error.code, error.message)
              return
            }
            sendError(res, 500, 'archive/internal', 'internal error')
          }
        },
      })

      webCtx.effect(() => dispose, 'archive-desk: http route')
      boot('registered')
    } catch (error) {
      boot('bind-error', error instanceof Error ? error.message : String(error))
    }
  })

  // The Agent tool is registered on its own fiber: a rejected definition must
  // cost the tool, never the panel.
  ctx.inject(['tools'], (toolCtx) => {
    try {
      const tools = (
        toolCtx as unknown as {
          tools: { register(definition: unknown): () => void }
        }
      ).tools
      toolCtx.effect(
        () => tools.register(toolDefinition(createService, ctx)),
        'archive-desk: agent tool',
      )
      boot('tool-registered')
    } catch (error) {
      boot('tool-error', error instanceof Error ? error.message : String(error))
    }
  })
}
