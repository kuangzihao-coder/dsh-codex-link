/**
 * Bridges one DSH session to one Codex app-server thread across DSH's multi-step
 * agent loop. Supports multi-account binding & seamless cross-account context handoff,
 * pre-output failover signaling, streaming reasoning/text, tool mirroring, DSH approval
 * forwarding, per-request token usage, image staging, interrupt/cancel, and `codex exec`.
 * @module dsh-codex-link/provider/codex-session
 */

import { randomUUID } from 'node:crypto'
import type { RequestMessage, StreamChunk, ToolCallId } from '@deepseek-ai/dsh-llm'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import { PRIMARY_ACCOUNT_ID, TOOL_NAME } from '../common/constants.ts'
import type { CodexToolResultPayload, RuntimeConfig, SessionStatsSnapshot } from '../common/types.ts'
import { classifyCodexError } from '../domain/account-pool.ts'
import type { ClassifiedFailure } from '../domain/account-pool.ts'
import { buildHistoryExcerpt, extractPendingUserTurn, findLastCodexAnchor } from '../domain/handoff.ts'
import { getWindowOverride } from '../domain/model-catalog.ts'
import type { SessionStore } from '../domain/session-store.ts'
import { parseThreadTokenUsage, parseTokenBreakdown, StepUsageTracker, type RawThreadTokenUsage } from '../domain/usage.ts'
import { runCodexExec } from '../runtime/codex-exec.ts'
import type { CodexRpcClient, RpcNotification, RpcServerRequest } from '../runtime/codex-rpc.ts'
import { buildCodexEnv, resolveAbsoluteDirs, resolveCodexBinary, resolveDefaultCodexHome } from '../runtime/env.ts'
import { stageImageToDisk } from '../runtime/media.ts'
import type { ReadImageFn } from '../runtime/media.ts'
import { buildToolResultPayload, CodexToolMirror } from './tool-mirror.ts'

export class CodexAccountFailureError extends Error {
  readonly accountId: string
  readonly failure: ClassifiedFailure
  readonly preOutput: boolean

  constructor(accountId: string, failure: ClassifiedFailure, preOutput: boolean) {
    super(failure.message)
    this.name = 'CodexAccountFailureError'
    this.accountId = accountId
    this.failure = failure
    this.preOutput = preOutput
  }
}

export interface AskApprovalParams {
  readonly reason: string
  readonly callId?: string
  readonly signal?: AbortSignal
}

export interface CodexSessionDeps {
  readonly sessionId: string
  readonly cwd: string
  readonly initialAccountId: string
  readonly getRpc: (accountId: string) => CodexRpcClient
  readonly getAccountOverrides?: (accountId: string) => { codexHome?: string; proxyUrl?: string }
  readonly sessionStore: SessionStore
  readonly mediaDir: string
  readonly getConfig: () => RuntimeConfig
  readonly readImage?: ReadImageFn
  readonly askApproval: (params: AskApprovalParams) => Promise<ApprovalOutcome>
  readonly onContextWindow?: (home: string, model: string, cw: number, override?: number) => void
  readonly onAccountSuccess?: (accountId: string) => void
  readonly onAccountFailure?: (accountId: string, failure: ClassifiedFailure) => void
  readonly log?: (msg: string) => void
}

export interface SessionStreamRequest {
  readonly messages: readonly RequestMessage[]
  readonly model: string
  readonly reasoningEffort?: string
  readonly currentTurnMessageIds: ReadonlySet<string>
  readonly signal?: AbortSignal
}

type TurnEvent =
  | { readonly type: 'usage'; readonly turnId?: string; readonly sample: RawThreadTokenUsage }
  | { readonly type: 'reasoning'; readonly text: string }
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'tool-ready'; readonly itemId: string }
  | { readonly type: 'turn-completed'; readonly status: string; readonly errorMessage?: string; readonly errorCode?: string }
  | { readonly type: 'fatal'; readonly error: Error; readonly errorCode?: string }

function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {}
}

function buildSandboxPolicy(cfg: RuntimeConfig, cwd: string): Record<string, unknown> {
  if (cfg.sandboxMode === 'danger-full-access') {
    return { type: 'dangerFullAccess' }
  }
  if (cfg.sandboxMode === 'read-only') {
    return { type: 'readOnly', networkAccess: true }
  }
  const extra = resolveAbsoluteDirs(cfg.addDirs, cwd)
  const roots = [...new Set([cwd, ...extra])]
  return {
    type: 'workspaceWrite',
    writableRoots: roots,
    networkAccess: true,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false,
  }
}

