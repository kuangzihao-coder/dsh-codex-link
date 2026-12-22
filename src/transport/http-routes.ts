/**
 * HTTP routes under `/plugins/codex-link/*`, secured with DSH's `connection.requestRejection`.
 * Covers Phase 1 status/config/quota/models/ecosystem/session routes plus Phase 2
 * multi-account pool management, device-code/OAuth/API-key/auth.json login, and ecosystem sync.
 * @module dsh-codex-link/transport/http-routes
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { ROUTE_PREFIX } from '../common/constants.ts'
import type {
  AccountLoginMode,
  EcosystemSnapshot,
  EcosystemSyncResult,
  LoginSessionView,
  RuntimeConfig,
  SessionStatsSnapshot,
  StatusPayload,
} from '../common/types.ts'

export interface DshWebServer {
  register(route: {
    kind: 'prefix'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

export interface DshConnection {
  requestRejection(req: IncomingMessage): number | undefined
}

export interface AddAccountRequest {
  readonly mode: AccountLoginMode
  readonly alias?: string
  readonly proxyUrl?: string
  readonly apiKey?: string
  readonly authJson?: string
  readonly codexHome?: string
}

export interface AccountLoginRequest {
  readonly accountId: string
  readonly mode: Exclude<AccountLoginMode, 'linkDir'>
  readonly apiKey?: string
  readonly authJson?: string
}

export interface HttpRouteDeps {
  readonly getStatus: (refreshIfEmpty?: boolean) => Promise<StatusPayload>
  readonly refreshQuota: (accountId?: string, all?: boolean) => Promise<StatusPayload>
  readonly refreshModels: () => Promise<StatusPayload>
  readonly refreshEcosystem: (cwd?: string) => Promise<EcosystemSnapshot>
  readonly syncEcosystem: () => Promise<{ sync: EcosystemSyncResult; status: StatusPayload }>
  readonly updateConfig: (patch: Record<string, unknown>) => Promise<{ config: RuntimeConfig; status: StatusPayload }>
  readonly restartRuntime: (accountId?: string) => Promise<StatusPayload>
  readonly getSessionStats: (sessionId: string) => SessionStatsSnapshot
  readonly clearSessionBinding: (sessionId: string) => void
  // Phase 2 multi-account pool endpoints
  readonly addAccount: (
    req: AddAccountRequest,
  ) => Promise<{ accountId: string; login?: LoginSessionView; status: StatusPayload }>
  readonly startAccountLogin: (
    req: AccountLoginRequest,
  ) => Promise<{ login?: LoginSessionView; status: StatusPayload }>
  readonly cancelAccountLogin: (accountId: string, loginId?: string) => Promise<StatusPayload>
  readonly getAccountLoginStatus: (accountId: string) => { login: LoginSessionView | null }
  readonly logoutAccount: (accountId: string) => Promise<StatusPayload>
  readonly setActiveAccount: (accountId: string) => Promise<StatusPayload>
  readonly updateAccount: (
    accountId: string,
    patch: { alias?: string; enabled?: boolean; proxyUrl?: string },
  ) => Promise<StatusPayload>
  readonly reorderAccounts: (order: string[]) => Promise<StatusPayload>
  readonly removeAccount: (accountId: string) => Promise<StatusPayload>
  readonly clearAccountCooldown: (accountId?: string) => Promise<StatusPayload>
}

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
}

const MAX_BODY_BYTES = 256 * 1024 // allow pasting auth.json comfortably

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  res.writeHead(statusCode, JSON_HEADERS)
  res.end(JSON.stringify(data))
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = ''
  req.setEncoding('utf8')
  for await (const chunk of req) {
    raw += String(chunk)
    if (Buffer.byteLength(raw) > MAX_BODY_BYTES) {
      throw new Error('请求体过大')
    }
  }
  if (!raw.trim()) return {}
  const parsed: unknown = JSON.parse(raw)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('JSON 必须是对象')
  }
  return parsed as Record<string, unknown>
}

function asStr(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

export function registerHttpRoutes(
  server: DshWebServer,
  connection: DshConnection,
  deps: HttpRouteDeps,
): () => void {
  return server.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    async handler(req, res) {
      const rejection = connection.requestRejection(req)
      if (rejection !== undefined) {
        sendJson(res, rejection, { ok: false, error: rejection === 401 ? '未授权访问' : '禁止跨源请求' })
        return
      }

      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const subPath = url.pathname.startsWith(ROUTE_PREFIX)
        ? url.pathname.slice(ROUTE_PREFIX.length) || '/'
        : url.pathname
      const method = (req.method ?? 'GET').toUpperCase()

      try {
        // GET /plugins/codex-link/status
        if (method === 'GET' && (subPath === '/status' || subPath === '/')) {
          const status = await deps.getStatus(true)
          sendJson(res, 200, { ok: true, status })
          return
        }

        // POST /plugins/codex-link/quota/refresh
        if (method === 'POST' && subPath === '/quota/refresh') {
          const body = await readJsonBody(req).catch(() => ({} as Record<string, unknown>))
          const accountId = asStr(body.accountId) || undefined
          const all = body.all === true || !accountId
          const status = await deps.refreshQuota(accountId, all)
          sendJson(res, 200, { ok: true, status })
          return
        }

        // POST /plugins/codex-link/models/refresh
        if (method === 'POST' && subPath === '/models/refresh') {
          const status = await deps.refreshModels()
          sendJson(res, 200, { ok: true, status })
          return
        }

        // GET or POST /plugins/codex-link/ecosystem
        if ((method === 'GET' || method === 'POST') && subPath === '/ecosystem') {
          const cwd = url.searchParams.get('cwd') ?? undefined
          const ecosystem = await deps.refreshEcosystem(cwd)
          sendJson(res, 200, { ok: true, ecosystem })
          return
        }

        // POST /plugins/codex-link/ecosystem/sync
        if (method === 'POST' && subPath === '/ecosystem/sync') {
          const { sync, status } = await deps.syncEcosystem()
          sendJson(res, 200, { ok: true, sync, status })
          return
        }

        // POST or PATCH /plugins/codex-link/config
        if ((method === 'POST' || method === 'PATCH') && subPath === '/config') {
          const body = await readJsonBody(req)
          const { status } = await deps.updateConfig(body)
          sendJson(res, 200, { ok: true, status })
          return
        }

        // POST /plugins/codex-link/runtime/restart
        if (method === 'POST' && subPath === '/runtime/restart') {
          const body = await readJsonBody(req).catch(() => ({} as Record<string, unknown>))
          const accountId = asStr(body.accountId) || undefined
          const status = await deps.restartRuntime(accountId)
          sendJson(res, 200, { ok: true, status })
          return
        }

        // GET /plugins/codex-link/session?id=<sessionId>
        if (method === 'GET' && subPath === '/session') {
          const id = url.searchParams.get('id') ?? ''
          if (!id) {
            sendJson(res, 400, { ok: false, error: '缺少 session id' })
            return
          }
          sendJson(res, 200, { ok: true, session: deps.getSessionStats(id) })
          return
        }

        // POST /plugins/codex-link/session/clear
        if (method === 'POST' && subPath === '/session/clear') {
          const body = await readJsonBody(req)
          const id = asStr(body.sessionId)
          if (!id) {
            sendJson(res, 400, { ok: false, error: '缺少 sessionId' })
            return
          }
          deps.clearSessionBinding(id)
          sendJson(res, 200, { ok: true })
          return
        }

        // --- Phase 2 Multi-Account Pool Routes ---

        // GET /plugins/codex-link/accounts
        if (method === 'GET' && subPath === '/accounts') {
          const status = await deps.getStatus(false)
          sendJson(res, 200, { ok: true, pool: status.pool, activeLogins: status.activeLogins })
          return
        }

        // POST /plugins/codex-link/accounts/add
        if (method === 'POST' && subPath === '/accounts/add') {
          const body = await readJsonBody(req)
          const rawMode = asStr(body.mode) || 'device'
          if (!['device', 'oauth', 'apiKey', 'importAuthJson', 'linkDir'].includes(rawMode)) {
            sendJson(res, 400, { ok: false, error: `不支持的添加方式: ${rawMode}` })
            return
          }
          const result = await deps.addAccount({
            mode: rawMode as AccountLoginMode,
            alias: asStr(body.alias) || undefined,
            proxyUrl: asStr(body.proxyUrl) || undefined,
            apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
            authJson: typeof body.authJson === 'string' ? body.authJson : undefined,
            codexHome: asStr(body.codexHome) || undefined,
          })
          sendJson(res, 200, { ok: true, ...result })
          return
        }

        // POST /plugins/codex-link/accounts/login
        if (method === 'POST' && subPath === '/accounts/login') {
          const body = await readJsonBody(req)
          const accountId = asStr(body.accountId)
          const rawMode = asStr(body.mode) || 'device'
          if (!accountId) {
            sendJson(res, 400, { ok: false, error: '缺少 accountId' })
            return
          }
          if (!['device', 'oauth', 'apiKey', 'importAuthJson'].includes(rawMode)) {
            sendJson(res, 400, { ok: false, error: `不支持的登录方式: ${rawMode}` })
            return
          }
          const result = await deps.startAccountLogin({
            accountId,
            mode: rawMode as Exclude<AccountLoginMode, 'linkDir'>,
            apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
            authJson: typeof body.authJson === 'string' ? body.authJson : undefined,
          })
          sendJson(res, 200, { ok: true, ...result })
          return
        }

        // POST /plugins/codex-link/accounts/login/cancel
        if (method === 'POST' && subPath === '/accounts/login/cancel') {
          const body = await readJsonBody(req)
          const accountId = asStr(body.accountId)
          if (!accountId) {
            sendJson(res, 400, { ok: false, error: '缺少 accountId' })
            return
          }
          const status = await deps.cancelAccountLogin(accountId, asStr(body.loginId) || undefined)
          sendJson(res, 200, { ok: true, status })
          return
        }

        // GET /plugins/codex-link/accounts/login/status?accountId=...
        if (method === 'GET' && subPath === '/accounts/login/status') {
          const accountId = url.searchParams.get('accountId') ?? ''
          if (!accountId) {
            sendJson(res, 400, { ok: false, error: '缺少 accountId' })
            return
          }
          const info = deps.getAccountLoginStatus(accountId)
          sendJson(res, 200, { ok: true, ...info })
          return
        }

        // POST /plugins/codex-link/accounts/logout
        if (method === 'POST' && subPath === '/accounts/logout') {
          const body = await readJsonBody(req)
          const accountId = asStr(body.accountId)
          if (!accountId) {
            sendJson(res, 400, { ok: false, error: '缺少 accountId' })
            return
          }
          const status = await deps.logoutAccount(accountId)
          sendJson(res, 200, { ok: true, status })
          return
        }

        // POST /plugins/codex-link/accounts/use
        if (method === 'POST' && subPath === '/accounts/use') {
          const body = await readJsonBody(req)
          const accountId = asStr(body.accountId)
          if (!accountId) {
            sendJson(res, 400, { ok: false, error: '缺少 accountId' })
            return
          }
          const status = await deps.setActiveAccount(accountId)
          sendJson(res, 200, { ok: true, status })
          return
        }

        // POST /plugins/codex-link/accounts/update
        if (method === 'POST' && subPath === '/accounts/update') {
          const body = await readJsonBody(req)
          const accountId = asStr(body.accountId)
          if (!accountId) {
            sendJson(res, 400, { ok: false, error: '缺少 accountId' })
            return
          }
          const patch: { alias?: string; enabled?: boolean; proxyUrl?: string } = {}
          if (typeof body.alias === 'string') patch.alias = body.alias
          if (typeof body.enabled === 'boolean') patch.enabled = body.enabled
          if (typeof body.proxyUrl === 'string') patch.proxyUrl = body.proxyUrl
          const status = await deps.updateAccount(accountId, patch)
          sendJson(res, 200, { ok: true, status })
          return
        }

        // POST /plugins/codex-link/accounts/reorder
        if (method === 'POST' && subPath === '/accounts/reorder') {
          const body = await readJsonBody(req)
          if (!Array.isArray(body.order)) {
            sendJson(res, 400, { ok: false, error: 'order 必须是账号 ID 数组' })
            return
          }
          const order = body.order.filter((x): x is string => typeof x === 'string' && x.trim() !== '')
          const status = await deps.reorderAccounts(order)
          sendJson(res, 200, { ok: true, status })
          return
        }

        // POST /plugins/codex-link/accounts/remove
        if (method === 'POST' && subPath === '/accounts/remove') {
          const body = await readJsonBody(req)
          const accountId = asStr(body.accountId)
          if (!accountId) {
            sendJson(res, 400, { ok: false, error: '缺少 accountId' })
            return
          }
          const status = await deps.removeAccount(accountId)
          sendJson(res, 200, { ok: true, status })
          return
        }

        // POST /plugins/codex-link/accounts/refresh-quota
        if (method === 'POST' && subPath === '/accounts/refresh-quota') {
          const body = await readJsonBody(req).catch(() => ({} as Record<string, unknown>))
          const accountId = asStr(body.accountId) || undefined
          const all = body.all === true || !accountId
          const status = await deps.refreshQuota(accountId, all)
          sendJson(res, 200, { ok: true, status })
          return
        }

        // POST /plugins/codex-link/accounts/clear-cooldown
        if (method === 'POST' && subPath === '/accounts/clear-cooldown') {
          const body = await readJsonBody(req).catch(() => ({} as Record<string, unknown>))
          const accountId = asStr(body.accountId) || undefined
          const status = await deps.clearAccountCooldown(accountId)
          sendJson(res, 200, { ok: true, status })
          return
        }

        sendJson(res, 404, { ok: false, error: `未知路由: ${method} ${subPath}` })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        const code = msg.includes('JSON') || msg.includes('过大') || msg.includes('缺少') || msg.includes('不存在') ? 400 : 500
        sendJson(res, code, { ok: false, error: msg })
      }
    },
  })
}
