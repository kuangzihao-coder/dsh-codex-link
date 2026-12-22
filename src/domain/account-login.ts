/**
 * Coordinates interactive & non-interactive Codex login flows per account:
 * - ChatGPT Device Code (`chatgptDeviceCode` — works on headless NAS / remote Web GUI)
 * - ChatGPT Browser OAuth (`chatgpt`)
 * - OpenAI API Key (`apiKey`)
 * - `auth.json` atomic import & local `CODEX_HOME` directory linking
 * - Logout & cancel login
 * @module dsh-codex-link/domain/account-login
 */

import type { LoginSessionView } from '../common/types.ts'
import type { RpcNotification } from '../runtime/codex-rpc.ts'
import type { CodexRpcPool } from '../runtime/rpc-pool.ts'
import type { AccountPool } from './account-pool.ts'

export interface AccountLoginDeps {
  readonly pool: AccountPool
  readonly rpcPool: CodexRpcPool
  readonly onAuthenticated: (accountId: string) => Promise<void>
  readonly log?: (msg: string) => void
}

function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {}
}

export class AccountLoginManager {
  private readonly sessions = new Map<string, LoginSessionView>()

  constructor(private readonly deps: AccountLoginDeps) {}

  listActive(): LoginSessionView[] {
    const now = Date.now()
    const out: LoginSessionView[] = []
    for (const [accId, sess] of [...this.sessions.entries()]) {
      // Keep finished login results visible for 2 minutes so polling UI sees final success/failure
      if (sess.status !== 'pending' && sess.completedAtMs && now - sess.completedAtMs > 2 * 60_000) {
        this.sessions.delete(accId)
        continue
      }
      out.push({ ...sess })
    }
    return out
  }

  getStatus(accountId: string): LoginSessionView | null {
    const s = this.sessions.get(accountId)
    return s ? { ...s } : null
  }

  hasPendingLogin(accountId: string): boolean {
    return this.sessions.get(accountId)?.status === 'pending'
  }

  async startDeviceCodeLogin(accountId: string): Promise<LoginSessionView> {
    const rec = this.deps.pool.get(accountId)
    if (!rec) throw new Error(`账号不存在: ${accountId}`)

    await this.cancelIfPending(accountId)
    const raw = await this.deps.rpcPool.call<unknown>(accountId, 'account/login/start', {
      type: 'chatgptDeviceCode',
    })
    const res = asRecord(raw)
    const loginId = typeof res.loginId === 'string' ? res.loginId : ''
    const verificationUrl =
      typeof res.verificationUrl === 'string' && res.verificationUrl
        ? res.verificationUrl
        : 'https://auth.openai.com/codex/device'
    const userCode = typeof res.userCode === 'string' ? res.userCode : ''
    if (!loginId || !userCode) {
      throw new Error('Codex 未返回有效的设备登录码，请确认网络或代理可访问 auth.openai.com')
    }

    const view: LoginSessionView = {
      accountId,
      loginId,
      mode: 'device',
      status: 'pending',
      verificationUrl,
      userCode,
      startedAtMs: Date.now(),
      error: null,
    }
    this.sessions.set(accountId, view)
    return { ...view }
  }

  async startBrowserOAuthLogin(accountId: string): Promise<LoginSessionView> {
    const rec = this.deps.pool.get(accountId)
    if (!rec) throw new Error(`账号不存在: ${accountId}`)

    await this.cancelIfPending(accountId)
    const raw = await this.deps.rpcPool.call<unknown>(accountId, 'account/login/start', {
      type: 'chatgpt',
    })
    const res = asRecord(raw)
    const loginId = typeof res.loginId === 'string' ? res.loginId : ''
    const authUrl = typeof res.authUrl === 'string' ? res.authUrl : ''
    if (!loginId || !authUrl) {
      throw new Error('Codex 未返回有效的浏览器 OAuth 登录链接')
    }

    const view: LoginSessionView = {
      accountId,
      loginId,
      mode: 'oauth',
      status: 'pending',
      authUrl,
      startedAtMs: Date.now(),
      error: null,
    }
    this.sessions.set(accountId, view)
    return { ...view }
  }

  async loginWithApiKey(accountId: string, apiKey: string): Promise<void> {
    const rec = this.deps.pool.get(accountId)
    if (!rec) throw new Error(`账号不存在: ${accountId}`)
    const key = apiKey.trim()
    if (!key) throw new Error('API Key 不能为空')

    await this.cancelIfPending(accountId)
    await this.deps.rpcPool.call<unknown>(accountId, 'account/login/start', {
      type: 'apiKey',
      apiKey: key,
    })
    await this.deps.onAuthenticated(accountId)
  }

  async importAuthJson(accountId: string, authJson: string): Promise<void> {
    await this.cancelIfPending(accountId)
    await this.deps.pool.writeAuthJsonToAccount(accountId, authJson)
    // Restart that account's app-server so Codex immediately reloads auth.json from disk
    await this.deps.rpcPool.restart(accountId)
    await this.deps.onAuthenticated(accountId)
  }

  async cancelLogin(accountId: string, explicitLoginId?: string): Promise<void> {
    const existing = this.sessions.get(accountId)
    const loginId = explicitLoginId || existing?.loginId
    if (loginId) {
      try {
        await this.deps.rpcPool.call<unknown>(accountId, 'account/login/cancel', { loginId }, { timeoutMs: 10_000 })
      } catch {
        // already finished or not running
      }
    }
    if (existing && existing.status === 'pending') {
      this.sessions.set(accountId, {
        ...existing,
        status: 'canceled',
        completedAtMs: Date.now(),
      })
    }
  }

  async logoutAccount(accountId: string): Promise<void> {
    const rec = this.deps.pool.get(accountId)
    if (!rec) throw new Error(`账号不存在: ${accountId}`)
    await this.cancelIfPending(accountId)
    try {
      await this.deps.rpcPool.call<unknown>(accountId, 'account/logout', {}, { timeoutMs: 15_000 })
    } catch {
      // ignore if already logged out
    }
    await this.deps.onAuthenticated(accountId)
  }

  /** Receives `account/login/completed` and `account/updated` notifications from CodexRpcPool. */
  handleNotification(accountId: string, notification: RpcNotification): void {
    if (notification.method === 'account/login/completed') {
      const p = asRecord(notification.params)
      const loginId = typeof p.loginId === 'string' ? p.loginId : null
      const success = p.success === true
      const errMsg = typeof p.error === 'string' && p.error ? p.error : null
      const existing = this.sessions.get(accountId)
      if (existing && (!loginId || existing.loginId === loginId)) {
        this.sessions.set(accountId, {
          ...existing,
          status: success ? 'completed' : 'failed',
          completedAtMs: Date.now(),
          error: success ? null : (errMsg ?? '授权未完成或已过期'),
        })
      }
      if (success) {
        this.deps.log?.(`account ${accountId} login completed, refreshing identity & quota`)
        void this.deps.onAuthenticated(accountId).catch((e) => {
          this.deps.log?.(`post-login refresh failed for ${accountId}: ${String(e)}`)
        })
      }
      return
    }

    if (notification.method === 'account/updated') {
      void this.deps.onAuthenticated(accountId).catch(() => {})
    }
  }

  async dispose(): Promise<void> {
    const pending = [...this.sessions.values()].filter((s) => s.status === 'pending')
    await Promise.allSettled(pending.map((s) => this.cancelLogin(s.accountId, s.loginId)))
    this.sessions.clear()
  }

  private async cancelIfPending(accountId: string): Promise<void> {
    if (this.hasPendingLogin(accountId)) {
      await this.cancelLogin(accountId)
    }
  }
}
