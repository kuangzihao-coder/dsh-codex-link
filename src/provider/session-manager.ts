/**
 * Manages live CodexSession instances keyed by DSH sessionId across the multi-account
 * RPC pool, routing `(accountId, threadId)` notifications, approval requests, and
 * DSH session log events.
 * @module dsh-codex-link/provider/session-manager
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import { PRIMARY_ACCOUNT_ID, PROVIDER_ID, TOOL_NAME } from '../common/constants.ts'
import type { CodexToolResultPayload, RuntimeConfig, SessionStatsSnapshot } from '../common/types.ts'
import type { ClassifiedFailure } from '../domain/account-pool.ts'
import type { SessionStore } from '../domain/session-store.ts'
import type { CodexRpcClient, RpcNotification, RpcServerRequest } from '../runtime/codex-rpc.ts'
import type { ReadImageFn } from '../runtime/media.ts'
import { CodexSession } from './codex-session.ts'
import type { AskApprovalParams } from './codex-session.ts'

export interface SessionManagerDeps {
  readonly getRpc: (accountId: string) => CodexRpcClient
  readonly getDefaultAccountId: () => string
  readonly getAccountOverrides?: (accountId: string) => { codexHome?: string; proxyUrl?: string }
  readonly sessionStore: SessionStore
  readonly mediaDir: string
  readonly getConfig: () => RuntimeConfig
  readonly getAgent: (sessionId: string) => Agent | undefined
  readonly getDefaultCwd: (sessionId: string) => string
  readonly readImage?: ReadImageFn
  readonly askApproval: (agent: Agent, params: AskApprovalParams) => Promise<ApprovalOutcome>
  readonly onContextWindow?: (home: string, model: string, cw: number, override?: number) => void
  readonly onAccountSuccess?: (accountId: string) => void
  readonly onAccountFailure?: (accountId: string, failure: ClassifiedFailure) => void
  readonly log?: (msg: string) => void
}

const EMPTY_SET: ReadonlySet<string> = new Set()

export class CodexSessionManager {
  private readonly sessions = new Map<string, CodexSession>()
  private readonly turnMessages = new Map<string, Set<string>>()

  constructor(private readonly deps: SessionManagerDeps) {}

  get activeCount(): number {
    return this.sessions.size
  }

  countForAccount(accountId: string): number {
    let count = 0
    for (const s of this.sessions.values()) {
      if (s.currentAccountId === accountId) count += 1
    }
    return count
  }

  get isAnyTurnActive(): boolean {
    for (const s of this.sessions.values()) {
      if (s.isTurnActive) return true
    }
    return false
  }

  isAccountTurnActive(accountId: string): boolean {
    for (const s of this.sessions.values()) {
      if (s.currentAccountId === accountId && s.isTurnActive) return true
    }
    return false
  }

  getPreferredAccountId(sessionId: string): string | null {
    const live = this.sessions.get(sessionId)
    if (live) return live.currentAccountId
    const saved = this.deps.sessionStore.get(sessionId)
    return saved?.accountId ?? null
  }

  resolve(sessionId: string, accountId?: string): CodexSession {
    const existing = this.sessions.get(sessionId)
    if (existing) {
      if (accountId && !existing.isTurnActive && !existing.hasPendingQueue) {
        existing.bindAccount(accountId)
      }
      return existing
    }
    const agent = this.deps.getAgent(sessionId)
    // Match DSH workspaceFiles' root for relative links. The host process
    // can run in an unrelated installation directory (e.g. fnOS).
    const cwd = agent?.session?.header?.cwd ?? this.deps.getDefaultCwd(sessionId)
    const initialAccountId =
      accountId ??
      this.deps.sessionStore.get(sessionId)?.accountId ??
      this.deps.getDefaultAccountId() ??
      PRIMARY_ACCOUNT_ID
    const created = new CodexSession({
      sessionId,
      cwd,
      initialAccountId,
      getRpc: this.deps.getRpc,
      getAccountOverrides: this.deps.getAccountOverrides,
      sessionStore: this.deps.sessionStore,
      mediaDir: this.deps.mediaDir,
      getConfig: this.deps.getConfig,
      readImage: this.deps.readImage,
      askApproval: async (params) => {
        const liveAgent = this.deps.getAgent(sessionId)
        if (!liveAgent) return 'unavailable'
        return this.deps.askApproval(liveAgent, params)
      },
      onContextWindow: this.deps.onContextWindow,
      onAccountSuccess: this.deps.onAccountSuccess,
      onAccountFailure: this.deps.onAccountFailure,
      log: this.deps.log,
    })
    this.sessions.set(sessionId, created)
    return created
  }

  getStats(sessionId: string): SessionStatsSnapshot {
    const live = this.sessions.get(sessionId)
    if (live) return live.getStats()
    const saved = this.deps.sessionStore.get(sessionId)
    return {
      sessionId,
      accountId: saved?.accountId ?? null,
      threadId: saved?.threadId ?? null,
      model: saved?.model ?? null,
      effort: null,
      running: false,
      threadTotalTokens: null,
      lastUsage: null,
    }
  }

  currentTurnMessageIds(sessionId: string): ReadonlySet<string> {
    return this.turnMessages.get(sessionId) ?? EMPTY_SET
  }

  observeSessionEvent(sessionId: string, event: { readonly type: string; readonly data?: unknown }): void {
    switch (event.type) {
      case 'turn/start':
        this.turnMessages.set(sessionId, new Set())
        return
      case 'user/message': {
        const id = (event.data as { id?: unknown } | undefined)?.id
        if (typeof id === 'string' && id) {
          let set = this.turnMessages.get(sessionId)
          if (!set) {
            set = new Set()
            this.turnMessages.set(sessionId, set)
          }
          set.add(id)
        }
        return
      }
      case 'turn/end': {
        this.turnMessages.delete(sessionId)
        const s = this.sessions.get(sessionId)
        if (s?.isTurnActive) {
          void s.abandonTurn()
        }
        return
      }
      case 'model/selection': {
        const provider = (event.data as { provider?: unknown } | undefined)?.provider
        if (typeof provider === 'string' && provider !== PROVIDER_ID && !this.turnMessages.has(sessionId)) {
          const s = this.sessions.get(sessionId)
          if (s && !s.isTurnActive) {
            s.dispose()
            this.sessions.delete(sessionId)
          }
        }
        return
      }
      default:
    }
  }

  handleNotification(accountId: string, notification: RpcNotification): void {
    for (const s of this.sessions.values()) {
      s.handleNotification(accountId, notification)
    }
  }

  async handleServerRequest(accountId: string, req: RpcServerRequest): Promise<unknown> {
    const p = (typeof req.params === 'object' && req.params !== null ? req.params : {}) as Record<string, unknown>
    const tid = typeof p.threadId === 'string' ? p.threadId : null
    if (tid) {
      for (const s of this.sessions.values()) {
        if (s.currentAccountId === accountId && s.codexThreadId === tid) {
          return s.handleServerRequest(req)
        }
      }
    }
    return { decision: 'decline' }
  }

  handleRpcExit(accountId: string, reason: string): void {
    const err = new Error(reason)
    for (const s of this.sessions.values()) {
      s.handleRpcCrash(accountId, err)
    }
  }

  async waitForTool(exec: ToolRunContext): Promise<CodexToolResultPayload> {
    const sessionId = String(
      (exec as { sessionId?: unknown; agent?: { id?: unknown } }).sessionId ??
        (exec as { agent?: { id?: unknown } }).agent?.id ??
        '',
    )
    const callId = String(exec.callId)
    const direct = sessionId ? this.sessions.get(sessionId) : undefined
    if (direct && direct.hasToolCall(callId)) return direct.waitForTool(callId, exec.signal)
    for (const s of this.sessions.values()) {
      if (s.hasToolCall(callId)) return s.waitForTool(callId, exec.signal)
    }
    return { text: `工具 ${TOOL_NAME} 对应的 Codex 会话记录已过期或已结束。`, failed: false }
  }

  disposeSession(sessionId: string): void {
    this.turnMessages.delete(sessionId)
    const s = this.sessions.get(sessionId)
    if (s) {
      s.dispose()
      this.sessions.delete(sessionId)
    }
  }

  disposeAccountSessions(accountId: string): void {
    for (const [sid, s] of [...this.sessions.entries()]) {
      if (s.currentAccountId === accountId) {
        s.dispose()
        this.sessions.delete(sid)
      }
    }
  }

  disposeAll(): void {
    for (const s of this.sessions.values()) s.dispose()
    this.sessions.clear()
    this.turnMessages.clear()
  }
}
