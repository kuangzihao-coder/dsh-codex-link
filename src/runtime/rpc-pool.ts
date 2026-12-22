/**
 * Multi-account `codex app-server` RPC process pool.
 * Maintains one lazy-spawned persistent CodexRpcClient per accountId with its own
 * isolated `CODEX_HOME` and optional per-account proxy, plus idle standby reaping.
 * @module dsh-codex-link/runtime/rpc-pool
 */

import { mkdirSync } from 'node:fs'
import { DEFAULT_IDLE_RPC_TTL_MS } from '../common/constants.ts'
import type { AccountProcessSnapshot, RuntimeConfig } from '../common/types.ts'
import type { AccountPool } from '../domain/account-pool.ts'
import { CodexRpcClient } from './codex-rpc.ts'
import type { RpcNotification, RpcServerRequest } from './codex-rpc.ts'
import { buildCodexEnv, resolveCodexBinary } from './env.ts'

export interface RpcPoolDeps {
  readonly pool: AccountPool
  readonly clientVersion: string
  readonly getConfig: () => RuntimeConfig
  readonly getAuxCwd: () => string
  readonly onNotification?: (accountId: string, notification: RpcNotification) => void
  readonly onServerRequest?: (accountId: string, request: RpcServerRequest) => Promise<unknown>
  readonly onExit?: (accountId: string, info: { code: number | null; signal: NodeJS.Signals | null; stderrTail: string }) => void
  readonly beforeSandboxSpawn?: (accountId: string) => void
  readonly isAccountBusy?: (accountId: string) => boolean
  readonly countAccountSessions?: (accountId: string) => number
  readonly idleTtlMs?: number
  readonly log?: (msg: string) => void
}

export class CodexRpcPool {
  private readonly clients = new Map<string, CodexRpcClient>()
  private readonly lastTouchedAt = new Map<string, number>()
  private reaperTimer: NodeJS.Timeout | null = null
  private disposed = false

  constructor(private readonly deps: RpcPoolDeps) {
    const ttl = deps.idleTtlMs ?? DEFAULT_IDLE_RPC_TTL_MS
    if (ttl > 0) {
      this.reaperTimer = setInterval(() => {
        void this.reapIdleStandby(ttl)
      }, Math.min(ttl, 60_000))
      this.reaperTimer.unref?.()
    }
  }

  getClient(accountId: string): CodexRpcClient {
    this.lastTouchedAt.set(accountId, Date.now())
    const existing = this.clients.get(accountId)
    if (existing) return existing

    const client = new CodexRpcClient({
      clientVersion: this.deps.clientVersion,
      resolveSpawn: () => {
        const cfg = this.deps.getConfig()
        const rec = this.deps.pool.get(accountId)
        const codexHome = this.deps.pool.resolveCodexHome(accountId)
        const proxyUrl = this.deps.pool.resolveProxyUrl(accountId)
        if (rec?.managedSandbox && codexHome) {
          try {
            mkdirSync(codexHome, { recursive: true, mode: 0o700 })
          } catch {
            // ignore
          }
          try {
            this.deps.beforeSandboxSpawn?.(accountId)
          } catch {
            // best-effort sync
          }
        }
        return {
          command: resolveCodexBinary(cfg),
          args: ['app-server', '--stdio'],
          cwd: this.deps.getAuxCwd(),
          env: buildCodexEnv(cfg, process.env, { codexHome, proxyUrl }),
        }
      },
      onNotification: (n) => {
        this.lastTouchedAt.set(accountId, Date.now())
        this.deps.onNotification?.(accountId, n)
      },
      onServerRequest: (req) => {
        this.lastTouchedAt.set(accountId, Date.now())
        if (!this.deps.onServerRequest) {
          return Promise.resolve({ decision: 'decline' })
        }
        return this.deps.onServerRequest(accountId, req)
      },
      onExit: (info) => {
        this.deps.onExit?.(accountId, info)
      },
      log: (msg) => this.deps.log?.(`[${accountId}] ${msg}`),
    })

    this.clients.set(accountId, client)
    return client
  }

  peekClient(accountId: string): CodexRpcClient | undefined {
    return this.clients.get(accountId)
  }

  get activeClient(): CodexRpcClient {
    return this.getClient(this.deps.pool.activeAccountId)
  }

  get version(): string | null {
    const active = this.clients.get(this.deps.pool.activeAccountId)
    if (active?.version) return active.version
    for (const c of this.clients.values()) {
      if (c.version) return c.version
    }
    return null
  }

  call<T = unknown>(
    accountId: string,
    method: string,
    params?: unknown,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T> {
    this.lastTouchedAt.set(accountId, Date.now())
    return this.getClient(accountId).call<T>(method, params, opts)
  }

  async restart(accountId?: string): Promise<void> {
    if (accountId) {
      const client = this.clients.get(accountId)
      if (client) {
        await client.restart()
      } else if (this.deps.pool.get(accountId)) {
        await this.getClient(accountId).ensureStarted()
      }
      return
    }
    // Restart all currently running clients; ensure active account is ready
    const targets = new Set<string>([this.deps.pool.activeAccountId])
    for (const [id, c] of this.clients) {
      if (c.running) targets.add(id)
    }
    await Promise.allSettled([...targets].map((id) => this.restart(id)))
  }

  async disposeAccount(accountId: string): Promise<void> {
    const client = this.clients.get(accountId)
    this.clients.delete(accountId)
    this.lastTouchedAt.delete(accountId)
    if (client) {
      await client.dispose()
    }
  }

  async disposeAll(): Promise<void> {
    this.disposed = true
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer)
      this.reaperTimer = null
    }
    const all = [...this.clients.values()]
    this.clients.clear()
    this.lastTouchedAt.clear()
    await Promise.allSettled(all.map((c) => c.dispose()))
  }

  getAccountRuntime(accountId: string): {
    running: boolean
    pid: number | null
    activeSessions: number
    lastError: string | null
  } {
    const client = this.clients.get(accountId)
    return {
      running: client?.running ?? false,
      pid: client?.pid ?? null,
      activeSessions: this.deps.countAccountSessions?.(accountId) ?? 0,
      lastError: client?.lastError ?? null,
    }
  }

  listProcesses(): AccountProcessSnapshot[] {
    return this.deps.pool.list().map((acc) => {
      const client = this.clients.get(acc.id)
      return {
        accountId: acc.id,
        alias: acc.alias,
        running: client?.running ?? false,
        pid: client?.pid ?? null,
        version: client?.version ?? null,
        codexHome: client?.codexHome ?? this.deps.pool.resolveCodexHome(acc.id),
        startedAtMs: client?.startedAtMs ?? null,
        activeSessions: this.deps.countAccountSessions?.(acc.id) ?? 0,
        lastError: client?.lastError ?? null,
      }
    })
  }

  private async reapIdleStandby(ttlMs: number): Promise<void> {
    if (this.disposed) return
    const now = Date.now()
    const activeId = this.deps.pool.activeAccountId
    for (const [accountId, client] of [...this.clients.entries()]) {
      if (accountId === activeId) continue
      if (!client.running) continue
      if (this.deps.isAccountBusy?.(accountId)) continue
      const lastTouch = this.lastTouchedAt.get(accountId) ?? 0
      if (now - lastTouch < ttlMs) continue
      this.deps.log?.(`reaping idle standby codex app-server for ${accountId}`)
      this.clients.delete(accountId)
      this.lastTouchedAt.delete(accountId)
      await client.dispose().catch(() => {})
    }
  }
}