function mapApprovalToCodex(outcome: ApprovalOutcome): 'accept' | 'decline' {
  return outcome === 'allowed-once' ? 'accept' : 'decline'
}

function mapErrorCode(errObj: Record<string, unknown>): string {
  const info = asRecord(errObj.codexErrorInfo)
  const raw =
    typeof errObj.codexErrorInfo === 'string'
      ? errObj.codexErrorInfo
      : typeof info.type === 'string'
        ? info.type
        : ''
  const msg = typeof errObj.message === 'string' ? errObj.message.toLowerCase() : ''
  if (
    raw.toLowerCase().includes('usage') ||
    raw.toLowerCase().includes('limit') ||
    msg.includes('rate limit') ||
    msg.includes('usage limit') ||
    msg.includes('429')
  ) {
    return 'RATE_LIMIT'
  }
  if (raw.toLowerCase().includes('auth') || msg.includes('unauthorized') || msg.includes('login')) {
    return 'AUTH'
  }
  return 'CODEX_TURN_FAILED'
}

export class CodexSession {
  private accountId: string
  private threadId: string | null = null
  // A live app-server thread retains its initial configuration across turns.
  private threadHome = ''
  private threadWindowOverride?: number
  private activeTurnId: string | null = null
  private currentModel: string | null = null
  private currentEffort: string | null = null
  private readonly sentMessageIds = new Set<string>()
  private pendingTurnMessageIds: string[] = []
  private hasEmittedTurnOutput = false
  private readonly usage = new StepUsageTracker()
  // Notifications can precede the turn/start reply. Validate the ID at dequeue.
  private startingTurn = false
  private usageTurnId?: string
  private readonly toolMirror: CodexToolMirror
  private readonly queue: TurnEvent[] = []
  private queueWake: (() => void) | null = null
  private readonly streamedTextItems = new Set<string>()
  private readonly streamedReasoningItems = new Set<string>()
  private pendingApprovals = new Map<
    string,
    {
      readonly itemId: string
      readonly kind: 'command' | 'file' | 'permissions'
      readonly reason: string
      readonly resolve: (result: unknown) => void
      readonly reject: (err: Error) => void
    }
  >()
  private turnAbort: AbortController | null = null

  constructor(private readonly deps: CodexSessionDeps) {
    this.accountId = deps.initialAccountId || PRIMARY_ACCOUNT_ID
    this.toolMirror = new CodexToolMirror(
      () => `cdx-${randomUUID().slice(0, 12)}`,
      (itemId) => {
        this.pushEvent({ type: 'tool-ready', itemId })
      },
    )
  }

  get currentAccountId(): string {
    return this.accountId
  }

  get codexThreadId(): string | null {
    return this.threadId
  }

  get isTurnActive(): boolean {
    return this.activeTurnId !== null
  }

  get hasPendingQueue(): boolean {
    return this.queue.length > 0
  }

  /**
   * Binds this DSH session to a target pool account.
   * When migrating to a different account, detaches the prior account's threadId so the
   * next turn creates a fresh thread on the new account with seamless context handoff.
   */
  bindAccount(nextAccountId: string): void {
    const target = nextAccountId || PRIMARY_ACCOUNT_ID
    if (this.accountId === target) return
    this.accountId = target
    this.threadId = null
    this.activeTurnId = null
    this.queue.length = 0
    this.streamedTextItems.clear()
    this.streamedReasoningItems.clear()
    this.declinePendingApprovals()
    this.toolMirror.reset()
    this.usage.reset()
  }

  hasToolCall(callId: string): boolean {
    return this.toolMirror.getByCallId(callId) !== undefined
  }

  getStats(): SessionStatsSnapshot {
    return {
      sessionId: this.deps.sessionId,
      accountId: this.accountId,
      threadId: this.threadId,
      model: this.currentModel,
      effort: this.currentEffort,
      running: this.activeTurnId !== null,
      threadTotalTokens: this.usage.threadTotalTokens,
      lastUsage: this.usage.latestSnapshot,
    }
  }

  /** Route a server notification belonging to this session's (accountId, Codex threadId). */
  handleNotification(accountId: string, notification: RpcNotification): void {
    if (accountId !== this.accountId) return
    const p = asRecord(notification.params)
    const tid = typeof p.threadId === 'string' ? p.threadId : null
    if (!this.threadId || (tid !== null && tid !== this.threadId)) return

    switch (notification.method) {
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta': {
        const delta = typeof p.delta === 'string' ? p.delta : ''
        const itemId = typeof p.itemId === 'string' ? p.itemId : ''
        if (delta) {
          if (itemId) this.streamedReasoningItems.add(itemId)
          this.pushEvent({ type: 'reasoning', text: delta })
        }
        return
      }
      case 'item/agentMessage/delta': {
        const delta = typeof p.delta === 'string' ? p.delta : ''
        const itemId = typeof p.itemId === 'string' ? p.itemId : ''
        if (delta) {
          if (itemId) this.streamedTextItems.add(itemId)
          this.pushEvent({ type: 'text', text: delta })
        }
        return
      }
      case 'item/started': {
        if (p.item) this.toolMirror.upsert(p.item, false)
        return
      }
      case 'item/completed': {
        const item = asRecord(p.item)
        const itemType = typeof item.type === 'string' ? item.type : ''
        const itemId = typeof item.id === 'string' ? item.id : ''
        if (itemType === 'agentMessage') {
          const text = typeof item.text === 'string' ? item.text : ''
          if (text && (!itemId || !this.streamedTextItems.has(itemId))) {
            this.pushEvent({ type: 'text', text })
          }
          return
        }
        if (itemType === 'reasoning') {
          const summary = Array.isArray(item.summary)
            ? item.summary.filter((s): s is string => typeof s === 'string').join('\n')
            : ''
          if (summary && (!itemId || !this.streamedReasoningItems.has(itemId))) {
            this.pushEvent({ type: 'reasoning', text: summary })
          }
          return
        }
        if (p.item) this.toolMirror.upsert(p.item, true)
        return
      }
      case 'item/commandExecution/outputDelta':
      case 'item/fileChange/outputDelta': {
        const itemId = typeof p.itemId === 'string' ? p.itemId : ''
        const delta = typeof p.delta === 'string' ? p.delta : ''
        if (itemId && delta) this.toolMirror.appendOutputDelta(itemId, delta)
        return
      }
      case 'item/mcpToolCall/progress': {
        const itemId = typeof p.itemId === 'string' ? p.itemId : ''
        const msg = typeof p.message === 'string' ? p.message : ''
        if (itemId && msg) this.toolMirror.appendOutputDelta(itemId, `${msg}\n`)
        return
      }
      case 'thread/tokenUsage/updated': {
        // thread/resume replays the previous turn's last notification.
        if (!tid || (!this.startingTurn && !this.activeTurnId)) return
        const sample = parseThreadTokenUsage(p)
        const turnId = typeof p.turnId === 'string' ? p.turnId : undefined
        if (sample) this.pushEvent({ type: 'usage', turnId, sample })
        return
      }
      case 'turn/completed': {
        const turn = asRecord(p.turn)
        const status = typeof turn.status === 'string' ? turn.status : 'completed'
        const err = asRecord(turn.error)
        const errorMessage = typeof err.message === 'string' ? err.message : undefined
        const errorCode = turn.error ? mapErrorCode(err) : undefined
        this.activeTurnId = null
        this.toolMirror.failAllOpen()
        this.declinePendingApprovals()
        this.pushEvent({ type: 'turn-completed', status, errorMessage, errorCode })
        return
      }
      case 'error': {
        const err = asRecord(p.error)
        const willRetry = p.willRetry === true
        if (!willRetry) {
          const message = typeof err.message === 'string' ? err.message : 'Codex 返回错误'
          const errorCode = mapErrorCode(err)
          this.activeTurnId = null
          this.toolMirror.failAllOpen(message)
          this.pushEvent({ type: 'fatal', error: new LlmError(message, errorCode), errorCode })
        }
        return
      }
      default:
    }
  }

  /** Handle a server-initiated approval request for this thread. */
  async handleServerRequest(req: RpcServerRequest): Promise<unknown> {
    const p = asRecord(req.params)
    const cfg = this.deps.getConfig()

    if (req.method === 'item/commandExecution/requestApproval') {
      if (cfg.approvalPolicy === 'never') return { decision: 'accept' }
      const itemId = typeof p.itemId === 'string' ? p.itemId : ''
      const command = typeof p.command === 'string' ? p.command : '执行命令'
      const reason =
        typeof p.reason === 'string' && p.reason ? `${p.reason}\n命令：${command}` : `Codex 请求执行命令：${command}`
      return this.awaitToolApproval(itemId, 'command', reason)
    }

    if (req.method === 'item/fileChange/requestApproval') {
      if (cfg.approvalPolicy === 'never') return { decision: 'accept' }
      const itemId = typeof p.itemId === 'string' ? p.itemId : ''
      const reason = typeof p.reason === 'string' && p.reason ? p.reason : 'Codex 请求修改工作区文件'
      return this.awaitToolApproval(itemId, 'file', reason)
    }

    if (req.method === 'item/permissions/requestApproval') {
      if (cfg.approvalPolicy === 'never') return { permissions: p.permissions ?? {}, scope: 'turn' }
      const reason = typeof p.reason === 'string' && p.reason ? p.reason : 'Codex 请求额外权限'
      const outcome = await this.deps.askApproval({ reason, signal: this.turnAbort?.signal })
      if (outcome === 'allowed-once') {
        return { permissions: p.permissions ?? {}, scope: 'turn' }
      }
      return { permissions: {}, scope: 'turn' }
    }

    return { decision: 'decline' }
  }

  handleRpcCrash(accountId: string, error: Error): void {
    if (accountId !== this.accountId) return
    if (this.activeTurnId !== null) {
      this.activeTurnId = null
      this.toolMirror.failAllOpen(error.message)
      this.declinePendingApprovals()
      this.pushEvent({ type: 'fatal', error })
    }
  }

  /** Run one DSH agent-loop step. */
  async *stream(request: SessionStreamRequest): AsyncGenerator<StreamChunk> {
    request.signal?.throwIfAborted()
    const cfg = this.deps.getConfig()
    this.currentModel = request.model
    this.currentEffort =
      request.reasoningEffort ?? (cfg.defaultEffort !== 'auto' ? cfg.defaultEffort : null)

    if (cfg.transportMode === 'exec' && this.activeTurnId === null) {
      yield* this.streamViaExec(request)
      return
    }

    if (this.activeTurnId === null && this.queue.length === 0) {
      this.hasEmittedTurnOutput = false
      await this.startNewTurn(request)
    }

    yield* this.readStep(request.signal)
  }

  /** Body of `codex_tool.execute()` — waits for Codex to finish the mirrored item. */
  async waitForTool(callId: string, signal?: AbortSignal): Promise<CodexToolResultPayload> {
    let rec = this.toolMirror.getByCallId(callId)
    if (!rec) {
      return { text: '该工具调用记录已过期或所属回合已结束。', failed: false }
    }

    while (!rec.completed) {
      if (signal?.aborted) {
        await this.abandonTurn()
        throw new Error('已取消工具等待')
      }
      await this.drainApprovalsFor(rec.itemId, callId, signal)
      rec = this.toolMirror.getByCallId(callId) ?? rec
      if (rec.completed) break
      await Promise.race([
        this.toolMirror.nextChange(),
        signal
          ? new Promise<void>((resolve) => {
              signal.addEventListener('abort', () => resolve(), { once: true })
            })
          : new Promise<void>(() => {}),
      ])
      rec = this.toolMirror.getByCallId(callId) ?? rec
    }

    return buildToolResultPayload(rec)
  }

  /** Interrupt active Codex turn when user hits Stop or DSH closes the turn. */
  async abandonTurn(): Promise<void> {
    const turnId = this.activeTurnId
    const threadId = this.threadId
    const rpc = this.deps.getRpc(this.accountId)
    this.activeTurnId = null
    this.turnAbort?.abort()
    this.turnAbort = null
    this.queue.length = 0
    this.declinePendingApprovals()
    this.toolMirror.failAllOpen('用户已停止当前回合。')
    if (threadId && turnId && rpc.running) {
      try {
        await rpc.call('turn/interrupt', { threadId, turnId }, { timeoutMs: 5000 })
      } catch {
        // best-effort interrupt
      }
    }
  }

  dispose(): void {
    this.activeTurnId = null
    this.turnAbort?.abort()
    this.turnAbort = null
    this.queue.length = 0
    this.declinePendingApprovals()
    this.toolMirror.reset()
  }

  private rollbackPendingMessageIds(): void {
    for (const id of this.pendingTurnMessageIds) {
      this.sentMessageIds.delete(id)
    }
    this.pendingTurnMessageIds = []
  }

  private async startNewTurn(request: SessionStreamRequest): Promise<void> {
    const cfg = this.deps.getConfig()
    const rpc = this.deps.getRpc(this.accountId)
    const turn = extractPendingUserTurn(request.messages, request.currentTurnMessageIds, this.sentMessageIds)
    const anchor = findLastCodexAnchor(request.messages)
    const saved = this.deps.sessionStore.get(this.deps.sessionId)

    // Only attempt native `thread/resume` when the previous thread belonged to THIS SAME account!
    const anchorSameAccount =
      anchor !== null && (anchor.accountId ?? PRIMARY_ACCOUNT_ID) === this.accountId
    const savedSameAccount =
      saved !== undefined && (saved.accountId || PRIMARY_ACCOUNT_ID) === this.accountId

    const candidateThreadId =
      this.threadId ??
      (anchorSameAccount ? anchor.threadId : null) ??
      (savedSameAccount ? saved.threadId : null)

    let prefixExcerpt = ''

    try {
      if (!this.threadId) {
        this.threadHome = this.deps.getAccountOverrides?.(this.accountId).codexHome || resolveDefaultCodexHome(cfg)
        this.threadWindowOverride = await getWindowOverride(this.threadHome, request.model, cfg.contextWindowMode)
        const windowParams = this.threadWindowOverride
          ? { config: { model_context_window: this.threadWindowOverride } }
          : {}
        let resumed = false
        if (candidateThreadId && cfg.handoff.preferNativeResume) {
          try {
            const res = await rpc.call<{ thread?: { id?: string } }>(
              'thread/resume',
              {
                ...windowParams,
                threadId: candidateThreadId,
                cwd: this.deps.cwd,
                model: request.model,
                approvalPolicy: cfg.approvalPolicy,
                sandbox: cfg.sandboxMode,
              },
              { signal: request.signal },
            )
            const tid = res?.thread?.id ?? candidateThreadId
            this.threadId = tid
            resumed = true
            // If the user switched away to another model/account and back, carry ONLY the intermediate exchanges
            if (anchorSameAccount && anchor.index + 1 < turn.firstTurnIndex) {
              const ex = buildHistoryExcerpt(request.messages, anchor.index + 1, turn.firstTurnIndex, cfg.handoff)
              if (ex.text) prefixExcerpt = ex.text
            }
          } catch (err) {
            this.deps.log?.(`thread/resume failed for ${candidateThreadId}, starting fresh thread: ${String(err)}`)
            this.threadId = null
          }
        }

        if (!this.threadId) {
          const res = await rpc.call<{ thread?: { id?: string } }>(
            'thread/start',
            {
              cwd: this.deps.cwd,
              model: request.model,
              approvalPolicy: cfg.approvalPolicy,
              sandbox: cfg.sandboxMode,
              ...windowParams,
              ephemeral: false,
            },
            { signal: request.signal },
          )
          const tid = res?.thread?.id
          if (!tid) throw new LlmError('Codex 未返回有效的 threadId', 'CODEX_START_FAILED')
          this.threadId = tid
          this.usage.reset()

          // Inject bounded history excerpt on fresh thread (including cross-account migration/failover!)
          const switchedAccount =
            (anchor !== null && !anchorSameAccount) || (saved !== undefined && !savedSameAccount)
          const shouldExcerpt =
            !resumed && (switchedAccount ? cfg.handoff.enabled : candidateThreadId ? cfg.handoff.fallbackToExcerpt : cfg.handoff.enabled)
          if (shouldExcerpt && turn.firstTurnIndex > 0) {
            const ex = buildHistoryExcerpt(request.messages, 0, turn.firstTurnIndex, cfg.handoff)
            if (ex.text) prefixExcerpt = ex.text
          }
        }
      }

      const input: Record<string, unknown>[] = []
      const promptText = prefixExcerpt ? `${prefixExcerpt}\n${turn.text}` : turn.text
      if (promptText.trim() !== '') {
        input.push({ type: 'text', text: promptText, text_elements: [] })
      }

      for (const img of turn.images) {
        if (!this.deps.readImage) continue
        const stagedPath = await stageImageToDisk(this.deps.mediaDir, img, this.deps.readImage, request.signal)
        input.push({ type: 'localImage', path: stagedPath })
      }

      if (input.length === 0) {
        input.push({ type: 'text', text: '继续', text_elements: [] })
      }

      this.streamedTextItems.clear()
      this.streamedReasoningItems.clear()
      this.turnAbort = new AbortController()
      const effort =
        request.reasoningEffort ?? (cfg.defaultEffort && cfg.defaultEffort !== 'auto' ? cfg.defaultEffort : undefined)

      this.usage.beginTurn()
      this.startingTurn = true
      const started = await rpc.call<{ turn?: { id?: string } }>(
        'turn/start',
        {
          threadId: this.threadId,
          input,
          cwd: this.deps.cwd,
          model: request.model,
          ...(effort ? { effort } : {}),
          approvalPolicy: cfg.approvalPolicy,
          sandboxPolicy: buildSandboxPolicy(cfg, this.deps.cwd),
        },
        { signal: request.signal },
      )

      this.pendingTurnMessageIds = [...turn.messageIds]
      for (const id of turn.messageIds) this.sentMessageIds.add(id)
      this.usageTurnId = started?.turn?.id
      this.activeTurnId = this.usageTurnId ?? `turn-${Date.now()}`
      if (this.threadId) {
        this.deps.sessionStore.set(this.deps.sessionId, this.threadId, request.model, this.accountId)
      }
    } catch (err) {
      // An early usage notification cannot keep a rejected turn alive.
      if (this.startingTurn) {
        for (let i = this.queue.length - 1; i >= 0; i--) {
          if (this.queue[i]?.type === 'usage') this.queue.splice(i, 1)
        }
      }
      if (request.signal?.aborted) throw err
      const classified = classifyCodexError(err)
      throw new CodexAccountFailureError(this.accountId, classified, true)
    } finally {
      this.startingTurn = false
    }
  }

  private async *readStep(signal?: AbortSignal): AsyncGenerator<StreamChunk> {
    let blockIndex = 0
    let openBlock: { type: 'text' | 'reasoning'; index: number; acc: string } | null = null

    const closeOpen = (): StreamChunk | null => {
      if (!openBlock) return null
      const chunk: StreamChunk =
        openBlock.type === 'text'
          ? { type: 'block-end', index: openBlock.index, block: { type: 'text', text: openBlock.acc } }
          : { type: 'block-end', index: openBlock.index, block: { type: 'reasoning', text: openBlock.acc } }
      openBlock = null
      return chunk
    }

    const replayState = () =>
      this.threadId
        ? { replayState: { response: { threadId: this.threadId, accountId: this.accountId } } }
        : {}

    while (true) {
      if (signal?.aborted) {
        await this.abandonTurn()
        const closed = closeOpen()
        if (closed) yield closed
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: '已中止', code: 'ABORTED' } } }
        return
      }

      const ev = await this.nextEvent(signal)
      if (!ev) {
        await this.abandonTurn()
        const closed = closeOpen()
        if (closed) yield closed
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: '已中止', code: 'ABORTED' } } }
        return
      }

      switch (ev.type) {
        case 'usage': {
          if (ev.turnId && this.usageTurnId && ev.turnId !== this.usageTurnId) break
          this.usage.observe(ev.sample)
          if (ev.sample.modelContextWindow && this.currentModel) {
            this.deps.onContextWindow?.(this.threadHome, this.currentModel, ev.sample.modelContextWindow, this.threadWindowOverride)
          }
          break
        }
        case 'reasoning': {
          this.hasEmittedTurnOutput = true
          if (openBlock && openBlock.type !== 'reasoning') {
            const c = closeOpen()
            if (c) yield c
          }
          if (!openBlock) {
            const idx = blockIndex++
            openBlock = { type: 'reasoning', index: idx, acc: '' }
            yield { type: 'block-start', index: idx, blockType: 'reasoning' }
          }
          openBlock.acc += ev.text
          yield { type: 'reasoning-delta', index: openBlock.index, text: ev.text }
          break
        }
        case 'text': {
          this.hasEmittedTurnOutput = true
          if (openBlock && openBlock.type !== 'text') {
            const c = closeOpen()
            if (c) yield c
          }
          if (!openBlock) {
            const idx = blockIndex++
            openBlock = { type: 'text', index: idx, acc: '' }
            yield { type: 'block-start', index: idx, blockType: 'text' }
          }
          openBlock.acc += ev.text
          yield { type: 'text-delta', index: openBlock.index, text: ev.text }
          break
        }
        case 'tool-ready': {
          const rec = this.toolMirror.handOff(ev.itemId)
          if (!rec) break
          this.hasEmittedTurnOutput = true
          const closed = closeOpen()
          if (closed) yield closed
          const idx = blockIndex++
          const argsStr = JSON.stringify(rec.payload)
          const callId = rec.callId as ToolCallId
          yield { type: 'block-start', index: idx, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index: idx, id: callId, name: TOOL_NAME, argumentsDelta: argsStr }
          yield {
            type: 'block-end',
            index: idx,
            block: { type: 'tool-call', id: callId, name: TOOL_NAME, arguments: argsStr },
          }
          const usage = this.usage.consumeSample()
          if (usage) yield { type: 'usage', usage }
          yield { type: 'finish', reason: { kind: 'tool-calls' }, ...replayState() }
          return
        }
        case 'turn-completed': {
          // A fast server can deliver start and completion in one stdout read.
          // The start promise then resolves after the completion notification.
          this.activeTurnId = null
          const closed = closeOpen()
          if (closed) yield closed
          const usage = this.usage.consumeSample()
          if (usage) yield { type: 'usage', usage }
          if (ev.status === 'interrupted') {
            this.pendingTurnMessageIds = []
            yield {
              type: 'finish',
              reason: { kind: 'aborted', failure: { message: ev.errorMessage ?? 'Codex 回合已中断', code: 'ABORTED' } },
              ...replayState(),
            }
          } else if (ev.status === 'failed') {
            const classified = classifyCodexError(ev.errorMessage ?? 'Codex 回合执行失败', ev.errorCode)
            if (!this.hasEmittedTurnOutput) {
              this.rollbackPendingMessageIds()
              throw new CodexAccountFailureError(this.accountId, classified, true)
            }
            this.pendingTurnMessageIds = []
            this.deps.onAccountFailure?.(this.accountId, classified)
            yield {
              type: 'finish',
              reason: {
                kind: 'error',
                failure: { message: ev.errorMessage ?? 'Codex 回合执行失败', code: ev.errorCode ?? 'CODEX_TURN_FAILED' },
              },
              ...replayState(),
            }
          } else {
            this.pendingTurnMessageIds = []
            this.deps.onAccountSuccess?.(this.accountId)
            yield { type: 'finish', reason: { kind: 'stop' }, ...replayState() }
          }
          return
        }
        case 'fatal': {
          this.activeTurnId = null
          const closed = closeOpen()
          if (closed) yield closed
          const classified = classifyCodexError(ev.error, ev.errorCode)
          if (!this.hasEmittedTurnOutput) {
            this.rollbackPendingMessageIds()
            throw new CodexAccountFailureError(this.accountId, classified, true)
          }
          this.pendingTurnMessageIds = []
          this.deps.onAccountFailure?.(this.accountId, classified)
          throw ev.error
        }
      }
    }
  }

  /** Optional single-turn `codex exec --json` fallback path. */
  private async *streamViaExec(request: SessionStreamRequest): AsyncGenerator<StreamChunk> {
    const cfg = this.deps.getConfig()
    const turn = extractPendingUserTurn(request.messages, request.currentTurnMessageIds, this.sentMessageIds)
    const anchor = findLastCodexAnchor(request.messages)
    const saved = this.deps.sessionStore.get(this.deps.sessionId)
    const anchorSameAccount =
      anchor !== null && (anchor.accountId ?? PRIMARY_ACCOUNT_ID) === this.accountId
    const savedSameAccount =
      saved !== undefined && (saved.accountId || PRIMARY_ACCOUNT_ID) === this.accountId
    const resumeId =
      this.threadId ?? (anchorSameAccount ? anchor.threadId : undefined) ?? (savedSameAccount ? saved.threadId : undefined)

    let prefix = ''
    if (!resumeId && cfg.handoff.enabled && turn.firstTurnIndex > 0) {
      prefix = buildHistoryExcerpt(request.messages, 0, turn.firstTurnIndex, cfg.handoff).text
    } else if (anchorSameAccount && anchor.index + 1 < turn.firstTurnIndex) {
      prefix = buildHistoryExcerpt(request.messages, anchor.index + 1, turn.firstTurnIndex, cfg.handoff).text
    }

    const stagedImages: string[] = []
    for (const img of turn.images) {
      if (!this.deps.readImage) continue
      stagedImages.push(await stageImageToDisk(this.deps.mediaDir, img, this.deps.readImage, request.signal))
    }

    const prompt = prefix ? `${prefix}\n${turn.text}` : turn.text || '继续'

    let blockIdx = 0
    let textStarted = false
    let accText = ''
    const resumeThreadId = cfg.handoff.preferNativeResume ? resumeId : undefined
    if (!resumeThreadId) this.usage.reset()
    this.usage.beginTurn()
    let sawTool = false
    const overrides = this.deps.getAccountOverrides?.(this.accountId)

    try {
      for await (const ev of runCodexExec({
        command: resolveCodexBinary(cfg),
        env: buildCodexEnv(cfg, process.env, overrides),
        contextWindow: await getWindowOverride(
          overrides?.codexHome || resolveDefaultCodexHome(cfg), request.model, cfg.contextWindowMode,
        ),
        cwd: this.deps.cwd,
        prompt,
        model: request.model,
        effort: request.reasoningEffort ?? (cfg.defaultEffort !== 'auto' ? cfg.defaultEffort : undefined),
        sandboxMode: cfg.sandboxMode,
        bypassApproval: cfg.approvalPolicy === 'never',
        resumeThreadId,
        images: stagedImages,
        addDirs: resolveAbsoluteDirs(cfg.addDirs, this.deps.cwd),
        signal: request.signal,
      })) {
        if (ev.type === 'thread.started' && typeof ev.thread_id === 'string') {
          this.threadId = ev.thread_id
          this.deps.sessionStore.set(this.deps.sessionId, ev.thread_id, request.model, this.accountId)
        } else if (ev.type === 'item.completed') {
          const item = asRecord(ev.item)
          if (item.type !== 'agent_message' && item.type !== 'reasoning') sawTool = true
          if (item.type === 'agent_message' && typeof item.text === 'string' && item.text) {
            if (!textStarted) {
              textStarted = true
              yield { type: 'block-start', index: blockIdx, blockType: 'text' }
            }
            accText += item.text
            yield { type: 'text-delta', index: blockIdx, text: item.text }
          }
        } else if (ev.type === 'turn.completed' && ev.usage) {
          const u = asRecord(ev.usage)
          // CLI 0.177 returns thread totals even on exec resume. With no
          // per-request sample, let DSH estimate pressure from its transcript.
          const total = parseTokenBreakdown(u.total ?? u)
          this.usage.observe({
            total,
            last: u.last ? parseTokenBreakdown(u.last) : !resumeThreadId && !sawTool ? total : null,
            modelContextWindow: null,
          })
        }
      }
    } catch (err) {
      if (request.signal?.aborted) throw err
      const classified = classifyCodexError(err)
      if (!textStarted) {
        throw new CodexAccountFailureError(this.accountId, classified, true)
      }
      this.deps.onAccountFailure?.(this.accountId, classified)
      throw err
    }

    for (const id of turn.messageIds) this.sentMessageIds.add(id)
    if (textStarted) {
      yield { type: 'block-end', index: blockIdx, block: { type: 'text', text: accText } }
    }
    const usage = this.usage.consumeSample()
    if (usage) yield { type: 'usage', usage }
    this.deps.onAccountSuccess?.(this.accountId)
    yield {
      type: 'finish',
      reason: { kind: 'stop' },
      ...(this.threadId ? { replayState: { response: { threadId: this.threadId, accountId: this.accountId } } } : {}),
    }
  }

  private awaitToolApproval(itemId: string, kind: 'command' | 'file', reason: string): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const key = `${itemId || randomUUID()}:${Date.now()}`
      this.pendingApprovals.set(key, { itemId, kind, reason, resolve, reject })
      this.toolMirror.markApprovalRequested(itemId)
      this.toolMirror.notifyChange()
    })
  }

  private async drainApprovalsFor(itemId: string, callId: string, signal?: AbortSignal): Promise<void> {
    for (const [key, req] of [...this.pendingApprovals.entries()]) {
      if (req.itemId && req.itemId !== itemId) continue
      this.pendingApprovals.delete(key)
      try {
        const outcome = await this.deps.askApproval({
          reason: req.reason,
          callId,
          signal: signal ?? this.turnAbort?.signal,
        })
        req.resolve({ decision: mapApprovalToCodex(outcome) })
      } catch {
        req.resolve({ decision: 'decline' })
      }
    }
  }

  private declinePendingApprovals(): void {
    for (const req of this.pendingApprovals.values()) {
      req.resolve({ decision: 'decline' })
    }
    this.pendingApprovals.clear()
  }

  private pushEvent(ev: TurnEvent): void {
    this.queue.push(ev)
    if (this.queueWake) {
      const w = this.queueWake
      this.queueWake = null
      w()
    }
  }

  private nextEvent(signal?: AbortSignal): Promise<TurnEvent | null> {
    if (this.queue.length > 0) return Promise.resolve(this.queue.shift()!)
    if (signal?.aborted) return Promise.resolve(null)
    return new Promise((resolve) => {
      const onAbort = () => {
        if (this.queueWake === wake) this.queueWake = null
        resolve(null)
      }
      const wake = () => {
        signal?.removeEventListener('abort', onAbort)
        resolve(this.queue.shift() ?? null)
      }
      this.queueWake = wake
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }
}
